-- ============================================================================
-- Portal Karri — ajustes v2 (correr DESPUÉS de portal_karri_schema_sin_edp.sql)
-- ============================================================================
-- 1. Fecha de Chile: Supabase corre en UTC, así que current_date cambia de día
--    a las 20:00/21:00 de Chile. hoy_cl() devuelve el día en America/Santiago
--    y v_estado_karrier (regla de 7 días) pasa a usarlo.
-- 2. Toma de turno atómica: tomar_turno() y reasignar_turno() bloquean el
--    turno y al Karrier, validan TODAS las reglas de la app y escriben en un
--    solo paso. Así dos personas no pueden quedarse con el mismo último cupo.
--    Los errores usan los mismos códigos que la app (SHIFT_FULL, CONFLICT_AM_PM...)
--    en el MESSAGE y SQLSTATE 'P0001', para mapearlos a los textos de siempre.
-- Idempotente: se puede correr más de una vez.
-- ============================================================================

-- ─── 1. Fecha de Chile ──────────────────────────────────────────────────────
create or replace function hoy_cl() returns date
language sql stable as $$ select (now() at time zone 'America/Santiago')::date $$;

create or replace view v_estado_karrier as
with ult as (
  select karrier_id,
         max(fecha) filter (where asistio)     as ultima_asistencia,
         min(fecha)                            as primer_turno,
         count(*)                              as turnos_tomados
  from v_asistencia
  where fecha between hoy_cl() - 30 and hoy_cl()
  group by karrier_id
)
select k.id as karrier_id, k.rut, k.nombre, u.turnos_tomados, u.ultima_asistencia,
       hoy_cl() - u.ultima_asistencia as dias_sin_asistir,
       case when u.ultima_asistencia is not null and hoy_cl() - u.ultima_asistencia > 7 then 'NO_ASISTE'
            when u.ultima_asistencia is not null then 'ASISTE'
            when hoy_cl() - u.primer_turno > 7 then 'NO_ASISTE'
            else 'SIN_ASISTENCIAS' end as estado
from karriers k
join ult u on u.karrier_id = k.id;
alter view v_estado_karrier set (security_invoker = on);

-- ─── 2. Toma de turno atómica ───────────────────────────────────────────────
-- Validación común (misma lógica que _validarYCrearAsignacion en turnosStore.js).
-- Debe llamarse con el turno y el Karrier YA bloqueados.
create or replace function _validar_toma(
  p_turno       turnos,
  p_karrier_id  uuid,
  p_rol         rol_karrier,
  p_excluir     uuid          -- asignación que se está moviendo (reasignar), o null
) returns void
language plpgsql as $$
declare
  v_estado_k   text;
  v_cupo       int;
  v_tomados    int;
  v_tipos_hoy  tipo_turno[];
  v_am_pm_ok   boolean;
begin
  select estado into v_estado_k from karriers where id = p_karrier_id;
  if not found then raise exception 'INVALID_STORE'; end if;
  if v_estado_k <> 'ACTIVE' then raise exception 'USER_INACTIVE'; end if;
  if p_rol is null then raise exception 'ROLE_NOT_DETERMINED'; end if;

  if p_turno.estado <> 'OPEN' then raise exception 'SHIFT_CLOSED'; end if;
  if p_turno.fecha < hoy_cl() then raise exception 'INVALID_DATE'; end if;

  -- Antes que el cupo: "ya lo tienes" es más claro que "sin cupos".
  if exists (select 1 from asignaciones
              where turno_id = p_turno.id and karrier_id = p_karrier_id
                and estado = 'ACTIVE' and id is distinct from p_excluir) then
    raise exception 'SHIFT_ALREADY_TAKEN';
  end if;

  -- Cupos: Capacitación = pozo único (0/null = sin límite); el resto, por rol.
  if p_turno.tipo_turno = 'CAPACITACION' then
    if coalesce(p_turno.cupo_total, 0) > 0 then
      select count(*) into v_tomados from asignaciones
       where turno_id = p_turno.id and estado = 'ACTIVE' and id is distinct from p_excluir;
      if v_tomados >= p_turno.cupo_total then raise exception 'SHIFT_FULL'; end if;
    end if;
  else
    select coalesce(max(cupo), 0) into v_cupo from turno_cupos
     where turno_id = p_turno.id and rol = p_rol;
    select count(*) into v_tomados from asignaciones
     where turno_id = p_turno.id and rol = p_rol and estado = 'ACTIVE' and id is distinct from p_excluir;
    if v_tomados >= v_cupo then raise exception 'SHIFT_FULL'; end if;
  end if;

  -- Reglas AM/PM/FULL del mismo día (Capacitación no participa).
  if p_turno.tipo_turno <> 'CAPACITACION' then
    select coalesce(array_agg(t.tipo_turno), '{}') into v_tipos_hoy
      from asignaciones a join turnos t on t.id = a.turno_id
     where a.karrier_id = p_karrier_id and a.estado = 'ACTIVE'
       and a.id is distinct from p_excluir and t.fecha = p_turno.fecha;

    select coalesce((valor->>'allowAmPmSameDay')::boolean, false) into v_am_pm_ok
      from configuracion where clave = 'turnos';
    v_am_pm_ok := coalesce(v_am_pm_ok, false);

    if p_turno.tipo_turno = 'FULL' then
      if 'AM'   = any(v_tipos_hoy) then raise exception 'CONFLICT_AM_FULL'; end if;
      if 'PM'   = any(v_tipos_hoy) then raise exception 'CONFLICT_PM_FULL'; end if;
      if 'FULL' = any(v_tipos_hoy) then raise exception 'CONFLICT_FULL'; end if;
    end if;
    if 'FULL' = any(v_tipos_hoy) then raise exception 'CONFLICT_FULL'; end if;
    if p_turno.tipo_turno = 'AM' and 'PM' = any(v_tipos_hoy) and not v_am_pm_ok then
      raise exception 'CONFLICT_AM_PM'; end if;
    if p_turno.tipo_turno = 'PM' and 'AM' = any(v_tipos_hoy) and not v_am_pm_ok then
      raise exception 'CONFLICT_AM_PM'; end if;
  end if;
