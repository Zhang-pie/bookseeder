'use strict';

/* ============================================================
 * 聆音club拆书籍大包工具 · 本地抓取服务
 *
 * 作用：
 *   1. 把应用本身用 http://127.0.0.1:8787 提供出来（避免 file:// 的种种限制）
 *   2. /api/proxy?url=... 代抓豆瓣页面，绕开浏览器 CORS
 *
 * 只监听 127.0.0.1，仅在白名单域名内代理，不对外网开放。
 * 零依赖，只需要系统里有 node。
 * ============================================================ */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec, spawn } = require('child_process');

const ROOT = __dirname;
const HOST = '127.0.0.1';
const BASE_PORT = Number(process.env.PORT || 8787);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2'
};

/* 允许代理的站点：只放开豆瓣相关域名，避免变成公开代理 */
const ALLOW_DOUBAN = /(^|\.)(douban\.com|doubanio\.com)$/i;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

function sendJSON(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function serveStatic(res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404 not found'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': buf.length,
      /* 网页本体不缓存，换新版后不会拿旧的 app.js 出来跑 */
      'Cache-Control': /\.(html?|js|mjs|css)$/i.test(file) ? 'no-store, must-revalidate' : 'no-cache'
    });
    res.end(buf);
  });
}

async function handleProxy(req, res, target) {
  let u;
  try { u = new URL(target); } catch (e) { sendJSON(res, 400, { ok: false, error: 'URL 不合法' }); return; }
  if (!/^https?:$/.test(u.protocol) || !ALLOW_DOUBAN.test(u.hostname)) {
    sendJSON(res, 403, { ok: false, error: '只允许代理豆瓣域名' });
    return;
  }
  /* 豆瓣对「异常 IP」会跳到 sec.douban.com 要求登录。设了豆瓣 Cookie 就带上，
     登录态一般能直接放行；没设也能看出到底是风控还是网络问题 */
  const ck = String((req && req.headers && req.headers['x-lyclub-cookie']) || '').trim();
  const headers = {
    'User-Agent': UA,
    'Accept': 'text/html,application/json,application/xhtml+xml,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
    'Referer': 'https://book.douban.com/'
  };
  if (ck) headers['Cookie'] = ck;

  const blocked = (why) => {
    sendJSON(res, 502, {
      ok: false,
      code: 'DOUBAN_LOGIN',
      error: ck
        ? '豆瓣还是要求验证（' + why + '）：Cookie 可能过期了，去「设置 → 豆瓣」重新导入一次；或者换个网络（手机热点）试试'
        : '豆瓣要求登录验证（' + why + '）：在「设置 → 豆瓣」里点「用浏览器登录豆瓣，自动导入 Cookie」，或换个网络再抓'
    });
  };

  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(u.href, { redirect: 'manual', headers, signal: AbortSignal.timeout(30000) });
      /* 302 到 sec.douban.com = 被风控拦下，直接给出能执行的提示，不要把登录页当正文 */
      if (r.status >= 300 && r.status < 400) {
        const loc = r.headers.get('location') || '';
        if (/sec\.douban\.com|accounts\.douban\.com/i.test(loc)) { blocked('HTTP ' + r.status); return; }
        const next = loc ? new URL(loc, u.href).href : '';
        if (next && ALLOW_DOUBAN.test(new URL(next).hostname) && attempt === 0) {
          u = new URL(next);
          continue;
        }
        blocked('HTTP ' + r.status);
        return;
      }
      const text = await r.text();
      if (/sec\.douban\.com\/b\?r=|有异常请求从你的\s*IP\s*发出/.test(text)) { blocked('被判定为异常请求'); return; }
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
        'X-Upstream-Status': String(r.status)
      });
      res.end(text);
      return;
    } catch (e) {
      lastErr = e;
      if (attempt === 0) await new Promise(r => setTimeout(r, 600));
    }
  }
  sendJSON(res, 502, { ok: false, error: '抓取失败：' + (lastErr && lastErr.message ? lastErr.message : lastErr) });
}

