// Sleep Manager: web UI that puts Coolify apps to sleep when idle (via Sablier) and wakes them on access.
// Zero dependencies. Talks to Docker via the socket and writes a Traefik file-provider config.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import crypto from 'node:crypto';

const USER = process.env.PANEL_USER || 'admin';
const PASS = process.env.PANEL_PASS || '';
const PORT = Number(process.env.PORT) || 8080;
const PROXY_PORT = Number(process.env.PROXY_PORT) || 10001;
const SOCK = '/var/run/docker.sock';
const DYN = process.env.DYN_DIR || '/traefik-dynamic';
const STATE = '/data/state.json';
const SABLIER = process.env.SABLIER_URL || 'http://sablier-svc:10000';
const DOLLAR = String.fromCharCode(36);
const DD = DOLLAR + DOLLAR;

let state = { apps: {} };
try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
const save = () => { try { fs.mkdirSync('/data', { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(state, null, 1)); } catch (e) { console.error('save', e.message); } };

function docker(method, path, payload) {
  return new Promise((resolve, reject) => {
    const data = payload === undefined ? null : JSON.stringify(payload);
    const r = http.request({ socketPath: SOCK, path, method, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (x) => {
      let b = '';
      x.on('data', (c) => (b += c));
      x.on('end', () => { let j = null; try { j = JSON.parse(b); } catch {} resolve({ status: x.statusCode, body: j, raw: b }); });
    });
    r.on('error', reject);
    r.end(data || undefined);
  });
}

let found = {};
let proxyId = null;
let sablierSvcId = null;
let selfHost = 'sablier-panel';

async function discover() {
  const { body } = await docker('GET', '/containers/json?all=1');
  const out = {};
  for (const c of body || []) {
    const L = c.Labels || {};
    const name = c.Names[0].replace(/^\//, '');
    if (name === 'sablier-svc' || name.startsWith('sablier-svc-')) sablierSvcId = c.Id;
    if (name === 'coolify-proxy' || L['coolify.proxy']) proxyId = c.Id;
    if (L['traefik.http.routers.sleep-manager.rule'] || name === 'sablier-panel') selfHost = name;
    if (L['coolify.proxy'] || L['sleep.manager.ignore'] || /^(sablier|coolify)/.test(name)) continue;
    const routers = {}, services = {}, mws = {};
    for (const [k, v] of Object.entries(L)) {
      let m;
      if ((m = k.match(/^traefik\.http\.routers\.([^.]+)\.(.+)$/))) (routers[m[1]] = routers[m[1]] || {})[m[2].toLowerCase()] = v;
      else if ((m = k.match(/^traefik\.http\.services\.([^.]+)\.(.+)$/))) (services[m[1]] = services[m[1]] || {})[m[2].toLowerCase()] = v;
      else if ((m = k.match(/^traefik\.http\.middlewares\.([^.]+)\.(.+)$/))) (mws[m[1]] = mws[m[1]] || {})[m[2].toLowerCase()] = v;
    }
    const rs = Object.keys(routers).filter((r) => routers[r].rule && /Host\(/.test(routers[r].rule));
    if (!rs.length) continue;
    const key = name.replace(/-(\d{9,}|\d{8}T\d{6})$/, '');
    if (out[key] && out[key].created > c.Created) continue;
    const hosts = new Set();
    for (const r of rs) for (const m of routers[r].rule.matchAll(/Host\(`([^`]+)`\)/g)) hosts.add(m[1]);
    let port = '80';
    for (const s of Object.values(services)) if (s['loadbalancer.server.port']) { port = s['loadbalancer.server.port']; break; }
    out[key] = {
      key, id: c.Id, name, created: c.Created, state: c.State, status: c.Status,
      display: L['coolify.resourceName'] || L['coolify.name'] || key,
      hosts: [...hosts], routers: Object.fromEntries(rs.map((r) => [r, routers[r]])), mws, port,
    };
  }
  found = out;
}

const LISTKEYS = ['users', 'usersfile', 'excludedcontenttypes', 'includedcontenttypes', 'prefixes'];
const KEYCASE = { excludedcontenttypes: 'excludedContentTypes', includedcontenttypes: 'includedContentTypes', usersfile: 'usersFile', minresponsebodybytes: 'minResponseBodyBytes' };
const MWTYPE = { basicauth: 'basicAuth', redirectscheme: 'redirectScheme', redirectregex: 'redirectRegex', stripprefix: 'stripPrefix', addprefix: 'addPrefix', compress: 'compress', headers: 'headers' };
function convertMw(flat) {
  const o = {};
  for (const [k, v0] of Object.entries(flat)) {
    const parts = k.split('.');
    parts[0] = MWTYPE[parts[0]] || parts[0];
    let v = v0;
    if (v === 'true') v = true; else if (v === 'false') v = false;
    else if (typeof v === 'string') v = v.split(DD).join(DOLLAR);
    const last = parts[parts.length - 1];
    if (parts.length > 1 && LISTKEYS.includes(last) && typeof v === 'string') v = v.split(',');
    if (parts.length === 1 && v === true) v = {};
    let t = o;
    for (let i = 0; i < parts.length - 1; i++) t = t[parts[i]] = t[parts[i]] || {};
    t[KEYCASE[last] || last] = v;
  }
  return o;
}

const THEMES = ['hacker-terminal', 'ghost', 'matrix', 'shuffle'];

function build() {
  const h = { routers: {}, services: {}, middlewares: {} };
  for (const [key, cfg] of Object.entries(state.apps)) {
    const a = found[key];
    if (!cfg.enabled || !a) continue;
    h.services['sab-' + key] = { loadBalancer: { servers: [{ url: 'http://' + a.name + ':' + a.port }] } };
    h.middlewares['sab-wake-' + key] = {
      plugin: {
        sablier: {
          sablierUrl: 'http://sablier-panel:' + PROXY_PORT,
          names: a.name,
          sessionDuration: (cfg.minutes || 10) + 'm',
          keepAliveInterval: '1m',
          dynamic: {
            displayName: a.display,
            theme: THEMES.includes(cfg.theme) ? cfg.theme : 'hacker-terminal',
            showDetails: true,
            refreshFrequency: '3s',
          },
          blocking: {
            timeout: '3m',
          },
        },
      },
    };
    for (const [r, o] of Object.entries(a.routers)) {
      const chain = [];
      for (const n0 of (o.middlewares || '').split(',').map((s) => s.trim()).filter(Boolean)) {
        if (n0.includes('@')) chain.push(n0);
        else if (a.mws[n0]) { h.middlewares['sab-' + key + '-' + n0] = convertMw(a.mws[n0]); chain.push('sab-' + key + '-' + n0 + '@file'); }
        else chain.push(n0 + '@docker');
      }
      chain.push('sab-wake-' + key + '@file');
      const rt = { rule: o.rule, priority: 100000, service: 'sab-' + key + '@file', middlewares: chain };
      if (o.entrypoints) rt.entryPoints = o.entrypoints.split(',').map((s) => s.trim());
      if (o['tls.certresolver']) rt.tls = { certResolver: o['tls.certresolver'] };
      else if (o.tls === 'true') rt.tls = {};
      h.routers['sab-' + key + '-' + r] = rt;
    }
  }
  return { http: h };
}

let lastWritten = null;
function writeConfig() {
  const cfg = build();
  const text = Object.keys(cfg.http.routers).length ? JSON.stringify(cfg, null, 1) : '{}\n';
  if (text === lastWritten) return;
  try {
    const f = DYN + '/sleep-manager.yml';
    fs.writeFileSync(f + '.tmp', text);
    fs.renameSync(f + '.tmp', f);
    lastWritten = text;
    console.log('traefik config updated (' + Object.keys(cfg.http.routers).length + ' routers)');
  } catch (e) { console.error('write config', e.message); }
}

function armSablier(containerName, minutes) {
  const url = SABLIER + '/api/strategies/dynamic?names=' + encodeURIComponent(containerName) + '&session_duration=' + (minutes || 10) + 'm';
  http.get(url, (r) => r.resume()).on('error', () => {});
}

let bootArmed = false;
// Keep the Traefik proxy attached to every managed app's network. A user-defined network with no running
// container can be removed by Docker (prune), after which the stopped app can never start again
// ("network ... not found"). With the proxy attached the network always has a running endpoint.
const netWarned = new Set();
async function ensureNetworks() {
  if (!proxyId) return;
  for (const [k, cfg] of Object.entries(state.apps)) {
    const a = found[k];
    if (!cfg.enabled || !a) continue;
    try {
      const ins = await docker('GET', '/containers/' + a.id + '/json');
      const nets = Object.keys((ins.body && ins.body.NetworkSettings && ins.body.NetworkSettings.Networks) || {}).filter((n) => n !== 'bridge' && n !== 'host' && n !== 'none');
      for (const n of nets) {
        const nr = await docker('GET', '/networks/' + encodeURIComponent(n));
        if (nr.status === 404) {
          if (!netWarned.has(a.name + n)) { netWarned.add(a.name + n); console.error('network missing for ' + a.name + ': ' + n + ' (redeploy the app in Coolify to recreate it)'); }
          continue;
        }
        const attached = nr.body && nr.body.Containers && nr.body.Containers[proxyId];
        if (!attached) {
          const cr = await docker('POST', '/networks/' + encodeURIComponent(n) + '/connect', { Container: proxyId });
          console.log('proxy attached to network ' + n + ' (' + a.name + '): ' + cr.status);
        }
      }
    } catch (e) { console.error('ensureNetworks ' + k, e.message); }
  }
}

async function sync() {
  try {
    await discover();
    writeConfig();
    await ensureNetworks();
    if (!bootArmed) {
      bootArmed = true;
      for (const [k, cfg] of Object.entries(state.apps)) {
        if (cfg.enabled && found[k] && found[k].state === 'running') {
          armSablier(found[k].name, cfg.minutes || 10);
        }
      }
    }
  } catch (e) { console.error('sync', e.message); }
}

function list() {
  return Object.values(found).sort((a, b) => a.display.localeCompare(b.display)).map((a) => {
    const c = state.apps[a.key] || {};
    return { key: a.key, name: a.display, container: a.name, hosts: a.hosts, state: a.state, status: a.status, enabled: !!c.enabled, minutes: c.minutes || 10, theme: THEMES.includes(c.theme) ? c.theme : 'hacker-terminal' };
  });
}

function authOk(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ') || !PASS) return false;
  const [u, ...p] = Buffer.from(h.slice(6), 'base64').toString().split(':');
  const pw = p.join(':');
  const eq = (x, y) => { const a = Buffer.from(x), b = Buffer.from(y); return a.length === b.length && crypto.timingSafeEqual(a, b); };
  return eq(u, USER) && eq(pw, PASS);
}

const PAGE_T = `<!doctype html><html lang="pt-br"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sleep Manager</title>
<style>
body{font-family:system-ui,sans-serif;background:#0f1115;color:#e6e6e6;margin:0;padding:24px}
h1{margin:0 0 4px}small{color:#8a8f98}
.top{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.bar{display:flex;align-items:center;gap:10px}
#msg{font-size:13px;color:#8a8f98}
table{width:100%;border-collapse:collapse;margin-top:18px}
th,td{padding:10px 8px;border-bottom:1px solid #23262d;text-align:left;vertical-align:middle}
th{color:#8a8f98;font-weight:500;font-size:13px}
.dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px}
.running{background:#3fb950}.exited,.created{background:#6e7681}.other{background:#d29922}
button,select,input{background:#1b1f27;color:#e6e6e6;border:1px solid #30363d;border-radius:6px;padding:6px 10px}
button{cursor:pointer}button:hover{background:#262c36}
button.primary{background:#238636;border-color:#2ea043;font-weight:600}
button.primary:hover{background:#2ea043}
button:disabled{opacity:.6;cursor:default}
input[type=number]{width:70px}
a{color:#58a6ff}
</style></head><body>
<div class="top"><div><h1>Sleep Manager</h1><small>Desliga o app quando ocioso e mostra "aguarde" ao acessar. Atualiza sozinho.</small></div><div class="bar"><span id="msg"></span><button id="cancelBtn" onclick="cancelEdit()" style="display:none">Descartar</button><button class="primary" id="saveAllBtn" onclick="saveAll()">Salvar todos</button></div></div>
<table><thead><tr><th>App</th><th>URL</th><th>Estado</th><th>Dormir se ocioso</th><th>Minutos</th><th>Tela</th><th>A&ccedil;&otilde;es</th></tr></thead><tbody id="rows"></tbody></table>
<script>
var THEMES=__THEMES__;
var editing=false;
var msgTimer=null;
function esc(s){return String(s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function api(path,body){return fetch(path,{method:body?'POST':'GET',headers:{'content-type':'application/json'},body:body?JSON.stringify(body):undefined}).then(function(r){return r.json()})}
function markDirty(){
  editing=true;
  document.getElementById('cancelBtn').style.display='';
  var m=document.getElementById('msg');
  m.style.color='#d29922';
  m.textContent='Altera\u00e7\u00f5es n\u00e3o salvas';
}
function cancelEdit(){
  editing=false;
  document.getElementById('cancelBtn').style.display='none';
  document.getElementById('msg').textContent='';
  load();
}
function saveAll(){
  var btn=document.getElementById('saveAllBtn');
  var apps={};
  document.querySelectorAll('#rows tr[data-key]').forEach(function(tr){
    var key=tr.getAttribute('data-key');
    apps[key]={enabled:tr.querySelector('.en').checked,minutes:Number(tr.querySelector('.mi').value)||10,theme:tr.querySelector('.th').value};
  });
  btn.disabled=true;
  api('/api/apps',{apps:apps}).then(function(){
    btn.disabled=false;
    editing=false;
    document.getElementById('cancelBtn').style.display='none';
    var m=document.getElementById('msg');
    m.style.color='#3fb950';
    m.textContent='Salvo!';
    if(msgTimer)clearTimeout(msgTimer);
    msgTimer=setTimeout(function(){if(m.textContent==='Salvo!')m.textContent='';},2500);
    load();
  },function(){btn.disabled=false;});
}
function act(key,a){api('/api/apps/'+encodeURIComponent(key)+'/'+a,{}).then(function(){setTimeout(load,1500)})}
function load(){
  if(editing)return;
  api('/api/apps').then(function(apps){
    var h='';
    apps.forEach(function(a){
      var cls=a.state==='running'?'running':(a.state==='exited'||a.state==='created'?'exited':'other');
      var label=a.state==='running'?'rodando':(a.state==='exited'?'dormindo/parado':a.state);
      var opts=THEMES.map(function(t){return '<option'+(t===a.theme?' selected':'')+'>'+t+'</option>'}).join('');
      var links=a.hosts.map(function(x){return '<a href="https://'+esc(x)+'" target="_blank">'+esc(x)+'</a>'}).join('<br>');
      h+='<tr id="r-'+esc(a.key)+'" data-key="'+esc(a.key)+'"><td><b>'+esc(a.name)+'</b></td><td>'+links+'</td><td><span class="dot '+cls+'"></span>'+esc(label)+'</td>'
       +'<td><input type="checkbox" class="en"'+(a.enabled?' checked':'')+' onchange="markDirty()"></td>'
       +'<td><input type="number" class="mi" min="1" value="'+a.minutes+'" oninput="markDirty()"></td>'
       +'<td><select class="th" onchange="markDirty()">'+opts+'</select></td>'
       +'<td><button onclick="act(\\''+esc(a.key)+'\\',\\'wake\\')">Ligar</button> <button onclick="act(\\''+esc(a.key)+'\\',\\'sleep\\')">Dormir</button></td></tr>';
    });
    document.getElementById('rows').innerHTML=h||'<tr><td colspan=7>Nenhum app com dom&iacute;nio encontrado.</td></tr>';
  });
}
load();setInterval(load,5000);
</script></body></html>`;
const PAGE = PAGE_T.replace('__THEMES__', JSON.stringify(THEMES));

function readJson(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 100000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}
const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

function probeTcp(host, port, timeoutMs = 400) {
  return new Promise((resolve) => {
    let done = false;
    const sock = net.connect({ host, port: Number(port) });
    const finish = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => finish(true));
    sock.on('error', () => finish(false));
    sock.on('timeout', () => finish(false));
  });
}

async function allNamesListening(names) {
  const apps = Object.values(found);
  for (const n of names) {
    const a = apps.find((x) => x.name === n);
    if (!a) continue;
    if (!(await probeTcp(n, a.port, 400))) return false;
  }
  return true;
}

http.createServer(async (req, res) => {
  if (req.url === '/health') return send(res, 200, { ok: true });
  if (!authOk(req)) { res.writeHead(401, { 'www-authenticate': 'Basic realm="Sleep Manager"' }); return res.end('Unauthorized'); }
  const url = req.url.split('?')[0];
  try {
    if (req.method === 'GET' && url === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
    if (req.method === 'GET' && url === '/api/apps') return send(res, 200, list());
    if (req.method === 'POST' && url === '/api/apps') {
      const body = await readJson(req);
      let anyDisabled = false;
      const toArm = [];
      for (const [key, item] of Object.entries(body.apps || {})) {
        if (!found[key] || !item || typeof item !== 'object') continue;
        const prev = state.apps[key] || {};
        const wasEnabled = !!prev.enabled;
        const enabled = !!item.enabled;
        const minutes = Math.min(1440, Math.max(1, Number(item.minutes) || 10));
        const theme = THEMES.includes(item.theme) ? item.theme : 'hacker-terminal';
        if (wasEnabled && !enabled) anyDisabled = true;
        if (enabled && found[key].state === 'running' && (!wasEnabled || prev.minutes !== minutes)) {
          toArm.push([found[key].name, minutes]);
        }
        state.apps[key] = { enabled, minutes, theme };
      }
      save();
      await sync();
      if (anyDisabled && sablierSvcId) {
        await docker('POST', '/containers/' + sablierSvcId + '/restart');
        setTimeout(() => {
          for (const [k, cfg] of Object.entries(state.apps)) {
            if (cfg.enabled && found[k] && found[k].state === 'running') {
              armSablier(found[k].name, cfg.minutes || 10);
            }
          }
        }, 1500);
      } else {
        for (const [cName, mins] of toArm) armSablier(cName, mins);
      }
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url === '/api/debug') return send(res, 200, { found, state, selfHost, sablierSvcId, config: build() });
    const m = url.match(/^\/api\/apps\/([^/]+)(?:\/(wake|sleep))?$/);
    if (req.method === 'POST' && m) {
      const key = decodeURIComponent(m[1]);
      const a = found[key];
      if (!a) return send(res, 404, { error: 'not found' });
      const body = await readJson(req);
      if (m[2] === 'wake') {
        await docker('POST', '/containers/' + a.id + '/start');
        if (state.apps[key]?.enabled) armSablier(a.name, state.apps[key].minutes || 10);
        return send(res, 200, { ok: true });
      }
      if (m[2] === 'sleep') { await docker('POST', '/containers/' + a.id + '/stop'); return send(res, 200, { ok: true }); }
      const wasEnabled = !!state.apps[key]?.enabled;
      const enabled = !!body.enabled;
      const minutes = Math.min(1440, Math.max(1, Number(body.minutes) || 10));
      state.apps[key] = {
        enabled,
        minutes,
        theme: THEMES.includes(body.theme) ? body.theme : 'hacker-terminal',
      };
      save();
      await sync();
      if (enabled && a.state === 'running') {
        armSablier(a.name, minutes);
      } else if (wasEnabled && !enabled && sablierSvcId) {
        await docker('POST', '/containers/' + sablierSvcId + '/restart');
        setTimeout(() => {
          for (const [k, cfg] of Object.entries(state.apps)) {
            if (cfg.enabled && found[k] && found[k].state === 'running') {
              armSablier(found[k].name, cfg.minutes || 10);
            }
          }
        }, 1500);
      }
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: String(e.message || e) });
    else res.end();
  }
}).listen(PORT, '0.0.0.0', () => console.log('Sleep Manager on :' + PORT));

http.createServer(async (req, res) => {
  let aborted = false;
  res.on('close', () => {
    if (!res.writableFinished) aborted = true;
  });
  try {
    const u = new URL(req.url, 'http://localhost');
    const names = u.searchParams.getAll('names');
    const isDynamic = u.pathname.endsWith('/strategies/dynamic');
    const isBlocking = u.pathname.endsWith('/strategies/blocking');

    let wasListening = true;
    if (isDynamic && names.length > 0) {
      wasListening = await allNamesListening(names);
    }

    const target = new URL(req.url, SABLIER);
    const up = await new Promise((resolve, reject) => {
      const upReq = http.request(target, { method: req.method, headers: req.headers }, (upRes) => {
        const chunks = [];
        upRes.on('data', (c) => chunks.push(c));
        upRes.on('end', () => resolve({ statusCode: upRes.statusCode, headers: { ...upRes.headers }, buf: Buffer.concat(chunks) }));
        upRes.on('error', reject);
      });
      upReq.on('error', reject);
      res.on('close', () => {
        if (!res.writableFinished) upReq.destroy();
      });
      upReq.end();
    });

    if (aborted) return;

    const headers = { ...up.headers };
    let buf = up.buf;

    if (headers['x-sablier-session-status'] === 'ready' && names.length > 0) {
      if (isDynamic && !wasListening) {
        headers['x-sablier-session-status'] = 'not-ready';
        const html = buf.toString('utf8').replace(/ready \(1\/1\)/g, 'starting (0/1)');
        buf = Buffer.from(html, 'utf8');
      } else if (isBlocking) {
        const deadline = Date.now() + 120000;
        let ready = await allNamesListening(names);
        while (!ready && Date.now() < deadline && !aborted && !req.destroyed) {
          await new Promise((r) => setTimeout(r, 250));
          if (aborted || req.destroyed) return;
          ready = await allNamesListening(names);
        }
        if (!ready) {
          headers['x-sablier-session-status'] = 'not-ready';
        }
      }
    }

    delete headers['transfer-encoding'];
    headers['content-length'] = String(buf.length);
    res.writeHead(up.statusCode || 200, headers);
    res.end(buf);
  } catch (e) {
    if (!aborted && !res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(String(e.message || e));
    }
  }
}).listen(PROXY_PORT, '0.0.0.0', () => console.log('Sablier readiness proxy on :' + PROXY_PORT));

sync();
setInterval(sync, 10000);
