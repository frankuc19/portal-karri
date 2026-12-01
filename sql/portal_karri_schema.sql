-- ============================================================================
-- Portal Karri — esquema de base de datos (Supabase / Postgres 15+)
-- ============================================================================
-- Reemplaza los archivos JSON de DATA_DIR (Render) por tablas relacionales.
-- Correr una vez en Supabase → SQL Editor. Es idempotente (if not exists).
--
-- Convive con las tablas que YA existen de Estado de Pago
-- (sql/estado_pago_cenco.sql y sql/estado_pago_falabella.sql):
-- corridas_pago, detalle_pago, detalle_pago_falabella. No se tocan.
--
-- Módulos:
--   1. Catálogos ........ clientes, tiendas, tienda_cupos
--   2. Personas ......... karriers, altas_onboarding, altas_sync_log
--   3. Turnos/Agenda .... turnos, turno_cupos, asignaciones, asistencias,
--                         observaciones, configuracion
--   4. Producción (EDP) . archivos_edp, produccion_pedidos, produccion_incidencias
--   5. Tarifario Cenco .. cenco_salas, cenco_grupos_sala, cenco_codigos_tienda,
--                         cenco_nombres_canonicos, cenco_zonas, cenco_tarifas,
--                         cenco_asegurados; tarifario_falabella
--   6. Comunicaciones ... plantillas, campanas, campana_destinatarios, contactos
--   7. Capacitación LMS . lms_modulos, lms_conductores, lms_progreso, lms_intentos
--   8. Acceso/Auditoría . usuarios, usuario_secciones, sesiones, auditoria
--   Vistas .............. v_reservas (Agenda), v_produccion_diaria,
--                         v_asistencia_auto, v_estado_karrier
-- ============================================================================

create extension if not exists pgcrypto;   -- gen_random_uuid()

-- ─── Tipos ──────────────────────────────────────────────────────────────────
do $$ begin
  create type rol_karrier       as enum ('Picker', 'Shopper', 'Driver');
exception when duplicate_object then null; end $$;
do $$ begin
  create type tipo_turno        as enum ('AM', 'PM', 'FULL', 'CAPACITACION');
exception when duplicate_object then null; end $$;
do $$ begin
  create type estado_asignacion as enum ('ACTIVE', 'CANCELLED');
exception when duplicate_object then null; end $$;

-- Mantiene actualizado_at al día en cada UPDATE.
create or replace function tg_actualizado_at() returns trigger language plpgsql as $$
begin new.actualizado_at := now(); return new; end $$;

-- Valida el dígito verificador de un RUT normalizado '12345678-9'.
create or replace function rut_dv_valido(rut text) returns boolean
language plpgsql immutable as $$
declare cuerpo text; dv text; s int := 0; m int := 2; i int; r int; esperado text;
begin
  if rut is null or rut !~ '^\d{7,8}-[\dK]$' then return false; end if;
  cuerpo := split_part(rut, '-', 1); dv := split_part(rut, '-', 2);
  for i in reverse length(cuerpo)..1 loop
    s := s + substr(cuerpo, i, 1)::int * m;
    m := case when m = 7 then 2 else m + 1 end;
  end loop;
  r := 11 - (s % 11);
  esperado := case r when 11 then '0' when 10 then 'K' else r::text end;
  return dv = esperado;
end $$;

-- ============================================================================
-- 1. CATÁLOGOS
-- ============================================================================
create table if not exists clientes (
  id         smallint generated always as identity primary key,
  codigo     text not null unique,          -- 'walmart', 'cenco', 'falabella', ...
  nombre     text not null,
  activo     boolean not null default true,
  creado_at  timestamptz not null default now()
);

insert into clientes (codigo, nombre) values
  ('walmart', 'Walmart'), ('cenco', 'Cencosud'), ('jumbo', 'Jumbo'),
  ('santa_isabel', 'Santa Isabel'), ('tottus', 'Tottus'), ('falabella', 'Falabella'),
  ('unimarc', 'Unimarc'), ('alvi', 'Alvi'), ('mercadolibre', 'Mercado Libre')
on conflict (codigo) do nothing;

-- Tiendas / salas donde se toman turnos (turnos_tiendas.json).
create table if not exists tiendas (
  id          uuid primary key default gen_random_uuid(),
  cliente_id  smallint references clientes(id),
  nombre      text not null,
  codigo      text,
  direccion   text,
  comuna      text,
  region      text,
  activa      boolean not null default true,
  creado_at   timestamptz not null default now(),
  actualizado_at timestamptz not null default now(),
  unique (cliente_id, codigo)
);

