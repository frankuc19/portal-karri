// "Mis comunicados": plantillas HTML propias para el email masivo.
// Cada una guarda nombre, asunto sugerido y el HTML completo del correo.
const { Router, json } = require('express');
const { v4: uuidv4 } = require('uuid');
const { getTemplates, saveTemplate, updateTemplate, deleteTemplate, getTemplateById } = require('./campaigns');
const { extractVariables } = require('./emailService');

const MAX_HTML = 2 * 1024 * 1024; // 2 MB: más que eso no lo aceptan bien los clientes de correo

const router = Router();
router.use(json({ limit: '3mb' }));

function resumen(t) {
  return {
    id: t.id, name: t.name, subject: t.subject || '',
    createdAt: t.createdAt, updatedAt: t.updatedAt || t.createdAt,
    createdBy: t.createdBy || null,
    bytes: Buffer.byteLength(t.html || ''),
    variables: extractVariables(t.html || ''),
  };
}

function validar({ name, html, subject }) {
  if (!name || !String(name).trim()) return 'Ponle un nombre al comunicado';
  if (String(name).trim().length > 120) return 'El nombre es muy largo (máximo 120 caracteres)';
  if (!html || !String(html).trim()) return 'El comunicado no tiene contenido';
  if (Buffer.byteLength(String(html)) > MAX_HTML) return 'El HTML pesa más de 2 MB; usa imágenes por URL en vez de incrustadas';
  if (subject && String(subject).length > 200) return 'El asunto es muy largo (máximo 200 caracteres)';
  return null;
}

function autor(req) {
  const s = req.session || {};
  return s.name || s.username || null;
}

router.get('/', (_, res) => res.json(getTemplates().map(resumen)));

router.post('/', (req, res) => {
  const { name, html, subject } = req.body || {};
  const err = validar({ name, html, subject });
  if (err) return res.status(400).json({ error: err });
  const ahora = new Date().toISOString();
  const tpl = {
    id: uuidv4(), name: String(name).trim(), subject: String(subject || '').trim(), html: String(html),
    createdAt: ahora, updatedAt: ahora, createdBy: autor(req),
  };
  saveTemplate(tpl);
  res.json(resumen(tpl));
});

router.get('/:id', (req, res) => {
  const tpl = getTemplateById(req.params.id);
  if (!tpl) return res.status(404).json({ error: 'Comunicado no encontrado' });
  res.json({ ...resumen(tpl), html: tpl.html });
});

router.put('/:id', (req, res) => {
  const actual = getTemplateById(req.params.id);
  if (!actual) return res.status(404).json({ error: 'Comunicado no encontrado' });
  const { name = actual.name, html = actual.html, subject = actual.subject } = req.body || {};
  const err = validar({ name, html, subject });
  if (err) return res.status(400).json({ error: err });
  const tpl = updateTemplate(actual.id, {
    name: String(name).trim(), subject: String(subject || '').trim(), html: String(html),
    updatedAt: new Date().toISOString(), updatedBy: autor(req),
  });
  res.json(resumen(tpl));
});

router.post('/:id/duplicar', (req, res) => {
  const orig = getTemplateById(req.params.id);
  if (!orig) return res.status(404).json({ error: 'Comunicado no encontrado' });
  const ahora = new Date().toISOString();
  const tpl = { ...orig, id: uuidv4(), name: `${orig.name} (copia)`.slice(0, 120), createdAt: ahora, updatedAt: ahora, createdBy: autor(req) };
  delete tpl.updatedBy;
  saveTemplate(tpl);
  res.json(resumen(tpl));
});

router.delete('/:id', (req, res) => {
  deleteTemplate(req.params.id);
  res.json({ ok: true });
});

module.exports = router;
