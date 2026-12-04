// Variables {{nombre}}, {{ Nombre Completo }}, {{tienda}}… Se busca la
// columna exacta y, si no existe, la misma sin distinguir mayúsculas, tildes
// ni espacios. Las que no tienen columna se dejan tal cual.
const VAR_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;
const claveVar = k => String(k).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

function buscarValor(variables, key) {
  if (Object.prototype.hasOwnProperty.call(variables, key)) return variables[key];
  const c = claveVar(key);
  for (const k of Object.keys(variables)) if (claveVar(k) === c) return variables[k];
  return undefined;
}

function personalize(template, variables) {
  return template.replace(VAR_RE, (m, key) => {
    const v = buscarValor(variables || {}, key);
    return v !== undefined && v !== null ? String(v) : m;
  });
}

function extractVariables(template) {
  const out = new Set();
  for (const m of String(template).matchAll(VAR_RE)) out.add(m[1]);
  return [...out];
}

async function sendViaWebhook(webhookUrl, payload) {
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Webhook respondió ${res.status}: ${res.statusText}`);
  return res.json().catch(() => ({}));
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

module.exports = { personalize, extractVariables, buscarValor, sendViaWebhook, sleep };