-- Cupos por defecto de la tienda (tienda.capacity: AM/PM/FULL × rol).
create table if not exists tienda_cupos (
  tienda_id   uuid not null references tiendas(id) on delete cascade,
  tipo_turno  tipo_turno not null,
  rol         rol_karrier not null,
  cupo        smallint not null default 0 check (cupo >= 0),
  primary key (tienda_id, tipo_turno, rol)
);

-- ============================================================================
-- 2. PERSONAS
-- ============================================================================
-- Un Karrier = una persona, identificada por RUT normalizado (turnos_karriers.json).
create table if not exists karriers (
  id          uuid primary key default gen_random_uuid(),
  rut         text not null unique check (rut ~ '^\d{7,8}-[\dK]$'),
  rut_valido  boolean generated always as (rut_dv_valido(rut)) stored,
  nombre      text not null,
  telefono    text,
  correo      text,
  estado      text not null default 'ACTIVE' check (estado in ('ACTIVE', 'INACTIVE')),
  creado_at   timestamptz not null default now(),
  actualizado_at timestamptz not null default now()
);
create index if not exists idx_karriers_nombre on karriers (lower(nombre));

-- Fichas de Altas Onboarding (hoja de Google sincronizada → onboarding_altas.json).
-- Una persona puede tener varias altas (otro cliente / sala / vehículo).
create table if not exists altas_onboarding (
  id           bigint generated always as identity primary key,
  karrier_id   uuid references karriers(id) on delete set null,
  rut          text not null,
  nombre       text,
  patente      text,
  correo       text,
  celular      text,
  cliente_id   smallint references clientes(id),
  cliente_texto text,                     -- valor tal cual viene en la hoja
  sala_bodega  text,
  tipo_auto    text,
  fecha_alta   date,
  estado       text,
  sincronizado_at timestamptz not null default now()
);
create index if not exists idx_altas_rut      on altas_onboarding (rut);
create index if not exists idx_altas_karrier  on altas_onboarding (karrier_id);
create index if not exists idx_altas_patente  on altas_onboarding (upper(patente));
create index if not exists idx_altas_correo   on altas_onboarding (lower(correo));

create table if not exists altas_sync_log (
  id           bigint generated always as identity primary key,
  ejecutado_at timestamptz not null default now(),
  filas        integer,
  nuevos       integer,
  actualizados integer,
  duplicados   jsonb,
  error        text
);

-- ============================================================================
-- 3. TURNOS / AGENDA
-- ============================================================================
-- Un turno publicado: tienda × fecha × tipo (turnos_slots.json).
-- Las horas se guardan, pero AM/PM/FULL las sigue fijando la app por tienda.
create table if not exists turnos (
  id          uuid primary key default gen_random_uuid(),
  tienda_id   uuid not null references tiendas(id),
  tipo_turno  tipo_turno not null,
  fecha       date not null,
  hora_inicio time not null,
  hora_fin    time not null,
  hora_fija   boolean not null default false,     -- solo Capacitación
  cupo_total  smallint check (cupo_total >= 0),   -- solo Capacitación (0 = sin límite)
  estado      text not null default 'OPEN' check (estado in ('OPEN', 'CLOSED')),
  creado_at   timestamptz not null default now()
);
-- Un AM/PM/FULL por tienda y día; Capacitación puede repetirse con otro horario.
create unique index if not exists uq_turnos_tienda_fecha_tipo
  on turnos (tienda_id, fecha, tipo_turno) where tipo_turno <> 'CAPACITACION';
create index if not exists idx_turnos_fecha on turnos (fecha, tienda_id);

-- Cupos por rol de un turno (slot.capacity { Picker, Shopper, Driver }).
create table if not exists turno_cupos (
  turno_id  uuid not null references turnos(id) on delete cascade,
  rol       rol_karrier not null,
  cupo      smallint not null default 0 check (cupo >= 0),
  primary key (turno_id, rol)
);

-- Turno tomado por un Karrier = una reserva de Agenda (turnos_asignaciones.json).
create table if not exists asignaciones (
  id                  uuid primary key default gen_random_uuid(),
  turno_id            uuid not null references turnos(id),
  karrier_id          uuid not null references karriers(id),
  rol                 rol_karrier,
  cliente_texto       text,               -- snapshot del Cliente al tomar el turno
  estado              estado_asignacion not null default 'ACTIVE',
  creado_at           timestamptz not null default now(),
  cancelado_at        timestamptz,
  motivo_cancelacion  text,
  cancelado_por       uuid,               -- usuarios.id (null = el propio Karrier)
  check ((estado = 'CANCELLED') = (cancelado_at is not null))
);
-- Un Karrier no puede tener dos asignaciones activas en el mismo turno.
create unique index if not exists uq_asignacion_activa
  on asignaciones (turno_id, karrier_id) where estado = 'ACTIVE';
