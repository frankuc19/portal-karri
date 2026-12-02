-- ============================================================================
-- Portal Karri — v4: endurecimiento de seguridad (correr DESPUÉS de v3)
-- ============================================================================
-- 1. Mínimo privilegio: las claves públicas (anon / authenticated) pierden
--    TRUNCATE, TRIGGER y REFERENCES, que Supabase da por defecto y que el
--    portal nunca usa (TRUNCATE además se salta RLS). No se toca el INSERT
--    de anon en public.correos_enviados (lo usa otro sistema).
-- 2. Funciones genéricas con search_path fijo y sin EXECUTE para anon.
-- 3. Usuarios: roles reales del portal (admin/advanced/beginner) y la
--    contraseña nunca en texto plano (solo hash scrypt o SHA-256 legado).
-- 4. Sesiones: duración máxima de 12 h, validada en la base.
-- 5. Auditoría inmutable: nadie (ni el backend) puede editar ni borrar
--    registros de admin.auditoria.
-- 6. Historial automático de cambios en tablas sensibles (usuarios, permisos,
--    configuración, tarifarios, asignaciones): quién, cuándo, antes/después.
--    La contraseña nunca se copia a la auditoría, solo se marca que cambió.
-- Idempotente.
-- ============================================================================

-- ─── 1. Mínimo privilegio para las claves públicas ──────────────────────────
do $$ declare r record; begin
  for r in select schemaname, tablename from pg_tables
            where schemaname in ('public','turnos','altas','tarifarios','campanas','lms','admin')
  loop
    execute format('revoke truncate, trigger, references on %I.%I from anon, authenticated',
                   r.schemaname, r.tablename);
  end loop;
  for r in select schemaname, viewname as tablename from pg_views
            where schemaname in ('public','turnos','altas','tarifarios','campanas','lms','admin')
  loop
    execute format('revoke all on %I.%I from anon, authenticated', r.schemaname, r.tablename);
  end loop;
end $$;
revoke create on schema public from anon, authenticated;

-- ─── 2. Funciones genéricas ─────────────────────────────────────────────────
alter function public.hoy_cl()                set search_path = pg_catalog, pg_temp;
alter function public.rut_dv_valido(text)     set search_path = pg_catalog, pg_temp;
alter function public.tg_actualizado_at()     set search_path = pg_catalog, pg_temp;
revoke execute on function public.rut_dv_valido(text) from public, anon, authenticated;
revoke execute on function public.tg_actualizado_at() from public, anon, authenticated;
grant  execute on function public.rut_dv_valido(text) to service_role;
grant  execute on function public.tg_actualizado_at() to service_role;

-- ─── 3. Usuarios ────────────────────────────────────────────────────────────
alter table admin.usuarios drop constraint if exists usuarios_rol_check;
alter table admin.usuarios add  constraint usuarios_rol_check
  check (rol in ('admin', 'advanced', 'beginner'));
alter table admin.usuarios alter column rol set default 'beginner';

alter table admin.usuarios drop constraint if exists usuarios_password_hash_formato;
alter table admin.usuarios add  constraint usuarios_password_hash_formato
  check (password_hash ~ '^(scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}|[0-9a-f]{64})$');

alter table admin.usuarios drop constraint if exists usuarios_username_formato;
alter table admin.usuarios add  constraint usuarios_username_formato
  check (username ~ '^[A-Za-z0-9._@-]{2,64}$');

-- ─── 4. Sesiones ────────────────────────────────────────────────────────────
alter table admin.sesiones drop constraint if exists sesiones_duracion;
alter table admin.sesiones add  constraint sesiones_duracion
  check (expira_at > creado_at and expira_at <= creado_at + interval '12 hours');
alter table admin.sesiones drop constraint if exists sesiones_token_hash_formato;
alter table admin.sesiones add  constraint sesiones_token_hash_formato
  check (token_hash ~ '^[0-9a-f]{64}$');

