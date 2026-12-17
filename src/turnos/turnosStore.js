const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const altasStore = require('../onboarding/altasStore');
const espejo = require('./espejoSupabase');   // copia cada cambio a Supabase

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '../../data');

const TIENDAS_FILE  = path.join(DATA_DIR, 'turnos_tiendas.json');
const SLOTS_FILE     = path.join(DATA_DIR, 'turnos_slots.json');
const ASIG_FILE       = path.join(DATA_DIR, 'turnos_asignaciones.json');
const KARRIERS_FILE  = path.join(DATA_DIR, 'turnos_karriers.json');
const SETTINGS_FILE  = path.join(DATA_DIR, 'turnos_settings.json');
const SEED_MARKER_FILE = path.join(DATA_DIR, 'turnos_seed_v1.json');
const ASISTENCIA_FILE   = path.join(DATA_DIR, 'turnos_asistencia.json');
const OBSERVACIONES_FILE = path.join(DATA_DIR, 'turnos_observaciones.json');
const AUDITORIA_FILE    = path.join(DATA_DIR, 'turnos_auditoria.json');
const AUDITORIA_MAX     = 5000; // registro acotado para no crecer sin límite

const SHIFT_TYPES = {
  AM:   { code: 'AM',   name: 'Mañana',   startTime: '08:00', endTime: '14:00' },
  PM:   { code: 'PM',   name: 'Tarde',    startTime: '14:00', endTime: '20:30' },
  FULL: { code: 'FULL', name: 'Jornada completa', startTime: '08:00', endTime: '20:30' },
  CAPACITACION: { code: 'CAPACITACION', name: 'Capacitación', startTime: '10:30', endTime: '11:30' },
};

// Horarios propios de una cadena — se detecta por el nombre de la tienda (igual
// que en el formulario público). Las demás cadenas (Walmart, etc.) usan los de
// SHIFT_TYPES.
const HORARIOS_POR_CADENA = [
  { match: ['tottus'], horarios: {
    AM:   { startTime: '09:00', endTime: '15:00' },
    PM:   { startTime: '15:00', endTime: '22:00' },
    FULL: { startTime: '09:00', endTime: '22:00' },
  } },
  // Jumbo capacita de 12:00 a 13:00 (siempre fue a esa hora); sin esto caía en
  // el 10:30 por defecto, que es el de Walmart.
  { match: ['jumbo'], horarios: {
    CAPACITACION: { startTime: '12:00', endTime: '13:00' },
  } },
];
function horarioDeTurno(shiftType, nombreTienda) {
  const n = String(nombreTienda || '').toLowerCase();
  const cadena = HORARIOS_POR_CADENA.find(c => c.match.some(k => n.includes(k)));
  return cadena?.horarios[shiftType] || SHIFT_TYPES[shiftType] || null;
}

// Tipos que participan en la planificación de cupos (Picker/Shopper/Driver) —
// Capacitación queda afuera a propósito: no tiene cupos limitados y no debe
// sumar ni afectar la cobertura/planificación de AM/PM/FULL.
const TIPOS_PLANIFICABLES = ['AM', 'PM', 'FULL'];

// Cupos y tomados se segmentan por rol operativo — el rol de cada Karrier se
// detecta automáticamente a partir del campo "Cliente" de su ficha en Altas
// Onboarding (p.ej. "Walmart Picker", "SMU Picker Rancagua", "Drivers Tottus").
const ROLES = ['Picker', 'Shopper', 'Driver'];

// Objeto de cupos "vacío" segmentado por rol — base para migrar formatos
// viejos (un solo número) y para completar roles faltantes.
function capacidadVacia() {
  return { Picker: 0, Shopper: 0, Driver: 0 };
}

// Tolera el formato viejo (capacity: 30, un solo número) migrándolo a un
// reparto parejo entre los 3 roles, y completa roles que falten en objetos
// ya segmentados. Nunca modifica el original.
function normalizarCapacidadRol(valor) {
  if (typeof valor === 'number') {
    const base = Math.floor(valor / ROLES.length);
    const resto = valor - base * ROLES.length;
    const obj = capacidadVacia();
    ROLES.forEach((r, i) => { obj[r] = base + (i < resto ? 1 : 0); });
    return obj;
  }
  const obj = capacidadVacia();
  ROLES.forEach(r => { obj[r] = Number(valor?.[r]) || 0; });
  return obj;
}

// Normaliza el objeto de capacidad de una tienda/turno completo: { AM, PM, FULL }
function normalizarCapacidadTurnos(capacity) {
  const out = {};
  for (const tipo of TIPOS_PLANIFICABLES) out[tipo] = normalizarCapacidadRol(capacity?.[tipo]);
  return out;
}

function sumaCapacidad(capacityPorRol) {
  return ROLES.reduce((acc, r) => acc + (Number(capacityPorRol?.[r]) || 0), 0);
}

// Cupo total de una Capacitación. A diferencia de AM/PM/FULL, la Capacitación
// no se segmenta por rol: es un único pozo de cupos compartido. Se guarda como
// número (0 = sin límite). Tolera el formato viejo, en que la capacidad se
// guardaba como objeto por rol vacío ({}): eso se interpreta como sin límite.
function capacidadCapacitacion(slot) {
  return typeof slot?.capacity === 'number' ? Math.max(0, Math.floor(slot.capacity)) : 0;
}

// Detecta Picker/Shopper/Driver a partir del texto libre de "Cliente" en
// Altas Onboarding — tolera mayúsculas, plural ("Drivers") y texto extra
// alrededor (p.ej. "SMU Picker Rancagua", "Walmart Driver").
function normalizarRolPorCliente(cliente) {
  const c = String(cliente || '').toLowerCase();
  if (c.includes('picker'))  return 'Picker';
  if (c.includes('shopper')) return 'Shopper';
  if (c.includes('driver'))  return 'Driver';
  return null;
}

// ── RUT: formato único ──────────────────────────────────────────────────────
// La identidad de un Karrier es su RUT. Para que una misma persona no cree
// varios Karriers al escribirlo distinto (con/sin puntos, con/sin guion), todo
// se guarda y se compara en un único formato: SIN PUNTOS y CON GUION antes del
// dígito verificador. Ej: "16.709.763-4" y "167097634" → "16709763-4".
function soloDigitosRut(rut) {
  return String(rut || '').toUpperCase().replace(/[^0-9K]/g, ''); // dígitos + K (clave para Altas)
}
function normalizarRut(rut) {
  const limpio = soloDigitosRut(rut);
  if (limpio.length < 2) return limpio; // demasiado corto para separar el DV
  return `${limpio.slice(0, -1)}-${limpio.slice(-1)}`;
}
// Dos RUT son el mismo si coinciden sus dígitos+DV, sin importar el formato.
// (Dos vacíos NO se consideran iguales, para no agrupar registros sin RUT.)
function mismoRut(a, b) {
  const da = soloDigitosRut(a);
  return da !== '' && da === soloDigitosRut(b);
}

