const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 3000;
const PUBLIC_DIR = __dirname;
const SYNC_FILE = path.join(__dirname, 'sync_state.json');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

let syncState = {
  version: 1,
  updatedAt: 0,
  empresas: [],
  servicios: [],
  conductores: [],
  unidades: [],
  usuarios: [],
  ubicaciones: [],
  evidencias: [],
  incidencias: [],
  auditoria: [],
  auditoria_programacion: [],
  configuracion: null,
  eliminados_servicios: [],
  anulados_servicios: []
};

try {
  if (fs.existsSync(SYNC_FILE)) {
    const raw = JSON.parse(fs.readFileSync(SYNC_FILE, 'utf8'));
    if (raw && typeof raw === 'object') syncState = { ...syncState, ...raw };
  }
} catch (e) {}

const sseClients = new Set();

function persistSyncState() {
  try {
    fs.writeFile(SYNC_FILE, JSON.stringify(syncState), () => {});
  } catch (e) {}
}

function broadcastSyncEvent(payload) {
  const msg = `event: sync_update\ndata: ${JSON.stringify(payload)}\n\n`;
  sseClients.forEach(res => {
    try { res.write(msg); } catch (e) { sseClients.delete(res); }
  });
}

function mergeByKey(existing, incoming, keyFn, mergeItemFn) {
  const map = new Map();
  (existing || []).forEach(it => { const k = keyFn(it); if (k) map.set(k, it); });
  (incoming || []).forEach(it => {
    const k = keyFn(it);
    if (!k) return;
    const prev = map.get(k);
    map.set(k, prev && mergeItemFn ? mergeItemFn(prev, it) : (prev ? { ...prev, ...it } : it));
  });
  return Array.from(map.values());
}

function mergeStopLists(prevList, incList) {
  const a = Array.isArray(prevList) ? prevList : [];
  const b = Array.isArray(incList) ? incList : [];
  if (b.length === 0) return a;
  if (a.length === 0) return b;
  return b.map((nb, idx) => {
    const pa = a.find(x => (x.id && nb.id && x.id === nb.id) || (x.orden && x.orden === nb.orden)) || a[idx];
    if (!pa) return nb;
    const closed = Boolean(pa.cerrado || nb.cerrado);
    const fotos = (Array.isArray(nb.fotos) && nb.fotos.length >= (pa.fotos || []).length) ? nb.fotos : (pa.fotos || nb.fotos || []);
    return {
      ...pa,
      ...nb,
      llegada_registrada: Boolean(pa.llegada_registrada || nb.llegada_registrada),
      llegada_fecha_hora: nb.llegada_fecha_hora || pa.llegada_fecha_hora || '',
      llegada_gps: nb.llegada_gps || pa.llegada_gps || null,
      llegada_usuario: nb.llegada_usuario || pa.llegada_usuario || '',
      cerrado: closed,
      comentarios: (nb.comentarios && nb.comentarios.length >= (pa.comentarios || '').length) ? nb.comentarios : (pa.comentarios || nb.comentarios || ''),
      fotos,
      fecha_cierre: nb.fecha_cierre || pa.fecha_cierre || '',
      usuario_cierre: nb.usuario_cierre || pa.usuario_cierre || ''
    };
  });
}

function mergeServicioRecord(prev, inc) {
  const prevTs = Number(prev._localUpdatedAt || 0);
  const incTs = Number(inc._localUpdatedAt || 0);
  const base = incTs >= prevTs ? { ...prev, ...inc } : { ...inc, ...prev };
  base._localUpdatedAt = Math.max(prevTs, incTs);
  base.puntos_carga = mergeStopLists(prev.puntos_carga, inc.puntos_carga);
  base.puntos_descarga = mergeStopLists(prev.puntos_descarga, inc.puntos_descarga);
  base.paradas = mergeStopLists(prev.paradas, inc.paradas);
  base.tramos = (Array.isArray(inc.tramos) && inc.tramos.length >= (prev.tramos || []).length) ? inc.tramos : (prev.tramos || []);
  base.evidencias = mergeByKey(prev.evidencias, inc.evidencias, e => e && e.id_evidencia);
  const evtMap = new Map();
  [...(inc.eventos_historial || []), ...(prev.eventos_historial || [])].forEach(ev => {
    if (!ev) return;
    const k = ev.id_evento || `${ev.fecha_hora}|${ev.evento}|${ev.observacion}`;
    if (!evtMap.has(k)) evtMap.set(k, ev);
  });
  base.eventos_historial = Array.from(evtMap.values()).slice(0, 120);
  const caMap = new Map();
  [...(inc.cambios_asignacion || []), ...(prev.cambios_asignacion || [])].forEach(ca => {
    if (!ca) return;
    const k = `${ca.fecha_hora}|${ca.detalle || ca.conductor_nuevo || ca.motivo}`;
    if (!caMap.has(k)) caMap.set(k, ca);
  });
  base.cambios_asignacion = Array.from(caMap.values()).slice(0, 80);
  return base;
}

