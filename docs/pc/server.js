// Vista para Windows: servidor local (solo modulos incluidos de Node).
const VERSION = 2;
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { spawn } = require('child_process');

const PUERTO = Number(process.env.PORT) || 8724;
const DIR_DATOS = process.env.VISTA_DATOS || path.join(__dirname, 'datos');
const DIR_SALIDA = process.env.VISTA_SALIDA || path.join(os.homedir(), 'Videos', 'Vista');
const SUBS_JSON = path.join(DIR_DATOS, 'subs.json');
const TITULOS_JSON = path.join(DIR_DATOS, 'titulos.json');
const SIN_RED = process.env.VISTA_SIN_RED === '1';
const SIN_ACTUALIZAR = process.env.VISTA_SIN_ACTUALIZAR === '1';
const RSS_BASE = process.env.VISTA_RSS_BASE || 'https://www.youtube.com/feeds/videos.xml?channel_id=';
const ACTUALIZA_URL = (() => {
  const b = process.env.VISTA_ACTUALIZA_URL || 'https://raw.githubusercontent.com/msantos4321-bit/vista/main/docs/pc/';
  return b.endsWith('/') ? b : b + '/';
})();
const ACTUALIZA_DESTINO = process.env.VISTA_ACTUALIZA_DESTINO || '';
const ESPERA = Number(process.env.VISTA_ESPERA) || 0;
const LOCAL_EXE = path.join(__dirname, 'yt-dlp.exe');
const YTDLP = process.env.YTDLP_BIN || (fs.existsSync(LOCAL_EXE) ? LOCAL_EXE : 'yt-dlp');
const PREFIJO = process.env.YTDLP_PREFIX ? [process.env.YTDLP_PREFIX] : ['--js-runtimes', 'node'];
const INDEX = path.join(__dirname, 'index.html');
const argsYtdlp = extra => [...PREFIJO, '--extractor-args', 'youtube:lang=es', ...extra];

fs.mkdirSync(DIR_DATOS, { recursive: true });
fs.mkdirSync(DIR_SALIDA, { recursive: true });

let cacheFeed = { at: 0, videos: [] };
let jobs = [];
let sigJob = 0;
let estadoActualizacion = { actualizado: false, nueva: null };
let titulos = { videos: {}, canales: {}, revisado: {} };
let titulosEnCurso = false;
try {
  const t = JSON.parse(fs.readFileSync(TITULOS_JSON, 'utf8'));
  if (t && typeof t === 'object' && !Array.isArray(t)) {
    if (t.videos || t.canales || t.revisado) {
      if (t.videos && typeof t.videos === 'object' && !Array.isArray(t.videos)) titulos.videos = t.videos;
      if (t.canales && typeof t.canales === 'object' && !Array.isArray(t.canales)) titulos.canales = t.canales;
      if (t.revisado && typeof t.revisado === 'object' && !Array.isArray(t.revisado)) titulos.revisado = t.revisado;
    } else {
      for (const k of Object.keys(t)) {
        if (typeof t[k] !== 'string') continue;
        if (/^UC[\w-]{22}$/.test(k)) titulos.canales[k] = t[k];
        else titulos.videos[k] = t[k];
      }
    }
  }
} catch { /* sin titulos guardados */ }
const guardarTitulos = () => {
  try { fs.writeFileSync(TITULOS_JSON, JSON.stringify(titulos, null, 2), 'utf8'); } catch {}
};

const json = (res, code, obj) => {
  const t = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(t) });
  res.end(t);
};

const leerSubs = () => {
  try {
    const a = JSON.parse(fs.readFileSync(SUBS_JSON, 'utf8'));
    return Array.isArray(a) ? a : [];
  } catch { return []; }
};
const guardarSubs = subs => fs.writeFileSync(SUBS_JSON, JSON.stringify(subs, null, 2), 'utf8');

const leerCuerpo = req => new Promise((ok, mal) => {
  const partes = [];
  let n = 0;
  req.on('data', c => { n += c.length; if (n > 20 * 1024 * 1024) { mal(new Error('cuerpo demasiado grande')); req.destroy(); return; } partes.push(c); });
  req.on('end', () => ok(Buffer.concat(partes).toString('utf8')));
  req.on('error', mal);
});

const limpiar = s => String(s == null ? '' : s).replace(/^\uFEFF/, '').trim();
const decodificar = s => String(s || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&').trim();

const idDeEnlace = s => { const m = String(s || '').match(/(UC[\w-]{22})/); return m ? m[1] : null; };

function parseCsvLine(line) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur.trim()); cur = ''; }
    else cur += c;
  }
  out.push(cur.trim());
  return out;
}