// Determina el rol operativo de un Karrier a partir de su ficha en Altas
// Onboarding (por RUT). Devuelve null si no está en Altas o si su Cliente no
// menciona ninguno de los 3 roles.
function determinarRolKarrier(rut) {
  const alta = altasStore.getAltaByRutKey(soloDigitosRut(rut));
  if (!alta) return { rol: null, cliente: null };
  return { rol: normalizarRolPorCliente(alta.cliente), cliente: alta.cliente || null };
}

const DEFAULT_SETTINGS = {
  weekStartsMonday:        true,
  allowAmPmSameDay:        true,
  allowCancellation:       true,
  minimumCoverageWarning:  80,
  minimumCoverageTarget:   95,
};

// Tiendas reales (código, nombre, comuna) — se reconcilian UNA SOLA VEZ (la
// primera vez que corre esta versión del código): si el código no existe
// todavía en turnos_tiendas.json se agrega, sin tocar ni duplicar tiendas que
// el usuario ya haya creado o editado. Después de esa primera vez queda
// marcado como aplicado (turnos_seed_v1.json) y nunca se vuelve a repetir —
// si el admin borra una de estas tiendas más adelante, se queda borrada.
const SEED_TIENDAS = [
  { code: '35',  name: 'Walmart Rancagua',        commune: 'Rancagua' },
  { code: '54',  name: 'LIDER Vicuña Mackenna',   commune: 'La Florida' },
  { code: '79',  name: 'Walmart Talca',           commune: 'Talca' },
  { code: '127', name: 'Walmart Linares',         commune: 'Linares' },
  { code: '518', name: 'Walmart Valparaiso',      commune: 'Valparaíso' },
  { code: '612', name: 'Walmart Chillan',         commune: 'Chillán' },
  { code: '632', name: 'Walmart Viña Centro',     commune: 'Viña del Mar' },
];

function tiendaDesdeSeed(seed) {
  return {
    id: crypto.randomUUID(),
    name: seed.name,
    code: seed.code,
    address: '',
    commune: seed.commune,
    region: '',
    active: true,
    capacity: {
      AM:   { Picker: 10, Shopper: 10, Driver: 10 },
      PM:   { Picker: 10, Shopper: 10, Driver: 10 },
      FULL: { Picker: 7,  Shopper: 7,  Driver: 6  },
    },
    createdAt: new Date().toISOString(),
  };
}

function ensureSeedTiendas(list) {
  if (readJson(SEED_MARKER_FILE, null) !== null) return list; // ya se aplicó — no repetir

  const codigosExistentes = new Set(list.map(t => t.code));
  const faltantes = SEED_TIENDAS.filter(s => !codigosExistentes.has(s.code)).map(tiendaDesdeSeed);
  const actualizada = faltantes.length ? [...list, ...faltantes] : list;
  if (faltantes.length) writeJson(TIENDAS_FILE, actualizada);
  writeJson(SEED_MARKER_FILE, { appliedAt: new Date().toISOString() });
  return actualizada;
}

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Cache en memoria de cada archivo — evita releer y re-parsear el mismo JSON
// desde disco en cada llamada. Antes, calcular los cupos de un turno releía
// el archivo completo de asignaciones una vez por rol (3x por turno), y eso
// se multiplicaba por cada turno de cada tienda al listar disponibilidad —
// de ahí la demora al cargar tiendas justo después de ingresar el RUT.
// writeJson mantiene el caché al día, así que nunca queda desactualizado.
const _jsonCache = new Map();

function readJson(file, fallback) {
  if (_jsonCache.has(file)) return _jsonCache.get(file);
  ensureDir();
  let data = fallback;
  if (fs.existsSync(file)) {
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { data = fallback; }
  }
  _jsonCache.set(file, data);
  return data;
}

function writeJson(file, data) {
  ensureDir();
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  _jsonCache.set(file, data);
  espejo.cambio(file);
}

// ─── Tiendas ──────────────────────────────────────────────────────────────────
function getTiendas() {
  const list = readJson(TIENDAS_FILE, null);
  const conSeed = list === null ? (() => {
    const seeded = SEED_TIENDAS.map(tiendaDesdeSeed);
    writeJson(TIENDAS_FILE, seeded);
    writeJson(SEED_MARKER_FILE, { appliedAt: new Date().toISOString() });
    return seeded;
  })() : ensureSeedTiendas(list);
  // Tolera tiendas guardadas con el formato viejo de cupos (un solo número
  // por turno) migrándolas en memoria a cupos segmentados por rol.
  return conSeed.map(t => ({ ...t, capacity: normalizarCapacidadTurnos(t.capacity) }));
}
function getTiendaById(id) { return getTiendas().find(t => t.id === id) || null; }
function saveTienda(tienda) {
  const normalizada = { ...tienda, capacity: normalizarCapacidadTurnos(tienda.capacity) };
  const list = getTiendas();
  const idx = list.findIndex(t => t.id === normalizada.id);
  if (idx >= 0) list[idx] = normalizada; else list.push(normalizada);
  writeJson(TIENDAS_FILE, list);
  return normalizada;
}
// Elimina la tienda y sus turnos planificados. Se niega si hay Karriers con
// una asignación ACTIVA en esa tienda, para no borrarles el turno sin avisar
// — hay que cancelarlos primero (o desactivar la tienda en vez de eliminarla).
function deleteTienda(id) {
  const slotsTienda = getSlots().filter(s => s.storeId === id);
  const slotIds = new Set(slotsTienda.map(s => s.id));
  const tieneActivas = getAsignaciones().some(a => a.status === 'ACTIVE' && slotIds.has(a.slotId));
  if (tieneActivas) throw err('STORE_HAS_ACTIVE_ASSIGNMENTS');

  writeJson(TIENDAS_FILE, getTiendas().filter(t => t.id !== id));
  writeJson(SLOTS_FILE, getSlots().filter(s => s.storeId !== id));
  writeJson(ASIG_FILE, getAsignaciones().filter(a => !slotIds.has(a.slotId)));
}

// ─── Settings ─────────────────────────────────────────────────────────────────
function getSettings() {
  const s = readJson(SETTINGS_FILE, null);
  if (s === null) { writeJson(SETTINGS_FILE, DEFAULT_SETTINGS); return DEFAULT_SETTINGS; }
  return { ...DEFAULT_SETTINGS, ...s };
}
function saveSettings(partial) {
  const merged = { ...getSettings(), ...partial };
  writeJson(SETTINGS_FILE, merged);
  return merged;
}

