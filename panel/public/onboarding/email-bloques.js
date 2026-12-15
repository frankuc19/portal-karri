// Editor por bloques para el modo "Editar" de Comunicados email.
//
// Un comunicado se ve como una pila de bloques: en las plantillas Karri son las
// filas del contenedor de 600 px (Banner, Cuerpo, Cupones, Botón…); en correos
// simples, los hijos del contenedor principal. Sobre el bloque bajo el mouse
// aparece una barra para arrastrarlo, subirlo/bajarlo, duplicarlo, eliminarlo o
// agregar uno nuevo debajo (texto, título, imagen, botón, separador). Al hacer
// clic en una imagen aparece otra barra para cambiar su ancho, alineación,
// dirección y enlace.
//
// La interfaz vive dentro del iframe del editor pero FUERA del <body> (no es
// editable) y lleva data-kb-ui: Bloques.limpiar() la quita antes de guardar.
// El iframe no ejecuta scripts (sandbox): todos los eventos se escuchan desde
// esta página.
(function () {
  'use strict';

  const UI = 'data-kb-ui';
  const MAX_HISTORIAL = 30;

  let doc = null, opts = {}, raiz = null;
  let ui = null, caja = null, barra = null, menu = null, linea = null, barraImg = null;
  let hover = null, imgSel = null, arrastre = null;
  let historial = [];

  const ICONOS = {
    grip: '<circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/>',
    arriba: '<path d="m18 15-6-6-6 6"/>',
    abajo: '<path d="m6 9 6 6 6-6"/>',
    duplicar: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M4 16V5a1 1 0 0 1 1-1h11"/>',
    borrar: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/>',
    mas: '<path d="M12 5v14"/><path d="M5 12h14"/>',
    izq: '<path d="M3 6h18"/><path d="M3 12h10"/><path d="M3 18h14"/>',
    centro: '<path d="M3 6h18"/><path d="M7 12h10"/><path d="M5 18h14"/>',
    der: '<path d="M3 6h18"/><path d="M11 12h10"/><path d="M7 18h14"/>',
    enlace: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
    imagen: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>',
  };
  const svg = (n, relleno) => `<svg width="15" height="15" viewBox="0 0 24 24" fill="${relleno ? 'currentColor' : 'none'}" stroke="${relleno ? 'none' : 'currentColor'}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONOS[n]}</svg>`;

  const TIPOS = [
    ['texto', 'Texto'], ['titulo', 'Título'], ['imagen', 'Imagen'], ['boton', 'Botón'], ['separador', 'Separador'],
  ];

  const CSS = `
    [${UI}] { font-family: Inter, Arial, Helvetica, sans-serif; }
    .kb-ui { position:absolute; top:0; left:0; width:0; height:0; }
    .kb-caja { position:absolute; pointer-events:none; border:2px dashed #009a97; border-radius:4px; z-index:2147483000; display:none; }
    .kb-caja.arrastrando { background:rgba(0,154,151,.10); }
    .kb-barra { position:absolute; z-index:2147483001; display:none; gap:2px; align-items:center; background:#0f1716; border-radius:8px; padding:3px; box-shadow:0 4px 14px rgba(0,0,0,.28); user-select:none; }
    .kb-barra button { all:unset; box-sizing:border-box; min-width:26px; height:26px; padding:0 5px; display:inline-flex; align-items:center; justify-content:center; gap:4px; border-radius:6px; color:#e8f2f0; cursor:pointer; font-size:12px; font-weight:600; }
    .kb-barra button:hover { background:rgba(255,255,255,.15); }
    .kb-barra button.on { background:#009a97; color:#fff; }
    .kb-barra button[disabled] { opacity:.35; cursor:default; background:none; }
    .kb-barra .kb-grip { cursor:grab; }
    .kb-barra .kb-sep { width:1px; height:16px; background:rgba(255,255,255,.2); margin:0 3px; }
    .kb-menu { position:absolute; z-index:2147483002; display:none; background:#fff; border:1px solid #d9dedd; border-radius:10px; box-shadow:0 8px 24px rgba(0,0,0,.18); padding:4px; min-width:150px; }
    .kb-menu p { margin:4px 8px 6px; font-size:11px; color:#6b7472; font-weight:600; }
    .kb-menu button { all:unset; box-sizing:border-box; display:block; width:100%; padding:7px 10px; border-radius:7px; font-size:13px; color:#12181a; cursor:pointer; }
    .kb-menu button:hover { background:#eef4f3; }
    .kb-linea { position:absolute; height:4px; margin-top:-2px; background:#009a97; border-radius:2px; z-index:2147483001; pointer-events:none; display:none; }
    html.kb-arrastrando, html.kb-arrastrando * { cursor:grabbing !important; user-select:none !important; }
  `;

  // ── Estructura ─────────────────────────────────────────────────────────────
  function visible(el) {
    if (!el || el.nodeType !== 1 || el.hasAttribute(UI)) return false;
    if (/^(STYLE|SCRIPT|META|LINK|TITLE|BR|TEMPLATE)$/.test(el.tagName)) return false;
    return !/display\s*:\s*none/i.test(el.getAttribute('style') || '');
  }
  const hijosVisibles = el => [...el.children].filter(visible);

  // Baja desde <body> mientras haya un solo hijo visible (tablas envoltorio,
  // tbody, tr, td…): el primer nivel con varios hijos es la pila de bloques.
  function buscarRaiz() {
    let el = doc.body;
    for (let i = 0; i < 60; i++) {
      const hijos = hijosVisibles(el);
      if (hijos.length !== 1) break;
      el = hijos[0];
    }
    return el;
  }
  const bloques = () => (raiz && raiz.isConnected ? hijosVisibles(raiz) : []);
  const modoFilas = () => raiz && /^(TBODY|THEAD|TFOOT|TABLE|TR)$/.test(raiz.tagName);

  function bloqueDe(n) {
    if (!raiz) return null;
    while (n && n.parentNode !== raiz) n = n.parentNode;
    return n && visible(n) ? n : null;
  }

  // Comentario HTML justo antes del bloque (<!-- Banner -->): viaja con él.
  function comentarioDe(b) {
    let n = b.previousSibling;
    while (n && n.nodeType === 3 && !n.textContent.trim()) n = n.previousSibling;
    return n && n.nodeType === 8 ? n : null;
  }
  function moverAntes(b, ref) {
    const com = comentarioDe(b);
    const destino = ref ? (comentarioDe(ref) || ref) : null;
    if (com) raiz.insertBefore(com, destino);
    raiz.insertBefore(b, destino);
  }

  // ── Estilos tomados del propio comunicado ─────────────────────────────────
  // Se prefieren los valores ESCRITOS en el correo (style="…") a los que se ven:
  // el editor es más angosto que 620 px y activa las reglas de celular de la
  // plantilla (márgenes de 22 px, títulos más chicos), que no deben copiarse.
  const cs = el => doc.defaultView.getComputedStyle(el);
  const num = v => { const n = parseFloat(v); return isNaN(n) ? 0 : n; };
  const decl = (el, prop) => (el.style && el.style[prop]) || cs(el)[prop];

  // Ancho de diseño (600 px en las plantillas): el width="…" de la tabla
  // contenedora o el max-width del contenedor, no el ancho que se ve.
  function anchoDiseno(el) {
    for (let t = el.closest('table'); t; t = t.parentElement ? t.parentElement.closest('table') : null) {
      const attr = t.getAttribute('width') || '';
      if (!attr.includes('%') && parseInt(attr, 10) >= 200) return parseInt(attr, 10);
      if (num(t.style.maxWidth) >= 200) return num(t.style.maxWidth);
    }
    for (let n = el; n && n !== doc.documentElement; n = n.parentElement) {
      if (n.style && num(n.style.maxWidth) >= 200) return num(n.style.maxWidth);
    }
    return el.clientWidth;
  }
  const anchoUtil = celda => Math.round(anchoDiseno(celda) - num(decl(celda, 'paddingLeft')) - num(decl(celda, 'paddingRight')));

  function estilos() {
    const ps = [...doc.body.querySelectorAll('p')].filter(p => p.textContent.trim().length > 2 && visible(p));
    const cuenta = new Map();
    for (const p of ps) { const fs = decl(p, 'fontSize'); cuenta.set(fs, (cuenta.get(fs) || 0) + 1); }
    let fsNormal = '16px', max = 0;
    for (const [fs, n] of cuenta) if (n > max) { max = n; fsNormal = fs; }
    const pNormal = ps.find(p => decl(p, 'fontSize') === fsNormal);
    const color = pNormal ? decl(pNormal, 'color') : '#1a1a1a';

    let tit = null;
    for (const e of doc.body.querySelectorAll('h1,h2,h3,p')) {
      if (!e.textContent.trim() || !visible(e)) continue;
      if (!tit || num(decl(e, 'fontSize')) > num(decl(tit, 'fontSize'))) tit = e;
    }
    const t = tit && num(decl(tit, 'fontSize')) > num(fsNormal) ? tit : null;

    const tdBoton = [...doc.body.querySelectorAll('td[bgcolor]')].find(td => td.querySelector('a'));
    const colorBoton = tdBoton ? tdBoton.getAttribute('bgcolor') : '#009a97';
    const radioBoton = tdBoton && tdBoton.style.borderRadius ? tdBoton.style.borderRadius : '50px';

    // Márgenes laterales y clase responsive de un bloque de texto existente.
    let padL = '24px', padR = '24px', clase = '', ancho = 0;
    for (const b of bloques()) {
      const celda = modoFilas() ? (b.tagName === 'TD' ? b : b.querySelector(':scope > td')) : b;
      if (!celda || !celda.querySelector('p')) continue;
      if (num(decl(celda, 'paddingLeft')) > 0) {
        padL = decl(celda, 'paddingLeft'); padR = decl(celda, 'paddingRight');
        clase = celda.getAttribute('class') || '';
        ancho = anchoUtil(celda);
        break;
      }
    }
    if (!ancho && raiz) ancho = anchoUtil(raiz);
    ancho = Math.max(100, Math.min(600, Math.round(ancho || 552)));

    return {
      p: `margin:0 0 16px 0; font-size:${fsNormal}; line-height:1.45; color:${color};`,
      titulo: `margin:0 0 14px 0; font-size:${t ? decl(t, 'fontSize') : '22px'}; line-height:1.25; font-weight:${t ? decl(t, 'fontWeight') : 700}; color:${t ? decl(t, 'color') : color};`,
      colorBoton, radioBoton, padL, padR, clase, ancho,
    };
  }

  // ── Bloques nuevos ────────────────────────────────────────────────────────
  const escAttr = s => String(s ?? '').replace(/[&"<>]/g, c => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' }[c]));
  const escTxt = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

  // Links de Google Drive ("compartir") → dirección directa de la imagen,
  // la misma forma que usan las plantillas (lh3.googleusercontent.com/d/ID).
  function urlImagen(u) {
    u = String(u || '').trim();
    const m = u.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[^#]*&)?id=)([\w-]{20,})/);
    return m ? `https://lh3.googleusercontent.com/d/${m[1]}` : u;
  }
  function pedirUrl(texto, actual) {
    const v = prompt(texto, actual || 'https://');
    if (v === null) return null;
    const u = v.trim();
    if (!u || u === 'https://') return '';
    if (!/^https:\/\//i.test(u) && !/^\{\{.+\}\}$/.test(u)) { alert('La dirección debe empezar con https://'); return null; }
    return u;
  }
  function pedirDatos(tipo) {
    if (tipo === 'imagen') {
      const url = pedirUrl('Dirección web de la imagen (https://…).\nTambién sirve el link de Google Drive si el archivo está compartido con "Cualquier persona con el enlace".');
      return url ? { url: urlImagen(url) } : null;
    }
    if (tipo === 'boton') {
      const texto = prompt('Texto del botón:', 'Ver más');
      if (!texto || !texto.trim()) return null;
      const url = pedirUrl('Dirección a la que lleva el botón (https://…):');
      return url ? { texto: texto.trim(), url } : null;
    }
    return {};
  }

  function htmlBloque(tipo, d) {
    const e = estilos();
    let interior = '';
    if (tipo === 'texto') interior = `<p style="${e.p}">Escribe aquí tu texto…</p>`;
    if (tipo === 'titulo') interior = `<p style="${e.titulo}">Título</p>`;
    if (tipo === 'imagen') interior = `<img src="${escAttr(d.url)}" width="${e.ancho}" alt="" style="width:100%; max-width:${e.ancho}px; height:auto; display:block; margin:0 auto; border:0;">`;
    if (tipo === 'boton') interior = `<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 auto;"><tr>
        <td align="center" bgcolor="${escAttr(e.colorBoton)}" style="border-radius:${e.radioBoton};">
          <a href="${escAttr(d.url)}" target="_blank" style="display:inline-block; padding:14px 40px; font-size:17px; font-weight:700; color:#ffffff; text-decoration:none; border-radius:${e.radioBoton};">${escTxt(d.texto)}</a>
        </td></tr></table>`;
    if (tipo === 'separador') interior = `<div style="height:1px; line-height:1px; font-size:1px; background:${escAttr(e.colorBoton)};">&nbsp;</div>`;
    const centrado = tipo === 'imagen' || tipo === 'boton';

    if (modoFilas()) {
      const vert = tipo === 'separador' ? '14px' : '10px';
      const td = `<td${centrado ? ' align="center"' : ''}${e.clase ? ` class="${escAttr(e.clase)}"` : ''} style="padding:${vert} ${e.padR} ${vert} ${e.padL};">${interior}</td>`;
      return raiz.tagName === 'TR' ? td : `<tr>${td}</tr>`;
    }
    if (tipo === 'texto' || tipo === 'titulo') return interior;
    return `<div${centrado ? ' align="center"' : ''} style="margin:0 0 16px 0;${centrado ? ' text-align:center;' : ''}">${interior}</div>`;
  }
  function crearNodo(html) {
    const cont = doc.createElement(modoFilas() ? (raiz.tagName === 'TR' ? 'tr' : 'tbody') : 'div');
    cont.innerHTML = html;
    return cont.firstElementChild;
  }

  // ── Historial (para "Deshacer" los cambios de bloques e imágenes) ─────────
  function guardarPaso() {
    if (!opts.html) return;
    historial.push(opts.html());
    if (historial.length > MAX_HISTORIAL) historial.shift();
    if (opts.alHistorial) opts.alHistorial(historial.length);
  }
  function cambio() {
    if (opts.alCambiar) opts.alCambiar();
    pintar();
  }

  // ── Operaciones sobre bloques ─────────────────────────────────────────────
  function mover(b, dir) {
    const bs = bloques(), i = bs.indexOf(b), j = i + dir;
    if (i < 0 || j < 0 || j >= bs.length) return;
    guardarPaso();
    moverAntes(b, dir < 0 ? bs[j] : bs[j + 1] || null);
    cambio();
    b.scrollIntoView({ block: 'nearest' });
  }
  function duplicar(b) {
    guardarPaso();
    const copia = b.cloneNode(true);
    raiz.insertBefore(copia, b.nextSibling);
    hover = copia; cambio();
  }
  function eliminar(b) {
    if (bloques().length <= 1) { alert('El comunicado necesita al menos un bloque.'); return; }
    guardarPaso();
    const com = comentarioDe(b);
    if (com) com.remove();
    b.remove();
    hover = null; cerrarMenu(); cambio();
    if (opts.aviso) opts.aviso('Bloque eliminado · usa "Deshacer" si fue un error');
  }
  function insertar(tipo, despuesDe) {
    if (!raiz) return;
    const d = pedirDatos(tipo);
    if (!d) return;
    guardarPaso();
    const nodo = crearNodo(htmlBloque(tipo, d));
    if (!nodo) return;
    raiz.insertBefore(nodo, despuesDe ? despuesDe.nextSibling : null);
    hover = nodo; cerrarMenu(); cambio();
    nodo.scrollIntoView({ block: 'nearest' });
    // Texto/título: deja seleccionado el texto de ejemplo para escribir encima.
    // Otros: deja el cursor en el bloque nuevo, así el siguiente que se agregue
    // queda debajo de este y no encima.
    const p = (tipo === 'texto' || tipo === 'titulo') ? (nodo.tagName === 'P' ? nodo : nodo.querySelector('p')) : null;
    doc.body.focus();
    const r = doc.createRange(); r.selectNodeContents(p || nodo);
    if (!p) r.collapse(false);
    const s = doc.getSelection(); s.removeAllRanges(); s.addRange(r);
  }

  // ── Operaciones sobre la imagen seleccionada ──────────────────────────────
  function contenedorImagen(img) {
    const a = img.parentElement && img.parentElement.tagName === 'A' ? img.parentElement : null;
    return (a || img).parentElement;
  }
  function anchoImagen(img, pct) {
    guardarPaso();
    const disp = anchoUtil(contenedorImagen(img));
    img.style.width = pct + '%';
    img.style.height = 'auto';
    img.removeAttribute('height');
    if (disp > 0) {
      const px = Math.round(disp * pct / 100);
      img.setAttribute('width', String(px));
      if (img.style.maxWidth) img.style.maxWidth = px + 'px';
    }
    cambio();
  }
  function alinearImagen(img, lado) {
    guardarPaso();
    img.style.display = 'block';
    img.style.marginLeft = lado === 'left' ? '0' : 'auto';
    img.style.marginRight = lado === 'right' ? '0' : 'auto';
    // Outlook ignora los márgenes: alinea también la celda/caja si la imagen va sola.
    const cont = contenedorImagen(img);
    const soloImagen = cont && !cont.textContent.trim() && cont.querySelectorAll('img').length === 1;
    if (soloImagen && cont !== doc.body) { cont.setAttribute('align', lado); cont.style.textAlign = lado; }
    cambio();
  }
  function alineacionDe(img) {
    const ml = img.style.marginLeft, mr = img.style.marginRight;
    if (ml === 'auto' && mr === 'auto') return 'center';
    if (ml === 'auto') return 'right';
    if (mr === 'auto') return 'left';
    const al = (contenedorImagen(img).getAttribute('align') || '').toLowerCase();
    return al || 'left';
  }
  function cambiarImagen(img) {
    const url = pedirUrl('Nueva dirección de la imagen (https://… o link de Google Drive):', img.getAttribute('src'));
    if (!url) return;
    guardarPaso();
    img.setAttribute('src', urlImagen(url));
    cambio();
  }
  function enlaceImagen(img) {
    const a = img.parentElement && img.parentElement.tagName === 'A' ? img.parentElement : null;
    const v = prompt('Dirección a la que lleva la imagen al hacer clic (https://…).\nDéjalo vacío para quitar el enlace.', a ? a.getAttribute('href') : 'https://');
    if (v === null) return;
    const url = v.trim() === 'https://' ? '' : v.trim();
    if (url && !/^https:\/\//i.test(url) && !/^\{\{.+\}\}$/.test(url)) { alert('La dirección debe empezar con https://'); return; }
    guardarPaso();
    if (!url && a) a.replaceWith(img);
    else if (url && a) a.setAttribute('href', url);
    else if (url) { const n = doc.createElement('a'); n.setAttribute('href', url); n.setAttribute('target', '_blank'); img.replaceWith(n); n.appendChild(img); }
    cambio();
  }
  function eliminarImagen(img) {
    guardarPaso();
    const a = img.parentElement && img.parentElement.tagName === 'A' && img.parentElement.childNodes.length === 1 ? img.parentElement : null;
    (a || img).remove();
    imgSel = null; cambio();
  }

  // ── Interfaz ──────────────────────────────────────────────────────────────
  function boton(icono, titulo, accion, extra = '') {
    const b = doc.createElement('button');
    b.type = 'button'; b.title = titulo; b.innerHTML = icono;
    if (extra) b.className = extra;
    b.addEventListener('mousedown', e => { e.preventDefault(); e.stopPropagation(); });
    b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); accion(e); });
    return b;
  }
  const separador = () => { const s = doc.createElement('span'); s.className = 'kb-sep'; return s; };

  function montarUI() {
    const st = doc.createElement('style'); st.setAttribute(UI, ''); st.textContent = CSS;
    (doc.head || doc.documentElement).appendChild(st);
    ui = doc.createElement('div'); ui.className = 'kb-ui'; ui.setAttribute(UI, ''); ui.setAttribute('contenteditable', 'false');
    caja = doc.createElement('div'); caja.className = 'kb-caja';
    linea = doc.createElement('div'); linea.className = 'kb-linea';
    barra = doc.createElement('div'); barra.className = 'kb-barra';
    menu = doc.createElement('div'); menu.className = 'kb-menu';
    barraImg = doc.createElement('div'); barraImg.className = 'kb-barra';
    ui.append(caja, linea, barra, menu, barraImg);
    doc.documentElement.appendChild(ui);

    const grip = boton(svg('grip', true), 'Arrastrar para mover el bloque', () => {}, 'kb-grip');
    grip.addEventListener('mousedown', iniciarArrastre);
    barra.append(
      grip,
      boton(svg('arriba'), 'Subir bloque', () => hover && mover(hover, -1)),
      boton(svg('abajo'), 'Bajar bloque', () => hover && mover(hover, +1)),
      boton(svg('duplicar'), 'Duplicar bloque', () => hover && duplicar(hover)),
      boton(svg('borrar'), 'Eliminar bloque', () => hover && eliminar(hover)),
      separador(),
      boton(svg('mas') + 'Agregar', 'Agregar un bloque debajo', () => abrirMenu(hover)),
    );

    menu.innerHTML = '<p>Agregar debajo</p>';
    for (const [tipo, nombre] of TIPOS) {
      const b = doc.createElement('button'); b.type = 'button'; b.textContent = nombre;
      b.addEventListener('mousedown', e => e.preventDefault());
      b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); insertar(tipo, menu._despuesDe); });
      menu.appendChild(b);
    }
  }

  function pintarBarraImg() {
    barraImg.innerHTML = '';
    if (!imgSel || !imgSel.isConnected) { imgSel = null; barraImg.style.display = 'none'; return; }
    const img = imgSel;
    const pctActual = Math.round(parseFloat(img.style.width) || 0);
    const al = alineacionDe(img);
    for (const p of [25, 50, 75, 100]) barraImg.appendChild(boton(p + '%', `Ancho ${p}%`, () => anchoImagen(img, p), pctActual === p ? 'on' : ''));
    barraImg.append(
      separador(),
      boton(svg('izq'), 'Alinear a la izquierda', () => alinearImagen(img, 'left'), al === 'left' ? 'on' : ''),
      boton(svg('centro'), 'Centrar', () => alinearImagen(img, 'center'), al === 'center' ? 'on' : ''),
      boton(svg('der'), 'Alinear a la derecha', () => alinearImagen(img, 'right'), al === 'right' ? 'on' : ''),
      separador(),
      boton(svg('imagen') + 'Cambiar', 'Cambiar la imagen', () => cambiarImagen(img)),
      boton(svg('enlace'), 'Enlace de la imagen', () => enlaceImagen(img), img.parentElement && img.parentElement.tagName === 'A' ? 'on' : ''),
      boton(svg('borrar'), 'Quitar imagen', () => eliminarImagen(img)),
    );
    barraImg.style.display = 'flex';
    const w = doc.defaultView, r = img.getBoundingClientRect();
    const anchoBarra = barraImg.offsetWidth || 360;
    let left = r.left + w.scrollX;
    left = Math.max(w.scrollX + 4, Math.min(left, w.scrollX + w.innerWidth - anchoBarra - 4));
    let top = r.bottom + w.scrollY + 6;
    if (r.bottom + 40 > w.innerHeight && r.top > 40) top = r.top + w.scrollY - 36;
    barraImg.style.left = left + 'px'; barraImg.style.top = top + 'px';
  }

  function pintar() {
    if (!ui || !ui.isConnected) return;
    const w = doc.defaultView;
    if (!hover || !hover.isConnected || !raiz || hover.parentNode !== raiz) { hover = null; caja.style.display = 'none'; barra.style.display = 'none'; }
    else {
      const r = hover.getBoundingClientRect();
      Object.assign(caja.style, { display: 'block', left: r.left + w.scrollX + 'px', top: r.top + w.scrollY + 'px', width: r.width + 'px', height: r.height + 'px' });
      caja.classList.toggle('arrastrando', !!arrastre);
      const bs = bloques(), i = bs.indexOf(hover);
      const [, subir, bajar] = barra.children;
      subir.disabled = i <= 0; bajar.disabled = i >= bs.length - 1;
      barra.style.display = arrastre ? 'none' : 'flex';
      // Siempre arriba a la derecha DENTRO del bloque: si quedara encima, al
      // subir el mouse hacia la barra se pasaría por el bloque anterior.
      const anchoBarra = barra.offsetWidth || 220;
      const top = r.top + w.scrollY + (r.height < 40 ? 2 : 6);
      const left = Math.max(w.scrollX + 4, r.right + w.scrollX - anchoBarra - 6);
      barra.style.left = left + 'px'; barra.style.top = Math.max(w.scrollY + 2, top) + 'px';
    }
    pintarBarraImg();
  }

  function abrirMenu(b) {
    menu._despuesDe = b || null;
    menu.style.display = 'block';
    const w = doc.defaultView, rb = barra.getBoundingClientRect();
    const alto = menu.offsetHeight || 200;
    let top = rb.bottom + w.scrollY + 4;
    if (rb.bottom + alto + 8 > w.innerHeight) top = Math.max(w.scrollY + 4, rb.top + w.scrollY - alto - 4);
    menu.style.left = Math.max(w.scrollX + 4, rb.right + w.scrollX - (menu.offsetWidth || 150)) + 'px';
    menu.style.top = top + 'px';
  }
  function cerrarMenu() { if (menu) menu.style.display = 'none'; }

  // ── Arrastrar bloques ─────────────────────────────────────────────────────
  function iniciarArrastre(e) {
    e.preventDefault(); e.stopPropagation();
    if (!hover) return;
    arrastre = { bloque: hover, antesDe: undefined };
    cerrarMenu(); imgSel = null;
    doc.documentElement.classList.add('kb-arrastrando');
    doc.addEventListener('mouseup', soltar, { once: true });
    window.addEventListener('mouseup', soltar, { once: true });   // si se suelta fuera del editor
    pintar();
  }
  function moverArrastre(e) {
    const w = doc.defaultView, bs = bloques();
    if (!bs.length) return;
    let idx = bs.length;
    for (let i = 0; i < bs.length; i++) {
      const r = bs[i].getBoundingClientRect();
      if (e.clientY < r.top + r.height / 2) { idx = i; break; }
    }
    arrastre.antesDe = bs[idx] || null;
    const rr = raiz.getBoundingClientRect();
    const y = idx < bs.length ? bs[idx].getBoundingClientRect().top : bs[bs.length - 1].getBoundingClientRect().bottom;
    Object.assign(linea.style, { display: 'block', left: rr.left + w.scrollX + 'px', width: rr.width + 'px', top: y + w.scrollY + 'px' });
    if (e.clientY < 40) w.scrollBy(0, -14);
    else if (e.clientY > w.innerHeight - 40) w.scrollBy(0, 14);
  }
  function soltar() {
    if (!arrastre) return;
    const { bloque, antesDe } = arrastre;
    arrastre = null;
    doc.removeEventListener('mouseup', soltar);
    window.removeEventListener('mouseup', soltar);
    doc.documentElement.classList.remove('kb-arrastrando');
    linea.style.display = 'none';
    const bs = bloques(), i = bs.indexOf(bloque);
    const sinCambio = antesDe === undefined || antesDe === bloque || (antesDe === (bs[i + 1] || null));
    if (!sinCambio && bloque.isConnected) {
      guardarPaso();
      moverAntes(bloque, antesDe);
      hover = bloque; cambio();
    } else pintar();
  }

  // ── Eventos del documento del editor ──────────────────────────────────────
  function enUI(n) { return n && n.nodeType === 1 && n.closest && n.closest(`[${UI}]`); }
  function alMover(e) {
    if (arrastre) { moverArrastre(e); return; }
    if (enUI(e.target) || (menu && menu.style.display === 'block')) return;
    const b = bloqueDe(e.target);
    if (b && b !== hover) { hover = b; pintar(); }
  }
  function alClic(e) {
    if (enUI(e.target)) return;
    cerrarMenu();
    const img = e.target && e.target.tagName === 'IMG' && doc.body.contains(e.target) ? e.target : null;
    if (img !== imgSel) { imgSel = img; pintar(); }
  }

  // ── API pública ───────────────────────────────────────────────────────────
  window.Bloques = {
    // Se llama cada vez que el iframe del modo "Editar" termina de cargar.
    activar(documento, opciones) {
      doc = documento; opts = opciones || {};
      hover = null; imgSel = null; arrastre = null;
      if (!doc || !doc.body) return;
      raiz = buscarRaiz();
      montarUI();
      doc.addEventListener('mousemove', alMover);
      doc.addEventListener('click', alClic);
      doc.addEventListener('input', () => pintar());
      doc.addEventListener('keydown', e => { if (e.key === 'Escape') { cerrarMenu(); imgSel = null; pintar(); } });
      doc.defaultView.addEventListener('resize', () => pintar());
      if (opts.alHistorial) opts.alHistorial(historial.length);
    },
    // Quita la interfaz de una copia del documento antes de guardar.
    limpiar(raizCopia) {
      raizCopia.querySelectorAll(`[${UI}]`).forEach(n => n.remove());
      raizCopia.classList && raizCopia.classList.remove('kb-arrastrando');
      if (raizCopia.getAttribute && raizCopia.getAttribute('class') === '') raizCopia.removeAttribute('class');
    },
    // Agrega un bloque debajo del bloque donde está el cursor (o del último
    // bloque señalado; si no hay ninguno, al final).
    insertar(tipo) {
      if (!doc || !raiz) return;
      let ref = null;
      const s = doc.getSelection();
      if (s && s.anchorNode && doc.body.contains(s.anchorNode)) ref = bloqueDe(s.anchorNode);
      insertar(tipo, ref || hover || null);
    },
    deshacer() {
      const h = historial.pop();
      if (opts.alHistorial) opts.alHistorial(historial.length);
      if (h == null || !opts.restaurar) return false;
      opts.restaurar(h);
      return true;
    },
    // Nuevo comunicado o cambio de modo: el historial anterior ya no aplica.
    reiniciar() { historial = []; if (opts.alHistorial) opts.alHistorial(0); },
    get pasos() { return historial.length; },
    TIPOS,
    _urlImagen: urlImagen,
  };
})();
