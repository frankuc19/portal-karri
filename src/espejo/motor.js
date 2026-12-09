// Motor común de los espejos portal → Supabase.
//
// Cada sección (Turnos, Altas, LMS, Comunicados, Usuarios) describe sus tablas
// y cómo armar sus filas desde los archivos del portal; el motor se encarga
// del resto, igual para todas:
//   - Arma el estado deseado completo y lo compara con lo último enviado; sube
//     solo filas nuevas o cambiadas y borra las que ya no existen.
//   - Al arrancar lee las llaves que ya hay en Supabase (tablas que se borran),
//     para borrar lo que sobre y volver a subir todo lo demás.
//   - Junta cambios seguidos (3 s) y hace una pasada de control cada 15 min.
//   - Si Supabase falla, el portal no se entera: se anota y se reintenta.
//
// Definición de una tabla:
//   { schema, tabla, pk: ['col', ...],      // llave (para upsert y borrado)
//     borrar: true,                         // borrar en Supabase lo que ya no está en el portal
//     padre: { tabla, columna },            // Supabase borra en cascada al borrar el padre
//     historial: true }                     // Supabase guarda más que el portal (no se compara exacto)
const { getSupabase } = require('../tarifario/supabaseClient');

const LOTE = 500;
const ESPERA_MS = 3000;                 // junta varios cambios seguidos en una sola pasada
const REPASO_MS = 15 * 60 * 1000;       // pasada de control periódica
const MAX_FALLOS_SEGUIDOS = 10;         // fila por fila: tras 10 fallos seguidos se deja la tabla