// ─── Karriers (registro de prestadores) ────────────────────────────────────────
// Unifica Karriers que son la misma persona con el RUT en formatos distintos.
// Se queda con un único registro por RUT normalizado: prioriza el estado ACTIVE,
// conserva el nombre más completo, el primer teléfono disponible y la fecha de
// creación más antigua. Devuelve también si hubo algún cambio (para no reescribir
// el archivo si ya estaba todo normalizado).
function dedupKarriers(list) {
  const porRut = new Map();
  let cambios = false;
  for (const k of list) {
    const rutN = normalizarRut(k.rut);
    if (rutN !== k.rut) cambios = true;
    const previo = porRut.get(rutN);
    if (!previo) { porRut.set(rutN, { ...k, rut: rutN }); continue; }
    cambios = true;
    porRut.set(rutN, {
      ...previo,
      rut: rutN,
      name: (previo.name || '').length >= (k.name || '').length ? previo.name : k.name,
      phone: previo.phone || k.phone || '',
      status: (previo.status === 'ACTIVE' || k.status === 'ACTIVE') ? 'ACTIVE' : (previo.status || k.status),
      createdAt: [previo.createdAt, k.createdAt].filter(Boolean).sort()[0] || previo.createdAt,
    });
  }
  return { list: [...porRut.values()], cambios };
}

// ── Unificación de RUT (corre una vez por arranque del servidor) ────────────
// 1) Karriers con el mismo RUT escrito distinto (puntos, guion, etc.) → uno.
// 2) "Gemelos" por error de tipeo: mismo nombre, uno con dígito verificador
//    inválido y el otro válido, que difieren en 1–2 dígitos → se fusiona el
//    inválido en el válido.
// 3) Asignaciones: el RUT se guarda en el formato único (antes quedaba tal
//    como se escribió: "16.709.763-4", "167097634", "16709763=4"…), y las del
//    RUT con DV inválido pasan al RUT correcto.
// Es idempotente: si no hay nada que unificar, no escribe.
function dvRutValido(rut) {
  const d = soloDigitosRut(rut);
  if (d.length < 2 || !/^\d+$/.test(d.slice(0, -1))) return false;
  const body = d.slice(0, -1);
  let s = 0, f = 2;
  for (let i = body.length - 1; i >= 0; i--) { s += Number(body[i]) * f; f = f === 7 ? 2 : f + 1; }
  const r = 11 - (s % 11);
  return (r === 11 ? '0' : r === 10 ? 'K' : String(r)) === d.slice(-1);
}
function nombreClave(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^A-Z ]/g, ' ').replace(/\s+/g, ' ').trim();
}
function digitosDistintos(a, b) {
  const x = soloDigitosRut(a), y = soloDigitosRut(b);
  if (x.length !== y.length) return Infinity;
  let n = 0; for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) n++;
  return n;
}
let _rutsUnificados = false;
function unificarRuts() {
  if (_rutsUnificados) return;
  _rutsUnificados = true;
  try {
    let { list, cambios } = dedupKarriers(readJson(KARRIERS_FILE, []));

    const remap = new Map(); // rut con DV inválido -> rut correcto
    const grupos = new Map();
    for (const k of list) {
      const c = nombreClave(k.name);
      if (c) grupos.set(c, (grupos.get(c) || []).concat(k));
    }
    for (const g of grupos.values()) {
      if (g.length < 2) continue;
      const validos = g.filter(k => dvRutValido(k.rut));
      if (validos.length !== 1) continue; // ambiguo: no se toca
      const bueno = validos[0];
      for (const k of g) {
        if (k === bueno || dvRutValido(k.rut) || digitosDistintos(k.rut, bueno.rut) > 2) continue;
        remap.set(k.rut, bueno.rut);
        if (!bueno.phone && k.phone) bueno.phone = k.phone;
        if (k.status === 'ACTIVE') bueno.status = 'ACTIVE';
        if (k.createdAt && (!bueno.createdAt || k.createdAt < bueno.createdAt)) bueno.createdAt = k.createdAt;
      }
    }
    if (remap.size) { list = list.filter(k => !remap.has(k.rut)); cambios = true; }
    if (cambios) writeJson(KARRIERS_FILE, list);

    const asig = readJson(ASIG_FILE, []);
    let n = 0;
    for (const a of asig) {
      const nr = normalizarRut(a.karrierRut);
      const fin = remap.get(nr) || nr;
      if (fin && fin !== a.karrierRut) { a.karrierRut = fin; n++; }
    }
    if (n) writeJson(ASIG_FILE, asig);
    if (cambios || n) console.log(`[Turnos] RUT unificados: ${remap.size} Karriers con DV mal escrito fusionados, ${n} asignaciones normalizadas.`);
  } catch (e) {
    console.error('[Turnos] Error unificando RUT:', e.message);
  }
}

function getKarriers() {
  unificarRuts();
  return readJson(KARRIERS_FILE, []);
}
function getKarrierByRut(rut) { return getKarriers().find(k => mismoRut(k.rut, rut)) || null; }
function saveKarrier(karrier) {
  const normalizado = { ...karrier, rut: normalizarRut(karrier.rut) };
  const list = getKarriers();
  const idx = list.findIndex(k => mismoRut(k.rut, normalizado.rut));
  if (idx >= 0) list[idx] = normalizado; else list.push(normalizado);
  writeJson(KARRIERS_FILE, list);
  return normalizado;
}
function deleteKarrier(rut) {
  writeJson(KARRIERS_FILE, getKarriers().filter(k => !mismoRut(k.rut, rut)));
}
function ensureKarrier(rut, name, phone) {
  const rutN = normalizarRut(rut);
  let k = getKarrierByRut(rutN);
  if (!k) {
    k = { rut: rutN, name: name || rutN, phone: phone || '', status: 'ACTIVE', createdAt: new Date().toISOString() };
    saveKarrier(k);
  }
  return k;
}

// ─── Slots (disponibilidad de turnos) ──────────────────────────────────────────
// El horario de cada turno se calcula siempre según el tipo de turno y la
// cadena de la tienda (no lo guardado en el slot al crearlo), así un cambio de
// horario aplica también a los turnos ya creados, sin recrearlos uno a uno.
function getSlots() {
  const tiendas = new Map(getTiendas().map(t => [t.id, t.name]));
  return readJson(SLOTS_FILE, []).map(s => {
    if (s.horaFija) return s; // hora elegida a mano al crear la Capacitación — no se deriva
    const h = horarioDeTurno(s.shiftType, tiendas.get(s.storeId));
    return h ? { ...s, startTime: h.startTime, endTime: h.endTime } : s;
  });
}
function getSlotById(id) { return getSlots().find(s => s.id === id) || null; }
function saveSlot(slot) {
  const list = getSlots();
  const idx = list.findIndex(s => s.id === slot.id);
  if (idx >= 0) list[idx] = slot; else list.push(slot);
  writeJson(SLOTS_FILE, list);
  return slot;
}
function deleteSlot(id) {
  writeJson(SLOTS_FILE, getSlots().filter(s => s.id !== id));
  writeJson(ASIG_FILE, getAsignaciones().filter(a => a.slotId !== id));
}

