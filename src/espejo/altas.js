// Espejo de Onboarding › Altas en Supabase (schema altas).
//   onboarding_altas.json          → altas.altas_onboarding
//   onboarding_altas_sync_log.json → altas.altas_sync_log (historial: el portal
//                                    guarda las últimas 50, Supabase las conserva todas)
const { crearEspejo } = require('./motor');
const { EPOCH, ts, fechaDMA, extraDe, entero, clienteDe, sha1 } = require('./util');

const store = () => require('../onboarding/altasStore');   // diferido: altasStore avisa a este módulo

const COLS_ALTA = ['id', 'nombre', 'rut', 'patente', 'correo', 'celular', 'cliente', 'salaBodega', 'tipoAuto', 'fechaAlta', 'estado', 'updatedAt'];
const COLS_LOG = ['id', 'ejecutadoAt', 'totalFilasLeidas', 'creados', 'actualizados', 'duplicadosEnHoja', 'error'];
const txt = v => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());

function construir() {
  const t = { altas: new Map(), sync_log: new Map() };
  for (const a of store().getAltas()) {
    if (!a || !a.id) continue;
    const fechaAlta = fechaDMA(a.fechaAlta);
    t.altas.set(String(a.id), {
      origen_id: String(a.id), karrier_id: null,
      rut: String(a.rut ?? a.rutKey ?? '').trim(), nombre: txt(a.nombre), patente: txt(a.patente),
      correo: txt(a.correo), celular: txt(a.celular),
      cliente_id: clienteDe(a.cliente), cliente_texto: txt(a.cliente),
      sala_bodega: txt(a.salaBodega), tipo_auto: txt(a.tipoAuto),
      fecha_alta: fechaAlta, estado: txt(a.estado),
      sincronizado_at: ts(a.updatedAt) || ts(a.createdAt) || EPOCH,
      extra: extraDe(a, COLS_ALTA, txt(a.fechaAlta) && !fechaAlta ? { fechaAltaOriginal: a.fechaAlta } : {}),
    });
  }
  for (const e of store().getSyncLog()) {
    if (!e) continue;
    const id = String(e.id || sha1(JSON.stringify([e.ejecutadoAt, e.totalFilasLeidas, e.creados])));
    t.sync_log.set(id, {
      origen_id: id, ejecutado_at: ts(e.ejecutadoAt) || EPOCH,
      filas: entero(e.totalFilasLeidas, 0, 2147483647), nuevos: entero(e.creados, 0, 2147483647),
      actualizados: entero(e.actualizados, 0, 2147483647),
      duplicados: e.duplicadosEnHoja ?? null, error: txt(e.error),
      extra: extraDe(e, COLS_LOG),
    });
  }
  return t;
}

const espejo = crearEspejo({
  nombre: 'Altas',
  variableOff: 'ESPEJO_ALTAS',
  tablas: {
    altas:    { schema: 'altas', tabla: 'altas_onboarding', pk: ['origen_id'], borrar: true },
    sync_log: { schema: 'altas', tabla: 'altas_sync_log',   pk: ['origen_id'], historial: true },
  },
  construir,
});

module.exports = espejo;