function crearEspejo(def) {
  const { nombre, tablas, construir } = def;
  const ORDEN_SUBIDA = Object.keys(tablas);
  // Borrar de hijos a padres = orden inverso de subida.
  const ORDEN_BORRADO = ORDEN_SUBIDA.filter(n => tablas[n].borrar).reverse();
  const etiqueta = `[Supabase/${nombre}]`;

  let _enviado = null;                  // { tabla: Map(llave → json de la fila) } = lo que hay en Supabase
  let _timer = null, _corriendo = false, _pendiente = false;
  const estado = {
    activo: false, inicializado: false, ultimaSync: null, ultimaDuracionMs: null,
    ultimoError: null, enviadasUltimaVez: 0, borradasUltimaVez: 0, rechazadas: [],
  };

  const sb = () => getSupabase();
  const de = cfg => sb().schema(cfg.schema).from(cfg.tabla);
  // Llave de una fila: el valor de la pk, o JSON de los valores si es compuesta.
  const llave = (cfg, f) => (cfg.pk.length === 1 ? String(f[cfg.pk[0]]) : JSON.stringify(cfg.pk.map(c => String(f[c]))));

  function deseado() {
    const t = construir();
    const out = {};
    for (const n of ORDEN_SUBIDA) {
      out[n] = new Map();
      for (const f of (t[n] || new Map()).values()) out[n].set(llave(tablas[n], f), f);
    }
    return out;
  }

  async function leerLlaves(cfg) {
    const llaves = new Set();
    for (let desde = 0; ; desde += 1000) {
      const { data, error } = await de(cfg).select(cfg.pk.join(',')).range(desde, desde + 999);
      if (error) throw new Error(`${cfg.schema}.${cfg.tabla}: ${error.message}`);
      for (const r of data) llaves.add(llave(cfg, r));
      if (data.length < 1000) break;
    }
    return llaves;
  }

  async function inicializarEnviado() {
    _enviado = {};
    for (const n of ORDEN_SUBIDA) _enviado[n] = new Map();
    // Lo que ya existe en Supabase queda como "enviado con contenido desconocido":
    // se vuelve a subir y, si ya no existe en el portal, se borra.
    for (const n of ORDEN_BORRADO) for (const k of await leerLlaves(tablas[n])) _enviado[n].set(k, null);
    if (def.alIniciar) await def.alIniciar({ sb, anotarRechazo });
  }

  function anotarRechazo(tabla, pk, mensaje) {
    estado.rechazadas = [{ tabla, pk, mensaje, at: new Date().toISOString() },
      ...estado.rechazadas.filter(r => !(r.tabla === tabla && r.pk === pk))].slice(0, 50);
  }

  // Sube filas en lotes; si un lote falla, reintenta fila por fila para que una
  // fila con problemas no frene al resto. Si fallan muchas filas seguidas, el
  // problema es de la tabla (columna faltante, tabla madre sin subir...) y no de
  // las filas: se deja la tabla para la próxima pasada en vez de reintentar
  // miles de filas una a una. Devuelve las llaves subidas.
  async function subir(n, filas) {
    const cfg = tablas[n];
    const conflicto = cfg.pk.join(',');
    const ok = [];
    let seguidos = 0;
    for (let i = 0; i < filas.length; i += LOTE) {
      const lote = filas.slice(i, i + LOTE);
      const { error } = await de(cfg).upsert(lote.map(f => f.fila), { onConflict: conflicto });
      if (!error) { ok.push(...lote.map(f => f.pk)); seguidos = 0; continue; }
      for (const f of lote) {
        const r = await de(cfg).upsert([f.fila], { onConflict: conflicto });
        if (!r.error) { ok.push(f.pk); seguidos = 0; continue; }
        anotarRechazo(n, f.pk, r.error.message);
        if (++seguidos >= MAX_FALLOS_SEGUIDOS) {
          anotarRechazo(n, '(tabla completa)', `${filas.length - ok.length} filas sin subir: ${MAX_FALLOS_SEGUIDOS} fallos seguidos, se reintenta en la próxima pasada. Último error: ${r.error.message}`);
          return ok;
        }
      }
    }
    return ok;
  }

  async function borrar(n, llaves) {
    const cfg = tablas[n];
    const ok = [];
    if (cfg.pk.length === 1) {
      for (let i = 0; i < llaves.length; i += 200) {
        const lote = llaves.slice(i, i + 200);
        const { error } = await de(cfg).delete().in(cfg.pk[0], lote);
        if (error) lote.forEach(k => anotarRechazo(n, k, 'al borrar: ' + error.message));
        else ok.push(...lote);
      }
    } else {
      for (const k of llaves) {
        const valores = JSON.parse(k);
        const { error } = await de(cfg).delete().match(Object.fromEntries(cfg.pk.map((c, i) => [c, valores[i]])));
        if (error) anotarRechazo(n, k, 'al borrar: ' + error.message); else ok.push(k);
      }
    }
    return ok;
  }

  // Al borrar filas de un padre, Supabase borra en cascada sus hijas: se
  // sacan también de "enviado" para que se vuelvan a subir si siguen en el portal.
  function olvidarHijas(padre, borradas) {
    const set = new Set(borradas);
    for (const [n, cfg] of Object.entries(tablas)) {
      if (cfg.padre?.tabla !== padre) continue;
      for (const [k, json] of _enviado[n]) {
        const v = json ? String(JSON.parse(json)[cfg.padre.columna])
          : (cfg.pk.length === 1 && cfg.pk[0] === cfg.padre.columna ? k : undefined);
        if (v !== undefined && set.has(v)) _enviado[n].delete(k);
      }
    }
  }

  async function sincronizar() {
    if (!estado.activo) return;
    if (_corriendo) { _pendiente = true; return; }
    _corriendo = true;
    const t0 = Date.now();
    try {
      if (!_enviado) { await inicializarEnviado(); estado.inicializado = true; }
      const objetivo = deseado();
      let enviadas = 0, borradas = 0;

      for (const n of ORDEN_BORRADO) {
        const sobran = [..._enviado[n].keys()].filter(k => !objetivo[n].has(k));
        if (!sobran.length) continue;
        const ok = await borrar(n, sobran);
        ok.forEach(k => _enviado[n].delete(k));
        // La llave borrada de un padre de pk simple es el valor que guardan sus hijas.
        if (tablas[n].pk.length === 1) olvidarHijas(n, ok);
        borradas += ok.length;
      }

      for (const n of ORDEN_SUBIDA) {
        let cambios = [];
        for (const [k, fila] of objetivo[n]) {
          const json = JSON.stringify(fila);
          if (_enviado[n].get(k) !== json) cambios.push({ pk: k, fila, json });
        }
        if (!cambios.length) continue;
        if (def.ordenarCambios) cambios = def.ordenarCambios(n, cambios);
        const ok = new Set(await subir(n, cambios));
        for (const c of cambios) if (ok.has(c.pk)) _enviado[n].set(c.pk, c.json);
        enviadas += ok.size;
      }
      if (def.pasoExtra) enviadas += await def.pasoExtra({ sb, anotarRechazo });

      Object.assign(estado, { ultimaSync: new Date().toISOString(), ultimaDuracionMs: Date.now() - t0, ultimoError: null, enviadasUltimaVez: enviadas, borradasUltimaVez: borradas });
      if (enviadas || borradas) console.log(`${etiqueta} ${enviadas} filas copiadas, ${borradas} borradas (${Date.now() - t0} ms)`);
    } catch (e) {
      estado.ultimoError = { mensaje: e.message, at: new Date().toISOString() };
      console.error(`${etiqueta} Error copiando a Supabase:`, e.message);
      if (!estado.inicializado) _enviado = null;   // reintentar la lectura inicial
    } finally {
      _corriendo = false;
      if (_pendiente) { _pendiente = false; programar(); }
    }
  }

  function programar() {
    if (!estado.activo) return;
    clearTimeout(_timer);
    _timer = setTimeout(() => { sincronizar(); }, ESPERA_MS);
  }

  // Llamado por la sección después de cada escritura.
  function cambio() { if (estado.activo) programar(); }

  function iniciar({ retrasoMs = 5000 } = {}) {
    if (estado.activo) return;
    if (!sb()) { console.log(`${etiqueta} Sin SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY: espejo desactivado.`); return; }
    const off = v => String(v || '').toLowerCase() === 'off';
    if (off(process.env.ESPEJO_SUPABASE) || off(process.env[def.variableOff])) {
      console.log(`${etiqueta} Espejo desactivado por variable de entorno.`); return;
    }
    estado.activo = true;
    setTimeout(() => sincronizar(), retrasoMs);      // primera pasada completa
    setInterval(() => sincronizar(), REPASO_MS).unref();
  }

  // Comparación portal vs Supabase, para validar.
  async function comparar() {
    const local = deseado();
    const out = { seccion: nombre, estado: { ...estado }, tablas: [] };
    if (!sb()) return out;
    for (const n of ORDEN_SUBIDA) {
      const cfg = tablas[n];
      let q = de(cfg).select('*', { count: 'exact', head: true });
      if (cfg.filtroConteo) q = cfg.filtroConteo(q);
      const { count, error } = await q;
      out.tablas.push({
        tabla: `${cfg.schema}.${cfg.tabla}`, portal: local[n].size, supabase: error ? null : count,
        ...(cfg.historial ? { historial: true } : {}), error: error ? error.message : null,
      });
    }
    if (def.compararExtra) out.tablas.push(...await def.compararExtra({ sb }));
    return out;
  }

  return { nombre, iniciar, cambio, sincronizar, comparar, estado, _deseado: deseado };
}

module.exports = { crearEspejo, LOTE, MAX_FALLOS_SEGUIDOS };
