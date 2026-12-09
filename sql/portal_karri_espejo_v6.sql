-- ============================================================================
-- Portal Karri — v6: preparar Altas, LMS, Comunicados y Usuarios para
-- guardarse en Supabase (correr DESPUÉS de v5). Igual que Turnos, el portal
-- copia cada cambio de esas secciones a estas tablas.
-- ============================================================================
-- 1. Columna "extra" (jsonb): campos del portal sin columna propia.
-- 2. origen_id: en las tablas con id automático (identity) guarda el id del
--    portal, para poder actualizar y borrar la misma fila después.
-- 3. lms_progreso: se identifica por (rut, modulo_codigo) — el código del
--    módulo en el portal — porque hay avances de módulos que ya no existen
--    (no pueden apuntar a lms_modulos). modulo_id queda como enlace opcional.
-- 4. lms_conductores.cliente_id opcional: un convenio nuevo del LMS que aún no
--    esté en turnos.clientes no debe bloquear la copia (queda en extra).
-- 5. admin.usuarios.username: el portal permite espacios ("Carlos Bocaz").
-- Las tablas involucradas están vacías; es seguro e idempotente.
-- ============================================================================

-- ─── Altas ──────────────────────────────────────────────────────────────────
alter table altas.altas_onboarding add column if not exists extra jsonb;
alter table altas.altas_onboarding add column if not exists origen_id text;
create unique index if not exists uq_altas_onboarding_origen on altas.altas_onboarding (origen_id);
create index if not exists idx_altas_onboarding_rut on altas.altas_onboarding (rut);

alter table altas.altas_sync_log add column if not exists extra jsonb;
alter table altas.altas_sync_log add column if not exists origen_id text;
create unique index if not exists uq_altas_sync_log_origen on altas.altas_sync_log (origen_id);

-- ─── LMS ────────────────────────────────────────────────────────────────────
alter table lms.lms_modulos     add column if not exists extra jsonb;
alter table lms.lms_conductores add column if not exists extra jsonb;
alter table lms.lms_conductores alter column cliente_id drop not null;

alter table lms.lms_progreso add column if not exists extra jsonb;
alter table lms.lms_progreso add column if not exists modulo_codigo text;
update lms.lms_progreso p set modulo_codigo = coalesce(m.extra->>'idOriginal', p.modulo_id::text)
  from lms.lms_modulos m where m.id = p.modulo_id and p.modulo_codigo is null;
update lms.lms_progreso set modulo_codigo = modulo_id::text where modulo_codigo is null;
alter table lms.lms_progreso alter column modulo_codigo set not null;
alter table lms.lms_progreso drop constraint if exists lms_progreso_pkey;
alter table lms.lms_progreso alter column modulo_id drop not null;
alter table lms.lms_progreso add constraint lms_progreso_pkey primary key (rut, modulo_codigo);
-- Si se borra un módulo, el avance se conserva (sin enlace) en vez de borrarse.
alter table lms.lms_progreso drop constraint if exists lms_progreso_modulo_id_fkey;
alter table lms.lms_progreso add constraint lms_progreso_modulo_id_fkey
  foreign key (modulo_id) references lms.lms_modulos(id) on delete set null;

alter table lms.lms_intentos add column if not exists extra jsonb;
alter table lms.lms_intentos add column if not exists origen_id text;
create unique index if not exists uq_lms_intentos_origen on lms.lms_intentos (origen_id);

-- ─── Comunicados ────────────────────────────────────────────────────────────
alter table campanas.plantillas            add column if not exists extra jsonb;
alter table campanas.campanas              add column if not exists extra jsonb;
alter table campanas.campana_destinatarios add column if not exists extra jsonb;
alter table campanas.campana_destinatarios add column if not exists origen_id text;
create unique index if not exists uq_campana_dest_origen on campanas.campana_destinatarios (origen_id);

-- ─── Usuarios ───────────────────────────────────────────────────────────────
alter table admin.usuarios add column if not exists extra jsonb;
alter table admin.usuarios drop constraint if exists usuarios_username_formato;
alter table admin.usuarios add  constraint usuarios_username_formato
  check (length(btrim(username)) between 1 and 64);

-- ─── Permisos de la llave del portal (service_role) ─────────────────────────
-- Explícitos para no depender de los permisos por defecto de cada schema.
grant usage on schema altas, lms, campanas, admin to service_role;
grant select, insert, update, delete on
  altas.altas_onboarding, altas.altas_sync_log,
  lms.lms_modulos, lms.lms_conductores, lms.lms_progreso, lms.lms_intentos,
  campanas.plantillas, campanas.campanas, campanas.campana_destinatarios,
  admin.usuarios, admin.usuario_secciones, admin.configuracion
  to service_role;