-- ─── 5. Auditoría inmutable ─────────────────────────────────────────────────
create or replace function admin.tg_auditoria_inmutable() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  raise exception 'AUDIT_IMMUTABLE: la auditoría no se puede modificar ni borrar';
end $$;
drop trigger if exists trg_auditoria_inmutable on admin.auditoria;
create trigger trg_auditoria_inmutable before update or delete on admin.auditoria
  for each row execute function admin.tg_auditoria_inmutable();
drop trigger if exists trg_auditoria_no_truncate on admin.auditoria;
create trigger trg_auditoria_no_truncate before truncate on admin.auditoria
  for each statement execute function admin.tg_auditoria_inmutable();
revoke update, delete, truncate on admin.auditoria from service_role, anon, authenticated;
-- La FK a usuarios era "on delete set null": borrar un usuario modificaría la
-- auditoría. Se quita para que el historial quede intacto aunque se borre.
alter table admin.auditoria drop constraint if exists auditoria_usuario_id_fkey;

-- ─── 6. Historial automático de cambios ─────────────────────────────────────
-- El backend puede indicar quién hizo el cambio con
--   select set_config('app.actor', '<usuario>', true);
-- dentro de la misma transacción (o en una función RPC). Si no lo hace, queda
-- el rol de base de datos que hizo el cambio.
create or replace function admin.tg_historial() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare
  v_old jsonb := case when tg_op in ('UPDATE','DELETE') then to_jsonb(old) end;
  v_new jsonb := case when tg_op in ('INSERT','UPDATE') then to_jsonb(new) end;
  v_id  text;
  v_pwd boolean := false;
begin
  -- Nunca copiar secretos a la auditoría.
  if tg_table_schema = 'admin' and tg_table_name = 'usuarios' then
    v_pwd := tg_op = 'UPDATE' and old.password_hash is distinct from new.password_hash;
    v_old := v_old - 'password_hash';
    v_new := v_new - 'password_hash';
  end if;
  if tg_op = 'UPDATE' and v_old = v_new and not v_pwd then return new; end if;   -- sin cambios reales
  v_id := coalesce(v_new, v_old) ->> 'id';
  if v_id is null then
    v_id := coalesce(coalesce(v_new, v_old) ->> 'usuario_id', coalesce(v_new, v_old) ->> 'clave');
  end if;
  insert into admin.auditoria (modulo, accion, actor, entidad, entidad_id, detalle)
  values (tg_table_schema, lower(tg_op),
          coalesce(nullif(current_setting('app.actor', true), ''), current_user),
          tg_table_schema || '.' || tg_table_name, v_id,
          jsonb_strip_nulls(jsonb_build_object('antes', v_old, 'despues', v_new,
                                               'password_cambiada', case when v_pwd then true end)));
  return coalesce(new, old);
end $$;
revoke execute on function admin.tg_historial() from public, anon, authenticated;

do $$ declare t text; begin
  foreach t in array array[
    'admin.usuarios', 'admin.usuario_secciones', 'admin.configuracion',
    'tarifarios.cenco_salas', 'tarifarios.cenco_grupos_sala', 'tarifarios.cenco_codigos_tienda',
    'tarifarios.cenco_nombres_canonicos', 'tarifarios.cenco_zonas', 'tarifarios.cenco_tarifas',
    'tarifarios.cenco_asegurados', 'tarifarios.tarifario_falabella'] loop
    execute format('drop trigger if exists trg_historial on %s', t);
    execute format('create trigger trg_historial after insert or update or delete on %s
                    for each row execute function admin.tg_historial()', t);
  end loop;
end $$;
-- Asignaciones: solo cambios y borrados (tomar turno ya es el propio registro).
drop trigger if exists trg_historial on turnos.asignaciones;
create trigger trg_historial after update or delete on turnos.asignaciones
  for each row execute function admin.tg_historial();
