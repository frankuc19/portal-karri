// Utilidades de seguridad del portal: hash de contraseñas, límite de intentos
// de login y cabeceras HTTP. Sin dependencias externas (solo node:crypto).
const crypto = require('crypto');

// ─── Contraseñas ──────────────────────────────────────────────────────────────
// scrypt con sal aleatoria por usuario. Formato guardado:
//   scrypt$<sal hex>$<hash hex>
// Formatos antiguos que se siguen aceptando (y se actualizan al entrar):
//   64 hex  → SHA-256 sin sal (versión anterior)
//   otro    → texto plano (legado)
const SCRYPT_KEYLEN = 64;
const MIN_PASSWORD  = 8;

function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(plain), salt, SCRYPT_KEYLEN);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function iguales(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function verifyPassword(stored, plain) {
  if (!stored || plain == null) return false;
  stored = String(stored);
  if (stored.startsWith('scrypt$')) {
    const [, saltHex, hashHex] = stored.split('$');
    if (!saltHex || !hashHex) return false;
    const calc = crypto.scryptSync(String(plain), Buffer.from(saltHex, 'hex'), hashHex.length / 2);
    return crypto.timingSafeEqual(calc, Buffer.from(hashHex, 'hex'));
  }
  if (/^[a-f0-9]{64}$/.test(stored)) {
    return iguales(stored, crypto.createHash('sha256').update(String(plain)).digest('hex'));
  }
  return iguales(stored, plain);
}

function needsRehash(stored) { return !String(stored || '').startsWith('scrypt$'); }

function passwordDebil(plain) {
  if (!plain || String(plain).length < MIN_PASSWORD)
    return `La contraseña debe tener al menos ${MIN_PASSWORD} caracteres`;
  return null;
}

// ─── Límite de intentos ───────────────────────────────────────────────────────
// Tras `max` fallos dentro de `ventanaMs` para la misma clave (IP + usuario),
// bloquea esa clave por `bloqueoMs`. En memoria: se reinicia con el servidor.
function crearLimitador({ max = 5, ventanaMs = 15 * 60e3, bloqueoMs = 15 * 60e3 } = {}) {
  const intentos = new Map();   // clave → { fallos, desde, bloqueadoHasta }
  function limpiar(ahora) {
    if (intentos.size < 5000) return;
    for (const [k, v] of intentos)
      if (v.bloqueadoHasta < ahora && ahora - v.desde > ventanaMs) intentos.delete(k);
  }
  return {
    bloqueado(clave) {
      const v = intentos.get(clave);
      return !!v && v.bloqueadoHasta > Date.now();
    },
    fallo(clave) {
      const ahora = Date.now();
      limpiar(ahora);
      let v = intentos.get(clave);
      if (!v || ahora - v.desde > ventanaMs) v = { fallos: 0, desde: ahora, bloqueadoHasta: 0 };
      v.fallos++;
      if (v.fallos >= max) { v.bloqueadoHasta = ahora + bloqueoMs; v.fallos = 0; v.desde = ahora; }
      intentos.set(clave, v);
    },
    exito(clave) { intentos.delete(clave); },
  };
}

// ─── Tokens de sesión ─────────────────────────────────────────────────────────
// En disco se guarda solo el SHA-256 del token: quien lea sessions.json no
// puede usarlo para entrar.
function hashToken(token) { return crypto.createHash('sha256').update(String(token)).digest('hex'); }

// ─── Cabeceras HTTP ───────────────────────────────────────────────────────────
function cabecerasSeguridad(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
}

module.exports = {
  hashPassword, verifyPassword, needsRehash, passwordDebil, iguales,
  crearLimitador, hashToken, cabecerasSeguridad, MIN_PASSWORD,
};
