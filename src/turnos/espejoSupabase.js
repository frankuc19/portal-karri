// Espejo de Turnos en Supabase (fase 1 de la migración).
//
// El portal sigue leyendo y escribiendo sus archivos JSON como siempre; este
// módulo copia cada cambio a las tablas de Supabase (schemas turnos / altas /
// admin). Si Supabase falla, el portal no se entera: se registra el error y se
// reintenta en el próximo cambio o en la próxima pasada periódica.
//
// Cómo funciona:
//   - turnosStore avisa con cambio() cada vez que escribe un archivo.
//   - Se arma el estado deseado completo (filas por tabla) desde los JSON y se
//     compara con lo último enviado; solo se suben las filas nuevas o
//     cambiadas y se borran las que ya no existen.
//   - Al arrancar se leen los ids que ya hay en Supabase, para borrar lo que
//     sobre y subir todo lo que falte (deja ambos lados iguales).
//   - Los campos del portal sin columna propia van a la columna "extra".
const crypto = require('crypto');
const { getSupabase } = require('../tarifario/supabaseClient');

const LOTE = 500;
const ESPERA_MS = 3000;                 // junta varios cambios seguidos en una sola pasada
const REPASO_MS = 15 * 60 * 1000;       // pasada de control periódica
const MAX_FALLOS_SEGUIDOS = 10;         // fila por fila: tras 10 fallos seguidos se deja la tabla

// ─── Utilidades ───────────────────────────────────────────────────────────────
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// UUID estable a partir de cualquier texto (para ids que no son UUID y para
// los Karriers, que en el portal se identifican por RUT).
function uuidDe(texto) {
  const s = String(texto ?? '');
  if (UUID_RE.test(s)) return s.toLowerCase();
  const h = crypto.createHash('sha1').update('portal-karri:' + s).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const uuidKarrier = rut => uuidDe('karrier:' + rut);
const hora = v => (/^\d{1,2}:\d{2}(:\d{2})?$/.test(String(v || '').trim()) ? String(v).trim() : null);
const fecha = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null);
const ts = v => { const d = v ? new Date(v) : null; return d && !isNaN(d) ? d.toISOString() : null; };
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

// Campos del objeto que no se mapearon a columnas → jsonb "extra" (o null).
function extraDe(obj, usados, agregar = {}) {
  const out = { ...agregar };
  for (const [k, v] of Object.entries(obj || {})) if (!usados.includes(k) && v !== undefined) out[k] = v;
  return Object.keys(out).length ? out : null;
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
      creado_at: ts(k.createdAt) || new Date(0).toISOString(),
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
      creado_at: ts(a.createdAt) || new Date(0).toISOString(),
      extra: { soloEnAsignaciones: true },
    });
  }

  for (const s of store.getTiendas()) {
    const id = uuidDe(s.id);
    t.tiendas.set(id, {
      id, nombre: s.name || '(sin nombre)', codigo: s.code || null, direccion: s.address || null,
      comuna: s.commune || null, region: s.region || null, activa: s.active !== false,
      creado_at: ts(s.createdAt) || new Date(0).toISOString(),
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
      creado_at: ts(s.createdAt) || new Date(0).toISOString(),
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
      creado_at: ts(a.createdAt) || new Date(0).toISOString(),
      cancelado_at: cancelada ? (ts(a.cancelledAt) || ts(a.createdAt) || new Date(0).toISOString()) : null,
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
      actualizado_at: ts(x.updatedAt) || new Date(0).toISOString(),
      extra: extraDe(x, ['assignmentId', 'asistio', 'hora', 'updatedAt'], x.hora && !hora(x.hora) ? { horaOriginal: x.hora } : {}),
    });
  }

  for (const o of store.getObservaciones()) {
    const id = uuidDe(o.id), asig = uuidDe(o.assignmentId);
    if (!t.asignaciones.has(asig) || !String(o.texto || '').trim()) continue;
    t.observaciones.set(id, {
      id, asignacion_id: asig, texto: String(o.texto),
      creado_at: ts(o.createdAt) || new Date(0).toISOString(),
      extra: extraDe(o, ['id', 'assignmentId', 'texto', 'createdAt']),
    });
  }

  t.configuracion.set('turnos', { clave: 'turnos', valor: store.getSettings() });
  return t;
}

// Tablas: dónde viven en Supabase y su llave.
const TABLAS = {
  karriers:      { schema: 'altas',  tabla: 'karriers',      pk: ['id'] },
  tiendas:       { schema: 'turnos', tabla: 'tiendas',       pk: ['id'] },
  tienda_cupos:  { schema: 'turnos', tabla: 'tienda_cupos',  pk: ['tienda_id', 'tipo_turno', 'rol'], sinBorrar: true },
  turnos:        { schema: 'turnos', tabla: 'turnos',        pk: ['id'] },
  turno_cupos:   { schema: 'turnos', tabla: 'turno_cupos',   pk: ['turno_id', 'rol'], sinBorrar: true },
  asignaciones:  { schema: 'turnos', tabla: 'asignaciones',  pk: ['id'] },
  asistencias:   { schema: 'turnos', tabla: 'asistencias',   pk: ['asignacion_id'] },
  observaciones: { schema: 'turnos', tabla: 'observaciones', pk: ['id'] },
  configuracion: { schema: 'admin',  tabla: 'configuracion', pk: ['clave'], sinBorrar: true },
};
const ORDEN_SUBIDA = Object.keys(TABLAS);
// Borrar de hijos a padres. Karriers no se borran (otras partes los usan).
const ORDEN_BORRADO = ['observaciones', 'asistencias', 'asignaciones', 'turnos', 'tiendas'];

