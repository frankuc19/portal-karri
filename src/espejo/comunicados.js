// Espejo de Onboarding › Comunicados en Supabase (schema campanas).
//   templates.json → campanas.plantillas (comunicados propios, con su HTML)
//   campaigns.json → campanas.campanas + campanas.campana_destinatarios
//                    (una fila por contacto de cada envío)
const { crearEspejo } = require('./motor');
const { EPOCH, uuidDe, ts, extraDe, entero } = require('./util');
const { buscarValor } = require('../onboarding/emailService');

const store = () => require('../onboarding/campaigns');    // diferido: campaigns avisa a este módulo
const CANALES = ['email', 'whatsapp'];
const txt = v => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim());
const valor = (row, ...claves) => { for (const c of claves) { const v = txt(buscarValor(row, c)); if (v) return v; } return null; };
const ESTADO_DEST = { completed: 'enviado', failed: 'fallido' };   // el envío es todo o nada

function construir() {
  const t = { plantillas: new Map(), campanas: new Map(), destinatarios: new Map() };
  for (const p of store().getTemplates()) {
    if (!p || !p.id) continue;
    const id = uuidDe(p.id);
    t.plantillas.set(id, {
      id, nombre: String(p.name || '(sin nombre)'), canal: CANALES.includes(p.channel) ? p.channel : 'email',
      asunto: txt(p.subject), cuerpo: String(p.html ?? ''),
      creado_at: ts(p.createdAt) || EPOCH, actualizado_at: ts(p.updatedAt) || ts(p.createdAt) || EPOCH,
      extra: extraDe(p, ['id', 'name', 'channel', 'subject', 'html', 'createdAt', 'updatedAt'], id !== p.id ? { idOriginal: p.id } : {}),
    });
  }

  for (const c of store().getCampaigns()) {
    if (!c || !c.id) continue;
    const id = uuidDe(c.id);
    const contactos = Array.isArray(c.contacts) ? c.contacts : [];
    const plantilla = c.config?.templateId ? uuidDe(c.config.templateId) : null;
    const stats = c.stats || {};
    t.campanas.set(id, {
      id, nombre: String(c.name || '(sin nombre)'), canal: CANALES.includes(c.type) ? c.type : 'email',
      estado: String(c.status || 'sending'), plantilla_id: plantilla && t.plantillas.has(plantilla) ? plantilla : null,
      config: c.config ?? null, total: entero(stats.total ?? contactos.length, 0, 2147483647) ?? 0,
      enviados: entero(stats.sent, 0, 2147483647) ?? 0, fallidos: entero(stats.failed, 0, 2147483647) ?? 0,
      creado_por: null, creado_at: ts(c.createdAt) || EPOCH,
      extra: extraDe(c, ['id', 'name', 'type', 'status', 'config', 'createdAt', 'contacts', 'contactEmails', 'openedEmails', 'clickedEmails'],
        { ...(id !== c.id ? { idOriginal: c.id } : {}), ...(c.type && !CANALES.includes(c.type) ? { tipoOriginal: c.type } : {}) }),
    });
    const abrieron = new Set((c.openedEmails || []).map(e => String(e).toLowerCase()));
    const clicks = new Set((c.clickedEmails || []).map(e => String(e).toLowerCase()));
    contactos.forEach((row, i) => {
      if (!row || typeof row !== 'object') return;
      const correo = valor(row, 'correo', 'email', 'mail');
      const clave = (correo || '').toLowerCase();
      const origen = `${c.id}|${i}`;
      t.destinatarios.set(origen, {
        origen_id: origen, campana_id: id, karrier_id: null,
        nombre: valor(row, 'nombre', 'name'), correo,
        telefono: valor(row, 'telefono', 'celular', 'phone', 'whatsapp', 'fono'),
        datos: row, estado: ESTADO_DEST[c.status] || 'pendiente', error: null,
        enviado_at: null, abierto_at: null, click_at: null, leido_at: null,
        extra: clave && (abrieron.has(clave) || clicks.has(clave)) ? { abrio: abrieron.has(clave), click: clicks.has(clave) } : null,
      });
    });
  }
  return t;
}

const espejo = crearEspejo({
  nombre: 'Comunicados',
  variableOff: 'ESPEJO_COMUNICADOS',
  tablas: {
    plantillas:    { schema: 'campanas', tabla: 'plantillas',            pk: ['id'], borrar: true },
    campanas:      { schema: 'campanas', tabla: 'campanas',              pk: ['id'], borrar: true },
    destinatarios: { schema: 'campanas', tabla: 'campana_destinatarios', pk: ['origen_id'], borrar: true, padre: { tabla: 'campanas', columna: 'campana_id' } },
  },
  construir,
});

module.exports = espejo;