/* 图片代理：豆瓣图床有防盗链，直接 <img> 引用常常裂图 */
async function handleImage(res, target) {
  let u;
  try { u = new URL(target); } catch (e) { res.writeHead(400); res.end('bad url'); return; }
  if (!/^https?:$/.test(u.protocol) || !ALLOW_DOUBAN.test(u.hostname)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  try {
    const r = await fetch(u.href, {
      headers: { 'User-Agent': UA, 'Referer': 'https://book.douban.com/', 'Accept': 'image/*,*/*;q=0.8' },
      signal: AbortSignal.timeout(20000)
    });
    const buf = Buffer.from(await r.arrayBuffer());
    res.writeHead(200, {
      'Content-Type': r.headers.get('content-type') || 'image/jpeg',
      'Content-Length': buf.length,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=86400'
    });
    res.end(buf);
  } catch (e) {
    res.writeHead(502); res.end('proxy error');
  }
}

/* ============================================================
 * 图床转存：代浏览器上传到兰空图床（Lsky Pro v1）
 *
 *   POST /api/lsky  { api, token, url }        ← 远程图片地址
 *   POST /api/lsky  { api, token, data }       ← data:image/... 的测试图
 *
 * 浏览器直连图床会被 CORS 挡住，这里由本地服务带 Bearer 令牌上传，
 * 请求体只有地址和令牌，图片本身不落盘。
 * ============================================================ */

const MAX_UP = 20 * 1024 * 1024;

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/* 内网 / 本机地址不允许抓取，避免这个本地接口被拿来扫内网 */
function isPrivateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h === '0.0.0.0' || h === '::1' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]);
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/* 允许用户粘贴 https://img.x.com/api/v1/upload 或站点根地址，统一成 v1 上传端点 */
function lskyEndpoint(api) {
  let s = String(api || '').trim().replace(/\s+/g, '');
  if (!s) throw new Error('图床地址为空');
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s.replace(/^\/+/, '');
  let u;
  try { u = new URL(s); } catch (e) { throw new Error('图床地址不合法'); }
  const dir = u.pathname.replace(/\/+$/, '').replace(/\/api(\/v\d+)?(\/.*)?$/i, '');
  return u.origin + dir + '/api/v1/upload';
}