function importar(texto, subs) {
  const cuerpo = limpiar(texto);
  if (!cuerpo) return { error: 'El archivo esta vacio' };
  const antes = new Set(subs.map(s => s.id));
  const agregados = [];
  let total = 0;
  const agregar = (id, nombre, url, avatar) => {
    if (!id || antes.has(id)) return;
    antes.add(id);
    agregados.push({ id, name: nombre || id, url: url || ('https://www.youtube.com/channel/' + id), avatar: avatar || '' });
  };
  let procesadoJson = false;
  if (/^[\[{]/.test(cuerpo)) {
    try {
      const j = JSON.parse(cuerpo);
      const lista = j && Array.isArray(j.subs) ? j.subs : (Array.isArray(j) ? j : null);
      if (lista) {
        procesadoJson = true;
        for (const s of lista) {
          if (!s || typeof s !== 'object') continue;
          const enlace = s.url || s.u || '';
          const id = idDeEnlace(enlace) || (typeof s.id === 'string' && /^UC[\w-]{22}$/.test(s.id) ? s.id : null);
          if (!id) continue;
          total++;
          agregar(id, limpiar(s.name || s.nombre || s.title || s.n), enlace || ('https://www.youtube.com/channel/' + id), s.avatar || s.a || '');
        }
      }
    } catch { /* sigue con otros formatos */ }
  }
  if (!procesadoJson) {
    const lineas = cuerpo.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const primera = (lineas[0] || '').toLowerCase();
    if (/channel id|id de canal/.test(primera)) {
      for (const linea of lineas.slice(1)) {
        const cols = parseCsvLine(linea);
        const id = idDeEnlace(cols[0]) || idDeEnlace(cols[1]);
        if (!id) continue;
        total++;
        agregar(id, limpiar(cols[2]), limpiar(cols[1]), '');
      }
    } else {
      const vistos = new Set();
      const re = /(?:youtube\.com\/channel\/|^)(UC[\w-]{22})/gim;
      for (const linea of lineas) {
        for (const m of linea.matchAll(re)) {
          const id = m[1];
          total++;
          if (!vistos.has(id)) { vistos.add(id); agregar(id, id, 'https://www.youtube.com/channel/' + id, ''); }
        }
      }
    }
  }
  if (total === 0) return { error: 'No se encontraron canales en el archivo' };
  if (agregados.length) { subs.push(...agregados); guardarSubs(subs); cacheFeed = { at: 0, videos: [] }; }
  return { nuevos: agregados.length, total };
}

function correrYtdlp(args, timeoutMs) {
  return new Promise(ok => {
    let salida = '', err = '', hecho = false;
    let p;
    try { p = spawn(YTDLP, argsYtdlp(args), { windowsHide: true }); }
    catch (e) { return ok({ code: -1, stdout: '', stderr: e.message }); }
    const timer = timeoutMs ? setTimeout(() => { try { p.kill(); } catch {} }, timeoutMs) : null;
    const fin = r => { if (hecho) return; hecho = true; if (timer) clearTimeout(timer); ok(r); };
    p.stdout.on('data', d => salida += d.toString('utf8'));
    p.stderr.on('data', d => err += d.toString('utf8'));
    p.on('error', e => fin({ code: -1, stdout: salida, stderr: e.message }));
    p.on('close', code => fin({ code, stdout: salida, stderr: err }));
  });
}

async function traerFeed(subs) {
  if (SIN_RED) return [];
  if (cacheFeed.at && Date.now() - cacheFeed.at < 15 * 60 * 1000) return cacheFeed.videos;
  const videos = [];
  const cola = subs.slice();
  const trabajador = async () => {
    while (cola.length) {
      const s = cola.shift();
      try {
        const ctl = new AbortController();
        const t = setTimeout(() => ctl.abort(), 10000);
        const r = await fetch(RSS_BASE + encodeURIComponent(s.id), { signal: ctl.signal });
        clearTimeout(t);
        if (!r.ok) continue;
        const xml = await r.text();
        const re = /<entry>([\s\S]*?)<\/entry>/g;
        for (const m of xml.matchAll(re)) {
          const e = m[1];
          const vid = (e.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1];
          if (!vid) continue;
          const titulo = decodificar((e.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '');
          const publicado = (e.match(/<published>([^<]+)<\/published>/) || [])[1] || '';
          const autor = decodificar((e.match(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>/) || [])[1] || s.name || '');
          videos.push({ id: vid.trim(), title: titulo, channel: autor, channelId: s.id, published: publicado, thumb: 'https://i.ytimg.com/vi/' + vid.trim() + '/mqdefault.jpg' });
        }
      } catch { /* ignora suscripciones que fallan */ }
    }
  };
  await Promise.all(Array.from({ length: 6 }, trabajador));
  videos.sort((a, b) => String(b.published).localeCompare(String(a.published)));
  const recorte = videos.slice(0, 150);
  cacheFeed = { at: Date.now(), videos: recorte };
  return recorte;
}

function aplicarTitulos(videos) {
  return videos.map(v => {
    const o = Object.assign({}, v);
    if (titulos.videos[v.id]) o.title = titulos.videos[v.id];
    if (v.channelId && titulos.canales[v.channelId]) o.channel = titulos.canales[v.channelId];
    return o;
  });
}

function programarTitulos(videos) {
  if (SIN_RED || titulosEnCurso) return;
  const cids = [], vistos = new Set();
  for (const v of videos.slice(0, 80)) {
    const c = v && v.channelId;
    if (!c || vistos.has(c)) continue;
    vistos.add(c);
    const ts = Number(titulos.revisado[c]) || 0;
    if (Date.now() - ts < 12 * 60 * 60 * 1000) continue;
    cids.push(c);
  }
  const lote = cids.slice(0, 12);
  if (!lote.length) return;
  titulosEnCurso = true;
  (async () => {
    const cola = lote.slice();
    const trabajador = async () => {
      while (cola.length) {
        const cid = cola.shift();
        try {
          const r = await correrYtdlp(['--flat-playlist', '-J', '--playlist-end', '30', 'https://www.youtube.com/channel/' + cid + '/videos'], 60000);
          if (r.code !== 0) continue;
          let d;
          try { d = JSON.parse(r.stdout); } catch { continue; }
          if (!d || typeof d !== 'object') continue;
          const entries = Array.isArray(d.entries) ? d.entries : [];
          for (const e of entries) {
            if (e && e.id && e.title) titulos.videos[e.id] = String(e.title);
          }
          let nombre = d.channel || d.uploader || '';
          if (!nombre && entries[0]) nombre = entries[0].channel || entries[0].uploader || '';
          if (nombre) titulos.canales[cid] = String(nombre);
          titulos.revisado[cid] = Date.now();
          guardarTitulos();
        } catch { /* una llamada que falla no se marca */ }
      }
    };
    await Promise.all(Array.from({ length: 3 }, trabajador));
  })().catch(() => {}).finally(() => { titulosEnCurso = false; });
}

function parsearId(v) {
  const s = String(v || '').trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  const m = s.match(/(?:watch\?[^#]*\bv=|youtu\.be\/|shorts\/|live\/|embed\/)([\w-]{11})/);
  return m ? m[1] : null;
}

function nuevoJob(v, tipo) {
  const id = 'j' + (++sigJob);
  const j = { id, v, titulo: v, tipo, estado: 'bajando', pct: 0, archivo: '', detalle: '' };
  jobs.push(j);
  if (jobs.length > 200) jobs = jobs.slice(-200);
  return j;
}

function lanzarDescarga(job, id) {
  const argsTipo = job.tipo === 'audio' ? ['-x', '--audio-format', 'mp3']
    : job.tipo === 'vivo' ? ['--live-from-start', '-f', 'b', '--merge-output-format', 'mp4']
    : ['-f', 'bv*[height<=1080]+ba/b[height<=1080]/b', '--merge-output-format', 'mp4'];
  const plantilla = path.join(DIR_SALIDA, '%(title).120s [%(id)s].%(ext)s');
  const args = [...argsTipo, '--no-playlist', '--newline', '--no-warnings', '-o', plantilla, 'https://www.youtube.com/watch?v=' + id];
  let p;
  try { p = spawn(YTDLP, argsYtdlp(args), { windowsHide: true }); }
  catch (e) { job.estado = 'error'; job.detalle = String(e.message).slice(-200); return; }
  const ultimas = [];
  let pendiente = '';
  const guardarLinea = linea => {
    const l = linea.trim();
    if (!l) return;
    ultimas.push(l);
    if (ultimas.length > 20) ultimas.shift();
    let m = l.match(/\[download\]\s+([\d.]+)%/);
    if (m) job.pct = Math.min(100, parseFloat(m[1]));
    m = l.match(/Merging formats into "(.+)"\s*$/) || l.match(/Destination:\s*(.+)$/);
    if (m) { job.archivo = m[1].trim(); job.titulo = path.basename(job.archivo) || job.v; }
  };
  const leer = d => {
    pendiente += d.toString('utf8');
    const partes = pendiente.split(/\r?\n/);
    pendiente = partes.pop();
    partes.forEach(guardarLinea);
  };
  p.stdout.on('data', leer);
  p.stderr.on('data', leer);
  p.on('error', e => { job.estado = 'error'; job.detalle = String(e.message).slice(-200); });
  p.on('close', code => {
    if (pendiente) guardarLinea(pendiente);
    if (job.estado !== 'bajando') return;
    if (code === 0) { job.estado = 'listo'; job.pct = 100; }
    else {
      job.estado = 'error';
      job.detalle = ultimas.join(' | ').slice(-200) || ('yt-dlp termino con codigo ' + code);
    }
  });
}

const FORMATO_STREAM = 'bv*[height<=1080][vcodec^=avc1]+ba[language^=es]/best[height<=1080][ext=mp4]/best[ext=mp4]/best';

function hostsSync() {
  const env = process.env.VISTA_SYNC_HOSTS;
  if (env !== undefined) {
    return String(env).split(',').map(x => x.trim()).filter(Boolean).map(h => {
      let s = h.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
      if (!/:\d+$/.test(s)) s += ':8723';
      return s;
    });
  }
  const out = [];
  try {
    const ifs = os.networkInterfaces();
    for (const nombre of Object.keys(ifs)) {
      for (const a of ifs[nombre] || []) {
        if (!a || (a.family !== 'IPv4' && a.family !== 4) || a.internal) continue;
        const partes = String(a.address || '').split('.');
        if (partes.length !== 4) continue;
        const pre = partes.slice(0, 3).join('.');
        for (let i = 1; i <= 254; i++) out.push(pre + '.' + i + ':8723');
      }
    }
  } catch {}
  return out;
}

async function pedirJson(url, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
  finally { clearTimeout(t); }
}

async function sincronizar() {
  const hosts = hostsSync();
  const subs = leerSubs();
  let aparatos = 0, nuevos = 0;
  const encontrados = [];
  const cola = hosts.slice();
  const n = Math.min(48, Math.max(1, hosts.length));
  const trabajador = async () => {
    while (cola.length) {
      const h = cola.shift();
      try {
        const estado = await pedirJson('http://' + h + '/estado', 700);
        if (!estado || typeof estado !== 'object' || estado.app !== 'Vista') continue;
        aparatos++;
        const datos = await pedirJson('http://' + h + '/suscripciones', 1500);
        if (datos && Array.isArray(datos.subs)) encontrados.push(datos);
      } catch {}
    }
  };
  await Promise.all(Array.from({ length: n }, trabajador));
  for (const datos of encontrados) {
    const r = importar(JSON.stringify({ vista: 1, subs: datos.subs }), subs);
    if (r && !r.error) nuevos += r.nuevos || 0;
  }
  return { aparatos, nuevos };
}

const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

async function actualizarAutomatica() {
  if (SIN_ACTUALIZAR || SIN_RED) return;
  try {
    const r = await fetch(ACTUALIZA_URL + 'version.json');
    if (!r.ok) return;
    const info = await r.json();
    if (!info || typeof info !== 'object') return;
    const N = Number(info.version);
    if (!Number.isFinite(N) || N <= VERSION) return;
    const archivos = info.archivos && typeof info.archivos === 'object' ? info.archivos : {};
    const permitidos = ['server.js', 'index.html'];
    const contenidos = {};
    for (const nombre of permitidos) {
      const esperado = archivos[nombre];
      if (typeof esperado !== 'string' || !/^[a-f0-9]{64}$/i.test(esperado)) return;
      const rr = await fetch(ACTUALIZA_URL + nombre);
      if (!rr.ok) return;
      const buf = Buffer.from(await rr.arrayBuffer());
      if (sha256(buf) !== esperado.toLowerCase()) return;
      contenidos[nombre] = buf;
    }
    const destino = ACTUALIZA_DESTINO || __dirname;
    fs.mkdirSync(destino, { recursive: true });
    for (const nombre of permitidos) {
      const final = path.join(destino, nombre);
      const tmp = final + '.tmp-' + process.pid;
      fs.writeFileSync(tmp, contenidos[nombre]);
      fs.renameSync(tmp, final);
    }
    estadoActualizacion = { actualizado: true, nueva: N };
    if (!ACTUALIZA_DESTINO) {
      try {
        const p = spawn(process.execPath, [__filename], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, VISTA_ESPERA: '1500' } });
        p.unref();
      } catch {}
      setTimeout(() => process.exit(0), 100);
    }
  } catch { /* cualquier error se ignora sin ruido */ }
}

function revisarYtdlp() {
  if (SIN_ACTUALIZAR) return;
  if (!fs.existsSync(LOCAL_EXE)) return;
  const marca = path.join(DIR_DATOS, 'ytdlp-revisado.txt');
  let toca = true;
  try {
    const st = fs.statSync(marca);
    toca = !st || (Date.now() - st.mtimeMs > 3 * 24 * 60 * 60 * 1000);
  } catch { toca = true; }
  if (!toca) return;
  const marcar = () => { try { fs.writeFileSync(marca, new Date().toISOString(), 'utf8'); } catch {} };
  try {
    const p = spawn(LOCAL_EXE, argsYtdlp(['-U']), { windowsHide: true, stdio: 'ignore' });
    p.on('error', marcar);
    p.on('close', marcar);
  } catch { marcar(); }
}

const MIME = { '.html': 'text/html; charset=utf-8' };

// Google Takeout entrega un .zip: se descomprime con PowerShell (sin shell) y se busca el CSV de suscripciones.
function leerBuffer(req, max) {
  return new Promise((ok, mal) => {
    const partes = []; let n = 0;
    req.on('data', d => { n += d.length; if (n > max) { mal(new Error('Archivo muy grande')); try { req.destroy(); } catch {} return; } partes.push(d); });
    req.on('end', () => ok(Buffer.concat(partes)));
    req.on('error', mal);
  });
}
function buscarCsv(dir, prof) {
  if (prof > 6) return null;
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of ents) if (e.isFile() && /^(subscriptions|suscripciones)\.csv$/i.test(e.name)) return path.join(dir, e.name);
  for (const e of ents) if (e.isDirectory()) { const r = buscarCsv(path.join(dir, e.name), prof + 1); if (r) return r; }
  return null;
}
async function importarZip(buf) {
  const base = path.join(DIR_DATOS, 'zip-' + Date.now());
  fs.mkdirSync(base, { recursive: true });
  const zip = path.join(base, 'a.zip'), sal = path.join(base, 'x');
  fs.writeFileSync(zip, buf);
  const r = await new Promise(ok => {
    let p;
    try { p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Expand-Archive -LiteralPath $args[0] -DestinationPath $args[1] -Force', zip, sal], { windowsHide: true }); }
    catch (e) { return ok({ code: -1 }); }
    const t = setTimeout(() => { try { p.kill(); } catch {} }, 60000);
    p.on('error', () => { clearTimeout(t); ok({ code: -1 }); });
    p.on('close', code => { clearTimeout(t); ok({ code }); });
  });
  const csv = r.code === 0 ? buscarCsv(sal, 0) : null;
  const texto = csv ? fs.readFileSync(csv, 'utf8') : '';
  try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
  if (!texto) return { error: 'No encontre las suscripciones dentro del zip' };
  return importar(texto, leerSubs());
}

async function manejar(req, res) {
  const u = new URL(req.url, 'http://127.0.0.1');
  const ruta = u.pathname, metodo = req.method;
  if (metodo === 'GET' && (ruta === '/' || ruta === '/index.html')) {
    const html = fs.readFileSync(INDEX);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': html.length });
    return res.end(html);
  }
  if (!ruta.startsWith('/api/')) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('No encontrado');
  }
  if (metodo === 'GET' && ruta === '/api/subs') return json(res, 200, { subs: leerSubs() });
  if (metodo === 'POST' && ruta === '/api/import') {
    const cuerpo = await leerCuerpo(req);
    const subs = leerSubs();
    const r = importar(cuerpo, subs);
    if (r.error) return json(res, 400, { error: r.error });
    return json(res, 200, r);
  }
  if (metodo === 'POST' && ruta === '/api/import-zip') {
    let r;
    try { r = await importarZip(await leerBuffer(req, 200 * 1024 * 1024)); } catch (e) { r = { error: e.message || 'No se pudo leer el zip' }; }
    if (r.error) return json(res, 400, { error: r.error });
    return json(res, 200, r);
  }
  if (metodo === 'DELETE' && ruta === '/api/subs') {
    const id = u.searchParams.get('id');
    const subs = leerSubs().filter(s => s.id !== id);
    guardarSubs(subs);
    cacheFeed = { at: 0, videos: [] };
    return json(res, 200, { ok: true });
  }
  if (metodo === 'GET' && ruta === '/api/feed') {
    if (SIN_RED) return json(res, 200, { videos: [] });
    const videos = aplicarTitulos(await traerFeed(leerSubs()));
    programarTitulos(videos);
    return json(res, 200, { videos });
  }
  if (metodo === 'GET' && ruta === '/api/version') {
    return json(res, 200, { version: VERSION, actualizado: estadoActualizacion.actualizado, nueva: estadoActualizacion.nueva });
  }
  if (metodo === 'POST' && ruta === '/api/sincronizar') {
    return json(res, 200, await sincronizar());
  }
  if (metodo === 'GET' && ruta === '/api/buscar') {
    const q = (u.searchParams.get('q') || '').trim();
    if (!q) return json(res, 200, { videos: [] });
    const r = await correrYtdlp(['ytsearch12:' + q, '--flat-playlist', '-J', '--no-warnings'], 60000);
    if (r.code !== 0) return json(res, 502, { error: (r.stderr || 'No se pudo buscar').trim().slice(-200) });
    let datos = null;
    try { datos = JSON.parse(r.stdout); } catch { return json(res, 502, { error: 'Respuesta de busqueda ilegible' }); }
    const videos = ((datos && datos.entries) || []).filter(e => e && e.id).map(e => ({
      id: e.id,
      title: e.title || '',
      channel: e.channel || e.uploader || '',
      thumb: 'https://i.ytimg.com/vi/' + e.id + '/mqdefault.jpg'
    }));
    return json(res, 200, { videos });
  }
  if (metodo === 'GET' && ruta === '/api/stream') {
    const v = u.searchParams.get('v') || '';
    if (!/^[\w-]{11}$/.test(v)) return json(res, 400, { error: 'enlace no valido' });
    const r = await correrYtdlp(['-f', FORMATO_STREAM, '-g', '--no-playlist', '--no-warnings', 'https://www.youtube.com/watch?v=' + v], 60000);
    const lineas = (r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (r.code !== 0 || !lineas.length) return json(res, 502, { error: (r.stderr || 'No se pudo reproducir').trim().slice(-200) });
    const salida = { url: lineas[0], title: '' };
    if (lineas[1]) salida.audio = lineas[1];
    return json(res, 200, salida);
  }
  if (metodo === 'POST' && ruta === '/api/descargar') {
    const cuerpo = await leerCuerpo(req);
    let datos;
    try { datos = JSON.parse(cuerpo || '{}'); } catch { return json(res, 400, { error: 'Cuerpo no valido' }); }
    const id = parsearId(datos.v);
    if (!id) return json(res, 400, { error: 'enlace no valido' });
    const tipo = datos.tipo === 'audio' || datos.tipo === 'vivo' ? datos.tipo : (datos.tipo === 'video' || !datos.tipo ? 'video' : null);
    if (!tipo) return json(res, 400, { error: 'tipo no valido' });
    const job = nuevoJob(id, tipo);
    lanzarDescarga(job, id);
    return json(res, 200, { job: job.id });
  }
  if (metodo === 'GET' && ruta === '/api/jobs') return json(res, 200, { jobs: jobs.slice(-30) });
  if (metodo === 'POST' && ruta === '/api/carpeta') {
    if (process.platform === 'win32') { try { spawn('explorer.exe', [DIR_SALIDA]); } catch {} }
    return json(res, 200, { ok: true });
  }
  if (metodo === 'POST' && ruta === '/api/cerrar') {
    json(res, 200, { ok: true });
    setTimeout(() => process.exit(0), 500);
    return;
  }
  return json(res, 404, { error: 'Ruta no encontrada' });
}

const servidor = http.createServer((req, res) => {
  manejar(req, res).catch(e => {
    try {
      if (!res.headersSent) json(res, 500, { error: String((e && e.message) || e).slice(-200) });
      else res.end();
    } catch {}
  });
});
servidor.on('clientError', (e, socket) => { try { socket.destroy(); } catch {} });
const iniciarServidor = () => {
  servidor.listen(PUERTO, '127.0.0.1', () => {
    console.log('Vista en http://127.0.0.1:' + PUERTO);
  });
};
if (ESPERA > 0) setTimeout(iniciarServidor, ESPERA); else iniciarServidor();
setTimeout(() => { actualizarAutomatica(); }, 2000);
revisarYtdlp();
