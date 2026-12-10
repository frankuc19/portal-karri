// Acceso de Drive para traer el "Consolidado EDP" (producción). El consolidado
// puede estar como xlsx subido o como hoja nativa de Google Sheets (desde
// dic-2026 se publican así); ambos se leen con la Drive API (las hojas se
// exportan a xlsx). La misma Service Account de las otras hojas debe
// tener acceso de LECTOR al Shared Drive / archivo, y el proyecto debe tener
// habilitada la Drive API.
const { google } = require('googleapis');
const path = require('path');

// Shared Drive donde viven los Consolidado_EDP (override con EDP_DRIVE_ID).
const DEFAULT_DRIVE_ID = '0AHTyQqizJKr9Uk9PVA';
// Prefijo de nombre de los consolidados.
const NAME_PREFIX = 'Consolidado_EDP';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const GSHEET_MIME = 'application/vnd.google-apps.spreadsheet';

function getAuth() {
  const keyFile = path.resolve(
    process.env.GOOGLE_CREDENTIALS_PATH ||
    path.join(__dirname, '..', '..', 'config', 'google-credentials.json')
  );
  return new google.auth.GoogleAuth({
    keyFile,
    scopes: ['https://www.googleapis.com/auth/drive.readonly'],
  });
}

function drive() {
  return google.drive({ version: 'v3', auth: getAuth() });
}