create index if not exists idx_asig_karrier on asignaciones (karrier_id, creado_at desc);
create index if not exists idx_asig_turno   on asignaciones (turno_id) where estado = 'ACTIVE';

-- Marca manual de asistencia, 1:1 con la asignación (turnos_asistencia.json).
-- La asistencia automática NO se guarda: se calcula con v_asistencia_auto.
create table if not exists asistencias (
  asignacion_id   uuid primary key references asignaciones(id) on delete cascade,
  asistio         boolean,                -- null = sin marcar
  hora            time,
  actualizado_por uuid,                   -- usuarios.id
  actualizado_at  timestamptz not null default now()
);

-- Bitácora de observaciones por asignación (turnos_observaciones.json).
create table if not exists observaciones (
  id             uuid primary key default gen_random_uuid(),
  asignacion_id  uuid not null references asignaciones(id) on delete cascade,
  texto          text not null,
  autor_id       uuid,                    -- usuarios.id
  creado_at      timestamptz not null default now()
);
create index if not exists idx_obs_asignacion on observaciones (asignacion_id);

-- Ajustes generales clave → valor (turnos_settings.json, cleanup_meta.json, ...).
create table if not exists configuracion (
  clave          text primary key,        -- 'turnos', 'kpis', ...
  valor          jsonb not null,
  actualizado_at timestamptz not null default now()
);

-- ============================================================================
-- 4. PRODUCCIÓN (Consolidado EDP)
-- ============================================================================
-- Cada xlsx cargado desde el Shared Drive.
create table if not exists archivos_edp (
  id             uuid primary key default gen_random_uuid(),
  drive_file_id  text not null unique,
  nombre         text not null,
  fecha_desde    date,                    -- según el nombre del archivo
  fecha_hasta    date,
  datos_hasta    date,                    -- última fecha real con datos
  modificado_at  timestamptz,
  bytes          bigint,
  filas          integer,
  cargado_at     timestamptz not null default now()
);

-- Una fila por pedido del consolidado (hoja "Consolidado EDP").
-- Carga: por cada rango de fechas de un archivo nuevo, borrar ese rango y
-- reinsertar (los garantizados no tienen N° de pedido único).
create table if not exists produccion_pedidos (
  id                  bigint generated always as identity primary key,
  archivo_id          uuid references archivos_edp(id) on delete set null,
  cliente_id          smallint not null references clientes(id),
  fecha               date not null,
  n_pedido            text,
  rol                 rol_karrier,
  responsable_pago    text,
  operador_nombre     text not null,
  operador_clave      text not null,      -- nombre normalizado (cruce)
  karrier_id          uuid references karriers(id) on delete set null,  -- cruce resuelto
  patente             text,
  correo              text,
  tienda_id           uuid references tiendas(id),
  tienda_texto        text,
  pedidos             smallint not null default 1,
  formato             text,               -- 'semana', 'Garantizado', ...
  tipo_pedido         text,               -- 'Single' / 'Multi'
  base                integer,
  skus                integer,
  monto_sku           integer,
  km                  numeric(8,3),
  monto_km            integer,
  monto_total         integer,
  regla_calculo       text
);
create index if not exists idx_prod_fecha          on produccion_pedidos (fecha, cliente_id);
create index if not exists idx_prod_karrier_fecha  on produccion_pedidos (karrier_id, fecha);
create index if not exists idx_prod_operador       on produccion_pedidos (operador_clave);
create index if not exists idx_prod_tienda_fecha   on produccion_pedidos (tienda_id, fecha);

create table if not exists produccion_incidencias (
  id          bigint generated always as identity primary key,
  archivo_id  uuid references archivos_edp(id) on delete cascade,
  fecha       date,
  tienda_texto text,
  rol         rol_karrier,
  monto_total integer,
  detalle     text,
  fila        jsonb                       -- fila original completa
);

