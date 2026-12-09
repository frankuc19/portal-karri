// Espejo de Turnos en Supabase (fase 1 de la migración).
//
// El portal sigue leyendo y escribiendo sus archivos JSON como siempre; este
// módulo copia cada cambio a las tablas de Supabase (schemas turnos / altas /
// admin). El motor común (src/espejo/motor.js) compara, sube, borra y
// reintenta; acá solo se define cómo se arman las filas desde los JSON.
// Los campos del portal sin columna propia van a la columna "extra".
const { crearEspejo } = require('../espejo/motor');
const { EPOCH, uuidDe, hora, fecha, ts, extraDe } = require('../espejo/util');

const uuidKarrier = rut => uuidDe('karrier:' + rut);
const ROLES = ['Picker', 'Shopper', 'Driver'];
const rol = v => (ROLES.includes(v) ? v : null);
const TIPOS = ['AM', 'PM', 'FULL', 'CAPACITACION'];
// Cupos por rol con la misma regla del portal: un número antiguo se reparte
// parejo entre los 3 roles (ver normalizarCapacidadRol en turnosStore).
function cuposPorRol(valor) {
  if (typeof valor === 'number') {
    const base = Math.floor(valor / 3), resto = valor - base * 3;
    return Object.fromEntries(ROLES.map((r, i) => [r, base + (i < resto ? 1 : 0)]));
  }
  return Object.fromEntries(ROLES.map(r => [r, Math.max(0, Number(valor?.[r]) || 0)]));
}