function createSlot({ storeId, shiftType, date, capacity, startTime, endTime }) {
  const tipo = horarioDeTurno(shiftType, getTiendaById(storeId)?.name);
  if (!tipo) throw new Error('Tipo de turno inválido');
  // Hora elegida a mano (solo Capacitación): se respeta y no se vuelve a derivar.
  const horaFija = Boolean(startTime && endTime);
  // Capacitación: cupo total único (número; 0 = sin límite). AM/PM/FULL: cupos
  // por rol { Picker, Shopper, Driver }.
  const esCapacitacion = shiftType === 'CAPACITACION';
  const slot = {
    id: crypto.randomUUID(),
    storeId,
    shiftType,
    date, // YYYY-MM-DD
    startTime: horaFija ? startTime : tipo.startTime,
    endTime: horaFija ? endTime : tipo.endTime,
    ...(horaFija ? { horaFija: true } : {}),
    capacity: esCapacitacion ? Math.max(0, Math.floor(Number(capacity) || 0)) : normalizarCapacidadRol(capacity),
    status: 'OPEN',
    createdAt: new Date().toISOString(),
  };
  return saveSlot(slot);
}

// Crea (o completa) los 7 días x 3 turnos de una tienda para la semana que contiene weekStartDate
const RANGO_MAX_DIAS = 120; // tope de seguridad para no crear miles de turnos por error

// Crea (o completa) AM/PM/FULL para cada día entre dateFrom y dateTo (ambos
// incluidos), usando los cupos por defecto de la tienda. Nunca duplica un
// turno que ya exista para esa fecha+tipo.
function generarRango(storeId, dateFrom, dateTo) {
  const tienda = getTiendaById(storeId);
  if (!tienda) throw new Error('Tienda no encontrada');
  if (!dateFrom || !dateTo) throw new Error('Faltan fechas');
  if (dateTo < dateFrom) throw new Error('La fecha "hasta" no puede ser anterior a "desde"');

  const inicio = new Date(dateFrom + 'T00:00:00');
  const fin = new Date(dateTo + 'T00:00:00');
  const dias = Math.round((fin - inicio) / (24 * 60 * 60 * 1000)) + 1;
  if (dias > RANGO_MAX_DIAS) throw new Error(`El rango es muy largo (${dias} días). El máximo permitido es ${RANGO_MAX_DIAS} días.`);

  const existentes = getSlots().filter(s => s.storeId === storeId);
  const creados = [];
  for (let i = 0; i < dias; i++) {
    const d = new Date(inicio);
    d.setDate(d.getDate() + i);
    const dateStr = d.toISOString().slice(0, 10);
    for (const tipo of ['AM', 'PM', 'FULL']) {
      const ya = existentes.find(s => s.date === dateStr && s.shiftType === tipo);
      if (ya) continue;
      creados.push(createSlot({ storeId, shiftType: tipo, date: dateStr, capacity: tienda.capacity?.[tipo] ?? 0 }));
    }
  }
  return creados;
}

// Atajo: genera los 7 días de la semana que empieza en weekStartDate.
function generarSemana(storeId, weekStartDate) {
  const fin = new Date(weekStartDate + 'T00:00:00');
  fin.setDate(fin.getDate() + 6);
  return generarRango(storeId, weekStartDate, fin.toISOString().slice(0, 10));
}

// ─── Asignaciones (toma de turnos) ─────────────────────────────────────────────
function getAsignaciones() { unificarRuts(); return readJson(ASIG_FILE, []); }
function getAsignacionById(id) { return getAsignaciones().find(a => a.id === id) || null; }
function saveAsignacion(a) {
  const list = getAsignaciones();
  const idx = list.findIndex(x => x.id === a.id);
  if (idx >= 0) list[idx] = a; else list.push(a);
  writeJson(ASIG_FILE, list);
  return a;
}

function asignacionesActivasDeSlot(slotId, role) {
  return getAsignaciones().filter(a => a.slotId === slotId && a.status === 'ACTIVE' && (!role || a.role === role));
}

// Cupos disponibles para un rol específico dentro de un slot. Normaliza la
// capacidad primero por si el slot quedó guardado con el formato viejo
// (un solo número, sin segmentar por rol).
function cuposDisponibles(slot, role) {
  if (slot.shiftType === 'CAPACITACION') {
    const cap = capacidadCapacitacion(slot);
    if (cap <= 0) return Infinity; // 0 = sin límite de cupos
    // Pozo único compartido: no se segmenta por rol, se cuentan todas las tomas.
    return Math.max(0, cap - asignacionesActivasDeSlot(slot.id).length);
  }
  const cap = normalizarCapacidadRol(slot.capacity)[role] || 0;
  return Math.max(0, cap - asignacionesActivasDeSlot(slot.id, role).length);
}

// Serializa las tomas de turno para evitar sobreasignación por condiciones de carrera
let colaEscritura = Promise.resolve();
function conBloqueo(fn) {
  const resultado = colaEscritura.then(fn, fn);
  colaEscritura = resultado.catch(() => {});
  return resultado;
}

const ERRORES = {
  SHIFT_FULL:            'Este turno ya no tiene cupos disponibles.',
  SHIFT_NOT_FOUND:       'El turno no existe.',
  SHIFT_CLOSED:          'Este turno no está disponible.',
  SHIFT_ALREADY_TAKEN:   'Ya tienes este turno tomado.',
  INVALID_STORE:         'Tienda inválida.',
  USER_INACTIVE:         'Tu cuenta de Karrier está inactiva. Contacta a operaciones.',
  INVALID_DATE:          'No puedes tomar turnos de fechas pasadas.',
  CONFLICT_AM_FULL:      'Ya tienes un turno AM ese día: no puedes tomar también FULL.',
  CONFLICT_PM_FULL:      'Ya tienes un turno PM ese día: no puedes tomar también FULL.',
  CONFLICT_FULL:         'Ya tienes un turno FULL ese día: no puedes tomar otro turno.',
  CONFLICT_AM_PM:        'No está permitido tomar AM y PM el mismo día.',
  ASSIGNMENT_NOT_FOUND:  'La asignación no existe.',
  NOT_YOUR_SHIFT:        'Este turno no te pertenece.',
  ALREADY_CANCELLED:     'Este turno ya estaba cancelado.',
  CANCELLATION_DISABLED: 'Las cancelaciones están deshabilitadas. Contacta a operaciones para cancelar tu turno.',
  EMPTY_OBSERVATION:     'La observación no puede estar vacía.',
  STORE_HAS_ACTIVE_ASSIGNMENTS: 'Esta tienda tiene Karriers con turnos activos. Cancela esas asignaciones o desactiva la tienda en vez de eliminarla.',
  ROLE_NOT_DETERMINED:  'No pudimos determinar tu rol (Picker/Shopper/Driver) a partir de tu ficha en Altas Onboarding. Contacta a operaciones.',
  CAPACITACION_REALIZADA: 'Ya asististe a una capacitación, así que no puedes tomar otra. Si crees que es un error, contacta a operaciones.',
};