end $$;

-- Bloqueos siempre en el mismo orden (Karrier → turno) para evitar deadlocks.
create or replace function _bloquear_karrier(p_karrier_id uuid) returns void
language sql as $$ select pg_advisory_xact_lock(hashtextextended('karrier:' || p_karrier_id::text, 0)) $$;

-- Toma un turno. El rol y el cliente los determina la app desde Altas Onboarding.
create or replace function tomar_turno(
  p_turno_id      uuid,
  p_karrier_id    uuid,
  p_rol           rol_karrier,
  p_cliente_texto text default null
) returns asignaciones
language plpgsql as $$
declare
  v_turno turnos;
  v_asig  asignaciones;
begin
  perform _bloquear_karrier(p_karrier_id);
  select * into v_turno from turnos where id = p_turno_id for update;
  if not found then raise exception 'SHIFT_NOT_FOUND'; end if;

  perform _validar_toma(v_turno, p_karrier_id, p_rol, null);

  insert into asignaciones (turno_id, karrier_id, rol, cliente_texto)
  values (p_turno_id, p_karrier_id, p_rol, p_cliente_texto)
  returning * into v_asig;
  return v_asig;
end $$;

-- Mueve una asignación activa a otro turno, con las mismas reglas, y deja
-- el turno anterior registrado en auditoria (antes se perdía).
create or replace function reasignar_turno(
  p_asignacion_id  uuid,
  p_turno_nuevo    uuid,
  p_usuario_id     uuid default null,
  p_actor          text default null
) returns asignaciones
language plpgsql as $$
declare
  v_asig   asignaciones;
  v_turno  turnos;
  v_previo uuid;
begin
  select * into v_asig from asignaciones where id = p_asignacion_id;
  if not found then raise exception 'ASSIGNMENT_NOT_FOUND'; end if;

  perform _bloquear_karrier(v_asig.karrier_id);
  -- Releer ya con el Karrier bloqueado (pudo cancelarse entremedio).
  select * into v_asig from asignaciones where id = p_asignacion_id for update;
  if v_asig.estado <> 'ACTIVE' then raise exception 'ALREADY_CANCELLED'; end if;

  select * into v_turno from turnos where id = p_turno_nuevo for update;
  if not found then raise exception 'SHIFT_NOT_FOUND'; end if;

  perform _validar_toma(v_turno, v_asig.karrier_id, v_asig.rol, v_asig.id);

  v_previo := v_asig.turno_id;
  update asignaciones set turno_id = p_turno_nuevo where id = p_asignacion_id
  returning * into v_asig;

  insert into auditoria (modulo, accion, usuario_id, actor, entidad, entidad_id, detalle)
  values ('turnos', 'reasignar', p_usuario_id, p_actor, 'asignacion', p_asignacion_id::text,
          jsonb_build_object('turno_anterior', v_previo, 'turno_nuevo', p_turno_nuevo));
  return v_asig;
end $$;

-- Solo el backend (service_role) puede ejecutarlas: Supabase da EXECUTE a
-- anon/authenticated por defecto y las expondría por la API pública.
revoke execute on function hoy_cl()                                        from public, anon, authenticated;
revoke execute on function _validar_toma(turnos, uuid, rol_karrier, uuid)  from public, anon, authenticated;
revoke execute on function _bloquear_karrier(uuid)                         from public, anon, authenticated;
revoke execute on function tomar_turno(uuid, uuid, rol_karrier, text)      from public, anon, authenticated;
revoke execute on function reasignar_turno(uuid, uuid, uuid, text)         from public, anon, authenticated;
grant  execute on function hoy_cl()                                        to service_role;
grant  execute on function _validar_toma(turnos, uuid, rol_karrier, uuid)  to service_role;
grant  execute on function _bloquear_karrier(uuid)                         to service_role;
grant  execute on function tomar_turno(uuid, uuid, rol_karrier, text)      to service_role;
grant  execute on function reasignar_turno(uuid, uuid, uuid, text)         to service_role;