-- ============================================================================
-- 5. TARIFARIO CENCO / FALABELLA (Estado de Pago)
-- ============================================================================
create table if not exists cenco_salas (
  id      smallint generated always as identity primary key,
  nombre  text not null unique
);
create table if not exists cenco_grupos_sala (            -- tarifario_cenco_salas.json
  grupo    text primary key,
  sala_id  smallint not null references cenco_salas(id)
);
create table if not exists cenco_codigos_tienda (         -- tarifario_cenco_codigos_tienda.json
  codigo   text primary key,
  sala_id  smallint not null references cenco_salas(id)
);
create table if not exists cenco_nombres_canonicos (      -- tarifario_cenco_nombres.json
  alias_norm  text primary key,
  canonico    text not null
);
create table if not exists cenco_zonas (                  -- tarifario_cenco_zonas.json
  id           uuid primary key default gen_random_uuid(),
  sala_id      smallint references cenco_salas(id),
  grupo        text,
  nombre       text not null,
  nombre_norm  text not null,
  geojson      jsonb not null,            -- polígono; migrar a PostGIS si se consulta por SQL
  creado_at    timestamptz not null default now()
);
create index if not exists idx_zonas_sala on cenco_zonas (sala_id);
create table if not exists cenco_tarifas (                -- tarifario_cenco_tarifas.json
  id               text primary key,      -- id legible que ya usa la app
  sala_id          smallint not null references cenco_salas(id),
  destino          text not null,
  destino_norm     text not null,
  lun_sab          integer,
  dom_festivo      integer,
  vigencia_inicio  date,
  vigencia_fin     date,
  check (vigencia_fin is null or vigencia_inicio is null or vigencia_fin >= vigencia_inicio)
);
create index if not exists idx_tarifas_destino on cenco_tarifas (sala_id, destino_norm);
create table if not exists cenco_asegurados (             -- tarifario_cenco_asegurados.json
  id               bigint generated always as identity primary key,
  sala_id          smallint not null references cenco_salas(id),
  lun_sab          integer,
  dom_festivo      integer,
  vigencia_inicio  date,
  vigencia_fin     date
);
create table if not exists tarifario_falabella (          -- tarifario_falabella.json
  clave          text primary key,
  datos          jsonb not null,
  actualizado_at timestamptz not null default now()
);

-- ============================================================================
-- 6. COMUNICACIONES (correo / WhatsApp)
-- ============================================================================
create table if not exists plantillas (                   -- templates.json
  id          uuid primary key default gen_random_uuid(),
  nombre      text not null,
  canal       text not null check (canal in ('email', 'whatsapp')),
  asunto      text,
  cuerpo      text not null,
  creado_at   timestamptz not null default now(),
  actualizado_at timestamptz not null default now()
);

create table if not exists campanas (                     -- campaigns.json
  id           uuid primary key default gen_random_uuid(),
  nombre       text not null,
  canal        text not null check (canal in ('email', 'whatsapp')),
  estado       text not null default 'sending',
  plantilla_id uuid references plantillas(id) on delete set null,
  config       jsonb,                     -- asunto, remitente, webhook
  total        integer not null default 0,
  enviados     integer not null default 0,
  fallidos     integer not null default 0,
  creado_por   uuid,                      -- usuarios.id
  creado_at    timestamptz not null default now()
);

-- Un destinatario por fila (reemplaza contacts/openedEmails/clickedEmails).
create table if not exists campana_destinatarios (
  id          bigint generated always as identity primary key,
  campana_id  uuid not null references campanas(id) on delete cascade,
  karrier_id  uuid references karriers(id) on delete set null,
  nombre      text,
  correo      text,
  telefono    text,
  datos       jsonb,                      -- columnas extra del Excel para la plantilla
  estado      text not null default 'pendiente'
              check (estado in ('pendiente', 'enviado', 'fallido')),
  error       text,
  enviado_at  timestamptz,
  abierto_at  timestamptz,
  click_at    timestamptz,
  leido_at    timestamptz                 -- WhatsApp
);
create index if not exists idx_dest_campana on campana_destinatarios (campana_id);
create index if not exists idx_dest_correo  on campana_destinatarios (lower(correo));

-- Teléfonos de contacto por patente (contactos_manual.json + contactos_conductores.csv).
create table if not exists contactos (
  patente     text primary key,
  telefono    text,
  nombre      text,
  fuente      text not null default 'manual' check (fuente in ('manual', 'csv', 'altas')),
  actualizado_at timestamptz not null default now()
);

