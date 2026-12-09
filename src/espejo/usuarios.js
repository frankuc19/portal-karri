// Espejo de Perfiles › Usuarios en Supabase (schema admin).
//   users.json → admin.usuarios + admin.usuario_secciones
// Las contraseñas viajan solo como hash (scrypt con sal). Las antiguas que
// aún estén en texto plano se envían como SHA-256, formato que el portal ya
// acepta al iniciar sesión, nunca en texto plano.
// Las sesiones (sessions.json) no se copian: duran 8 horas y se renuevan solas.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { crearEspejo } = require('./motor');
const { EPOCH, uuidDe, ts, extraDe } = require('./util');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '../../data');
const USERS_PATH = path.join(DATA_DIR, 'users.json');
const SECCIONES = ['onboarding', 'operaciones', 'kpis', 'capacitacion', 'turnos', 'agenda', 'perfiles'];
const ROLES = ['admin', 'advanced', 'beginner'];
const HASH_RE = /^(scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}|[0-9a-f]{64})$/;

function leerUsuarios() {
  try { const raw = JSON.parse(fs.readFileSync(USERS_PATH, 'utf8')); return Array.isArray(raw.users) ? raw.users : []; }
  catch { return []; }
}
function hashParaSupabase(p) {
  const s = String(p ?? '');
  if (!s) return null;
  return HASH_RE.test(s) ? s : crypto.createHash('sha256').update(s).digest('hex');
}
// Los ids del portal son Date.now() del momento de creación.
function creadoDe(u) {
  const n = Number(u.id);
  return ts(u.createdAt) || (n > 1.5e12 && n < 4.1e12 ? new Date(n).toISOString() : EPOCH);
}

function construir() {
  const t = { usuarios: new Map(), secciones: new Map() };
  for (const u of leerUsuarios()) {
    if (!u || u.id === undefined || u.id === null) continue;
    const id = uuidDe('usuario:' + u.id);
    const password = hashParaSupabase(u.password);
    if (!password) continue;   // sin contraseña no puede iniciar sesión: no se copia
    const secciones = Array.isArray(u.sections) ? u.sections : [];
    const fuera = secciones.filter(s => !SECCIONES.includes(s));
    t.usuarios.set(id, {
      id, username: String(u.username ?? u.id).trim().slice(0, 64) || String(u.id),
      nombre: String(u.name || u.username || u.id), password_hash: password,
      rol: ROLES.includes(u.role) ? u.role : 'beginner', activo: u.active !== false && u.activo !== false,
      creado_at: creadoDe(u),
      extra: extraDe(u, ['id', 'username', 'name', 'password', 'role', 'active', 'activo', 'sections', 'createdAt'], {
        idOriginal: String(u.id),
        ...(u.role && !ROLES.includes(u.role) ? { rolOriginal: u.role } : {}),
        ...(fuera.length ? { seccionesFuera: fuera } : {}),
      }),
    });
    for (const s of new Set(secciones)) if (SECCIONES.includes(s)) t.secciones.set(`${id}|${s}`, { usuario_id: id, seccion: s });
  }
  return t;
}

const espejo = crearEspejo({
  nombre: 'Usuarios',
  variableOff: 'ESPEJO_USUARIOS',
  tablas: {
    usuarios:  { schema: 'admin', tabla: 'usuarios',          pk: ['id'], borrar: true },
    secciones: { schema: 'admin', tabla: 'usuario_secciones', pk: ['usuario_id', 'seccion'], borrar: true, padre: { tabla: 'usuarios', columna: 'usuario_id' } },
  },
  construir,
});

module.exports = espejo;