function err(code) {
  const e = new Error(ERRORES[code] || code);
  e.code = code;
  return e;
}

// Valida las reglas de negocio y crea la asignación. `excludeAssignmentId` se
// usa al reasignar: ignora la asignación que se está moviendo al revisar
// conflictos del propio Karrier ese día (si no, chocaría consigo misma).
function _validarYCrearAsignacion(slotId, rut, excludeAssignmentId) {
  rut = normalizarRut(rut); // identidad única: todo se guarda y compara en un solo formato
  const karrier = getKarrierByRut(rut);
  if (!karrier) throw err('INVALID_STORE'); // no debería pasar: el caller registra antes
  if (karrier.status !== 'ACTIVE') throw err('USER_INACTIVE');

  const { rol, cliente } = determinarRolKarrier(rut);
  if (!rol) throw err('ROLE_NOT_DETERMINED');

  const slot = getSlotById(slotId);
  if (!slot) throw err('SHIFT_NOT_FOUND');
  if (slot.status !== 'OPEN') throw err('SHIFT_CLOSED');
  if (slot.date < new Date().toISOString().slice(0, 10)) throw err('INVALID_DATE');
  // Quien ya asistió a una capacitación no puede tomar otra (en ninguna tienda).
  if (slot.shiftType === 'CAPACITACION' && capacitacionRealizada(rut, excludeAssignmentId)) throw err('CAPACITACION_REALIZADA');
  if (cuposDisponibles(slot, rol) <= 0) throw err('SHIFT_FULL');

  // Compara contra el historial sin importar el formato con que se guardó el
  // RUT en asignaciones viejas (mismoRut normaliza ambos lados).
  const misAsignaciones = getAsignaciones()
    .filter(a => mismoRut(a.karrierRut, rut) && a.status === 'ACTIVE' && a.id !== excludeAssignmentId);
  if (misAsignaciones.some(a => a.slotId === slotId)) throw err('SHIFT_ALREADY_TAKEN');

  const misSlotsHoy = misAsignaciones
    .map(a => getSlotById(a.slotId))
    .filter(s => s && s.date === slot.date);
  const tiposHoy = new Set(misSlotsHoy.map(s => s.shiftType));

  // Capacitación es independiente de las reglas de exclusividad de AM/PM/FULL:
  // se puede tomar el mismo día sin generar conflicto ni ser bloqueada por ellas.
  const settings = getSettings();
  if (slot.shiftType !== 'CAPACITACION') {
    if (slot.shiftType === 'FULL' && (tiposHoy.has('AM') || tiposHoy.has('PM') || tiposHoy.has('FULL'))) {
      if (tiposHoy.has('AM')) throw err('CONFLICT_AM_FULL');
      if (tiposHoy.has('PM')) throw err('CONFLICT_PM_FULL');
      throw err('CONFLICT_FULL');
    }
    if (tiposHoy.has('FULL')) throw err('CONFLICT_FULL');
    if (slot.shiftType === 'AM' && tiposHoy.has('PM') && !settings.allowAmPmSameDay) throw err('CONFLICT_AM_PM');
    if (slot.shiftType === 'PM' && tiposHoy.has('AM') && !settings.allowAmPmSameDay) throw err('CONFLICT_AM_PM');
  }

  const asignacion = {
    id: crypto.randomUUID(),
    slotId,
    karrierRut: rut,
    karrierName: karrier.name,
    role: rol, // Picker/Shopper/Driver, determinado desde Altas Onboarding
    cliente: cliente || null, // snapshot del Cliente al momento de tomar el turno
    status: 'ACTIVE',
    createdAt: new Date().toISOString(),
    cancelledAt: null,
    cancellationReason: null,
  };
  saveAsignacion(asignacion);
  return asignacion;
}

function tomarTurno(slotId, rut) {
  return conBloqueo(async () => _validarYCrearAsignacion(slotId, rut));
}

// ─── Auditoría: quién canceló / reasignó cada turno ─────────────────────────
// Registro propio (no la bitácora de observaciones), solo-aditivo y acotado.
// Se escribe únicamente al cancelar o reasignar (acciones poco frecuentes) y
// se lee solo cuando un admin abre el historial, así que no toca las rutas
// calientes ni enlentece el panel. readJson/writeJson ya cachean en memoria.
function getAuditoria() { return readJson(AUDITORIA_FILE, []); }
function registrarAuditoria({ accion, actor, assignmentId, karrierRut, karrierName, detalle }) {
  const list = getAuditoria();
  list.unshift({
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    accion,                     // 'cancelar' | 'reasignar'
    actor: actor || 'desconocido', // texto legible: quién lo hizo
    assignmentId: assignmentId || null,
    karrierRut: karrierRut || null,
    karrierName: karrierName || null,
    detalle: detalle || null,   // texto con tienda/fecha/turno u origen→destino
  });
  writeJson(AUDITORIA_FILE, list.slice(0, AUDITORIA_MAX));
}

// Describe un turno en texto corto para el registro de auditoría.
function descripcionTurno(asignacion) {
  const slot = getSlotById(asignacion.slotId);
  if (!slot) return asignacion.karrierName || asignacion.karrierRut || '';
  const tienda = getTiendaById(slot.storeId);
  return `${tienda?.name || 'tienda ?'} · ${slot.date} · ${slot.shiftType}`;
}

function cancelarTurno(assignmentId, rut, { isAdmin = false, reason = '', actor = '' } = {}) {
  return conBloqueo(async () => {
    const asignacion = getAsignacionById(assignmentId);
    if (!asignacion) throw err('ASSIGNMENT_NOT_FOUND');
    if (!isAdmin && !mismoRut(asignacion.karrierRut, rut)) throw err('NOT_YOUR_SHIFT');
    // La restricción de "permitir cancelación" es para que el Karrier cancele
    // su propio turno; operaciones (isAdmin) siempre puede, desde Asignaciones.
    if (!isAdmin && !getSettings().allowCancellation) throw err('CANCELLATION_DISABLED');
    if (asignacion.status === 'CANCELLED') throw err('ALREADY_CANCELLED');
    const quien = actor || (isAdmin ? 'Operaciones' : 'El propio Karrier');
    asignacion.status = 'CANCELLED';
    asignacion.cancelledAt = new Date().toISOString();
    asignacion.cancellationReason = reason || null;
    asignacion.canceladoPor = quien; // queda en la asignación para mostrarlo en la tabla
    saveAsignacion(asignacion);
    registrarAuditoria({
      accion: 'cancelar', actor: quien, assignmentId,
      karrierRut: asignacion.karrierRut, karrierName: asignacion.karrierName,
      detalle: descripcionTurno(asignacion) + (reason ? ` — ${reason}` : ''),
    });
    return asignacion;
  });
}