-- ============================================================================
-- 7. CAPACITACIÓN (LMS)
-- ============================================================================
create table if not exists lms_modulos (                  -- lms_contenido.json
  id          uuid primary key default gen_random_uuid(),
  cliente_id  smallint references clientes(id),
  orden       smallint not null default 0,
  titulo      text not null,
  video_url   text,
  preguntas   jsonb not null default '[]',
  activo      boolean not null default true,
  actualizado_at timestamptz not null default now()
);
create table if not exists lms_conductores (              -- lms_conductores.json (rut → cliente)
  rut         text primary key,
  karrier_id  uuid references karriers(id) on delete set null,
  cliente_id  smallint not null references clientes(id)
);
create table if not exists lms_progreso (                 -- lms_progreso.json
  rut          text not null,
  modulo_id    uuid not null references lms_modulos(id) on delete cascade,
  completado   boolean not null default false,
  puntaje      smallint,
  actualizado_at timestamptz not null default now(),
  primary key (rut, modulo_id)
);
create table if not exists lms_intentos (                 -- lms_logs.json
  id          bigint generated always as identity primary key,
  rut         text not null,
  modulo_id   uuid references lms_modulos(id) on delete set null,
  puntaje     smallint,
  aprobado    boolean,
  respuestas  jsonb,
  creado_at   timestamptz not null default now()
);
create index if not exists idx_lms_intentos_rut on lms_intentos (rut, creado_at desc);

-- ============================================================================
-- 8. ACCESO Y AUDITORÍA
-- ============================================================================
create table if not exists usuarios (                     -- users.json
  id             uuid primary key default gen_random_uuid(),
  username       text not null unique,
  nombre         text not null,
  password_hash  text not null,
  rol            text not null default 'usuario' check (rol in ('admin', 'usuario')),
  activo         boolean not null default true,
  creado_at      timestamptz not null default now()
);
create table if not exists usuario_secciones (            -- users.json → sections[]
  usuario_id  uuid not null references usuarios(id) on delete cascade,
  seccion     text not null check (seccion in
              ('onboarding', 'operaciones', 'kpis', 'capacitacion', 'turnos', 'agenda', 'perfiles')),
  primary key (usuario_id, seccion)
);
create table if not exists sesiones (                     -- sessions.json
  token_hash  text primary key,           -- sha256 del token, nunca el token
  usuario_id  uuid references usuarios(id) on delete cascade,
  creado_at   timestamptz not null default now(),
  expira_at   timestamptz not null
);
create index if not exists idx_sesiones_expira on sesiones (expira_at);

-- Auditoría general (hoy turnos_auditoria.json: cancelar / reasignar).
create table if not exists auditoria (
  id          bigint generated always as identity primary key,
  ts          timestamptz not null default now(),
  modulo      text not null,              -- 'turnos', 'perfiles', 'tarifario', ...
  accion      text not null,              -- 'cancelar', 'reasignar', ...
  usuario_id  uuid references usuarios(id) on delete set null,
  actor       text,                       -- texto legible
  entidad     text,                       -- 'asignacion', ...
  entidad_id  text,
  detalle     jsonb
);
create index if not exists idx_auditoria_entidad on auditoria (entidad, entidad_id);
create index if not exists idx_auditoria_ts      on auditoria (ts desc);

-- FKs de usuario declaradas al final (usuarios se crea después de Turnos).
do $$ begin
  alter table asignaciones add constraint fk_asig_cancelado_por
    foreign key (cancelado_por) references usuarios(id) on delete set null;
exception when duplicate_object then null; end $$;
do $$ begin
  alter table asistencias add constraint fk_asis_usuario
    foreign key (actualizado_por) references usuarios(id) on delete set null;
exception when duplicate_object then null; end $$;
do $$ begin
  alter table observaciones add constraint fk_obs_autor
    foreign key (autor_id) references usuarios(id) on delete set null;
exception when duplicate_object then null; end $$;
do $$ begin
  alter table campanas add constraint fk_campana_usuario
    foreign key (creado_por) references usuarios(id) on delete set null;
exception when duplicate_object then null; end $$;

