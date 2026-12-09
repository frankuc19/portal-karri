// Espejo de Capacitación › LMS en Supabase (schema lms).
//   lms_contenido.json   → lms.lms_modulos (+ colores/nombres de cada convenio
//                          en admin.configuracion, clave 'lms_convenios')
//   lms_conductores.json → lms.lms_conductores (RUT → convenio)
//   lms_progreso.json    → lms.lms_progreso (avance por RUT y módulo)
//   lms_logs.json        → lms.lms_intentos (historial: el portal guarda los
//                          últimos 2000, Supabase los conserva todos)
const fs = require('fs');
const path = require('path');
const { crearEspejo } = require('./motor');
const { EPOCH, uuidDe, sha1, ts, fechaHoraChile, extraDe, entero, clienteDe, normTexto } = require('./util');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '../../data');
function leer(nombre, vacio) {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, nombre), 'utf8')); } catch { return vacio; }
}
const uuidModulo = codigo => uuidDe('lms-modulo:' + codigo);
const videoDe = m => (m.ytId ? `https://www.youtube.com/watch?v=${m.ytId}`
  : m.driveId ? `https://drive.google.com/file/d/${m.driveId}/view` : null);

function construir() {
  const t = { modulos: new Map(), conductores: new Map(), progreso: new Map(), intentos: new Map(), configuracion: new Map() };
  const contenido = leer('lms_contenido.json', {});
  const convenios = {};
  const modPorTitulo = new Map();       // "convenio|título" → uuid (para enlazar los intentos)
  Object.entries(contenido || {}).forEach(([conv, c], orden) => {
    if (!c || typeof c !== 'object') return;
    const { modules, ...meta } = c;
    convenios[conv] = { ...meta, orden };
    (Array.isArray(modules) ? modules : []).forEach((m, i) => {
      if (!m || !m.id) return;
      const id = uuidModulo(m.id);
      t.modulos.set(id, {
        id, cliente_id: clienteDe(conv), orden: i, titulo: String(m.title || '(sin título)'),
        video_url: videoDe(m), preguntas: Array.isArray(m.questions) ? m.questions : [], activo: true,
        extra: extraDe(m, ['id', 'title', 'questions'], { convenio: conv, idOriginal: m.id }),
      });
      for (const nombreConv of [conv, meta.name]) modPorTitulo.set(normTexto(nombreConv) + '|' + normTexto(m.title), id);
    });
  });
  t.configuracion.set('lms_convenios', { clave: 'lms_convenios', valor: convenios });

  for (const [rut, conv] of Object.entries(leer('lms_conductores.json', {}) || {})) {
    if (!String(rut).trim()) continue;
    t.conductores.set(rut, { rut, karrier_id: null, cliente_id: clienteDe(conv), extra: { convenio: conv } });
  }

  for (const [rut, p] of Object.entries(leer('lms_progreso.json', {}) || {})) {
    if (!p || typeof p !== 'object') continue;
    // Claves con "_" (ej. _completadoEn) son del curso completo: van en extra de cada módulo.
    const curso = Object.fromEntries(Object.entries(p).filter(([k]) => k.startsWith('_')).map(([k, v]) => [k.slice(1), v]));
    for (const [codigo, v] of Object.entries(p)) {
      if (codigo.startsWith('_') || !v || typeof v !== 'object') continue;
      const id = uuidModulo(codigo);
      t.progreso.set(`${rut}|${codigo}`, {
        rut, modulo_codigo: codigo, modulo_id: t.modulos.has(id) ? id : null,
        completado: !!v.passed, puntaje: entero(v.score),
        actualizado_at: ts(v.fechaAprobacion) || ts(p._completadoEn) || EPOCH,
        extra: extraDe(v, ['passed', 'score'], { curso: Object.keys(curso).length ? curso : undefined }),
      });
    }
  }

  // Intentos: no tienen id; se identifican por su contenido (+ n° de repetición,
  // contando desde el más antiguo, para no confundir dos intentos idénticos).
  const logs = leer('lms_logs.json', []);
  const vistos = new Map();
  for (const l of (Array.isArray(logs) ? logs : []).slice().reverse()) {
    if (!l || typeof l !== 'object') continue;
    const base = sha1(JSON.stringify([l.rut, l.conv, l.mod, l.attempt, l.fecha, l.score, l.passed]));
    const n = (vistos.get(base) || 0) + 1;
    vistos.set(base, n);
    const origen = n === 1 ? base : `${base}#${n}`;
    t.intentos.set(origen, {
      origen_id: origen, rut: String(l.rut ?? ''),
      modulo_id: modPorTitulo.get(normTexto(l.conv) + '|' + normTexto(l.mod)) || null,
      puntaje: entero(l.score), aprobado: typeof l.passed === 'boolean' ? l.passed : null,
      respuestas: l.respuestas ?? null, creado_at: fechaHoraChile(l.fecha) || EPOCH,
      extra: extraDe(l, ['rut', 'score', 'passed', 'respuestas'], { convenio: l.conv, modulo: l.mod }),
    });
  }
  return t;
}

const espejo = crearEspejo({
  nombre: 'LMS',
  variableOff: 'ESPEJO_LMS',
  tablas: {
    modulos:       { schema: 'lms',   tabla: 'lms_modulos',     pk: ['id'], borrar: true },
    conductores:   { schema: 'lms',   tabla: 'lms_conductores', pk: ['rut'], borrar: true },
    progreso:      { schema: 'lms',   tabla: 'lms_progreso',    pk: ['rut', 'modulo_codigo'], borrar: true },
    intentos:      { schema: 'lms',   tabla: 'lms_intentos',    pk: ['origen_id'], historial: true },
    configuracion: { schema: 'admin', tabla: 'configuracion',   pk: ['clave'], filtroConteo: q => q.eq('clave', 'lms_convenios') },
  },
  construir,
});

module.exports = espejo;
