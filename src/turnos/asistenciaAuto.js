// Asistencia automática: cruza los turnos tomados (Turnos) con la producción
// (EDP, ver src/kpis). Si un Karrier tiene producción el día de su turno, se
// considera que asistió; si no tiene, que no asistió.
//
// - La marca MANUAL (pestaña Asistencia) siempre manda sobre la automática.
// - La producción no trae RUT: se cruza RUT → ficha en Altas → nombre /
//   patente / correo → operador del EDP (mismo criterio que KPIs).
// - Solo hay producción de los clientes que trae el EDP (hoy Walmart): en las
//   demás tiendas la asistencia automática queda "Sin datos".
// - El EDP llega con atraso: los turnos posteriores a la última fecha cargada
//   quedan "Pendiente", y la regla de los 7 días se cuenta hasta esa fecha.
const store = require('./turnosStore');
const altasStore = require('../onboarding/altasStore');
const produccionStore = require('../kpis/produccionStore');
const { normNombre, normPatente, normCorreo, diasEntre } = require('../kpis/norm');

const DIAS_LIMITE = 7;       // más de 7 días sin asistir → "No asiste"
const VENTANA_EVAL = 30;     // se evalúa a quien tomó turnos en los últimos 30 días
const TIPOS = ['AM', 'PM', 'FULL', 'CAPACITACION'];
const ROLES = ['Picker', 'Shopper', 'Driver'];

const AUTO_LABEL = {
  ASISTIO: 'Con producción',
  NO_ASISTIO: 'Sin producción',
  PENDIENTE: 'Pendiente (EDP aún no llega)',
  SIN_DATOS: 'Sin datos de producción',
  SIN_CRUCE: 'No encontrado en producción',
};
const ESTADO_LABEL = {
  ASISTE: 'Asiste',
  NO_ASISTE: 'No asiste',
  SIN_ASISTENCIAS: 'Sin asistencias aún',
  SIN_CRUCE: 'No encontrado en producción',
};