// Mueve a un Karrier de su turno actual a otro turno (mismo u otro día/tienda),
// validando las mismas reglas de negocio que tomarTurno. Uso administrativo.
function reasignarTurno(assignmentId, newSlotId, { actor = '' } = {}) {
  return conBloqueo(async () => {
    const actual = getAsignacionById(assignmentId);
    if (!actual) throw err('ASSIGNMENT_NOT_FOUND');
    if (actual.status !== 'ACTIVE') throw err('ALREADY_CANCELLED');
    if (actual.slotId === newSlotId) return actual;

    const origen = descripcionTurno(actual);
    const nueva = _validarYCrearAsignacion(newSlotId, actual.karrierRut, actual.id);
    const quien = actor || 'Operaciones';

    actual.status = 'CANCELLED';
    actual.cancelledAt = new Date().toISOString();
    actual.cancellationReason = 'Reasignado por operaciones';
    actual.canceladoPor = quien;
    saveAsignacion(actual);
    nueva.reasignadoPor = quien;
    saveAsignacion(nueva);
    registrarAuditoria({
      accion: 'reasignar', actor: quien, assignmentId,
      karrierRut: actual.karrierRut, karrierName: actual.karrierName,
      detalle: `${origen}  →  ${descripcionTurno(nueva)}`,
    });

    return nueva;
  });
}

// Índice slotId -> asignaciones ACTIVAS de ese slot, armado una sola vez.
// slotConInfo() lo usa para no recorrer TODA la historia de asignaciones
// (incluidas las canceladas y las de meses atrás) por cada slot y por cada
// rol — sin esto, pintar la disponibilidad de una tienda (varias decenas de
// slots × 3 roles) recorría miles de asignaciones una y otra vez, y se
// ponía más lento a medida que se acumulaba historial (mismo problema que
// ya se arregló en Asistencia).
function indiceAsignacionesActivasPorSlot() {
  const m = new Map();
  for (const a of getAsignaciones()) {
    if (a.status !== 'ACTIVE') continue;
    if (!m.has(a.slotId)) m.set(a.slotId, []);
    m.get(a.slotId).push(a);
  }
  return m;
}

// ─── Consultas agregadas ────────────────────────────────────────────────────────
// Agrega el desglose por rol (porRol) y también totales agregados (capacity/
// taken/available/coverage sumados entre los 3 roles) para no romper las
// pantallas que solo necesitan el número global (Dashboard, Asignaciones...).
// `indiceActivas`, si se pasa (ver indiceAsignacionesActivasPorSlot), evita
// recalcularlo por cada slot cuando se llama en un .map() sobre varios.
function slotConInfo(slot, indiceActivas) {
  const activasDelSlot = indiceActivas ? (indiceActivas.get(slot.id) || []) : asignacionesActivasDeSlot(slot.id);

  // Capacitación: pozo único de cupos (no segmentado por rol) y no participa en
  // la cobertura/planificación de AM/PM/FULL. Con cupo 0 queda "sin límite"
  // (siempre disponible); con cupo > 0 se comporta como un turno con cupos.
  if (slot.shiftType === 'CAPACITACION') {
    const cap = capacidadCapacitacion(slot);
    const taken = activasDelSlot.length;
    const sinCupo = cap <= 0;
    return {
      ...slot,
      capacity: sinCupo ? null : cap,
      capacityPorRol: null, porRol: null,
      taken,
      available: sinCupo ? null : Math.max(0, cap - taken),
      coverage: sinCupo ? null : (cap > 0 ? Math.round((taken / cap) * 100) : 0),
      sinCupo,
    };
  }
  const capacityPorRol = normalizarCapacidadRol(slot.capacity);
  const porRol = {};
  let taken = 0, capacityTotal = 0;
  for (const rol of ROLES) {
    const tomadosRol = activasDelSlot.filter(a => a.role === rol).length;
    const capRol = capacityPorRol[rol];
    porRol[rol] = { capacity: capRol, taken: tomadosRol, available: Math.max(0, capRol - tomadosRol) };
    taken += tomadosRol;
    capacityTotal += capRol;
  }
  return {
    ...slot,
    capacity: capacityTotal,      // agregado — mantiene compatibilidad con pantallas que ya sumaban un número
    capacityPorRol,
    porRol,
    taken,
    available: Math.max(0, capacityTotal - taken),
    coverage: capacityTotal > 0 ? Math.round((taken / capacityTotal) * 100) : 0,
  };
}

// Turnos de una tienda dentro de un rango de fechas explícito (ambos
// extremos incluidos) — base para la vista por semana, por día específico
// o por rango elegido a mano.
function slotsEnRango(storeId, dateFrom, dateTo) {
  const indiceActivas = indiceAsignacionesActivasPorSlot();
  return getSlots()
    .filter(s => s.storeId === storeId && s.date >= dateFrom && s.date <= dateTo)
    .map(s => slotConInfo(s, indiceActivas))
    .sort((a, b) => (a.date + a.shiftType).localeCompare(b.date + b.shiftType));
}

function disponibilidadTienda(storeId, weekStartDate) {
  const weekEnd = (() => {
    const d = new Date(weekStartDate + 'T00:00:00');
    d.setDate(d.getDate() + 6);
    return d.toISOString().slice(0, 10);
  })();
  return slotsEnRango(storeId, weekStartDate, weekEnd);
}

// Todos los turnos de una tienda desde hoy en adelante, sin acotar a una
// semana — lo usa la toma de turnos pública para mostrar disponibilidad
// completa (no solo la semana en curso).
function disponibilidadTiendaCompleta(storeId) {
  const hoy = new Date().toISOString().slice(0, 10);
  const indiceActivas = indiceAsignacionesActivasPorSlot();
  return getSlots()
    .filter(s => s.storeId === storeId && s.date >= hoy)
    .map(s => slotConInfo(s, indiceActivas))
    .sort((a, b) => (a.date + a.shiftType).localeCompare(b.date + b.shiftType));
}

function misTurnos(rut) {
  const asigs = getAsignaciones().filter(a => mismoRut(a.karrierRut, rut));
  // Índices O(1): sin esto, cada turno del Karrier rearmaba todos los slots y
  // tiendas, costo que crece con la cantidad de slots acumulados.
  const slotsPorId = new Map(getSlots().map(s => [s.id, s]));
  const tiendasPorId = new Map(getTiendas().map(t => [t.id, t]));
  return asigs
    .map(a => {
      const slot = slotsPorId.get(a.slotId);
      if (!slot) return null;
      const tienda = tiendasPorId.get(slot.storeId) || null;
      return { ...a, slot, tienda };
    })
    .filter(Boolean)
    .sort((a, b) => a.slot.date.localeCompare(b.slot.date));
}