function pickHostedUrl(j) {
  if (!j) return '';
  const d = j.data || j;
  const links = d.links || {};
  /* 结构化字段本身就是完整地址，原样用；按空白切会把带空格的文件名截断成 404 */
  const direct = [links.url, d.url, d.domain && d.path ? String(d.domain).replace(/\/+$/, '') + d.path : ''];
  for (const c of direct) {
    const s = String(c || '').trim();
    if (/^https?:\/\//i.test(s)) return s.replace(/ /g, '%20');
  }
  for (const c of [links.bbcode, links.markdown, links.html]) {
    const m = String(c || '').match(/https?:\/\/[^\s"'\]\[<>)]+/i);
    if (m) return m[0].replace(/ /g, '%20');
  }
  return '';
}

/* 图床文件名去掉空格/歧义字符：带空格的原始文件名会被原样拼进图片地址 */
function safeUploadName(name, fallback) {
  const s = String(name || '')
    .replace(/[\x00-\x1f\x7f]+/g, '')
    .replace(/[\\/:*?"<>|#%&+,;=\s]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 120);
  return s || fallback || 'lyclub.png';
}

async function fetchImageBytes(target) {
  let u;
  try { u = new URL(String(target || '').trim()); } catch (e) { throw new Error('图片地址不合法'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('图片地址必须是 http/https');
  if (isPrivateHost(u.hostname)) throw new Error('不允许抓取本机或内网地址');
  const r = await fetch(u.href, {
    redirect: 'follow',
    headers: { 'User-Agent': UA, 'Referer': 'https://book.douban.com/', 'Accept': 'image/*,*/*;q=0.8' },
    signal: AbortSignal.timeout(25000)
  });
  if (!r.ok) throw new Error('取图失败（HTTP ' + r.status + '）');
  const ct = (r.headers.get('content-type') || '').toLowerCase();
  if (ct && !ct.startsWith('image/')) throw new Error('目标返回的不是图片（' + ct + '）');
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length) throw new Error('图片内容为空');
  if (buf.length > MAX_UP) throw new Error('图片超过 20 MB');
  const sub = (ct.split('/')[1] || 'jpg').split(';')[0].replace(/[^a-z0-9]/g, '') || 'jpg';
  return { buf, mime: ct || 'image/jpeg', name: 'cover.' + (sub === 'jpeg' ? 'jpg' : sub) };
}

async function handleLsky(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req, 32 * 1024 * 1024));
  } catch (e) {
    sendJSON(res, 400, { ok: false, error: '请求体不是合法 JSON（或过大）' });
    return;
  }
  const token = String(body.token || '').trim();
  if (!token) { sendJSON(res, 400, { ok: false, error: '缺少 API 令牌' }); return; }

  let endpoint;
  try { endpoint = lskyEndpoint(body.api); } catch (e) { sendJSON(res, 400, { ok: false, error: e.message }); return; }

  let img;
  try {
    if (body.data) {
      const m = String(body.data).match(/^data:([^;,]*)?(;base64)?,([\s\S]*)$/);
      if (!m) throw new Error('data 不是合法的 data URL');
      const buf = Buffer.from(m[3], m[2] ? 'base64' : 'utf8');
      if (!buf.length) throw new Error('测试图内容为空');
      img = { buf, mime: m[1] || 'image/png', name: String(body.filename || 'lyclub-test.png') };
    } else {
      img = await fetchImageBytes(body.url);
    }
  } catch (e) {
    sendJSON(res, 502, { ok: false, error: e.message });
    return;
  }

  try {
    const fd = new FormData();
    fd.append('file', new Blob([img.buf], { type: img.mime }), safeUploadName(img.name, 'lyclub.png'));
    const r = await fetch(endpoint, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
      body: fd,
      signal: AbortSignal.timeout(60000)
    });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch (e) { /* 可能返回 HTML 错误页 */ }
    if (!r.ok) {
      sendJSON(res, 502, { ok: false, error: `图床返回 HTTP ${r.status}${j && j.message ? '：' + j.message : ''}` });
      return;
    }
    if (j && (j.status === false || j.success === false)) {
      sendJSON(res, 502, { ok: false, error: j.message || '图床拒绝了这次上传' });
      return;
    }
    const url = pickHostedUrl(j);
    if (!url) {
      sendJSON(res, 502, {
        ok: false,
        error: '图床没有返回图片地址，请确认是兰空 v1 接口、令牌有上传权限（返回：' + text.slice(0, 160) + '）'
      });
      return;
    }
    sendJSON(res, 200, { ok: true, url, endpoint, raw: j });
  } catch (e) {
    sendJSON(res, 502, { ok: false, error: '上传失败：' + (e && e.message ? e.message : e) });
  }
}

/* ============================================================
 * 豆瓣登录 → 取 Cookie
 *
 * 豆瓣对机房/异常 IP 会跳 sec.douban.com 要求登录，登录态（dbcl2）能放行。
 * 让用户手动 F12 复制太麻烦，这里直接拉起一个独立的 Chrome/Edge 窗口：
 *   1. POST {action:'start'}  起浏览器（独立 profile，不碰用户日常 cookie）
 *   2. POST {action:'poll'}   通过 CDP 读这个浏览器的 douban.com cookie
 *   3. POST {action:'stop'}   关掉这个浏览器
 * 浏览器复用独立 profile，下次再登录不用重新扫码。
 * ============================================================ */

const DBL = {
  child: null,
  port: Number(process.env.LYCLUB_CDP_PORT || 9333),
  profile: path.join(os.homedir(), '.lyclub', 'douban-profile'),
  lastStart: 0
};

function findBrowser() {
  const env = process.env;
  const list = [
    env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium'
  ].filter(Boolean);
  for (const p of list) {
    try { if (fs.existsSync(p)) return p; } catch (e) { /* 下一个 */ }
  }
  return '';
}

function killChild(c) {
  if (!c || c.killed) return;
  try {
    if (process.platform === 'win32') exec(`taskkill /PID ${c.pid} /T /F`, () => {});
    else c.kill('SIGTERM');
  } catch (e) { /* 已经退了 */ }
}

function dbStart(res) {
  try {
    if (DBL.child && DBL.child.exitCode === null && (Date.now() - DBL.lastStart) < 30 * 60 * 1000) {
      sendJSON(res, 200, { ok: true, already: true, port: DBL.port });
      return;
    }
    const exe = findBrowser();
    if (!exe) {
      sendJSON(res, 200, { ok: false, error: '这台机器上没找到 Chrome / Edge，请手动粘贴 Cookie（设置页里有说明）' });
      return;
    }
    try { fs.mkdirSync(DBL.profile, { recursive: true }); } catch (e) { /* 已存在 */ }
    DBL.child = spawn(exe, [
      '--remote-debugging-port=' + DBL.port,
      '--remote-allow-origins=*',
      '--user-data-dir=' + DBL.profile,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1180,900',
      'https://accounts.douban.com/passport/login'
    ], { detached: false, stdio: 'ignore' });
    DBL.child.on('exit', () => { DBL.child = null; });
    DBL.child.on('error', () => { DBL.child = null; });
    DBL.lastStart = Date.now();
    sendJSON(res, 200, { ok: true, port: DBL.port });
  } catch (e) {
    sendJSON(res, 500, { ok: false, error: '启动浏览器失败：' + (e && e.message ? e.message : e) });
  }
}

/* 连一次 CDP，发一条命令，拿结果（用完就关，够用了） */
function cdpOnce(wsUrl, method, params) {
  return new Promise((resolve, reject) => {
    let done = false;
    const ws = new WebSocket(wsUrl);
    const finish = (err, val) => {
      if (done) return;
      done = true;
      try { ws.close(); } catch (e) { /* 忽略 */ }
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => finish(new Error('浏览器没响应')), 6000);
    ws.addEventListener('open', () => {
      try { ws.send(JSON.stringify({ id: 1, method: method, params: params || {} })); } catch (e) { finish(e); }
    });
    ws.addEventListener('message', (ev) => {
      let m = null;
      try { m = JSON.parse(String(ev.data)); } catch (e) { return; }
      if (!m || m.id !== 1) return;
      clearTimeout(timer);
      if (m.error) finish(new Error(m.error.message || 'CDP 报错'));
      else finish(null, m.result);
    });
    ws.addEventListener('error', () => { clearTimeout(timer); finish(new Error('连不上浏览器调试端口')); });
  });
}

async function dbPoll(res) {
  const urls = ['https://www.douban.com/', 'https://book.douban.com/', 'https://accounts.douban.com/'];
  try {
    const r = await fetch(`http://127.0.0.1:${DBL.port}/json/list`, { signal: AbortSignal.timeout(2500) });
    const list = await r.json();
    const page = (list || []).find(t => t.type === 'page' && /douban\.com/i.test(t.url || ''))
      || (list || []).find(t => t.type === 'page');
    if (!page || !page.webSocketDebuggerUrl) {
      sendJSON(res, 200, { ok: false, waiting: true, error: '还没连上浏览器，稍等一下再试' });
      return;
    }
    const out = await cdpOnce(page.webSocketDebuggerUrl, 'Network.getCookies', { urls });
    const cookies = (out && out.cookies) || [];
    const douban = cookies.filter(c => /(^|\.)douban\.com$/i.test(String(c.domain || '')));
    const str = douban.map(c => c.name + '=' + c.value).join('; ');
    const logged = douban.some(c => c.name === 'dbcl2' && String(c.value || '').trim());
    sendJSON(res, 200, {
      ok: true,
      logged: logged,
      count: douban.length,
      cookie: logged ? str : '',
      error: logged ? '' : '这个浏览器里还没登录豆瓣：登录完成后再点一次「已登录，导入」'
    });
  } catch (e) {
    const msg = (e && e.message) || String(e);
    sendJSON(res, 200, {
      ok: false,
      waiting: /ECONNREFUSED|fetch failed|没响应|连不上/.test(msg),
      error: /ECONNREFUSED|fetch failed/.test(msg) ? '浏览器还没起来，稍等一下再试' : msg
    });
  }
}

function handleDoubanLogin(req, res) {
  readBody(req, 4096).then((body) => {
    let o = {};
    try { o = JSON.parse(body || '{}') || {}; } catch (e) { o = {}; }
    const act = String(o.action || 'poll');
    if (act === 'start') { dbStart(res); return; }
    if (act === 'stop') {
      killChild(DBL.child);
      DBL.child = null;
      sendJSON(res, 200, { ok: true });
      return;
    }
    dbPoll(res);
  }).catch((e) => sendJSON(res, 400, { ok: false, error: '请求体读不出来：' + (e && e.message ? e.message : e) }));
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://${HOST}`);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Lyclub-Cookie',
      'Access-Control-Max-Age': '600'
    });
    res.end();
    return;
  }
  if (u.pathname === '/api/health') { sendJSON(res, 200, { ok: true, app: 'lyclub-bookpack', version: 2 }); return; }
  if (u.pathname === '/api/proxy') { handleProxy(req, res, u.searchParams.get('url') || ''); return; }
  if (u.pathname === '/api/img') { handleImage(res, u.searchParams.get('url') || ''); return; }
  if (u.pathname === '/api/douban-login') {
    if (req.method !== 'POST') { sendJSON(res, 405, { ok: false, error: '只接受 POST' }); return; }
    handleDoubanLogin(req, res);
    return;
  }
  if (u.pathname === '/api/lsky') {
    if (req.method !== 'POST') { sendJSON(res, 405, { ok: false, error: '只接受 POST' }); return; }
    handleLsky(req, res);
    return;
  }
  serveStatic(res, u.pathname);
});

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? `start "" "${url}"`
    : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

