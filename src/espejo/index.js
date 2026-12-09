// Espejos portal → Supabase de todas las secciones.
// Turnos se inicia aparte (necesita su store); acá se agregan Altas, LMS,
// Comunicados y Usuarios, y se expone el estado de todos para validar.
const turnos = require('../turnos/espejoSupabase');

const SECCIONES = {
  altas: () => require('./altas'),
  lms: () => require('./lms'),
  comunicados: () => require('./comunicados'),
  usuarios: () => require('./usuarios'),
};

// Arranque escalonado para no cargar Supabase con todas las pasadas completas a la vez.
function iniciarTodos() {
  Object.values(SECCIONES).forEach((m, i) => m().iniciar({ retrasoMs: 20000 + i * 15000 }));
}

function todos() { return [turnos.espejo, ...Object.values(SECCIONES).map(m => m())]; }

async function compararTodos() {
  const out = [];
  for (const e of todos()) {
    try { out.push(await e.comparar()); } catch (err) { out.push({ seccion: e.nombre, error: err.message }); }
  }
  return out;
}

async function sincronizarTodos() {
  for (const e of todos()) await e.sincronizar();
}

// Aviso de cambio sin romper nunca la escritura que lo llama.
function avisar(seccion) {
  try { SECCIONES[seccion]().cambio(); } catch (e) { console.error(`[Supabase/${seccion}] aviso de cambio falló:`, e.message); }
}

module.exports = { iniciarTodos, compararTodos, sincronizarTodos, avisar };