// Lista asignaciones (tomas de turno) con datos de tienda/slot embebidos,
// para la pantalla administrativa de "Asignaciones".
function listAsignaciones({ storeId, weekStartDate, status, role, date, shiftType } = {}) {
  const weekEnd = weekStartDate ? (() => {
    const d = new Date(weekStartDate + 'T00:00:00');
    d.setDate(d.getDate() + 6);
    return d.toISOString().slice(0, 10);
  })() : null;

  // Slots y tiendas se indexan una sola vez — buscarlos con getSlotById /
  // getTiendaById por cada asignación releía y recalculaba todos los slots y
  // tiendas una vez por asignación (miles de veces por consulta).
  const slotsPorId = new Map(getSlots().map(s => [s.id, s]));
  const tiendasPorId = new Map(getTiendas().map(t => [t.id, t]));

  return getAsignaciones()
    .filter(a => !status || a.status === status)
    .filter(a => !role || a.role === role)
    .map(a => {
      const slot = slotsPorId.get(a.slotId);
      return slot ? { ...a, slot, tienda: tiendasPorId.get(slot.storeId) || null } : null;
    })
    .filter(Boolean)
    .filter(a => !storeId || a.slot.storeId === storeId)
    .filter(a => !weekStartDate || (a.slot.date >= weekStartDate && a.slot.date <= weekEnd))
    .filter(a => !date || a.slot.date === date)
    .filter(a => !shiftType || a.slot.shiftType === shiftType)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function coberturaTienda(storeId, weekStartDate) {
  return disponibilidadTienda(storeId, weekStartDate);
}

// role (opcional, uno de ROLES) desglosa cupos/tomados/disponibles/cobertura
// de cada fila usando solo ese rol (vía porRol) en vez del agregado de los 3.
function coberturaGeneral(dateFrom, dateTo, storeIdFiltro, role) {
  const tiendas = getTiendas().filter(t => !storeIdFiltro || t.id === storeIdFiltro);
  const filas = [];
  for (const tienda of tiendas) {
    // Capacitación no tiene cupos y no debe sumar a la cobertura/planificación.
    const slots = slotsEnRango(tienda.id, dateFrom, dateTo).filter(s => s.shiftType !== 'CAPACITACION');
    for (const s of slots) {
      const fila = { ...s, storeName: tienda.name };
      if (role && s.porRol) {
        const r = s.porRol[role] || { capacity: 0, taken: 0, available: 0 };
        fila.capacity = r.capacity;
        fila.taken = r.taken;
        fila.available = r.available;
        fila.coverage = r.capacity > 0 ? Math.round((r.taken / r.capacity) * 100) : 0;
      }
      filas.push(fila);
    }
  }
  const totales = filas.reduce((acc, f) => {
    acc.requeridos += f.capacity;
    acc.tomados += f.taken;
    acc.disponibles += f.available;
    return acc;
  }, { requeridos: 0, tomados: 0, disponibles: 0 });
  const coberturaGlobal = totales.requeridos > 0 ? Math.round((totales.tomados / totales.requeridos) * 100) : 0;
  return { filas, totales: { ...totales, coberturaGlobal } };
}

function dashboardKpis(dateFrom, dateTo, storeIdFiltro, role) {
  const karriersActivos = getKarriers()
    .filter(k => k.status === 'ACTIVE' && (!role || determinarRolKarrier(k.rut).rol === role)).length;
  const asignacionesActivas = getAsignaciones()
    .filter(a => a.status === 'ACTIVE' && (!role || a.role === role)).length;
  const { totales } = coberturaGeneral(dateFrom, dateTo, storeIdFiltro, role);
  const tiendasActivas = getTiendas().filter(t => t.active && (!storeIdFiltro || t.id === storeIdFiltro)).length;
  return {
    karriersActivos,
    turnosTomados: asignacionesActivas,
    cobertura: totales.coberturaGlobal,
    deficit: Math.max(0, totales.requeridos - totales.tomados),
    tiendasActivas,
  };
}

// ─── Asistencia ─────────────────────────────────────────────────────────────
// Un registro de asistencia por asignación (una asignación ya identifica
// unívocamente Karrier + tienda + fecha + turno, así que no hace falta más).
function getAsistencias() { return readJson(ASISTENCIA_FILE, []); }
function getAsistenciaByAssignment(assignmentId) {
  return getAsistencias().find(a => a.assignmentId === assignmentId) || null;
}
function horaActualChile() {
  return new Date().toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/Santiago' });
}

function setAsistencia(assignmentId, asistio, hora) {
  if (!getAsignacionById(assignmentId)) throw err('ASSIGNMENT_NOT_FOUND');
  const list = getAsistencias();
  const idx = list.findIndex(a => a.assignmentId === assignmentId);
  const horaFinal = hora !== undefined ? (hora || null) : (asistio === null ? null : horaActualChile());
  const registro = { assignmentId, asistio, hora: horaFinal, updatedAt: new Date().toISOString() };
  if (idx >= 0) list[idx] = registro; else list.push(registro);
  writeJson(ASISTENCIA_FILE, list);
  return registro;
}

// Capacitación ya realizada: el Karrier tiene una capacitación ACTIVA marcada
// "Sí" en Asistencia (en cualquier tienda). Devuelve esa capacitación o null.
// Solo cuenta la marca manual: la asistencia automática mide producción, no
// si estuvo en la capacitación. `excludeAssignmentId` se usa al reasignar.
function capacitacionRealizada(rut, excludeAssignmentId) {
  const asistidas = new Set(getAsistencias().filter(r => r.asistio === true).map(r => r.assignmentId));
  if (!asistidas.size) return null;
  for (const a of getAsignaciones()) {
    if (a.status !== 'ACTIVE' || a.id === excludeAssignmentId || !asistidas.has(a.id) || !mismoRut(a.karrierRut, rut)) continue;
    const slot = getSlotById(a.slotId);
    if (slot && slot.shiftType === 'CAPACITACION') {
      return { assignmentId: a.id, date: slot.date, storeId: slot.storeId, storeName: getTiendaById(slot.storeId)?.name || null };
    }
  }
  return null;
}

// Permite editar manualmente la hora de asistencia sin tocar el estado Sí/No.
function setAsistenciaHora(assignmentId, hora) {
  if (!getAsignacionById(assignmentId)) throw err('ASSIGNMENT_NOT_FOUND');
  const list = getAsistencias();
  const idx = list.findIndex(a => a.assignmentId === assignmentId);
  const anterior = idx >= 0 ? list[idx] : { assignmentId, asistio: null };
  const registro = { ...anterior, hora: hora || null, updatedAt: new Date().toISOString() };
  if (idx >= 0) list[idx] = registro; else list.push(registro);
  writeJson(ASISTENCIA_FILE, list);
  return registro;
}

// ─── Observaciones (bitácora) ───────────────────────────────────────────────
// Log de solo agregar: cada nota queda registrada con fecha, nunca se
// sobrescribe la anterior — así se arma la bitácora completa.
function getObservaciones() { return readJson(OBSERVACIONES_FILE, []); }
function observacionesDeAsignacion(assignmentId) {
  return getObservaciones()
    .filter(o => o.assignmentId === assignmentId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
function addObservacion(assignmentId, texto) {
  if (!getAsignacionById(assignmentId)) throw err('ASSIGNMENT_NOT_FOUND');
  if (!texto || !texto.trim()) throw err('EMPTY_OBSERVATION');
  const entry = { id: crypto.randomUUID(), assignmentId, texto: texto.trim(), createdAt: new Date().toISOString() };
  const list = getObservaciones();
  list.push(entry);
  writeJson(OBSERVACIONES_FILE, list);
  return entry;
}

// Índices por assignmentId para no recorrer TODA la asistencia/bitácora por
// cada turno del día (antes: O(turnos × historial) — se notaba al marcar
// asistencia en tiendas con mucho historial acumulado en la temporada).
function indiceAsistencia() {
  const m = new Map();
  for (const a of getAsistencias()) m.set(a.assignmentId, a);
  return m;
}
function indiceObservaciones() {
  const m = new Map();
  for (const o of getObservaciones()) {
    if (!m.has(o.assignmentId)) m.set(o.assignmentId, []);
    m.get(o.assignmentId).push(o);
  }
  for (const lista of m.values()) lista.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return m;
}

// Lista de asistencia de un día (y opcionalmente una tienda): solo turnos
// ACTIVOS de esa fecha, con su estado de asistencia y su bitácora.
function listAsistenciaDia({ storeId, date }) {
  if (!date) throw err('INVALID_DATE');
  const asistenciaPorId = indiceAsistencia();
  const observacionesPorId = indiceObservaciones();
  // Índices construidos UNA sola vez. Antes se llamaba getSlotById()/
  // getTiendaById() por cada asignación activa de toda la historia, y cada
  // una de esas reconstruía la lista completa de slots y tiendas desde disco
  // (O(n²), más lento mientras más historial). Con los Map el lookup es O(1).
  const slotsPorId = new Map(getSlots().map(s => [s.id, s]));
  const tiendasPorId = new Map(getTiendas().map(t => [t.id, t]));
  return getAsignaciones()
    .filter(a => a.status === 'ACTIVE')
    .map(a => {
      const slot = slotsPorId.get(a.slotId);
      if (!slot || slot.date !== date) return null;
      if (storeId && slot.storeId !== storeId) return null;
      const tienda = tiendasPorId.get(slot.storeId);
      const asistencia = asistenciaPorId.get(a.id) || null;
      return {
        assignmentId: a.id,
        karrierRut: a.karrierRut,
        karrierName: a.karrierName,
        role: a.role || null,
        storeId: slot.storeId,
        storeName: tienda?.name || '—',
        date: slot.date,
        shiftType: slot.shiftType,
        startTime: slot.startTime,
        endTime: slot.endTime,
        asistio: asistencia ? asistencia.asistio : null,
        hora: asistencia ? (asistencia.hora || null) : null,
        observaciones: observacionesPorId.get(a.id) || [],
      };
    })
    .filter(Boolean)
    .sort((a, b) => (a.storeName + a.shiftType + a.karrierName).localeCompare(b.storeName + b.shiftType + b.karrierName));
}

// Bitácora completa para exportar: una fila por cada turno agendado (activo)
// dentro del rango, con su estado de asistencia, hora y observaciones —
// opcionalmente filtrada por tienda y/o rango de fechas. No se limita a los
// turnos que tengan alguna observación, para que la asistencia y la hora
// queden siempre reflejadas en el archivo.
function listBitacora({ storeId, dateFrom, dateTo } = {}) {
  const asistenciaPorId = indiceAsistencia();
  const observacionesPorId = indiceObservaciones();
  // Mismos índices O(1) que en listAsistenciaDia — evita el O(n²) de rearmar
  // slots y tiendas por cada fila (clave en el export, que recorre todo el
  // historial y puede generar miles de filas).
  const slotsPorId = new Map(getSlots().map(s => [s.id, s]));
  const tiendasPorId = new Map(getTiendas().map(t => [t.id, t]));
  return getAsignaciones()
    .filter(a => a.status === 'ACTIVE')
    .map(a => {
      const slot = slotsPorId.get(a.slotId);
      if (!slot) return null;
      if (storeId && slot.storeId !== storeId) return null;
      if (dateFrom && slot.date < dateFrom) return null;
      if (dateTo && slot.date > dateTo) return null;
      const tienda = tiendasPorId.get(slot.storeId);
      const asistencia = asistenciaPorId.get(a.id) || null;
      const observaciones = observacionesPorId.get(a.id) || [];
      return {
        assignmentId: a.id,
        karrierName: a.karrierName,
        karrierRut: a.karrierRut,
        role: a.role || null,
        storeName: tienda?.name || '—',
        date: slot.date,
        shiftType: slot.shiftType,
        asistio: asistencia ? asistencia.asistio : null,
        hora: asistencia ? (asistencia.hora || null) : null,
        texto: observaciones.map(o => o.texto).join(' | '),
        createdAt: asistencia?.updatedAt || a.createdAt,
      };
    })
    .filter(Boolean)
    .sort((a, b) => (a.date + a.storeName + a.karrierName).localeCompare(b.date + b.storeName + b.karrierName));
}

module.exports = {
  SHIFT_TYPES, ROLES, horarioDeTurno,
  normalizarRut, soloDigitosRut, mismoRut, dvRutValido,
  normalizarRolPorCliente, determinarRolKarrier, cuposDisponibles,
  getSettings, saveSettings,
  getTiendas, getTiendaById, saveTienda, deleteTienda,
  getKarriers, getKarrierByRut, saveKarrier, deleteKarrier, ensureKarrier,
  getSlots, getSlotById, saveSlot, deleteSlot, createSlot, generarSemana, generarRango,
  indiceAsignacionesActivasPorSlot,
  getAsignaciones, getAsignacionById, listAsignaciones,
  tomarTurno, cancelarTurno, reasignarTurno, getAuditoria,
  disponibilidadTienda, disponibilidadTiendaCompleta, misTurnos, coberturaTienda, coberturaGeneral, dashboardKpis,
  slotConInfo,
  getAsistencias, getAsistenciaByAssignment, setAsistencia, setAsistenciaHora, capacitacionRealizada,
  getObservaciones, observacionesDeAsignacion, addObservacion,
  listAsistenciaDia, listBitacora,
  ERRORES,
};