// ─── Estado del espejo ────────────────────────────────────────────────────────
let _store = null;
let _enviado = null;            // { tabla: Map(pk → json de la fila) } = lo que hay en Supabase
let _auditoriaEnviada = null;   // Set de ids de auditoría ya copiados
let _timer = null, _corriendo = false, _pendiente = false;
const estado = {
  activo: false, inicializado: false, ultimaSync: null, ultimaDuracionMs: null,
  ultimoError: null, enviadasUltimaVez: 0, borradasUltimaVez: 0, rechazadas: [],
};

const sb = () => getSupabase();
const de = (cfg) => sb().schema(cfg.schema).from(cfg.tabla);

async function leerIds(cfg, columna) {
  const ids = new Set();
  for (let desde = 0; ; desde += 1000) {
    const { data, error } = await de(cfg).select(columna).range(desde, desde + 999);
    if (error) throw new Error(`${cfg.schema}.${cfg.tabla}: ${error.message}`);
    for (const r of data) ids.add(r[columna]);
    if (data.length < 1000) break;
  }
  return ids;
}

async function inicializarEnviado() {
  _enviado = {};
  for (const nombre of ORDEN_SUBIDA) {
    _enviado[nombre] = new Map();
    const cfg = TABLAS[nombre];
    if (cfg.pk.length !== 1 || cfg.sinBorrar) continue;
    // Lo que ya existe en Supabase queda como "enviado con contenido desconocido":
    // se vuelve a subir y, si ya no existe en el portal, se borra.
    for (const id of await leerIds(cfg, cfg.pk[0])) _enviado[nombre].set(String(id), null);
  }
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

function anotarRechazo(tabla, pk, mensaje) {
  estado.rechazadas = [{ tabla, pk, mensaje, at: new Date().toISOString() },
    ...estado.rechazadas.filter(r => !(r.tabla === tabla && r.pk === pk))].slice(0, 50);
}

// Sube filas en lotes; si un lote falla, reintenta fila por fila para que una
// fila con problemas no frene al resto. Si fallan muchas filas seguidas, el
// problema es de la tabla (columna faltante, tabla madre sin subir...) y no de
// las filas: se deja la tabla para la próxima pasada en vez de reintentar
// miles de filas una a una (eso tomaba horas). Devuelve las pk subidas.
async function subir(nombre, filas) {
  const cfg = TABLAS[nombre];
  const ok = [];
  let seguidos = 0;
  for (let i = 0; i < filas.length; i += LOTE) {
    const lote = filas.slice(i, i + LOTE);
    const { error } = await de(cfg).upsert(lote.map(f => f.fila), { onConflict: cfg.pk.join(',') });
    if (!error) { ok.push(...lote.map(f => f.pk)); seguidos = 0; continue; }
    for (const f of lote) {
      const r = await de(cfg).upsert([f.fila], { onConflict: cfg.pk.join(',') });
      if (!r.error) { ok.push(f.pk); seguidos = 0; continue; }
      anotarRechazo(nombre, f.pk, r.error.message);
      if (++seguidos >= MAX_FALLOS_SEGUIDOS) {
        const pendientes = filas.length - ok.length;
        anotarRechazo(nombre, '(tabla completa)', `${pendientes} filas sin subir: ${MAX_FALLOS_SEGUIDOS} fallos seguidos, se reintenta en la próxima pasada. Último error: ${r.error.message}`);
        return ok;
      }
    }
  }
  return ok;
}

async function borrar(nombre, pks) {
  const cfg = TABLAS[nombre];
  const ok = [];
  for (let i = 0; i < pks.length; i += 200) {
    const lote = pks.slice(i, i + 200);
    const { error } = await de(cfg).delete().in(cfg.pk[0], lote);
    if (error) lote.forEach(pk => anotarRechazo(nombre, pk, 'al borrar: ' + error.message));
    else ok.push(...lote);
  }
  return ok;
}

async function copiarAuditoria() {
  const nuevas = _store.getAuditoria().filter(a => a.id && !_auditoriaEnviada.has(a.id));
  if (!nuevas.length) return 0;
  const filas = nuevas.slice().reverse().map(a => ({
    ts: ts(a.ts) || new Date().toISOString(), modulo: 'turnos', accion: String(a.accion || 'desconocida'),
    actor: a.actor || null, entidad: 'turnos.asignaciones', entidad_id: a.assignmentId ? uuidDe(a.assignmentId) : null,
    detalle: { origen_id: a.id, karrierRut: a.karrierRut || null, karrierName: a.karrierName || null, texto: a.detalle || null },
  }));
  for (let i = 0; i < filas.length; i += LOTE) {
    const lote = filas.slice(i, i + LOTE);
    const { error } = await sb().schema('admin').from('auditoria').insert(lote);
    if (error) { anotarRechazo('auditoria', 'lote', error.message); break; }
    lote.forEach(f => _auditoriaEnviada.add(f.detalle.origen_id));
  }
  return filas.length;
}

async function sincronizar() {
  if (!estado.activo) return;
  if (_corriendo) { _pendiente = true; return; }
  _corriendo = true;
  const t0 = Date.now();
  try {
    if (!_enviado) { await inicializarEnviado(); estado.inicializado = true; }
    const deseado = construir(_store);
    let enviadas = 0, borradas = 0;

    for (const nombre of ORDEN_BORRADO) {
      const sobran = [..._enviado[nombre].keys()].filter(pk => !deseado[nombre].has(pk));
      if (!sobran.length) continue;
      const ok = await borrar(nombre, sobran);
      ok.forEach(pk => _enviado[nombre].delete(pk));
      // Al borrar una asignación, Supabase borra en cascada su asistencia y observaciones.
      if (nombre === 'asignaciones') {
        const set = new Set(ok);
        for (const [pk, json] of _enviado.asistencias) if (set.has(pk) || (json && set.has(JSON.parse(json).asignacion_id))) _enviado.asistencias.delete(pk);
        for (const [pk, json] of _enviado.observaciones) if (json && set.has(JSON.parse(json).asignacion_id)) _enviado.observaciones.delete(pk);
      }
      borradas += ok.length;
    }

    for (const nombre of ORDEN_SUBIDA) {
      const cambios = [];
      for (const [pk, fila] of deseado[nombre]) {
        const json = JSON.stringify(fila);
        if (_enviado[nombre].get(pk) !== json) cambios.push({ pk, fila, json });
      }
      if (!cambios.length) continue;
      // Anulaciones primero: así una reserva activa nueva no choca con la
      // anterior del mismo Karrier en el mismo turno (uq_asignacion_activa).
      if (nombre === 'asignaciones') cambios.sort((x, y) => (x.fila.estado === 'CANCELLED' ? 0 : 1) - (y.fila.estado === 'CANCELLED' ? 0 : 1));
      const ok = new Set(await subir(nombre, cambios));
      for (const c of cambios) if (ok.has(c.pk)) _enviado[nombre].set(c.pk, c.json);
      enviadas += ok.size;
    }
    enviadas += await copiarAuditoria();

    Object.assign(estado, { ultimaSync: new Date().toISOString(), ultimaDuracionMs: Date.now() - t0, ultimoError: null, enviadasUltimaVez: enviadas, borradasUltimaVez: borradas });
    if (enviadas || borradas) console.log(`[Supabase/Turnos] ${enviadas} filas copiadas, ${borradas} borradas (${Date.now() - t0} ms)`);
  } catch (e) {
    estado.ultimoError = { mensaje: e.message, at: new Date().toISOString() };
    console.error('[Supabase/Turnos] Error copiando a Supabase:', e.message);
    if (!estado.inicializado) _enviado = null;   // reintentar la lectura inicial
  } finally {
    _corriendo = false;
    if (_pendiente) { _pendiente = false; programar(); }
  }
}

function programar() {
  if (!estado.activo) return;
  clearTimeout(_timer);
  _timer = setTimeout(() => { sincronizar(); }, ESPERA_MS);
}

// Llamado por turnosStore después de cada escritura.
function cambio() { if (estado.activo) programar(); }

function iniciar(store) {
  _store = store;
  if (!sb()) { console.log('[Supabase/Turnos] Sin SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY: espejo desactivado.'); return; }
  if (process.env.ESPEJO_TURNOS === 'off') { console.log('[Supabase/Turnos] Espejo desactivado por ESPEJO_TURNOS=off.'); return; }
  estado.activo = true;
  setTimeout(() => sincronizar(), 5000);           // primera pasada completa
  setInterval(() => sincronizar(), REPASO_MS).unref();
}

// Comparación portal vs Supabase, para validar.
async function comparar() {
  const local = construir(_store);
  const out = { estado: { ...estado }, tablas: [] };
  if (!sb()) return out;
  for (const nombre of ORDEN_SUBIDA) {
    const cfg = TABLAS[nombre];
    const { count, error } = await de(cfg).select('*', { count: 'exact', head: true });
    out.tablas.push({ tabla: `${cfg.schema}.${cfg.tabla}`, portal: local[nombre].size, supabase: error ? null : count, error: error ? error.message : null });
  }
  const { count } = await sb().schema('admin').from('auditoria').select('*', { count: 'exact', head: true }).eq('modulo', 'turnos').not('detalle->>origen_id', 'is', null);
  out.tablas.push({ tabla: 'admin.auditoria (turnos)', portal: _store.getAuditoria().length, supabase: count ?? null });
  return out;
}

module.exports = { iniciar, cambio, sincronizar, comparar, estado, _construir: construir, _uuidDe: uuidDe };
