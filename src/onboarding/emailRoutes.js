const { Router, json } = require('express');
const multer     = require('multer');
const path       = require('path');
const fs         = require('fs');
const { v4: uuidv4 } = require('uuid');
const XLSX       = require('xlsx');
const { personalize, extractVariables, sendViaWebhook, buscarValor } = require('./emailService');
const { saveCampaign } = require('./campaigns');

const UPLOADS_DIR = path.join(__dirname, '../../uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, UPLOADS_DIR),
  filename:    (_, file, cb) => cb(null, `${uuidv4()}${path.extname(file.originalname)}`),
});
const upload = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 } });

// El destino del envío (flujo de n8n) se fija en el servidor: no se acepta
// desde el navegador, para que nadie pueda usar el portal para mandar datos
// a otra dirección.
const WEBHOOK_URL = process.env.EMAIL_WEBHOOK_URL
  || 'https://primary-2qjg-production.up.railway.app/webhook/73fdfddd-1edb-415d-9f44-fd67bc19d405';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const correoDe = row => String(buscarValor(row, 'correo') ?? buscarValor(row, 'email') ?? buscarValor(row, 'mail') ?? '').trim();
const nombreDe = row => String(buscarValor(row, 'nombre') ?? buscarValor(row, 'name') ?? '').trim();

// Solo el nombre del archivo temporal (evita rutas fuera de uploads/).
const archivoTemp = id => path.join(UPLOADS_DIR, path.basename(String(id || '')));

function leerContactos(file) {
  // CSV: se lee como UTF-8 (si no, SheetJS lo toma como Latin-1 y las tildes
  // salen como "PÃ©rez"); Excel se lee tal cual.
  const wb = /\.csv$/i.test(file)
    ? XLSX.read(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), { type: 'string' })
    : XLSX.readFile(file);
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(ws, { defval: '' });
}

const router = Router();
router.use(json({ limit: '3mb' }));

// Paso 1: parsear contactos xlsx/csv
router.post('/parse-contacts', upload.single('file'), (req, res) => {
  try {
    const rows = leerContactos(req.file.path);
    const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
    const tieneCorreo = rows.length > 0 && correoDe(rows[0]) !== '' || headers.some(h => /^(correo|e-?mail|mail)$/i.test(String(h).trim()));
    const vistos = new Set();
    let validos = 0, invalidos = 0, duplicados = 0;
    const ejemplosInvalidos = [];
    for (const [i, r] of rows.entries()) {
      const c = correoDe(r).toLowerCase();
      if (!EMAIL_RE.test(c)) { invalidos++; if (ejemplosInvalidos.length < 5) ejemplosInvalidos.push({ fila: i + 2, valor: c || 'vacío' }); continue; }
      if (vistos.has(c)) { duplicados++; continue; }
      vistos.add(c); validos++;
    }
    res.json({
      tempId: req.file.filename, headers, preview: rows.slice(0, 20), total: rows.length,
      tieneCorreo, validos, invalidos, duplicados, ejemplosInvalidos,
    });
  } catch (err) {
    res.status(400).json({ error: 'No se pudo leer el archivo: ' + err.message });
  }
});

// Paso 2: parsear template HTML
router.post('/parse-html', upload.single('file'), (req, res) => {
  try {
    const html = fs.readFileSync(req.file.path, 'utf8');
    const variables = extractVariables(html);
    res.json({ tempId: req.file.filename, variables });
  } catch (err) {
    res.status(400).json({ error: 'No se pudo leer el HTML: ' + err.message });
  }
});

// Enviar campaña
router.post('/send', async (req, res) => {
  const { contactsTempId, htmlTempId, name, subject, fromName, fromEmail, templateId } = req.body || {};
  const webhookUrl = WEBHOOK_URL;
  const io = req.app.get('io');

  if (!String(subject || '').trim()) return res.status(400).json({ error: 'Falta el asunto del correo' });
  const contactsPath = archivoTemp(contactsTempId);
  if (!contactsTempId || !fs.existsSync(contactsPath)) return res.status(400).json({ error: 'Archivo de contactos no encontrado; vuelve a subirlo' });

  // El HTML llega directo en el cuerpo (nuevo) o como archivo temporal (antiguo).
  let html = typeof req.body.html === 'string' ? req.body.html : null;
  if (html === null) {
    const htmlPath = archivoTemp(htmlTempId);
    if (!htmlTempId || !fs.existsSync(htmlPath)) return res.status(400).json({ error: 'Archivo HTML no encontrado' });
    html = fs.readFileSync(htmlPath, 'utf8');
  }
  if (!html.trim()) return res.status(400).json({ error: 'El correo está vacío' });

  // Solo filas con correo válido y sin repetir.
  const vistos = new Set();
  const rows = leerContactos(contactsPath).filter(r => {
    const c = correoDe(r).toLowerCase();
    if (!EMAIL_RE.test(c) || vistos.has(c)) return false;
    vistos.add(c); return true;
  });
  if (!rows.length) return res.status(400).json({ error: 'La lista no tiene correos válidos' });

  const campaignId = uuidv4();
  const campaign = {
    id: campaignId, name, type: 'email', status: 'sending',
    createdAt: new Date().toISOString(),
    config: { subject, fromName, fromEmail, templateId: templateId || null },
    createdBy: (req.session && (req.session.name || req.session.username)) || null,
    contacts: rows,
    contactEmails: rows.map(correoDe),
    openedEmails: [], clickedEmails: [],
    stats: { total: rows.length, sent: 0, failed: 0, opened: 0, clicked: 0 },
  };
  saveCampaign(campaign);
  res.json({ campaignId, total: rows.length });

  const flotistas = rows.map(row => ({
    // resto de columnas del Excel por si el flujo las necesita (primero, para
    // que no pisen los campos calculados de abajo)
    ...row,
    // campos que espera el nodo "Parsear Datos Webhook" de n8n
    nombre:        nombreDe(row),
    correo:        correoDe(row),
    semanaReporte: personalize(subject, row),   // n8n usa semanaReporte como asunto del correo
    html:          personalize(html, row),  // n8n mapea f.html → htmlFinal
    campaignId,
  }));
  const payload = { flotistas, campaignId };

  try {
    await sendViaWebhook(webhookUrl, payload);
    campaign.stats.sent = rows.length;
    campaign.status = 'completed';
  } catch (err) {
    campaign.status = 'failed';
    io?.emit('campaign:error', { campaignId, error: err.message });
  }
  saveCampaign(campaign);
  io?.emit('campaign:complete', { campaignId, stats: campaign.stats });
});

module.exports = router;
