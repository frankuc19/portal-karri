-- ============================================================================
-- Portal Karri — v3: un schema por módulo (correr DESPUÉS de ajustes_v2)
-- ============================================================================
-- Saca las tablas del portal de "public" y las agrupa por módulo, para que en
-- Supabase (selector de schema) cada módulo se vea por separado:
--
--   turnos ....... clientes, tiendas, tienda_cupos, turnos, turno_cupos,
--                  asignaciones, asistencias, observaciones
--                  + vistas v_reservas, v_asistencia, v_estado_karrier
--                  + funciones tomar_turno, reasignar_turno, _validar_toma,
--                    _bloquear_karrier
--   altas ........ karriers, altas_onboarding, altas_sync_log
--   tarifarios ... cenco_*, tarifario_falabella
--   campanas ..... plantillas, campanas, campana_destinatarios, contactos
--   lms .......... lms_modulos, lms_conductores, lms_progreso, lms_intentos
--   admin ........ usuarios, usuario_secciones, sesiones, auditoria,
--                  configuracion
--   public ....... SOLO Estado de Pago (corridas_pago, detalle_pago,
--                  detalle_pago_falabella) y correos_enviados — no se tocan —,
--                  los tipos enum y las funciones genéricas (hoy_cl,
--                  rut_dv_valido, tg_actualizado_at).
--
-- ALTER ... SET SCHEMA conserva datos, índices, llaves foráneas, triggers,
-- secuencias, RLS y permisos. Las vistas siguen funcionando (apuntan a la
-- tabla, no al nombre). Las funciones con SQL dentro sí buscan por nombre:
-- por eso llevan search_path fijo.
--
-- Desde el backend (supabase-js): supabase.schema('turnos').from('turnos')...
-- Los schemas deben estar en Settings → API → Exposed schemas.
--
-- Idempotente: solo mueve lo que todavía está en public.
-- ============================================================================

create schema if not exists turnos;
create schema if not exists altas;
create schema if not exists tarifarios;
create schema if not exists campanas;
create schema if not exists lms;
create schema if not exists admin;

do $$
declare
  m record;
begin
  for m in
    select * from (values
      ('turnos','clientes'), ('turnos','tiendas'), ('turnos','tienda_cupos'),
      ('turnos','turnos'), ('turnos','turno_cupos'), ('turnos','asignaciones'),
      ('turnos','asistencias'), ('turnos','observaciones'),
      ('altas','karriers'), ('altas','altas_onboarding'), ('altas','altas_sync_log'),
      ('tarifarios','cenco_salas'), ('tarifarios','cenco_grupos_sala'),
      ('tarifarios','cenco_codigos_tienda'), ('tarifarios','cenco_nombres_canonicos'),
      ('tarifarios','cenco_zonas'), ('tarifarios','cenco_tarifas'),
      ('tarifarios','cenco_asegurados'), ('tarifarios','tarifario_falabella'),
      ('campanas','plantillas'), ('campanas','campanas'),
      ('campanas','campana_destinatarios'), ('campanas','contactos'),
      ('lms','lms_modulos'), ('lms','lms_conductores'), ('lms','lms_progreso'),
      ('lms','lms_intentos'),
      ('admin','usuarios'), ('admin','usuario_secciones'), ('admin','sesiones'),
      ('admin','auditoria'), ('admin','configuracion')
    ) as v(esquema, tabla)
  loop
    if to_regclass(format('public.%I', m.tabla)) is not null then
      execute format('alter table public.%I set schema %I', m.tabla, m.esquema);
    end if;
  end loop;
end $$;

-- Vistas → turnos
do $$ declare v text; begin
  foreach v in array array['v_reservas','v_asistencia','v_estado_karrier'] loop
    if to_regclass(format('public.%I', v)) is not null then
      execute format('alter view public.%I set schema turnos', v);
    end if;
  end loop;
end $$;

-- Funciones de turnos → schema turnos, con search_path fijo.
do $$
declare f text;
begin
  foreach f in array array[
    '_validar_toma(turnos.turnos, uuid, rol_karrier, uuid)',
    '_bloquear_karrier(uuid)',
    'tomar_turno(uuid, uuid, rol_karrier, text)',
    'reasignar_turno(uuid, uuid, uuid, text)'] loop
    -- Si sigue en public, moverla.
    if to_regprocedure('public.' || f) is not null then
      execute format('alter function public.%s set schema turnos', f);
    end if;
    execute format('alter function turnos.%s set search_path = turnos, altas, admin, public, pg_temp', f);
  end loop;
end $$;

-- Permisos: solo el backend (service_role) entra a los schemas nuevos.
-- Supabase da acceso automático a anon/authenticated solo en public; aquí no.
do $$ declare s text; begin
  foreach s in array array['turnos','altas','tarifarios','campanas','lms','admin'] loop
    execute format('revoke all on schema %I from public, anon, authenticated', s);
    execute format('grant usage on schema %I to service_role', s);
    execute format('grant all on all tables    in schema %I to service_role', s);
    execute format('grant all on all sequences in schema %I to service_role', s);
    execute format('alter default privileges in schema %I grant all on tables    to service_role', s);
    execute format('alter default privileges in schema %I grant all on sequences to service_role', s);
    execute format('alter default privileges in schema %I grant execute on functions to service_role', s);
    execute format('alter default privileges in schema %I revoke execute on functions from public', s);
  end loop;
end $$;
