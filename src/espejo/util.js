// Utilidades compartidas por los espejos de Supabase.
const crypto = require('crypto');

const EPOCH = new Date(0).toISOString();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// UUID estable a partir de cualquier texto (para ids del portal que no son UUID).
function uuidDe(texto) {
  const s = String(texto ?? '');
  if (UUID_RE.test(s)) return s.toLowerCase();
  const h = crypto.createHash('sha1').update('portal-karri:' + s).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const sha1 = s => crypto.createHash('sha1').update(String(s)).digest('hex');

const hora = v => (/^\d{1,2}:\d{2}(:\d{2})?$/.test(String(v || '').trim()) ? String(v).trim() : null);
const fecha = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null);
const ts = v => { const d = v ? new Date(v) : null; return d && !isNaN(d) ? d.toISOString() : null; };

// Fecha "d/m/aaaa", "d-m-aaaa" o "aaaa-mm-dd" → "aaaa-mm-dd" (o null si no es válida).
function fechaDMA(v) {
  const s = String(v ?? '').trim();
  let a, m, d;
  let r = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (r) [, a, m, d] = r.map(Number);
  else if ((r = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/))) [, d, m, a] = r.map(Number);
  else return null;
  const f = new Date(Date.UTC(a, m - 1, d));
  if (f.getUTCFullYear() !== a || f.getUTCMonth() !== m - 1 || f.getUTCDate() !== d) return null;
  return f.toISOString().slice(0, 10);
}

// Diferencia de Chile continental con UTC (en minutos) para una fecha dada.
function offsetChile(fechaUtc) {
  try {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Santiago', timeZoneName: 'shortOffset' })
      .formatToParts(fechaUtc).find(x => x.type === 'timeZoneName')?.value || '';
    const r = p.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
    return r ? (r[1] === '-' ? -1 : 1) * (Number(r[2]) * 60 + Number(r[3] || 0)) : -180;
  } catch { return -180; }
}
// "09-12-2026 11:22:43 a. m." (hora de Chile, formato es-CL) → ISO UTC.
function fechaHoraChile(v) {
  const r = String(v ?? '').trim().match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap])?\.?\s*m?\.?/i);
  if (!r) return ts(v);
  let [, d, m, a, h, mi, se, ap] = r;
  h = Number(h);
  if (ap) { ap = ap.toLowerCase(); if (ap === 'p' && h < 12) h += 12; if (ap === 'a' && h === 12) h = 0; }
  const local = Date.UTC(Number(a), Number(m) - 1, Number(d), h, Number(mi), Number(se || 0));
  if (isNaN(local)) return null;
  return new Date(local - offsetChile(new Date(local)) * 60000).toISOString();
}

// Campos del objeto que no se mapearon a columnas → jsonb "extra" (o null).
function extraDe(obj, usados, agregar = {}) {
  const out = {};
  for (const [k, v] of Object.entries(agregar)) if (v !== undefined) out[k] = v;
  for (const [k, v] of Object.entries(obj || {})) if (!usados.includes(k) && v !== undefined) out[k] = v;
  return Object.keys(out).length ? out : null;
}

const entero = (v, min = -32768, max = 32767) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && v !== null && v !== '' ? Math.min(max, Math.max(min, n)) : null;
};

// Clientes de turnos.clientes (catálogo fijo cargado por el esquema).
const CLIENTES = [
  [4, 'santa_isabel', ['santa isabel', 'santaisabel']],
  [9, 'mercadolibre', ['mercado libre', 'mercadolibre', 'meli']],
  [3, 'jumbo', ['jumbo']],
  [5, 'tottus', ['tottus']],
  [6, 'falabella', ['falabella']],
  [7, 'unimarc', ['unimarc']],
  [8, 'alvi', ['alvi']],
  [1, 'walmart', ['walmart', 'lider']],
  [2, 'cenco', ['cencosud', 'cenco']],
];
const normTexto = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
// Texto libre ("Driver Falabella", "walmartpicker") → id de cliente o null.
function clienteDe(texto) {
  const t = normTexto(texto);
  if (!t) return null;
  for (const [id, codigo, nombres] of CLIENTES)
    if (t === codigo || t.startsWith(codigo) || nombres.some(n => t.includes(n))) return id;
  return null;
}

module.exports = { EPOCH, UUID_RE, uuidDe, sha1, hora, fecha, ts, fechaDMA, fechaHoraChile, extraDe, entero, clienteDe, normTexto };