// ─── Estado deseado (desde los JSON del portal) ──────────────────────────────
// Devuelve { tabla: Map(pk → fila) } en orden de dependencias.
function construir(store) {
  const t = {
    karriers: new Map(), tiendas: new Map(), tienda_cupos: new Map(),
    turnos: new Map(), turno_cupos: new Map(), asignaciones: new Map(),
    asistencias: new Map(), observaciones: new Map(), configuracion: new Map(),
  };

  // Karriers: los registrados + cualquier RUT que aparezca en asignaciones
  // (las asignaciones conservan el RUT aunque el Karrier se haya borrado).
  for (const k of store.getKarriers()) {
    const rut = store.normalizarRut(k.rut);
    if (!rut) continue;
    t.karriers.set(uuidKarrier(rut), {
      id: uuidKarrier(rut), rut, nombre: String(k.name || rut).slice(0, 300),
      telefono: k.phone || null, correo: k.email || null,
      estado: k.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
      creado_at: ts(k.createdAt) || EPOCH,
      extra: extraDe(k, ['rut', 'name', 'phone', 'email', 'status', 'createdAt'],
        k.status && !['ACTIVE', 'INACTIVE'].includes(k.status) ? { statusOriginal: k.status } : {}),
    });
  }
  const asignaciones = store.getAsignaciones();
  for (const a of asignaciones) {
    const rut = store.normalizarRut(a.karrierRut);
    if (!rut || t.karriers.has(uuidKarrier(rut))) continue;
    t.karriers.set(uuidKarrier(rut), {
      id: uuidKarrier(rut), rut, nombre: String(a.karrierName || rut).slice(0, 300),
      telefono: null, correo: null, estado: 'INACTIVE',
      creado_at: ts(a.createdAt) || EPOCH,
      extra: { soloEnAsignaciones: true },
    });
  }

  for (const s of store.getTiendas()) {
    const id = uuidDe(s.id);
    t.tiendas.set(id, {
      id, nombre: s.name || '(sin nombre)', codigo: s.code || null, direccion: s.address || null,
      comuna: s.commune || null, region: s.region || null, activa: s.active !== false,
      creado_at: ts(s.createdAt) || EPOCH,
      extra: extraDe(s, ['id', 'name', 'code', 'address', 'commune', 'region', 'active', 'capacity', 'createdAt'],
        id !== s.id ? { idOriginal: s.id } : {}),
    });
    for (const tipo of ['AM', 'PM', 'FULL']) for (const r of ROLES) {
      t.tienda_cupos.set(`${id}|${tipo}|${r}`, { tienda_id: id, tipo_turno: tipo, rol: r, cupo: cuposPorRol(s.capacity?.[tipo])[r] });
    }
  }

  // Turnos: getSlots() deriva el horario por cadena; se guarda tal como lo ve el portal.
  for (const s of store.getSlots()) {
    const id = uuidDe(s.id), tiendaId = uuidDe(s.storeId);
    if (!TIPOS.includes(s.shiftType) || !fecha(s.date) || !t.tiendas.has(tiendaId)) continue;
    const esCap = s.shiftType === 'CAPACITACION';
    t.turnos.set(id, {
      id, tienda_id: tiendaId, tipo_turno: s.shiftType, fecha: s.date,
      hora_inicio: hora(s.startTime) || '00:00', hora_fin: hora(s.endTime) || '00:00',
      hora_fija: !!s.horaFija, cupo_total: esCap ? Math.max(0, Math.floor(Number(s.capacity) || 0)) : null,
      estado: s.status === 'CLOSED' ? 'CLOSED' : 'OPEN',
      creado_at: ts(s.createdAt) || EPOCH,
      extra: extraDe(s, ['id', 'storeId', 'shiftType', 'date', 'startTime', 'endTime', 'horaFija', 'capacity', 'status', 'createdAt'],
        id !== s.id ? { idOriginal: s.id } : {}),
    });
    if (!esCap) {
      const cap = cuposPorRol(s.capacity);
      for (const r of ROLES) t.turno_cupos.set(`${id}|${r}`, { turno_id: id, rol: r, cupo: cap[r] });
    }
  }

  for (const a of asignaciones) {
    const id = uuidDe(a.id), turnoId = uuidDe(a.slotId), rut = store.normalizarRut(a.karrierRut);
    if (!t.turnos.has(turnoId) || !rut) continue;
    const cancelada = a.status === 'CANCELLED';
    t.asignaciones.set(id, {
      id, turno_id: turnoId, karrier_id: uuidKarrier(rut), rol: rol(a.role),
      cliente_texto: a.cliente || null, estado: cancelada ? 'CANCELLED' : 'ACTIVE',
      creado_at: ts(a.createdAt) || EPOCH,
      cancelado_at: cancelada ? (ts(a.cancelledAt) || ts(a.createdAt) || EPOCH) : null,
      motivo_cancelacion: cancelada ? (a.cancellationReason || null) : null,
      extra: extraDe(a, ['id', 'slotId', 'karrierRut', 'role', 'cliente', 'status', 'createdAt', 'cancelledAt', 'cancellationReason'],
        { karrierRut: a.karrierRut, ...(id !== a.id ? { idOriginal: a.id } : {}), ...(a.role && !rol(a.role) ? { rolOriginal: a.role } : {}) }),
    });
  }

  // Reservas duplicadas: el portal tiene casos de la misma persona activa dos
  // veces en el mismo turno, y Supabase no lo permite (uq_asignacion_activa).
  // Queda activa la más antigua; las demás se suben anuladas, marcadas en
  // "extra" con su estado original, para no perderlas.
  const activas = new Map();
  for (const f of t.asignaciones.values()) {
    if (f.estado !== 'ACTIVE') continue;
    const k = f.turno_id + '|' + f.karrier_id;
    (activas.get(k) || activas.set(k, []).get(k)).push(f);
  }
  for (const grupo of activas.values()) {
    if (grupo.length < 2) continue;
    grupo.sort((x, y) => x.creado_at.localeCompare(y.creado_at) || x.id.localeCompare(y.id));
    for (const f of grupo.slice(1)) {
      Object.assign(f, {
        estado: 'CANCELLED', cancelado_at: f.creado_at, motivo_cancelacion: 'Reserva duplicada en el portal',
        extra: { ...(f.extra || {}), duplicadaDe: grupo[0].id, estadoOriginal: 'ACTIVE' },
      });
    }
  }

  for (const x of store.getAsistencias()) {
    const id = uuidDe(x.assignmentId);
    if (!t.asignaciones.has(id)) continue;
    t.asistencias.set(id, {
      asignacion_id: id, asistio: typeof x.asistio === 'boolean' ? x.asistio : null, hora: hora(x.hora),
      actualizado_at: ts(x.updatedAt) || EPOCH,
      extra: extraDe(x, ['assignmentId', 'asistio', 'hora', 'updatedAt'], x.hora && !hora(x.hora) ? { horaOriginal: x.hora } : {}),
    });
  }

  for (const o of store.getObservaciones()) {
    const id = uuidDe(o.id), asig = uuidDe(o.assignmentId);
    if (!t.asignaciones.has(asig) || !String(o.texto || '').trim()) continue;
    t.observaciones.set(id, {
      id, asignacion_id: asig, texto: String(o.texto),
      creado_at: ts(o.createdAt) || EPOCH,
      extra: extraDe(o, ['id', 'assignmentId', 'texto', 'createdAt']),
    });
  }

  t.configuracion.set('turnos', { clave: 'turnos', valor: store.getSettings() });
  return t;
}


