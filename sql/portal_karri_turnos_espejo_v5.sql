-- ============================================================================
-- Portal Karri — v5: preparar Turnos para guardarse en Supabase (correr
-- DESPUÉS de v4). El portal copia cada cambio de Turnos a estas tablas.
-- ============================================================================
-- 1. Columna "extra" (jsonb) en las tablas que recibe el espejo: guarda los
--    campos del portal que no tienen columna propia, para no perder nada.
-- 2. altas.karriers: se acepta cualquier RUT no vacío. Antes exigía el
--    formato 12345678-9 y las asignaciones con RUT mal escrito (que existen)
--    quedaban fuera. rut_valido sigue marcando cuáles tienen DV correcto.
-- 3. Índices para buscar la auditoría copiada desde el portal.
-- Idempotente.
-- ============================================================================

alter table turnos.tiendas       add column if not exists extra jsonb;
alter table turnos.turnos        add column if not exists extra jsonb;
alter table turnos.asignaciones  add column if not exists extra jsonb;
alter table turnos.asistencias   add column if not exists extra jsonb;
alter table turnos.observaciones add column if not exists extra jsonb;
alter table altas.karriers       add column if not exists extra jsonb;

-- Quita el CHECK de formato del RUT (nombre automático, se busca en el catálogo).
do $$ declare c text; begin
  for c in select conname from pg_constraint
            where conrelid = 'altas.karriers'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) ilike '%rut%~%'
  loop
    execute format('alter table altas.karriers drop constraint %I', c);
  end loop;
end $$;
alter table altas.karriers drop constraint if exists karriers_rut_no_vacio;
alter table altas.karriers add  constraint karriers_rut_no_vacio
  check (length(btrim(rut)) between 1 and 20);

create index if not exists idx_auditoria_origen
  on admin.auditoria ((detalle->>'origen_id')) where modulo = 'turnos';
