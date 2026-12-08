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
const { exec } = require('child_process');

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

async function handleProxy(res, target) {
  let u;
  try { u = new URL(target); } catch (e) { sendJSON(res, 400, { ok: false, error: 'URL 不合法' }); return; }
  if (!/^https?:$/.test(u.protocol) || !ALLOW_DOUBAN.test(u.hostname)) {
    sendJSON(res, 403, { ok: false, error: '只允许代理豆瓣域名' });
    return;
  }
  const headers = {
    'User-Agent': UA,
    'Accept': 'text/html,application/json,application/xhtml+xml,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
    'Referer': 'https://book.douban.com/'
  };
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(u.href, { redirect: 'follow', headers, signal: AbortSignal.timeout(30000) });
      const text = await r.text();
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

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://${HOST}`);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600'
    });
    res.end();
    return;
  }
  if (u.pathname === '/api/health') { sendJSON(res, 200, { ok: true, app: 'lyclub-bookpack', version: 2 }); return; }
  if (u.pathname === '/api/proxy') { handleProxy(res, u.searchParams.get('url') || ''); return; }
  if (u.pathname === '/api/img') { handleImage(res, u.searchParams.get('url') || ''); return; }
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