function listen(port, tries) {
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && tries > 0) { listen(port + 1, tries - 1); return; }
    console.error('启动失败：', err.message);
    process.exit(1);
  });
  server.listen(port, HOST, () => {
    const url = `http://${HOST}:${port}/`;
    console.log('');
    console.log('  聆音club拆书籍大包工具');
    console.log('  ------------------------------------');
    console.log('  地址：' + url);
    console.log('  豆瓣抓取：已启用（/api/proxy）');
    console.log('  图床转存：已启用（/api/lsky · 兰空 v1）');
    console.log('  关闭这个窗口或按 Ctrl+C 即停止服务');
    console.log('');
    if (process.argv.includes('--open')) openBrowser(url);
  });
}

/* 已有实例在跑：直接把浏览器指过去 */
(async () => {
  try {
    const r = await fetch(`http://${HOST}:${BASE_PORT}/api/health`, { signal: AbortSignal.timeout(600) });
    const j = await r.json();
    if (j && j.app === 'lyclub-bookpack') {
      console.log('服务已在运行：' + `http://${HOST}:${BASE_PORT}/`);
      if (process.argv.includes('--open')) openBrowser(`http://${HOST}:${BASE_PORT}/`);
      setTimeout(() => process.exit(0), 800);
      return;
    }
  } catch (e) { /* 没有在跑，继续启动 */ }
  listen(BASE_PORT, 20);
})();