// Fecha fin del rango embebida en el nombre: "..._a_2026-11-19" → "2026-11-19"
function fechaFinDeNombre(name) {
  const m = String(name || '').match(/_a_(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
}

// Fecha inicio: "Consolidado_EDP_2026-07-01_a_..." → "2026-07-01"
function fechaInicioDeNombre(name) {
  const m = String(name || '').match(/_(\d{4}-\d{2}-\d{2})_a_/);
  return m ? m[1] : '';
}

// Variantes que NO son el consolidado "oficial" más reciente.
function esVariante(name) {
  return /OLD|sin_?walmart|\(\d+\)|Operaciones/i.test(String(name || ''));
}

/**
 * Elige el archivo EDP a usar:
 *  - EDP_FILE_ID fija un archivo exacto (salta la búsqueda).
 *  - Si no, lista los "Consolidado_EDP_*.xlsx" del Shared Drive, descarta
 *    variantes, y toma el de mayor fecha-fin (desempate por modifiedTime).
 * Devuelve { id, name, modifiedTime, size }.
 */
async function elegirArchivoEdp() {
  const pin = (process.env.EDP_FILE_ID || '').trim();
  const d = drive();

  if (pin) {
    const res = await d.files.get({
      fileId: pin,
      fields: 'id, name, mimeType, modifiedTime, size',
      supportsAllDrives: true,
    });
    return res.data;
  }
  return (await listarCandidatos(d))[0];
}

// Lista los consolidados válidos ordenados por prioridad (el primero es el
// principal: fecha-fin más reciente y, a igual fecha-fin, el modificado más
// recientemente, que es la versión más corregida). El histórico anterior a su
// inicio lo completan los otros archivos (ver planArchivosEdp).
async function listarCandidatos(d) {
  const driveId = (process.env.EDP_DRIVE_ID || DEFAULT_DRIVE_ID).trim();
  const q = `name contains '${NAME_PREFIX}' and (mimeType = '${XLSX_MIME}' or mimeType = '${GSHEET_MIME}') and trashed = false`;
  const res = await d.files.list({
    q,
    corpora: 'drive',
    driveId,
    includeItemsFromAllDrives: true,
    supportsAllDrives: true,
    orderBy: 'modifiedTime desc',
    pageSize: 100,
    fields: 'files(id, name, mimeType, modifiedTime, size)',
  });

  const candidatos = (res.data.files || []).filter(f => !esVariante(f.name));
  if (!candidatos.length) {
    throw new Error(`No se encontró ningún archivo "${NAME_PREFIX}_*" (xlsx u hoja de Google) en el Shared Drive (${driveId}). Verifica que la Service Account tenga acceso.`);
  }
  candidatos.sort((a, b) => {
    const fa = fechaFinDeNombre(a.name), fb = fechaFinDeNombre(b.name);
    if (fa !== fb) return fb.localeCompare(fa);                // 1) fecha-fin más reciente
    const ma = String(a.modifiedTime), mb = String(b.modifiedTime);
    if (ma !== mb) return mb.localeCompare(ma);               // 2) modificado más reciente
    return fechaInicioDeNombre(a.name).localeCompare(fechaInicioDeNombre(b.name)); // 3) rango más amplio
  });
  return candidatos;
}

// Máximo de archivos a combinar (principal + históricos). El worker los parsea
// de a uno y libera cada uno antes del siguiente, así que el pico de memoria lo
// marca el archivo más grande, no la cantidad. Con 4 se caía el histórico
// jul–sep apenas llegaba un consolidado nuevo de mes en curso (dic-2026:
// 12-01_a_12-09 → 11-30_a_12-06 → nov → oct, sin el 07-01_a_11-25).
const MAX_ARCHIVOS = 8;

/**
 * Plan de archivos a leer: el principal completo y, para las fechas ANTERIORES
 * a su inicio, los consolidados más antiguos que las cubran. Así el histórico
 * no se pierde cuando el consolidado nuevo parte más tarde (p. ej. 10-01_a_...).
 * Devuelve [{ archivo, antesDe }]; antesDe = null para el principal, o la
 * fecha (ISO, exclusiva) desde la que ese archivo ya no aporta filas.
 * Con EDP_FILE_ID fijo se lee solo ese archivo.
 */
async function planArchivosEdp() {
  const pin = (process.env.EDP_FILE_ID || '').trim();
  if (pin) return [{ archivo: await elegirArchivoEdp(), antesDe: null }];

  const candidatos = await listarCandidatos(drive());
  const plan = [{ archivo: candidatos[0], antesDe: null }];
  let corte = fechaInicioDeNombre(candidatos[0].name);
  while (corte && plan.length < MAX_ARCHIVOS) {
    // De los que empiezan antes del corte y llegan hasta él (sin dejar hueco),
    // el que parte más cerca del corte: así se encadenan las versiones más
    // corregidas (p. ej. 11-01 → 10-01 → 07-01). A igual inicio, el de
    // fecha-fin más reciente y luego el modificado más reciente. Si ninguno
    // llega al corte, el que parte más atrás (comportamiento anterior).
    const previos = candidatos
      .filter(f => !plan.some(p => p.archivo.id === f.id))
      .filter(f => { const i = fechaInicioDeNombre(f.name); return i && i < corte; });
    const empalman = previos.filter(f => fechaFinDeNombre(f.name) >= diaAnterior(corte));
    const orden = (a, b) => fechaFinDeNombre(b.name).localeCompare(fechaFinDeNombre(a.name))
      || String(b.modifiedTime).localeCompare(String(a.modifiedTime));
    if (empalman.length) {
      empalman.sort((a, b) => fechaInicioDeNombre(b.name).localeCompare(fechaInicioDeNombre(a.name)) || orden(a, b));
      previos.splice(0, previos.length, ...empalman);
    } else {
      previos.sort((a, b) => fechaInicioDeNombre(a.name).localeCompare(fechaInicioDeNombre(b.name)) || orden(a, b));
    }
    if (!previos.length) break;
    plan.push({ archivo: previos[0], antesDe: corte });
    corte = fechaInicioDeNombre(previos[0].name);
  }
  return plan;
}

// 'YYYY-MM-DD' del día anterior.
function diaAnterior(iso) {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function errorDrive(e) {
  if (e.code === 403) return new Error('Sin permiso de Drive para leer el Consolidado EDP. Comparte el Shared Drive (o el archivo) con el correo de la Service Account como Lector, y habilita la Drive API.');
  if (e.code === 404) return new Error('No se encontró el archivo EDP indicado (EDP_FILE_ID). Verifica el ID.');
  return e;
}

// Descarga el archivo como xlsx (Buffer). Las hojas de Google se exportan.
async function descargarArchivo(archivo) {
  const d = drive();
  const res = archivo.mimeType === GSHEET_MIME
    ? await d.files.export({ fileId: archivo.id, mimeType: XLSX_MIME }, { responseType: 'arraybuffer' })
    : await d.files.get({ fileId: archivo.id, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' });
  return Buffer.from(res.data);
}

// Descarga el xlsx elegido como Buffer.
async function descargarEdp() {
  let archivo;
  try {
    archivo = await elegirArchivoEdp();
  } catch (e) {
    if (e.code === 403) throw new Error('Sin permiso de Drive para leer el Consolidado EDP. Comparte el Shared Drive (o el archivo) con el correo de la Service Account como Lector, y habilita la Drive API.');
    if (e.code === 404) throw new Error('No se encontró el archivo EDP indicado (EDP_FILE_ID). Verifica el ID.');
    throw e;
  }

  return { archivo, buffer: await descargarArchivo(archivo) };
}

async function planEdp() {
  try { return await planArchivosEdp(); } catch (e) { throw errorDrive(e); }
}

module.exports = { elegirArchivoEdp, descargarEdp, planEdp, descargarArchivo };