const server = http.createServer((req, res) => {
  let reqPath = decodeURI(req.url.split('?')[0]);

  if (reqPath === '/api/sync/events' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ version: syncState.version, updatedAt: syncState.updatedAt })}\n\n`);
    sseClients.add(res);
    const keepAlive = setInterval(() => {
      try { res.write(`: ping\n\n`); } catch (e) {}
    }, 25000);
    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
    return;
  }

  if (reqPath === '/api/sync/state' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ status: 'OK', version: syncState.version, updatedAt: syncState.updatedAt, state: syncState }));
    return;
  }

  if (reqPath === '/api/sync/push' && req.method === 'POST') {
    let rawBody = '';
    req.on('data', chunk => {
      rawBody += chunk;
      if (rawBody.length > 25 * 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(rawBody || '{}');
        const st = body.state || body;
        if (Array.isArray(st.empresas)) syncState.empresas = mergeByKey(syncState.empresas, st.empresas, e => e && e.id, (p, i) => (Number(i._localUpdatedAt || 0) >= Number(p._localUpdatedAt || 0) ? { ...p, ...i } : { ...i, ...p }));
        if (Array.isArray(st.servicios)) syncState.servicios = mergeByKey(syncState.servicios, st.servicios, s => s && s.cod_servicio, mergeServicioRecord);
        if (Array.isArray(st.conductores)) syncState.conductores = mergeByKey(syncState.conductores, st.conductores, c => c && c.id_conductor, (p, i) => (Number(i._localUpdatedAt || 0) >= Number(p._localUpdatedAt || 0) ? { ...p, ...i } : { ...i, ...p }));
        if (Array.isArray(st.unidades)) syncState.unidades = mergeByKey(syncState.unidades, st.unidades, u => u && u.placa);
        if (Array.isArray(st.usuarios)) syncState.usuarios = mergeByKey(syncState.usuarios, st.usuarios, u => u && String(u.usuario || '').toLowerCase(), (p, i) => (Number(i._localUpdatedAt || 0) >= Number(p._localUpdatedAt || 0) ? { ...p, ...i } : { ...i, ...p }));
        if (Array.isArray(st.ubicaciones)) syncState.ubicaciones = mergeByKey(st.ubicaciones, syncState.ubicaciones, u => u && u.id_ubicacion).slice(0, 300);
        if (Array.isArray(st.evidencias)) syncState.evidencias = mergeByKey(st.evidencias, syncState.evidencias, e => e && e.id_evidencia).slice(0, 200);
        if (Array.isArray(st.incidencias)) syncState.incidencias = mergeByKey(st.incidencias, syncState.incidencias, i => i && i.id_incidencia).slice(0, 150);
        if (Array.isArray(st.auditoria)) syncState.auditoria = mergeByKey(st.auditoria, syncState.auditoria, a => a && `${a.id}|${a.fecha}|${a.detalle}`).slice(0, 150);
        if (Array.isArray(st.auditoria_programacion)) syncState.auditoria_programacion = mergeByKey(st.auditoria_programacion, syncState.auditoria_programacion, a => a && `${a.cod_servicio}|${a.fecha}|${a.hora}|${a.accion}`).slice(0, 120);
        if (st.configuracion && typeof st.configuracion === 'object') syncState.configuracion = { ...(syncState.configuracion || {}), ...st.configuracion };
        if (Array.isArray(st.eliminados_servicios)) syncState.eliminados_servicios = Array.from(new Set([...(syncState.eliminados_servicios || []), ...st.eliminados_servicios]));
        if (Array.isArray(st.anulados_servicios)) syncState.anulados_servicios = Array.from(new Set([...(syncState.anulados_servicios || []), ...st.anulados_servicios]));

        syncState.version += 1;
        syncState.updatedAt = Date.now();
        persistSyncState();
        broadcastSyncEvent({ version: syncState.version, updatedAt: syncState.updatedAt, origen: body.clientId || 'client', evento: body.evento || 'DB_ACTUALIZADA' });

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ status: 'OK', version: syncState.version, updatedAt: syncState.updatedAt }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ status: 'ERROR', mensaje: err.message }));
      }
    });
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
    res.end();
    return;
  }

  if (reqPath === '/' || reqPath === '') reqPath = '/index.html';
  const filePath = path.join(PUBLIC_DIR, reqPath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('403 Prohibido');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 No Encontrado: ' + reqPath);
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Pragma': 'no-cache',
      'Expires': '0'
    });

    const stream = fs.createReadStream(filePath);
    stream.pipe(res);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor local activo en: http://localhost:${PORT}`);
});