function sumarDias(iso, n) {
  const d = new Date(iso + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// ── Índice de producción (se recalcula solo cuando cambia el EDP) ───────────
let _memo = { clave: null, idx: null };
function indiceProduccion() {
  const prod = produccionStore.getProduccion();
  if (!prod || !prod.dims || !prod.grano) return null;
  const clave = prod.actualizadoAt || 'x';
  if (_memo.clave === clave) return _memo.idx;

  const { operadores, tiendas, fechas, clientes } = prod.dims;
  const dias = new Map();   // opIdx -> Map(fecha -> { pedidos, tiendas:Set })
  const ultima = new Map(); // opIdx -> última fecha con producción
  for (const g of prod.grano) {
    const [op, , , tie, fec, ped] = g;
    const f = fechas[fec];
    if (!f) continue;
    if (!dias.has(op)) dias.set(op, new Map());
    const m = dias.get(op);
    const d = m.get(f) || { pedidos: 0, tiendas: new Set() };
    d.pedidos += ped || 0;
    if (tiendas[tie] && tiendas[tie] !== '—') d.tiendas.add(tiendas[tie]);
    m.set(f, d);
    if (!ultima.has(op) || f > ultima.get(op)) ultima.set(op, f);
  }
  // Llaves de cruce; una patente/correo compartida por 2 operadores es ambigua.
  const porNombre = new Map(), porPatente = new Map(), porCorreo = new Map();
  const marcar = (map, k, i) => { if (!k) return; if (!map.has(k)) map.set(k, i); else if (map.get(k) !== i) map.set(k, null); };
  operadores.forEach((o, i) => {
    porNombre.set(o.key, i);
    (o.patentes || []).forEach(p => marcar(porPatente, p, i));
    (o.correos || []).forEach(c => marcar(porCorreo, c, i));
  });
  const clientesProd = (clientes || []).map(c => String(c || '').toUpperCase().split(/\s+/)[0]).filter(c => c && c !== '—');

  const idx = { dias, ultima, porNombre, porPatente, porCorreo, clientesProd, rango: prod.rango || {}, actualizadoAt: prod.actualizadoAt || null };
  _memo = { clave, idx };
  return idx;
}

// Última fecha con producción de un operador hasta `ref` (inclusive).
function ultimaProdHasta(idx, op, ref) {
  const m = idx.dias.get(op);
  if (!m) return null;
  let mejor = null;
  for (const f of m.keys()) if (f <= ref && (!mejor || f > mejor)) mejor = f;
  return mejor;
}

// ¿La producción cubre esta tienda? (EDP de Walmart cubre Walmart y Lider)
function tiendaCubierta(nombre, idx) {
  const n = String(nombre || '').toUpperCase();
  return idx.clientesProd.some(c => n.includes(c) || (c === 'WALMART' && n.includes('LIDER')));
}

function crearCruce(idx) {
  const altasPorRut = new Map();
  for (const a of altasStore.getAltas()) if (a.rutKey && !altasPorRut.has(a.rutKey)) altasPorRut.set(a.rutKey, a);
  const cache = new Map();
  return function opDe(rut, nombre) {
    const key = store.soloDigitosRut(rut);
    if (cache.has(key)) return cache.get(key);
    let op = null;
    if (idx) {
      const alta = altasPorRut.get(key);
      const intentos = [
        () => alta && idx.porNombre.get(normNombre(alta.nombre)),
        () => idx.porNombre.get(normNombre(nombre)),
        () => alta && idx.porPatente.get(normPatente(alta.patente)),
        () => alta && idx.porCorreo.get(normCorreo(alta.correo)),
      ];
      for (const f of intentos) { const v = f(); if (v !== undefined && v !== null) { op = v; break; } }
    }
    cache.set(key, op);
    return op;
  };
}

function contexto() {
  const idx = indiceProduccion();
  const slots = new Map(store.getSlots().map(s => [s.id, s]));
  const tiendas = new Map(store.getTiendas().map(t => [t.id, t]));
  const manual = new Map(store.getAsistencias().map(a => [a.assignmentId, a]));
  return { idx, slots, tiendas, manual, opDe: crearCruce(idx) };
}

// Resultado automático de una asignación según la producción.
function autoDe(a, slot, tienda, ctx) {
  const { idx } = ctx;
  if (!idx || !tiendaCubierta(tienda?.name, idx)) return { auto: 'SIN_DATOS' };
  if (idx.rango.hasta && slot.date > idx.rango.hasta) return { auto: 'PENDIENTE' };
  if (idx.rango.desde && slot.date < idx.rango.desde) return { auto: 'SIN_DATOS' };
  const op = ctx.opDe(a.karrierRut, a.karrierName);
  if (op === null) return { auto: 'SIN_CRUCE' };
  const d = idx.dias.get(op)?.get(slot.date);
  return d ? { auto: 'ASISTIO', pedidos: d.pedidos, tiendasProd: [...d.tiendas] } : { auto: 'NO_ASISTIO' };
}

function filaDe(a, ctx) {
  const slot = ctx.slots.get(a.slotId);
  if (!slot) return null;
  const tienda = ctx.tiendas.get(slot.storeId);
  const m = ctx.manual.get(a.id);
  const manual = m && (m.asistio === true || m.asistio === false) ? m.asistio : null;
  const r = autoDe(a, slot, tienda, ctx);
  const efectiva = manual !== null ? manual : r.auto === 'ASISTIO' ? true : r.auto === 'NO_ASISTIO' ? false : null;
  return {
    assignmentId: a.id,
    karrierRut: store.normalizarRut(a.karrierRut),
    karrierName: a.karrierName,
    role: a.role || null,
    storeId: slot.storeId,
    storeName: tienda?.name || '—',
    date: slot.date,
    shiftType: slot.shiftType,
    startTime: slot.startTime,
    endTime: slot.endTime,
    manual,
    hora: m?.hora || null,
    auto: r.auto,
    autoLabel: AUTO_LABEL[r.auto],
    pedidos: r.pedidos || 0,
    tiendasProd: r.tiendasProd || [],
    efectiva,
    fuente: manual !== null ? 'manual' : efectiva !== null ? 'produccion' : null,
  };
}

function infoProduccion(idx) {
  return idx ? { desde: idx.rango.desde || null, hasta: idx.rango.hasta || null, actualizadoAt: idx.actualizadoAt, clientes: idx.clientesProd } : null;
}

// Asignaciones activas (opcionalmente filtradas) con su asistencia efectiva.
function filasAsistencia({ desde, hasta, storeId, role } = {}) {
  const ctx = contexto();
  const filas = [];
  for (const a of store.getAsignaciones()) {
    if (a.status !== 'ACTIVE') continue;
    if (role && a.role !== role) continue;
    const slot = ctx.slots.get(a.slotId);
    if (!slot) continue;
    if (desde && slot.date < desde) continue;
    if (hasta && slot.date > hasta) continue;
    if (storeId && slot.storeId !== storeId) continue;
    const f = filaDe(a, ctx);
    if (f) filas.push(f);
  }
  filas.sort((x, y) => (x.date + x.storeName + x.shiftType + x.karrierName).localeCompare(y.date + y.storeName + y.shiftType + y.karrierName));
  return { produccion: infoProduccion(ctx.idx), filas };
}

// Totales general / por turno / por rol / turno × rol.
function resumir(filas) {
  const vacio = () => ({ agendados: 0, asistieron: 0, noAsistieron: 0, sinDato: 0, pct: null });
  const sumar = (o, f) => { o.agendados++; if (f.efectiva === true) o.asistieron++; else if (f.efectiva === false) o.noAsistieron++; else o.sinDato++; };
  const general = vacio();
  const porTurno = Object.fromEntries(TIPOS.map(t => [t, vacio()]));
  const porRol = Object.fromEntries([...ROLES, 'Sin rol'].map(r => [r, vacio()]));
  const matriz = Object.fromEntries(TIPOS.map(t => [t, Object.fromEntries([...ROLES, 'Sin rol'].map(r => [r, vacio()]))]));
  let manual = 0, automatica = 0;
  for (const f of filas) {
    const t = TIPOS.includes(f.shiftType) ? f.shiftType : null;
    const r = ROLES.includes(f.role) ? f.role : 'Sin rol';
    sumar(general, f); sumar(porRol[r], f);
    if (t) { sumar(porTurno[t], f); sumar(matriz[t][r], f); }
    if (f.fuente === 'manual') manual++; else if (f.fuente === 'produccion') automatica++;
  }
  const pct = o => { const base = o.asistieron + o.noAsistieron; o.pct = base ? Math.round((o.asistieron / base) * 100) : null; };
  pct(general); Object.values(porTurno).forEach(pct); Object.values(porRol).forEach(pct);
  Object.values(matriz).forEach(row => Object.values(row).forEach(pct));
  return { general, porTurno, porRol, matriz, fuentes: { manual, automatica } };
}

// Estado por Karrier con la regla de los 7 días. Se evalúa a quien tomó al
// menos un turno en una tienda con producción en los últimos 30 días (hasta
// la última fecha del EDP). Es solo una marca: no bloquea la toma de turnos.
//
// Filtros opcionales { desde, hasta, storeId, role }: muestran solo a los
// Karriers que tomaron un turno de esa tienda/rol entre esas fechas; sus
// contadores (30 días) también se limitan a esa tienda/rol. La regla de 7 días
// sigue contando hasta la última fecha del EDP (o "hasta", si es anterior) y
// la última asistencia vale en cualquier tienda.
function estadosKarriers({ desde = null, hasta = null, storeId = null, role = null } = {}) {
  const ctx = contexto();
  const { idx } = ctx;
  if (!idx || !idx.rango.hasta) return { produccion: infoProduccion(idx), referencia: null, karriers: [] };
  const conFiltro = Boolean(desde || hasta || storeId || role);
  const ref = hasta && hasta < idx.rango.hasta ? hasta : idx.rango.hasta;
  const inicio = sumarDias(ref, -VENTANA_EVAL);
  const coincideFiltro = (a, slot) => (!storeId || slot.storeId === storeId) && (!role || a.role === role);

  const porRut = new Map();
  const ultimaManual = new Map(); // rut -> última fecha marcada "Sí" a mano (hasta ref)
  const candidatos = new Map();   // rut -> { a, slot } del turno más reciente que calza con el filtro
  for (const a of store.getAsignaciones()) {
    if (a.status !== 'ACTIVE') continue;
    const slot = ctx.slots.get(a.slotId);
    if (!slot) continue;
    const key = store.soloDigitosRut(a.karrierRut);
    const tienda = ctx.tiendas.get(slot.storeId);
    const cubierta = tiendaCubierta(tienda?.name, idx);
    if (conFiltro && cubierta && coincideFiltro(a, slot)
      && (!desde || slot.date >= desde) && (!hasta || slot.date <= hasta)) {
      const c = candidatos.get(key);
      if (!c || slot.date > c.slot.date) candidatos.set(key, { a, slot, tienda });
    }
    if (slot.date > ref) continue;
    const m = ctx.manual.get(a.id);
    if (m && m.asistio === true && (!ultimaManual.has(key) || slot.date > ultimaManual.get(key))) ultimaManual.set(key, slot.date);
    if (slot.date < inicio || !cubierta || !coincideFiltro(a, slot)) continue;
    const f = filaDe(a, ctx);
    let k = porRut.get(key);
    if (!k) { k = { rut: f.karrierRut, nombre: a.karrierName, rol: a.role || null, turnos: 0, asistidos: 0, noAsistidos: 0, primerTurno: slot.date, ultimoTurno: slot.date, ultimaTienda: f.storeName }; porRut.set(key, k); }
    k.turnos++;
    if (f.efectiva === true) k.asistidos++; else if (f.efectiva === false) k.noAsistidos++;
    if (slot.date < k.primerTurno) k.primerTurno = slot.date;
    if (slot.date >= k.ultimoTurno) { k.ultimoTurno = slot.date; k.ultimaTienda = f.storeName; if (a.role) k.rol = a.role; }
  }

  // Con filtro: solo los candidatos. Los que tomaron turno en el rango pero
  // ninguno en los 30 días evaluables (p. ej. solo turnos posteriores al EDP)
  // entran igual, con contadores en 0.
  let lista;
  if (conFiltro) {
    lista = [];
    for (const [key, c] of candidatos) {
      const k = porRut.get(key) || { rut: store.normalizarRut(c.a.karrierRut) || c.a.karrierRut, nombre: c.a.karrierName, rol: c.a.role || null, turnos: 0, asistidos: 0, noAsistidos: 0, primerTurno: c.slot.date, ultimoTurno: c.slot.date, ultimaTienda: c.tienda?.name || '—' };
      lista.push([key, k]);
    }
  } else lista = [...porRut];

  const karriers = [];
  for (const [key, k] of lista) {
    const op = ctx.opDe(k.rut, k.nombre);
    const ultProdRaw = op !== null ? idx.ultima.get(op) || null : null;
    const ultProd = ultProdRaw && ultProdRaw <= ref ? ultProdRaw : (ultProdRaw ? ultimaProdHasta(idx, op, ref) : null);
    const ultMan = ultimaManual.get(key) || null;
    const ultima = [ultProd, ultMan].filter(Boolean).sort().pop() || null;
    let estado, dias;
    if (ultima) { dias = diasEntre(ultima, ref); estado = dias > DIAS_LIMITE ? 'NO_ASISTE' : 'ASISTE'; }
    else if (op === null) { dias = null; estado = 'SIN_CRUCE'; }
    else if (k.primerTurno > ref) { dias = null; estado = 'SIN_ASISTENCIAS'; }
    else { dias = diasEntre(k.primerTurno, ref); estado = dias > DIAS_LIMITE ? 'NO_ASISTE' : 'SIN_ASISTENCIAS'; }
    karriers.push({ ...k, estado, estadoLabel: ESTADO_LABEL[estado], ultimaAsistencia: ultima, diasSinAsistir: dias });
  }
  karriers.sort((a, b) => (b.diasSinAsistir ?? -1) - (a.diasSinAsistir ?? -1) || a.nombre.localeCompare(b.nombre));
  return { produccion: infoProduccion(idx), referencia: ref, diasLimite: DIAS_LIMITE, ventana: VENTANA_EVAL, karriers };
}

module.exports = { filasAsistencia, resumir, estadosKarriers, AUTO_LABEL, ESTADO_LABEL, DIAS_LIMITE };
