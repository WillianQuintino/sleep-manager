// Sleep Manager: web UI that puts Coolify apps to sleep when idle (via Sablier) and wakes them on access.
// Zero dependencies. Talks to Docker via the socket and writes a Traefik file-provider config.
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';

const USER = process.env.PANEL_USER || 'admin';
const PASS = process.env.PANEL_PASS || '';
const PORT = Number(process.env.PORT) || 8080;
const SOCK = '/var/run/docker.sock';
const DYN = process.env.DYN_DIR || '/traefik-dynamic';
const STATE = '/data/state.json';
const SABLIER = process.env.SABLIER_URL || 'http://sablier-svc:10000';
const DOLLAR = String.fromCharCode(36);
const DD = DOLLAR + DOLLAR;

let state = { apps: {} };
try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
const save = () => { try { fs.mkdirSync('/data', { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(state, null, 1)); } catch (e) { console.error('save', e.message); } };

function docker(method, path) {
  return new Promise((resolve, reject) => {
    const r = http.request({ socketPath: SOCK, path, method }, (x) => {
      let b = '';
      x.on('data', (c) => (b += c));
      x.on('end', () => { let j = null; try { j = JSON.parse(b); } catch {} resolve({ status: x.statusCode, body: j, raw: b }); });
    });
    r.on('error', reject);
    r.end();
  });
}

let found = {};
async function discover() {
  const { body } = await docker('GET', '/containers/json?all=1');
  const out = {};
  for (const c of body || []) {
    const L = c.Labels || {};
    const name = c.Names[0].replace(/^\//, '');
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

function build() {
  const h = { routers: {}, services: {}, middlewares: {} };
  for (const [key, cfg] of Object.entries(state.apps)) {
    const a = found[key];
    if (!cfg.enabled || !a) continue;
    h.services['sab-' + key] = { loadBalancer: { servers: [{ url: 'http://' + a.name + ':' + a.port }] } };
    h.middlewares['sab-wake-' + key] = {
      plugin: { sablier: {
        sablierUrl: SABLIER, names: a.name, sessionDuration: (cfg.minutes || 10) + 'm',
        dynamic: { displayName: a.display, theme: cfg.theme || 'hacker-terminal', showDetails: 'true', refreshFrequency: '5s' },
      } },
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

async function sync() { try { await discover(); writeConfig(); } catch (e) { console.error('sync', e.message); } }

function list() {
  return Object.values(found).sort((a, b) => a.display.localeCompare(b.display)).map((a) => {
    const c = state.apps[a.key] || {};
    return { key: a.key, name: a.display, container: a.name, hosts: a.hosts, state: a.state, status: a.status, enabled: !!c.enabled, minutes: c.minutes || 10, theme: c.theme || 'hacker-terminal' };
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

const THEMES = ['hacker-terminal', 'ghost', 'shuffle', 'matrix', 'connecting'];
const PAGE_T = `<!doctype html><html lang="pt-br"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sleep Manager</title>
<style>
body{font-family:system-ui,sans-serif;background:#0f1115;color:#e6e6e6;margin:0;padding:24px}
h1{margin:0 0 4px}small{color:#8a8f98}
table{width:100%;border-collapse:collapse;margin-top:18px}
th,td{padding:10px 8px;border-bottom:1px solid #23262d;text-align:left;vertical-align:middle}
th{color:#8a8f98;font-weight:500;font-size:13px}
.dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px}
.running{background:#3fb950}.exited,.created{background:#6e7681}.other{background:#d29922}
button,select,input{background:#1b1f27;color:#e6e6e6;border:1px solid #30363d;border-radius:6px;padding:6px 10px}
button{cursor:pointer}button:hover{background:#262c36}
input[type=number]{width:70px}
a{color:#58a6ff}
</style></head><body>
<h1>Sleep Manager</h1><small>Desliga o app quando ocioso e mostra "aguarde" ao acessar. Atualiza sozinho.</small>
<table><thead><tr><th>App</th><th>URL</th><th>Estado</th><th>Dormir se ocioso</th><th>Minutos</th><th>Tela</th><th>A&ccedil;&otilde;es</th></tr></thead><tbody id="rows"></tbody></table>
<script>
var THEMES=__THEMES__;
var editing=false;
function esc(s){return String(s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function api(path,body){return fetch(path,{method:body?'POST':'GET',headers:{'content-type':'application/json'},body:body?JSON.stringify(body):undefined}).then(function(r){return r.json()})}
function save(key){
  var tr=document.getElementById('r-'+key);
  api('/api/apps/'+encodeURIComponent(key),{enabled:tr.querySelector('.en').checked,minutes:Number(tr.querySelector('.mi').value)||10,theme:tr.querySelector('.th').value}).then(function(){editing=false;load()});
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
      var links=a.hosts.map(function(x){return '<a href="http://'+esc(x)+'" target="_blank">'+esc(x)+'</a>'}).join('<br>');
      h+='<tr id="r-'+esc(a.key)+'"><td><b>'+esc(a.name)+'</b></td><td>'+links+'</td><td><span class="dot '+cls+'"></span>'+esc(label)+'</td>'
       +'<td><input type="checkbox" class="en"'+(a.enabled?' checked':'')+' onchange="editing=true"></td>'
       +'<td><input type="number" class="mi" min="1" value="'+a.minutes+'" oninput="editing=true"></td>'
       +'<td><select class="th" onchange="editing=true">'+opts+'</select></td>'
       +'<td><button onclick="save(\\''+esc(a.key)+'\\')">Salvar</button> <button onclick="act(\\''+esc(a.key)+'\\',\\'wake\\')">Ligar</button> <button onclick="act(\\''+esc(a.key)+'\\',\\'sleep\\')">Dormir</button></td></tr>';
    });
    document.getElementById('rows').innerHTML=h||'<tr><td colspan=7>Nenhum app com dom&iacute;nio encontrado.</td></tr>';
  });
}
load();setInterval(load,5000);
</script></body></html>`;

function readJson(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 10000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}
const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  if (req.url === '/health') return send(res, 200, { ok: true });
  if (!authOk(req)) { res.writeHead(401, { 'www-authenticate': 'Basic realm="Sleep Manager"' }); return res.end('Unauthorized'); }
  const url = req.url.split('?')[0];
  try {
    if (req.method === 'GET' && url === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
    if (req.method === 'GET' && url === '/api/apps') return send(res, 200, list());
    if (req.method === 'GET' && url === '/api/debug') return send(res, 200, { found, state, config: build() });
    const m = url.match(/^\/api\/apps\/([^/]+)(?:\/(wake|sleep))?$/);
    if (req.method === 'POST' && m) {
      const key = decodeURIComponent(m[1]);
      const a = found[key];
      if (!a) return send(res, 404, { error: 'not found' });
      const body = await readJson(req);
      if (m[2] === 'wake') { await docker('POST', '/containers/' + a.id + '/start'); return send(res, 200, { ok: true }); }
      if (m[2] === 'sleep') { await docker('POST', '/containers/' + a.id + '/stop'); return send(res, 200, { ok: true }); }
      state.apps[key] = {
        enabled: !!body.enabled,
        minutes: Math.min(1440, Math.max(1, Number(body.minutes) || 10)),
        theme: THEMES.includes(body.theme) ? body.theme : 'hacker-terminal',
      };
      save();
      await sync();
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) { send(res, 500, { error: String(e.message || e) }); }
}).listen(PORT, '0.0.0.0', () => console.log('Sleep Manager on :' + PORT));

sync();
setInterval(sync, 10000);