-- Triggers de actualizado_at.
do $$ declare t text; begin
  foreach t in array array['tiendas','karriers','plantillas','configuracion','lms_modulos','tarifario_falabella','contactos'] loop
    execute format('drop trigger if exists trg_%1$s_actualizado on %1$I', t);
    execute format('create trigger trg_%1$s_actualizado before update on %1$I
                    for each row execute function tg_actualizado_at()', t);
  end loop;
end $$;

-- ============================================================================
-- VISTAS
-- ============================================================================
-- Agenda: cada asignación es una reserva, con los datos de la persona.
create or replace view v_reservas as
select a.id                as reserva_id,
       a.estado,
       a.rol,
       a.creado_at,
       a.cancelado_at,
       t.id                as turno_id,
       t.fecha,
       t.tipo_turno,
       t.hora_inicio,
       t.hora_fin,
       ti.id               as tienda_id,
       ti.nombre           as tienda,
       k.id                as karrier_id,
       k.rut,
       k.nombre,
       k.telefono,
       k.correo,
       s.asistio,
       s.hora              as hora_llegada
from asignaciones a
join turnos   t  on t.id  = a.turno_id
join tiendas  ti on ti.id = t.tienda_id
join karriers k  on k.id  = a.karrier_id
left join asistencias s on s.asignacion_id = a.id;

-- Producción diaria por Karrier × tienda × rol (base de KPIs y asistencia).
create or replace view v_produccion_diaria as
select karrier_id, cliente_id, tienda_id, tienda_texto, rol, fecha,
       sum(pedidos)::int      as pedidos,
       sum(monto_total)::bigint as monto
from produccion_pedidos
where karrier_id is not null
group by karrier_id, cliente_id, tienda_id, tienda_texto, rol, fecha;

-- Asistencia: marca manual si existe; si no, automática por producción del día.
create or replace view v_asistencia_auto as
select r.reserva_id, r.fecha, r.tipo_turno, r.tienda_id, r.tienda, r.karrier_id, r.rut, r.nombre, r.rol,
       r.asistio                                       as asistio_manual,
       (p.pedidos is not null)                         as con_produccion,
       coalesce(p.pedidos, 0)                          as pedidos,
       coalesce(r.asistio, p.pedidos is not null)      as asistio_efectivo,
       case when r.asistio is not null then 'manual' else 'produccion' end as fuente
from v_reservas r
left join lateral (
  select sum(pd.pedidos) as pedidos
  from v_produccion_diaria pd
  where pd.karrier_id = r.karrier_id and pd.fecha = r.fecha
) p on true
where r.estado = 'ACTIVE';

-- Regla de 7 días: último día asistido vs. la última fecha con producción cargada.
create or replace view v_estado_karrier as
with ref as (select coalesce(max(datos_hasta), current_date) as hasta from archivos_edp),
ult as (
  select karrier_id, max(fecha) filter (where asistio_efectivo) as ultima_asistencia,
         count(*) as turnos_tomados
  from v_asistencia_auto
  where fecha >= (select hasta from ref) - 30
  group by karrier_id
)
select k.id as karrier_id, k.rut, k.nombre, u.turnos_tomados, u.ultima_asistencia,
       (select hasta from ref) - u.ultima_asistencia as dias_sin_asistir,
       case when u.ultima_asistencia is null then 'SIN_ASISTENCIAS'
            when (select hasta from ref) - u.ultima_asistencia > 7 then 'NO_ASISTE'
            else 'ASISTE' end as estado
from karriers k
join ult u on u.karrier_id = k.id;

-- ============================================================================
-- SEGURIDAD
-- ============================================================================
-- El backend usa la Service Role Key (bypassa RLS). RLS activado sin políticas
-- = nadie puede leer/escribir con la clave anon pública.
do $$ declare t text; begin
  foreach t in array array[
    'clientes','tiendas','tienda_cupos','karriers','altas_onboarding','altas_sync_log',
    'turnos','turno_cupos','asignaciones','asistencias','observaciones','configuracion',
    'archivos_edp','produccion_pedidos','produccion_incidencias',
    'cenco_salas','cenco_grupos_sala','cenco_codigos_tienda','cenco_nombres_canonicos',
    'cenco_zonas','cenco_tarifas','cenco_asegurados','tarifario_falabella',
    'plantillas','campanas','campana_destinatarios','contactos',
    'lms_modulos','lms_conductores','lms_progreso','lms_intentos',
    'usuarios','usuario_secciones','sesiones','auditoria'] loop
    execute format('alter table %I enable row level security', t);
    execute format('grant all on %I to service_role', t);
  end loop;
end $$;
-- Las vistas se ejecutan con permisos del invocador (Postgres 15+).
alter view v_reservas          set (security_invoker = on);
alter view v_produccion_diaria set (security_invoker = on);
alter view v_asistencia_auto   set (security_invoker = on);
alter view v_estado_karrier    set (security_invoker = on);
grant select on v_reservas, v_produccion_diaria, v_asistencia_auto, v_estado_karrier to service_role;
grant usage, select on all sequences in schema public to service_role;