// Tablas: dónde viven en Supabase, su llave y si se borran.
// Karriers no se borran (otras partes los usan); los cupos y la configuración
// solo se actualizan.
const TABLAS = {
  karriers:      { schema: 'altas',  tabla: 'karriers',      pk: ['id'] },
  tiendas:       { schema: 'turnos', tabla: 'tiendas',       pk: ['id'], borrar: true },
  tienda_cupos:  { schema: 'turnos', tabla: 'tienda_cupos',  pk: ['tienda_id', 'tipo_turno', 'rol'] },
  turnos:        { schema: 'turnos', tabla: 'turnos',        pk: ['id'], borrar: true },
  turno_cupos:   { schema: 'turnos', tabla: 'turno_cupos',   pk: ['turno_id', 'rol'] },
  asignaciones:  { schema: 'turnos', tabla: 'asignaciones',  pk: ['id'], borrar: true },
  asistencias:   { schema: 'turnos', tabla: 'asistencias',   pk: ['asignacion_id'], borrar: true, padre: { tabla: 'asignaciones', columna: 'asignacion_id' } },
  observaciones: { schema: 'turnos', tabla: 'observaciones', pk: ['id'], borrar: true, padre: { tabla: 'asignaciones', columna: 'asignacion_id' } },
  configuracion: { schema: 'admin',  tabla: 'configuracion', pk: ['clave'], filtroConteo: q => q.eq('clave', 'turnos') },
};

// ─── Auditoría (cancelaciones / reasignaciones) → admin.auditoria ───────────
// Es un registro que solo crece: se copia lo nuevo, nunca se actualiza.
let _store = null;
let _auditoriaEnviada = null;   // Set de ids de auditoría ya copiados

async function leerAuditoriaEnviada({ sb }) {
  _auditoriaEnviada = new Set();
  for (let desde = 0; ; desde += 1000) {
    const { data, error } = await sb().schema('admin').from('auditoria')
      .select('origen:detalle->>origen_id').eq('modulo', 'turnos').not('detalle->>origen_id', 'is', null)
      .range(desde, desde + 999);
    if (error) throw new Error('admin.auditoria: ' + error.message);
    for (const r of data) if (r.origen) _auditoriaEnviada.add(r.origen);
    if (data.length < 1000) break;
  }
}

async function copiarAuditoria({ sb, anotarRechazo }) {
  const nuevas = _store.getAuditoria().filter(a => a.id && !_auditoriaEnviada.has(a.id));
  if (!nuevas.length) return 0;
  const filas = nuevas.slice().reverse().map(a => ({
    ts: ts(a.ts) || new Date().toISOString(), modulo: 'turnos', accion: String(a.accion || 'desconocida'),
    actor: a.actor || null, entidad: 'turnos.asignaciones', entidad_id: a.assignmentId ? uuidDe(a.assignmentId) : null,
    detalle: { origen_id: a.id, karrierRut: a.karrierRut || null, karrierName: a.karrierName || null, texto: a.detalle || null },
  }));
  let copiadas = 0;
  for (let i = 0; i < filas.length; i += 500) {
    const lote = filas.slice(i, i + 500);
    const { error } = await sb().schema('admin').from('auditoria').insert(lote);
    if (error) { anotarRechazo('auditoria', 'lote', error.message); break; }
    lote.forEach(f => _auditoriaEnviada.add(f.detalle.origen_id));
    copiadas += lote.length;
  }
  return copiadas;
}

const espejo = crearEspejo({
  nombre: 'Turnos',
  variableOff: 'ESPEJO_TURNOS',
  tablas: TABLAS,
  construir: () => construir(_store),
  alIniciar: leerAuditoriaEnviada,
  pasoExtra: copiarAuditoria,
  // Anulaciones primero: así una reserva activa nueva no choca con la
  // anterior del mismo Karrier en el mismo turno (uq_asignacion_activa).
  ordenarCambios: (n, cambios) => (n !== 'asignaciones' ? cambios
    : cambios.sort((x, y) => (x.fila.estado === 'CANCELLED' ? 0 : 1) - (y.fila.estado === 'CANCELLED' ? 0 : 1))),
  compararExtra: async ({ sb }) => {
    const { count } = await sb().schema('admin').from('auditoria').select('*', { count: 'exact', head: true })
      .eq('modulo', 'turnos').not('detalle->>origen_id', 'is', null);
    return [{ tabla: 'admin.auditoria (turnos)', portal: _store.getAuditoria().length, supabase: count ?? null, historial: true }];
  },
});

function iniciar(store) { _store = store; espejo.iniciar({ retrasoMs: 5000 }); }

module.exports = {
  iniciar, cambio: espejo.cambio, sincronizar: espejo.sincronizar, comparar: espejo.comparar,
  estado: espejo.estado, espejo, _construir: construir, _uuidDe: uuidDe,
};
