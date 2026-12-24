/* ===================== 电子书阅读器 =====================
 *
 * 目的很朴素：拆完大包、编简介之前，先确认「这个文件确实是这本书、不是残卷/扫描糊图」。
 *
 *   PDF        pdf.js 3.1.81（vendor/pdfjs，随项目走，离线可用）逐页渲染，可缩放/翻页/截图
 *   EPUB       自己解 ZIP（DecompressionStream deflate-raw）+ 解析 OPF spine，连续滚动，图片内联
 *   MOBI/AZW3  PDB + PalmDOC 解压取正文；AZW3(KF8) 尽力解析，只保证能读、不保证排版
 *   TXT        直接按文本显示（UTF-8 失败再试 GBK）
 *
 * PDF 截图 → PNG → 兰空图床 → 写进简介（g.pdfShot），下载的人一眼能看出清晰度。
 * 所有解析都在浏览器里做，不上传、不联网（只有「插入简介」那一步会用到图床）。
 */

const RD = {
  open: false,
  gid: '',
  fid: '',
  zoom: 1,
  pdf: null,        // {doc, pages, baseScale, fitScale, rendered:Set, io, page}
  urls: [],         // 本次阅读创建的 blob URL，关闭时统一释放
  busy: false,
  textMode: ''
};

const RD_MAX = 320 * 1024 * 1024;   // 单个文件读进内存的上限

/* ---------------- DOM ---------------- */

function rdEnsureDom() {
  if ($('readerMask')) return;
  const mask = document.createElement('div');
  mask.className = 'reader-mask';
  mask.id = 'readerMask';
  mask.hidden = true;
  mask.innerHTML = `
    <div class="reader" role="dialog" aria-modal="true" aria-label="阅读器">
      <div class="reader-head">
        <span class="reader-fmt" id="readerFmt">—</span>
        <div class="reader-id">
          <b id="readerName">—</b>
          <span id="readerMeta" class="muted"></span>
        </div>
        <div class="reader-tools">
          <select id="readerFile" class="reader-file" title="换一个文件看"></select>
          <span class="reader-nav" id="readerPager" hidden>
            <button class="btn small" id="readerPrev" title="上一页">‹</button>
            <span id="readerPage">1 / 1</span>
            <button class="btn small" id="readerNext" title="下一页">›</button>
          </span>
          <span class="reader-nav">
            <button class="btn small" id="readerZoomOut" title="缩小">−</button>
            <span id="readerZoom" class="reader-zoom">100%</span>
            <button class="btn small" id="readerZoomIn" title="放大">+</button>
          </span>
          <button class="btn small primary" id="readerShot" hidden title="从全文随机抽一页（跳过封面、版权页和空白页）">随机截图</button>
          <button class="btn small" id="readerShotCur" hidden title="只截当前显示的这一页">当前页</button>
          <button class="icon-btn" id="readerClose" aria-label="关闭">×</button>
        </div>
      </div>
      <div class="reader-body" id="readerBody"></div>
      <div class="reader-foot" id="readerFoot"></div>
    </div>`;
  document.body.appendChild(mask);

  mask.addEventListener('click', (e) => { if (e.target === mask) rdClose(); });
  $('readerClose').addEventListener('click', rdClose);
  $('readerFile').addEventListener('change', (e) => rdOpenFile(RD.gid, e.target.value));
  $('readerZoomIn').addEventListener('click', () => rdSetZoom(RD.zoom + 0.15));
  $('readerZoomOut').addEventListener('click', () => rdSetZoom(RD.zoom - 0.15));
  $('readerPrev').addEventListener('click', () => rdGoPage((RD.pdf ? RD.pdf.page : 1) - 1));
  $('readerNext').addEventListener('click', () => rdGoPage((RD.pdf ? RD.pdf.page : 1) + 1));
  $('readerShot').addEventListener('click', () => rdShotToIntro(false));
  $('readerShotCur').addEventListener('click', () => rdShotToIntro(true));
  document.addEventListener('keydown', (e) => {
    if (!RD.open) return;
    if (e.key === 'Escape') { e.stopPropagation(); rdClose(); }
  }, true);
}

/* ---------------- 打开 / 关闭 ---------------- */

function rdReadable(f) {
  const ext = rdExt(f);
  return ['pdf', 'epub', 'mobi', 'azw3', 'azw', 'txt'].includes(ext);
}

function rdExt(f) {
  const n = String((f && (f.name || f.relPath || f.rel)) || '');
  const m = n.match(/\.([a-z0-9]{2,5})$/i);
  return m ? m[1].toLowerCase() : String((f && f.parsed && f.parsed.ext) || '').toLowerCase();
}

function openReader(gid, fid, want) {
  const g = groupById(gid);
  if (!g) return;
  const fs = groupStats(g).fs.slice().sort((a, b) => a.relPath.localeCompare(b.relPath, 'zh-CN'));
  if (!fs.length) { toast('这个分组里没有文件', 'warn'); return; }
  rdEnsureDom();
  RD.open = true;
  RD.gid = gid;
  const sel = $('readerFile');
  sel.innerHTML = fs.map(f => {
    const ok = rdReadable(f);
    return `<option value="${esc(f.id)}">${esc(f.name)}${ok ? '' : '（不支持预览）'}</option>`;
  }).join('');
  sel.hidden = fs.length < 2;

  const wantRe = want ? new RegExp('^' + String(want).replace(/[^a-z0-9]/gi, '') + '$', 'i') : null;
  const order = ['pdf', 'epub', 'mobi', 'azw3', 'azw', 'txt'];
  const firstByFormat = (fs.find(f => wantRe && wantRe.test(rdExt(f))))
    || order.map(e => fs.find(f => rdExt(f) === e)).find(Boolean)
    || fs.find(rdReadable)
    || fs[0];
  const pick = (fid && fs.some(f => f.id === fid)) ? fid : firstByFormat.id;
  $('readerMask').hidden = false;
  document.body.classList.add('reader-open');
  rdOpenFile(gid, pick);
}

function rdClose() {
  if (!RD.open) return;
  RD.open = false;
  $('readerMask').hidden = true;
  document.body.classList.remove('reader-open');
  rdReset();
}

function rdReset() {
  if (RD.pdf && RD.pdf.io) RD.pdf.io.disconnect();
  RD.pdf = null;
  RD.urls.forEach(u => { try { URL.revokeObjectURL(u); } catch (e) { /* ignore */ } });
  RD.urls = [];
  RD.zoom = 1;
  RD.textMode = '';
  $('readerBody').onscroll = null;
  $('readerBody').innerHTML = '';
  $('readerFoot').textContent = '';
  $('readerShot').hidden = true;
  $('readerShotCur').hidden = true;
  $('readerPager').hidden = true;
  $('readerZoom').textContent = '100%';
}

/* ---------------- 主流程 ---------------- */

async function rdOpenFile(gid, fid) {
  const g = groupById(gid);
  if (!g) return;
  const fs = groupStats(g).fs;
  const f = fs.find(x => x.id === fid);
  if (!f) return;
  RD.gid = gid;
  RD.fid = fid;
  if ($('readerFile').value !== fid) $('readerFile').value = fid;
  rdReset();
  RD.gid = gid;
  RD.fid = fid;

  const ext = rdExt(f);
  $('readerFmt').textContent = ext ? ext.toUpperCase() : '?';
  $('readerName').textContent = g.title || g.name;
  $('readerName').title = f.relPath || f.name;
  $('readerMeta').textContent = `${f.name} · ${fmtSize(f.size)}`;
  $('readerFoot').textContent = '';

  if (!f.file) { rdMessage('这个文件还没接上（刷新后只记住了书名，没有复制文件内容）。到第 1 步点「重新选择文件夹」就能读正文。', 'warn'); return; }
  if (f.size > RD_MAX) { rdMessage(`文件 ${fmtSize(f.size)} 太大（超过 ${fmtSize(RD_MAX)}），为了不把浏览器撑爆，暂不预览。`, 'warn'); return; }
  if (!rdReadable(f)) { rdMessage(`暂不支持 ${ext ? ext.toUpperCase() : '这种'} 格式的预览，支持 PDF / EPUB / MOBI / AZW3 / TXT。`, 'warn'); return; }

  rdMessage('正在解析…');
  try {
    if (ext === 'pdf') await rdPdf(f, g);
    else if (ext === 'epub') await rdEpub(f, g);
    else if (ext === 'txt') await rdTxt(f, g);
    else await rdMobi(f, g);
  } catch (e) {
    console.error(e);
    rdMessage((e && e.message) || String(e), 'err');
  }
}

function rdMessage(text, kind) {
  $('readerBody').innerHTML = `<div class="reader-msg ${kind || ''}">${esc(text)}</div>`;
}

/* ---------------- PDF ---------------- */

let rdPdfLib = null;

function rdLoadPdfLib() {
  if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
  if (rdPdfLib) return rdPdfLib;
  rdPdfLib = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'vendor/pdfjs/pdf.js';
    s.onload = () => {
      if (!window.pdfjsLib) { reject(new Error('PDF 组件没有正确加载')); return; }
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdfjs/pdf.worker.js';
      resolve(window.pdfjsLib);
    };
    s.onerror = () => reject(new Error('找不到 vendor/pdfjs/pdf.js，PDF 预览不可用（重新解压一份完整工具即可）'));
    document.head.appendChild(s);
  });
  return rdPdfLib;
}

/* 读 PDF：阅读器和「独立随机截图」共用。
 * onProgress(pct) 只在解析阶段回调（大文件解析要几秒，给个进度不至于像卡死） */
async function rdLoadPdfDoc(f, onProgress) {
  const lib = await rdLoadPdfLib();
  const data = new Uint8Array(await f.file.arrayBuffer());
  const task = lib.getDocument({
    data,
    cMapUrl: 'vendor/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: 'vendor/pdfjs/standard_fonts/'
  });
  if (typeof onProgress === 'function') {
    task.onProgress = (p) => {
      if (p && p.total) onProgress(Math.max(1, Math.min(99, Math.round(p.loaded / p.total * 100))));
    };
  }
  return task.promise;
}

async function rdPdf(f, g) {
  const doc = await rdLoadPdfDoc(f);

  const body = $('readerBody');
  body.innerHTML = '<div class="pdf-wrap" id="pdfWrap"></div>';
  const wrap = $('pdfWrap');

  const first = await doc.getPage(1);
  const vp1 = first.getViewport({ scale: 1 });
  const avail = Math.max(320, body.clientWidth - 40);
  const fit = Math.min(1.6, avail / vp1.width);
  const ratio = vp1.height / vp1.width;

  RD.pdf = { doc, pages: doc.numPages, fitScale: fit, baseW: vp1.width, ratio, rendered: new Set(), page: 1, io: null };
  const scale = fit * RD.zoom;

  for (let i = 1; i <= doc.numPages; i++) {
    const d = document.createElement('div');
    d.className = 'pdf-page';
    d.dataset.page = String(i);
    d.style.width = (vp1.width * scale) + 'px';
    d.style.height = (vp1.width * scale * ratio) + 'px';
    d.innerHTML = '<canvas></canvas>';
    wrap.appendChild(d);
  }

  RD.pdf.io = new IntersectionObserver((ents) => {
    ents.forEach((en) => {
      if (en.isIntersecting) rdPdfRenderSpot(en.target);
    });
  }, { root: body, rootMargin: '420px 0px' });
  Array.from(wrap.children).forEach(el => RD.pdf.io.observe(el));

  $('readerPager').hidden = false;
  $('readerShot').hidden = false;
  $('readerShotCur').hidden = false;
  $('readerShot').textContent = (g.pdfShot && g.pdfShot.url) ? '换一张随机页' : '随机截图';
  $('readerPage').textContent = `1 / ${doc.numPages}`;
  $('readerFoot').textContent = `PDF · 共 ${doc.numPages} 页 · 「随机截图」会从正文里随机抽一页（跳过前面 2 页封面/版权页和没字的空白页），`
    + `「当前页」只截你正在看的这一页`
    + (lskyConfigured() ? '。' : '；截图前请先在右上角「设置 → 图床」里填好兰空图床地址与令牌。');

  body.addEventListener('scroll', rdPdfOnScroll, { passive: true });
  rdPdfRenderSpot(wrap.children[0]);
}

function rdPdfOnScroll() {
  if (!RD.pdf || !$('pdfWrap')) return;
  if (RD.pdf.lockUntil && Date.now() < RD.pdf.lockUntil) return;
  const body = $('readerBody');
  /* 锚点取视口上方一小段：scrollIntoView 之后 offsetTop 会比 scrollTop 大 ~90px（容器 padding + 间距），
     取 12/80 都会把「刚跳到的页」判成上一页，接着截图就截错页。 */
  const top = body.scrollTop + Math.min(160, Math.max(90, body.clientHeight * 0.25));
  const kids = $('pdfWrap').children;
  let cur = RD.pdf.page;
  for (let i = 0; i < kids.length; i++) {
    if (kids[i].offsetTop <= top) cur = i + 1; else break;
  }
  if (cur !== RD.pdf.page) {
    RD.pdf.page = cur;
    $('readerPage').textContent = `${cur} / ${RD.pdf.pages}`;
  }
}

let rdRenderChain = Promise.resolve();

function rdPdfRenderSpot(el) {
  const num = Number(el.dataset.page);
  if (!RD.pdf || !num || RD.pdf.rendered.has(num)) return;
  RD.pdf.rendered.add(num);
  const doc = RD.pdf.doc;
  const scale = RD.pdf.fitScale * RD.zoom;
  rdRenderChain = rdRenderChain.then(async () => {
    if (!RD.pdf || RD.pdf.doc !== doc) return;
    const page = await doc.getPage(num);
    const vp = page.getViewport({ scale });
    const canvas = el.querySelector('canvas');
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.floor(vp.width * dpr);
    canvas.height = Math.floor(vp.height * dpr);
    canvas.style.width = vp.width + 'px';
    canvas.style.height = vp.height + 'px';
    el.style.width = vp.width + 'px';
    el.style.height = vp.height + 'px';
    await page.render({
      canvasContext: canvas.getContext('2d'),
      viewport: vp,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null
    }).promise;
  }).catch(err => console.warn('PDF 渲染失败', num, err));
}

function rdGoPage(n) {
  if (!RD.pdf) return;
  const total = RD.pdf.pages;
  const num = Math.min(total, Math.max(1, n));
  const el = $('pdfWrap').children[num - 1];
  RD.pdf.page = num;
  RD.pdf.lockUntil = Date.now() + 400;   // 跳页瞬间别让滚动监听把页号改回去
  $('readerPage').textContent = `${num} / ${total}`;
  if (el) el.scrollIntoView({ block: 'start' });
}

function rdSetZoom(z) {
  const next = Math.min(3, Math.max(0.5, Math.round(z * 100) / 100));
  if (next === RD.zoom) return;
  RD.zoom = next;
  $('readerZoom').textContent = Math.round(next * 100) + '%';
  if (RD.pdf) {
    const pdf = RD.pdf;
    const keep = pdf.page;
    const scale = pdf.fitScale * RD.zoom;
    const body = $('readerBody');
    const br = body.getBoundingClientRect();
    pdf.rendered = new Set();
    Array.from($('pdfWrap').children).forEach((el) => {
      el.style.width = (pdf.baseW * scale) + 'px';
      el.style.height = (pdf.baseW * scale * pdf.ratio) + 'px';
      const c = el.querySelector('canvas');
      c.width = 0;
      c.height = 0;
    });
    const cur = $('pdfWrap').children[keep - 1];
    if (cur) rdPdfRenderSpot(cur);
    Array.from($('pdfWrap').children).forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.bottom > br.top - 500 && r.top < br.bottom + 500) rdPdfRenderSpot(el);
    });
    rdGoPage(keep);
  } else {
    const fr = $('readerBody').querySelector('iframe');
    if (fr) fr.style.width = Math.round(next * 100) + '%';
  }
}

/* ---------------- 随机选页 ----------------
 *
 * 以前是「你现在停在哪页就截哪页」，可打开就是第 1 页，十有八九截到封面/版权页，
 * 那种图看不出清晰度。现在默认从正文里真随机抽一页：
 *   · 总页数直接取 pdf.js 的 doc.numPages（不是靠滚动猜的页号）；
 *   · 前 2 页是封面、版权页，跳过；
 *   · 随机后先读这一页的文字，几乎是空白页就再抽（最多试 5 次；连着两页 0 字当扫描版处理）。
 */

function rdRandInt(lo, hi) {
  const span = hi - lo + 1;
  if (span <= 1) return lo;
  if (window.crypto && window.crypto.getRandomValues) {
    const max = Math.floor(0xFFFFFFFF / span) * span;   // 拒绝采样，避免取模偏向
    const buf = new Uint32Array(1);
    let v;
    do { window.crypto.getRandomValues(buf); v = buf[0]; } while (v >= max);
    return lo + (v % span);
  }
  return lo + Math.floor(Math.random() * span);
}

async function rdPageChars(page) {
  try {
    const tc = await page.getTextContent();
    return (tc.items || []).map(it => it.str || '').join(' ').replace(/\s+/g, ' ').trim().length;
  } catch (e) {
    return -1;   // 拿不到文字就当它有内容，别因为这一个坑反复重试
  }
}

async function rdPickShotPage(doc) {
  const total = doc.numPages || 1;
  const lo = total > 4 ? 3 : 1;
  const tried = new Set();
  let last = lo;
  let blanks = 0;
  for (let i = 0; i < 5; i++) {
    const n = rdRandInt(lo, total);
    if (tried.has(n)) continue;
    tried.add(n);
    last = n;
    const page = await doc.getPage(n);
    const chars = await rdPageChars(page);
    if (chars < 0 || chars >= 40) return { page: n, chars };
    blanks++;
    /* 连着两页都是 0 字：多半是扫描版 PDF，整本都没有文字层，
       再挑下去只是白花时间，直接认这一页。 */
    if (blanks >= 2 && chars === 0) return { page: n, chars: 0 };
  }
  return { page: last, chars: 0 };
}

/* 图床文件名里不能留空格：兰空会把原文件名原样写进图片地址，
 * 中间夹一个空格，地址就会被 [img]/正则 在空格处截断（之前那个 404 的坑）。 */
function rdFileSafeName(s) {
  return String(sanitizeName(s, 'ebook'))
    .replace(/\s+/g, '-')
    .replace(/[#%&?+]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'ebook';
}

/* 把某一页渲染成清晰度图：约 1600px 宽，优先 PNG，太大退高质量 JPEG */
async function rdRenderShotPage(doc, num) {
  const page = await doc.getPage(num);
  const vp0 = page.getViewport({ scale: 1 });
  const targetW = Math.min(1600, Math.max(900, Math.round(vp0.width * 1.6)));
  const vp = page.getViewport({ scale: targetW / vp0.width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
  let dataUrl = canvas.toDataURL('image/png');
  let ext = 'png';
  if (dataUrl.length > 7.2e6) { dataUrl = canvas.toDataURL('image/jpeg', 0.92); ext = 'jpg'; }
  return { dataUrl, ext };
}

/* 上传到图床并写进分组，返回 g.pdfShot */
async function rdSaveShot(g, fid, num, total, dataUrl, ext) {
  const base = rdFileSafeName(g.title || g.name);
  const j = await lskyRequest({
    api: String(S.settings.lskyApi).trim(),
    token: String(S.settings.lskyToken).trim(),
    data: dataUrl,
    filename: `${base}-p${num}-of-${total}.${ext}`
  });
  g.pdfShot = { url: j.url, page: num, pages: total, file: fid, at: Date.now() };
  g.edited = true;
  return g.pdfShot;
}

/* 截图后把各个界面上的状态刷新一遍（分组表 / 发布卡片 / 抽屉 / 本地存储） */
function rdAfterShot(g) {
  if (S.step === 4) renderPublish();
  renderGroups();
  if (S.activeGid === g.id) {
    updateDrawerPreview();
    if (typeof updateDrawerShot === 'function') updateDrawerShot(g);
  }
  /* 截图结果要马上落盘：老版本延迟 600ms，截完就刷新会丢页码 */
  if (typeof flushSave === 'function') flushSave();
  else if (typeof scheduleSave === 'function') scheduleSave(200);
}

/* 阅读器里的截图：随机页（或当前页）→ PNG → 图床 → 简介 */
async function rdShotToIntro(useCurrent) {
  if (!RD.pdf) return;
  const g = groupById(RD.gid);
  if (!g) return;
  if (!lskyConfigured()) { toast(LSKY_HINT, 'warn'); return; }
  const btn = $(useCurrent ? 'readerShotCur' : 'readerShot');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '选页…';
  try {
    const total = RD.pdf.pages || RD.pdf.doc.numPages || 1;
    let num;
    if (useCurrent) {
      num = RD.pdf.page || 1;
    } else {
      const pick = await rdPickShotPage(RD.pdf.doc);
      num = pick.page;
    }
    btn.textContent = '生成中…';
    const { dataUrl, ext } = await rdRenderShotPage(RD.pdf.doc, num);
    btn.textContent = '上传中…';
    await rdSaveShot(g, RD.fid, num, total, dataUrl, ext);
    rdAfterShot(g);
    toast(useCurrent ? `已插入第 ${num} 页截图` : `随机抽到第 ${num} / ${total} 页，截图已插入简介`, 'ok');
    $('readerShot').textContent = '换一张随机页';
  } catch (e) {
    toast('截图失败：' + ((e && e.message) || e), 'err');
  } finally {
    btn.disabled = false;
    if (/^(生成中…|选页…|上传中…)$/.test(btn.textContent)) btn.textContent = old;
  }
}

/* ---------------- EPUB ---------------- */

async function rdZipOpen(buf) {
  if (!buf || buf.byteLength < 22) throw new Error('不是有效的 EPUB（文件太小或已损坏）');
  const dv = new DataView(buf);
  const len = buf.byteLength;
  let eocd = -1;
  for (let i = len - 22; i >= Math.max(0, len - 66000); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 EPUB（ZIP 目录损坏或文件被截断）');
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const entries = new Map();
  const dec = new TextDecoder('utf-8');
  for (let i = 0; i < count; i++) {
    if (off + 46 > len || dv.getUint32(off, true) !== 0x02014b50) break;
    const method = dv.getUint16(off + 10, true);
    const csize = dv.getUint32(off + 20, true);
    const nlen = dv.getUint16(off + 28, true);
    const elen = dv.getUint16(off + 30, true);
    const clen = dv.getUint16(off + 32, true);
    const lho = dv.getUint32(off + 42, true);
    const name = dec.decode(new Uint8Array(buf, off + 46, nlen));
    entries.set(name, { method, csize, lho });
    off += 46 + nlen + elen + clen;
  }
  return { buf, dv, entries };
}

const RD_INFLATE_OK = (typeof DecompressionStream !== 'undefined');

async function rdZipRead(zip, name) {
  const e = zip.entries.get(name);
  if (!e) return null;
  const lho = e.lho;
  const nlen = zip.dv.getUint16(lho + 26, true);
  const elen = zip.dv.getUint16(lho + 28, true);
  const start = lho + 30 + nlen + elen;
  const raw = new Uint8Array(zip.buf, start, e.csize);
  if (e.method === 0) return raw;
  if (e.method !== 8) throw new Error(`EPUB 里有不支持的压缩方式（${e.method}）`);
  if (!RD_INFLATE_OK) throw new Error('这个浏览器不支持解压（需要 Chrome 103+）');
  const st = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(st).arrayBuffer());
}

function rdDecodePath(p) {
  try { return decodeURIComponent(p); } catch (e) { return p; }
}

function rdZipFind(zip, path) {
  if (!path) return null;
  let p = String(path).split('#')[0].split('?')[0];
  p = p.replace(/^\.\//, '').replace(/^\//, '');
  if (zip.entries.has(p)) return p;
  const dp = rdDecodePath(p);
  if (zip.entries.has(dp)) return dp;
  for (const k of zip.entries.keys()) if (rdDecodePath(k) === dp) return k;
  return null;
}

function rdResolve(base, href) {
  if (!href) return '';
  if (/^[a-z]+:/i.test(href)) return href;
  const parts = (base + href).split('/');
  const out = [];
  parts.forEach((s) => {
    if (!s || s === '.') return;
    if (s === '..') out.pop(); else out.push(s);
  });
  return out.join('/');
}

const RD_IMG_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', svg: 'image/svg+xml', webp: 'image/webp' };

function rdReaderCss() {
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  const bg = dark ? '#16181d' : '#ffffff';
  const fg = dark ? '#d7dae0' : '#22262c';
  const dim = dark ? '#8b919b' : '#6a7280';
  return `
  html,body{margin:0;padding:0;background:${bg};color:${fg};}
  body{font:16px/1.85 -apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif;padding:28px 32px 64px;}
  .rd-inner{max-width:44em;margin:0 auto;}
  h1,h2,h3,h4{line-height:1.4;margin:1.4em 0 .6em;font-weight:600;}
  h1{font-size:1.6em} h2{font-size:1.35em} h3{font-size:1.15em}
  p{margin:.75em 0;text-align:justify;}
  img{max-width:100%;height:auto;display:block;margin:1em auto;border-radius:4px;}
  blockquote{margin:1em 0;padding:.2em 1em;border-left:3px solid ${dark ? '#3b4252' : '#d7dbe3'};color:${dim};}
  pre,code{font-family:ui-monospace,Consolas,monospace;font-size:.9em;}
  hr{border:0;border-top:1px solid ${dark ? '#2a2f38' : '#e6e9ee'};margin:2.4em 0;}
  a{color:inherit;text-decoration:none;}
  .rd-text{white-space:pre-wrap;word-break:break-word;}
  .rd-text p{margin:0 0 .9em;}
  .rd-cover{max-width:264px;margin:0 auto 2.6em;}
  .rd-cover img{width:100%;margin:0;border-radius:6px;box-shadow:0 8px 28px rgba(0,0,0,${dark ? '.55' : '.16'});}
  `;
}

function rdShowHtml(inner, footNote) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${rdReaderCss()}</style></head>
    <body><div class="rd-inner">${inner}</div></body></html>`;
  const fr = document.createElement('iframe');
  fr.className = 'reader-frame';
  fr.setAttribute('sandbox', 'allow-same-origin');
  fr.srcdoc = html;
  const body = $('readerBody');
  body.innerHTML = '';
  body.appendChild(fr);
  if (footNote) $('readerFoot').textContent = footNote;
}

async function rdEpub(f, g) {
  const buf = await f.file.arrayBuffer();
  const zip = await rdZipOpen(buf);
  const contName = rdZipFind(zip, 'META-INF/container.xml');
  if (!contName) throw new Error('这个 EPUB 缺少 META-INF/container.xml');
  const contXml = new TextDecoder('utf-8').decode(await rdZipRead(zip, contName));
  const contDoc = new DOMParser().parseFromString(contXml, 'application/xml');
  const rootfile = contDoc.querySelector('rootfile');
  const opfPath = rootfile ? rootfile.getAttribute('full-path') : '';
  const opfName = rdZipFind(zip, opfPath);
  if (!opfName) throw new Error('EPUB 的 OPF 文件找不到');
  const opfXml = new TextDecoder('utf-8').decode(await rdZipRead(zip, opfName));
  const opf = new DOMParser().parseFromString(opfXml, 'application/xml');
  const base = opfName.includes('/') ? opfName.slice(0, opfName.lastIndexOf('/') + 1) : '';

  const manifest = new Map();
  Array.from(opf.querySelectorAll('manifest > item')).forEach((it) => {
    manifest.set(it.getAttribute('id'), {
      href: it.getAttribute('href'),
      type: it.getAttribute('media-type') || ''
    });
  });
  const spine = Array.from(opf.querySelectorAll('spine > itemref'))
    .map(r => manifest.get(r.getAttribute('idref')))
    .filter(it => it && /html|xml/.test(it.type || 'html'));

  if (!spine.length) throw new Error('EPUB 的目录（spine）是空的');

  const parts = [];
  let imgs = 0;
  const maxChap = 200;
  for (let i = 0; i < spine.length && i < maxChap; i++) {
    const item = spine[i];
    const name = rdZipFind(zip, rdResolve(base, item.href));
    if (!name) continue;
    let text;
    try {
      text = new TextDecoder('utf-8').decode(await rdZipRead(zip, name));
    } catch (e) { continue; }
    const doc = new DOMParser().parseFromString(text, 'text/html');
    doc.querySelectorAll('script,style,link,meta,title').forEach(n => n.remove());
    /* 图片换成 blob URL，离线也能显示 */
    const imgTasks = [];
    doc.querySelectorAll('img').forEach((img) => {
      const src = img.getAttribute('src');
      if (!src) return;
      const dir = name.includes('/') ? name.slice(0, name.lastIndexOf('/') + 1) : '';
      const hit = rdZipFind(zip, rdResolve(dir, src));
      if (!hit) { img.remove(); return; }
      const ext = (hit.split('.').pop() || '').toLowerCase();
      const mime = RD_IMG_MIME[ext] || 'image/png';
      imgTasks.push(rdZipRead(zip, hit).then((bytes) => {
        if (!bytes || !bytes.length) { img.remove(); return; }
        const u = URL.createObjectURL(new Blob([bytes], { type: mime }));
        RD.urls.push(u);
        img.setAttribute('src', u);
        imgs++;
      }).catch(() => img.remove()));
    });
    await Promise.all(imgTasks);
    doc.querySelectorAll('a').forEach(a => { a.removeAttribute('href'); });
    const body = doc.body;
    if (!body) continue;
    const html = body.innerHTML.trim();
    if (!html) continue;
    parts.push(`<section class="rd-chap">${html}</section>`);
  }

  if (!parts.length) throw new Error('EPUB 里没解析出正文（可能是纯图片漫画）');
  const title = (opf.querySelector('metadata > title') || {}).textContent || g.title || g.name;
  rdShowHtml(parts.join('\n<hr>\n'), `EPUB · ${title} · 共 ${parts.length} 章${imgs ? ' · 图片已内联' : ''}（滚动阅读）`);
}

/* ---------------- MOBI / AZW3 ---------------- */

function rdPalmDoc(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i++];
    if (c === 0) { out.push(0); continue; }
    if (c <= 8) { for (let k = 0; k < c && i < src.length; k++) out.push(src[i++]); continue; }
    if (c <= 0x7f) { out.push(c); continue; }
    if (c <= 0xbf) {
      const c2 = src[i++] || 0;
      const pair = ((c << 8) | c2) & 0x3fff;
      const dist = pair >> 3;
      const len = (pair & 7) + 3;
      for (let k = 0; k < len; k++) out.push(out[out.length - dist] || 0);
      continue;
    }
    out.push(32);
    out.push(c ^ 0x80);
  }
  return new Uint8Array(out);
}

/* ---- HUFF/CDIC：kindlegen -c2 用的静态 Huffman + 片语字典 ----
 * 记录布局：HUFF 记录存码表（256 项「按前 8 位索引」+ 各码长的 mincode/maxcode），
 * 后面若干条 CDIC 记录存片语字典（偏移表 → 每条片语的长度/标志 → 片语字节）。
 * 码表位置在 MOBI 头 0x60（记录号）与 0x64（条数），都是相对记录 0 的。
 */
function rdU32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }

function rdHuffOpen(recs, r0) {
  const dv0 = new DataView(r0.buffer, r0.byteOffset, r0.byteLength);
  const huffIdx = dv0.getUint32(16 + 0x60, false);
  const huffCnt = dv0.getUint32(16 + 0x64, false);
  /* 条数上限放宽到 512：大合集的码表能拆成上百条（0080 那种 104 条），旧逻辑按 64 卡会把好书判成坏书 */
  if (!huffCnt || huffCnt > 512 || huffIdx + huffCnt > recs.n) throw new Error('这本书的 HUFF/CDIC 码表位置异常（可能是 KF8 半边），暂不支持预览');
  const huff = recs.rec(huffIdx);
  const magic = String.fromCharCode(huff[0], huff[1], huff[2], huff[3]);
  if (magic !== 'HUFF') throw new Error('这本书的 HUFF 码表读不出来，暂不支持预览');

  const codeLen = new Uint8Array(256);
  const codeTerm = new Uint8Array(256);
  const codeMax = new Uint32Array(256);
  const off1 = rdU32(huff, 8);
  const off2 = rdU32(huff, 12);
  for (let i = 0; i < 256; i++) {
    const v = rdU32(huff, off1 + i * 4);
    codeLen[i] = v & 0x1f;
    codeTerm[i] = (v & 0x80) ? 1 : 0;
    codeMax[i] = v >>> 8;
  }
  const minCode = new Uint32Array(33);
  const maxCode = new Uint32Array(33);
  for (let L = 0; L <= 32; L++) {
    const mn = L ? rdU32(huff, off2 + 8 * (L - 1)) : 0;
    const mx = L ? rdU32(huff, off2 + 8 * (L - 1) + 4) : 0;
    /* 这些边界是「预移位」的，短码长会超出 32 位；解非终结码时码长 > 8，用 >>>0 刚好 */
    minCode[L] = (mn << (32 - L)) >>> 0;
    maxCode[L] = mx;
  }

  /* 片语字典：CDIC 记录里先是偏移表，再按偏移读长度，长度的高位表示「原样存放」 */
  const dict = [];
  for (let i = 1; i < huffCnt; i++) {
    const c = recs.rec(huffIdx + i);
    if (String.fromCharCode(c[0], c[1], c[2], c[3]) !== 'CDIC') break;
    const phrases = rdU32(c, 8);
    const bits = rdU32(c, 12);
    const want = Math.min(1 << Math.min(bits, 20), phrases - dict.length);
    for (let k = 0; k < want; k++) {
      const off = (c[16 + k * 2] << 8) | c[17 + k * 2];
      const blen = (c[16 + off] << 8) | c[17 + off];
      const len = blen & 0x7fff;
      dict.push({ bytes: c.subarray(18 + off, 18 + off + len), plain: (blen & 0x8000) !== 0 });
    }
  }
  if (!dict.length) throw new Error('这本书的 HUFF 字典是空的，暂不支持预览');

  function unpack(data) {
    let bitsLeft = data.length * 8;
    const pad = new Uint8Array(data.length + 8);
    pad.set(data);
    let pos = 0;
    let hi = rdU32(pad, 0);
    let lo = rdU32(pad, 4);
    let avail = 32;            /* 32 位滑动窗口在 64 位字里的剩余位数 */
    const out = [];
    for (;;) {
      if (avail <= 0) {
        pos += 4;
        hi = rdU32(pad, pos);
        lo = rdU32(pad, pos + 4);
        avail += 32;
      }
      const code = avail === 32 ? hi
        : (avail === 0 ? lo : (((hi << (32 - avail)) | (lo >>> avail)) >>> 0));
      const slot = code >>> 24;
      let len = codeLen[slot];
      let idx;
      if (codeTerm[slot]) {
        idx = (codeMax[slot] - (code >>> (32 - len))) >>> 0;
      } else {
        let guard = 0;
        while (code < minCode[len] && len < 32 && ++guard < 40) len++;
        idx = (maxCode[len] - (code >>> (32 - len))) >>> 0;
      }
      avail -= len;
      bitsLeft -= len;
      if (!len || bitsLeft < 0) break;
      const e = dict[idx];
      if (!e) break;
      if (e.plain) {
        out.push(e.bytes);
      } else {
        /* 片语本身也是压缩的：解一次并把结果缓存回去 */
        const sub = unpack(e.bytes);
        e.bytes = sub;
        e.plain = true;
        out.push(sub);
      }
    }
    if (out.length === 1) return out[0];
    let total = 0;
    out.forEach((b) => { total += b.length; });
    const all = new Uint8Array(total);
    let o = 0;
    out.forEach((b) => { all.set(b, o); o += b.length; });
    return all;
  }

  return { unpack };
}

/* 每个文本记录尾部还挂着「额外数据」（索引、换页标记等），不摘掉会被当成正文解开。
 * 最外层条目的大小就写在倒数第一个字节里（高位是标志），裁一次即可。 */
function rdMobiTrimTail(r) {
  if (!r.length) return r;
  const last = r[r.length - 1];
  if (!(last & 0x80)) return r;
  const sz = (last & 0x7f) + 1;
  if (sz < 1 || sz >= r.length) return r;
  return r.subarray(0, r.length - sz);
}

function rdPdbRec(buf) {
  if (!buf || buf.byteLength < 80) throw new Error('不是有效的 MOBI/AZW3（文件太小或已损坏）');
  const dv = new DataView(buf);
  const n = dv.getUint16(76, false);
  const offs = [];
  for (let i = 0; i < n; i++) offs.push(dv.getUint32(78 + i * 8, false));
  return {
    n,
    rec(i) {
      if (i < 0 || i >= n) return new Uint8Array(0);
      const s = offs[i];
      const e = i + 1 < n ? offs[i + 1] : buf.byteLength;
      return new Uint8Array(buf, s, Math.max(0, e - s));
    }
  };
}

function rdFindBytes(bytes, text, from) {
  const pat = text.split('').map(ch => ch.charCodeAt(0));
  outer: for (let i = from || 0; i <= bytes.length - pat.length; i++) {
    for (let k = 0; k < pat.length; k++) if (bytes[i + k] !== pat[k]) continue outer;
    return i;
  }
  return -1;
}

function rdMobiExth(r0) {
  const at = rdFindBytes(r0, 'EXTH', 20);
  if (at < 0) return {};
  const dv = new DataView(r0.buffer, r0.byteOffset, r0.byteLength);
  const count = dv.getUint32(at + 8, false);
  const out = {};
  let p = at + 12;
  for (let i = 0; i < count && p + 8 <= r0.length; i++) {
    const type = dv.getUint32(p, false);
    const len = dv.getUint32(p + 4, false);
    if (len < 8) break;
    if (type === 121) out.boundary = dv.getUint32(p + 8, false);
    /* 201 封面图在「图片区」里的偏移，202 缩略图偏移，都是相对 First Image Index 的序号 */
    if ((type === 201 || type === 202) && len >= 12 && p + 12 <= r0.length) {
      out[type === 201 ? 'cover' : 'thumb'] = dv.getUint32(p + 8, false);
    }
    p += len;
  }
  return out;
}

/* ---------------- 封面图 ----------------
 *
 * MOBI/AZW3 的图不在正文记录里：文本里只写 <img recindex="00004">，
 * 真图是「第一张图片记录 + 序号」那一条。封面序号在 EXTH 201（202 是缩略图）。
 * 以前只抽正文文字、把 <img> 全丢了，所以阅读器里看不到封面（书本身是好的）。
 */
const RD_MOBI_MIME = [
  { sig: [0xff, 0xd8, 0xff], mime: 'image/jpeg' },
  { sig: [0x89, 0x50, 0x4e, 0x47], mime: 'image/png' },
  { sig: [0x47, 0x49, 0x46, 0x38], mime: 'image/gif' },
  { sig: [0x42, 0x4d], mime: 'image/bmp' }
];

function rdMobiImgMime(b) {
  if (!b || b.length < 12) return '';
  for (const m of RD_MOBI_MIME) {
    let hit = true;
    for (let i = 0; i < m.sig.length; i++) if (b[i] !== m.sig[i]) { hit = false; break; }
    if (hit) return m.mime;
  }
  return '';
}

function rdMobiFirstImage(r0) {
  if (r0.length < 16 + 0x60) return 0;
  const dv0 = new DataView(r0.buffer, r0.byteOffset, r0.byteLength);
  return dv0.getUint32(16 + 0x5c, false);   // MOBI 头 0x5C：第一张图片的记录号
}

/* 依次试：EXTH 201 封面 → EXTH 202 缩略图 → 图片区第一张（不少合集里第一张就是封面） */
function rdMobiCover(recs, first, exth) {
  if (!first || first >= recs.n) return null;
  const want = [];
  ['cover', 'thumb'].forEach((k) => {
    const off = exth[k];
    if (typeof off === 'number' && off !== 0xFFFFFFFF && off < 4096) want.push(first + off);
  });
  want.push(first);
  const seen = new Set();
  for (const i of want) {
    if (seen.has(i) || i < 0 || i >= recs.n) continue;
    seen.add(i);
    const r = recs.rec(i);
    const mime = rdMobiImgMime(r);
    if (mime) return { mime, bytes: r, index: i };
  }
  return null;
}

/* ---------------- 正文里的插图 ----------------
 *
 * MOBI7 写 <img recindex="00005">，KF8 写 src="kindle:embed:000A?mime=image/jpeg"，
 * 少数工具（kindleunpack）留的是 src="Images/image00005.jpeg"。
 * 三种写法的序号都是 1 起、相对「第一张图片记录」，所以记录号 = first + n - 1。
 */
const RD_B32 = '0123456789ABCDEFGHIJKLMNOPQRSTUV';

function rdB32ToInt(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const v = RD_B32.indexOf(s[i].toUpperCase());
    if (v < 0) return 0;
    n = n * 32 + v;
    if (n > 999999) return 0;
  }
  return n;
}

function rdMobiImgRef(el, first) {
  const ri = el.getAttribute('recindex');
  if (ri) {
    const n = parseInt(ri, 10);
    if (n > 0 && n < 99999) return first + n - 1;
  }
  const src = el.getAttribute('src') || el.getAttribute('xlink:href') || '';
  let m = /kindle:embed:([0-9A-Za-z]{1,8})/i.exec(src);
  if (m) {
    const n = rdB32ToInt(m[1]);
    if (n > 0) return first + n - 1;
  }
  m = /(?:^|\/)(?:image)?0*(\d{1,6})\.(?:jpe?g|png|gif|bmp)(?:$|[?#])/i.exec(src);
  if (m) {
    const n = parseInt(m[1], 10);
    if (n > 0) return first + n - 1;
  }
  return 0;
}

/* 把 MOBI 的 HTML 变成「干净的段落 + 原位插图」，顺手把图换成 blob 地址。
 * 返回 { html, chars, imgs }：html 是塞进 .rd-text 里的内容，chars 是正文字数。 */
const RD_MOBI_IMG_CAP = 1200;                  // 最多渲染这么多张，防止变态大包把内存吃穿
const RD_MOBI_IMG_BYTES = 200 * 1024 * 1024;   // 插图总字节上限

function rdMobiBody(html, ctx) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script,style,head,title,xml,mbp\\:pagebreak').forEach(n => n.remove());

  /* 先把图换成 \u0001记录号\u0001 占位符，位置就跟着正文顺序走 */
  doc.querySelectorAll('img,image').forEach((el) => {
    const idx = rdMobiImgRef(el, ctx.first);
    const keep = idx > 0 && idx < ctx.recs.n && idx !== ctx.coverRec;
    el.replaceWith(doc.createTextNode('\n\u0001' + (keep ? idx : '') + '\u0001\n'));
  });

  doc.querySelectorAll('br').forEach(n => n.replaceWith('\n'));
  doc.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach(n => n.append('\n\n'));
  doc.querySelectorAll('p,div,li,tr,blockquote,section,figure').forEach(n => n.append('\n'));
  let text = doc.body ? doc.body.textContent : '';
  text = text.replace(/\r/g, '').replace(/[ \t\u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

  const urls = new Map();      // 记录号 → blob 地址（同一张图出现多次只建一次）
  let imgs = 0, used = 0, cut = false;
  const imgTag = (idx) => {
    if (!idx) return '';
    if (urls.has(idx)) return urls.get(idx) ? `<img class="rd-fig" src="${urls.get(idx)}" alt="">` : '';
    if (imgs >= RD_MOBI_IMG_CAP || used >= RD_MOBI_IMG_BYTES) { cut = true; urls.set(idx, ''); return ''; }
    const r = ctx.recs.rec(idx);
    const mime = rdMobiImgMime(r);
    let u = '';
    if (mime) {
      try {
        u = URL.createObjectURL(new Blob([r], { type: mime }));
        RD.urls.push(u);
        imgs++;
        used += r.length;
      } catch (e) { u = ''; }
    }
    urls.set(idx, u);
    return u ? `<img class="rd-fig" src="${u}" alt="">` : '';
  };

  const out = text.split(/\n{2,}/).map((p) => {
    const line = esc(p).replace(/\n/g, '<br>').replace(/ ?\u0001(\d*)\u0001 ?/g, (m, k) => imgTag(Number(k) || 0));
    return line.trim() ? `<p>${line}</p>` : '';
  }).join('');

  return { html: out, chars: text.replace(/\u0001\d*\u0001/g, '').length, imgs, cut };
}

/* 把 MOBI/AZW3 解成「记录表 + 正文文本」。阅读器和「识别分册」共用这一份，
   省的同一套 HUFF/PalmDOC 逻辑写两遍、以后改一处漏一处。 */
function rdMobiParse(buf) {
  const recs = rdPdbRec(buf);
  const r0 = recs.rec(0);
  if (r0.length < 24) throw new Error('不是有效的 MOBI/AZW3（记录头太短）');
  const dv0 = new DataView(r0.buffer, r0.byteOffset, r0.byteLength);
  const compression = dv0.getUint16(0, false);
  const textLength = dv0.getUint32(4, false);
  const textCount = dv0.getUint16(8, false);
  const encryption = dv0.getUint16(12, false);
  const isMobi = rdFindBytes(r0, 'MOBI', 0) >= 0;

  if (encryption) throw new Error('这本书带 DRM 加密，无法预览（请先解密/转 EPUB）');
  if (compression !== 1 && compression !== 2 && compression !== 17480) {
    throw new Error(`不认识的 MOBI 压缩方式（${compression}）`);
  }

  const encoding = isMobi ? new DataView(r0.buffer, r0.byteOffset + 16, 16).getUint32(12, false) : 1252;
  const version = isMobi ? dv0.getUint32(16 + 20, false) : 0;
  const exth = isMobi ? rdMobiExth(r0) : {};
  const boundary = exth.boundary || 0;

  let last = Math.min(textCount, recs.n - 1);
  let note = '';
  if (version === 8 && boundary > 0 && boundary - 1 < last) {
    /* 双格式（MOBI7 + KF8）：读前一半的 MOBI7 正文，最稳 */
    last = boundary - 1;
    note = '这本书是「MOBI7 + KF8」双格式，这里显示的是 MOBI7 正文。';
  } else if (version === 8) {
    note = 'AZW3(KF8) 为尽力解析：只保证正文能读，分节顺序可能与原书不同。';
  }

  const chunks = [];
  let got = 0;
  /* HUFF/CDIC 要先把码表读出来（kindlegen -c2 压缩的书都是这种，占这类合集的大头） */
  let huff = null;
  if (compression === 17480) huff = rdHuffOpen(recs, r0);
  for (let i = 1; i <= last; i++) {
    let r = recs.rec(i);
    if (!r.length) continue;
    r = rdMobiTrimTail(r);
    if (compression === 2) r = rdPalmDoc(r);
    else if (huff) {
      try {
        r = huff.unpack(r);
      } catch (e) {
        throw new Error('这本书的 HUFF/CDIC 正文解压失败，可以转成 EPUB 再导入');
      }
    }
    chunks.push(r);
    got += r.length;
    if (got >= textLength) break;
  }
  if (!chunks.length) throw new Error('这本书没有可读的正文记录');

  let all = new Uint8Array(got);
  let off = 0;
  chunks.forEach((c) => { all.set(c, off); off += c.length; });
  if (textLength && textLength < all.length) all = all.subarray(0, textLength);

  let text;
  try {
    text = new TextDecoder(encoding === 65001 ? 'utf-8' : 'windows-1252').decode(all);
  } catch (e) {
    text = new TextDecoder('utf-8').decode(all);
  }
  text = text.replace(/\u0000/g, '');

  return { recs, r0, exth, first: rdMobiFirstImage(r0), compression, version, text, note };
}

async function rdMobi(f, g) {
  const buf = await f.file.arrayBuffer();
  const P = rdMobiParse(buf);
  const { recs, exth, first, compression, text, note } = P;

  /* 封面：MOBI 正文里通常只有一张封面页，单独提到最前面显示，正文里同一张跳过 */
  const cover = rdMobiCover(recs, first, exth);
  let coverHtml = '';
  if (cover) {
    try {
      const u = URL.createObjectURL(new Blob([cover.bytes], { type: cover.mime }));
      RD.urls.push(u);
      coverHtml = `<div class="rd-cover"><img src="${u}" alt="封面"></div>`;
    } catch (e) { /* 图裂了就只显示正文 */ }
  }

  const body = rdMobiBody(text, { recs, first, coverRec: cover ? cover.index : 0 });
  if (!body.chars || body.chars < 20) throw new Error('没解析出正文（可能是图片型 MOBI）');

  const compText = compression === 17480 ? 'HUFF/CDIC 已解压' : 'PalmDOC';
  const imgText = body.imgs ? ` · 插图 ${body.imgs} 张${body.cut ? '（太多，后面没显示）' : ''}` : '';

  rdShowHtml(`${coverHtml}<div class="rd-text">${body.html}</div>`,
    `MOBI/AZW3 · 约 ${fmtInt(body.chars)} 字${imgText} · ${compText} · 仅供核对内容，排版与原文不同`
    + (cover ? ' · 封面已提取' : ' · 这本书里没找到封面图')
    + (note ? ' · ' + note : ''));
}

/* ---------------- TXT ---------------- */

async function rdTxt(f, g) {
  const buf = await f.file.arrayBuffer();
  let text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  if ((text.match(/\uFFFD/g) || []).length > text.length * 0.002) {
    try { text = new TextDecoder('gbk').decode(buf); } catch (e) { /* 就用 utf-8 */ }
  }
  text = text.replace(/\r\n?/g, '\n').trim();
  if (!text) throw new Error('这个 TXT 是空的');
  const paras = text.split(/\n{2,}/).map(p => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
  rdShowHtml(`<div class="rd-text">${paras}</div>`, `TXT · 约 ${fmtInt(text.length)} 字`);
}

/* ===================== 独立「随机截图」 =====================
 * 不用打开阅读器：分组行、抽屉、发布卡片、工具栏都直接调这里。
 * 流程：读 PDF → 真随机抽正文一页（跳过前 2 页与空白页）→ 渲染 1600px → 兰空图床 → g.pdfShot
 */

const QSHOT = { running: false, gid: '', stop: false };

/* 左下角的进度条：PDF 解析/渲染/上传都有等待，没进度会像卡死 */
function qshotProgress(text, pct) {
  let box = $('shotProgress');
  if (!box) {
    box = document.createElement('div');
    box.id = 'shotProgress';
    box.className = 'shot-progress';
    box.hidden = true;
    box.innerHTML = '<div class="sp-head"><span class="sp-text"></span>'
      + '<button type="button" class="sp-stop" hidden title="本次排队里剩下的不再截图">停止</button></div>'
      + '<div class="sp-bar"><i></i></div>';
    document.body.appendChild(box);
    box.querySelector('.sp-stop').addEventListener('click', () => {
      QSHOT.stop = true;
      box.querySelector('.sp-text').textContent = '正在停下：当前这本截完就不再继续';
    });
  }
  box.hidden = false;
  box.querySelector('.sp-text').textContent = text;
  box.querySelector('.sp-bar i').style.width = Math.max(0, Math.min(100, pct || 0)) + '%';
  box.querySelector('.sp-stop').hidden = !QSHOT.running || !QSHOT.bulk;
}

function qshotProgressHide() {
  const box = $('shotProgress');
  if (box) box.hidden = true;
}

/* 同一分组的按钮（分组行/抽屉/发布卡片可能同时存在）统一切「处理中」 */
function qshotBusy(gid, on) {
  Array.prototype.forEach.call(document.querySelectorAll('[data-shot-gid]'), (b) => {
    if (b.getAttribute('data-shot-gid') !== gid) return;
    b.disabled = !!on;
    b.classList.toggle('is-busy', !!on);
  });
}

function qshotPickPdf(g) {
  const pdfs = (groupStats(g).fs || []).filter(f => rdExt(f) === 'pdf');
  return { pdf: pdfs[0] || null, withFile: pdfs.find(f => f.file) || null, count: pdfs.length };
}

/* 单个分组截图；basePct/span 用于批量时的整体进度 */
async function qshotOne(g, basePct, span) {
  const { pdf, withFile } = qshotPickPdf(g);
  const name = g.title || g.name;
  if (!pdf) throw new Error('这一组里没有 PDF 文件');
  if (!withFile) throw new Error('PDF 还没接上文件内容：到第 1 步点「重新选择文件夹」（顶部提示条也有按钮）再截图');
  if (withFile.size > RD_MAX) throw new Error(`PDF 有 ${fmtSize(withFile.size)}，超过 ${fmtSize(RD_MAX)}，暂不处理`);

  qshotProgress(`${name} · 读取 PDF…`, basePct + span * 0.04);
  const doc = await rdLoadPdfDoc(withFile, (p) => {
    qshotProgress(`${name} · 解析 PDF ${p}%`, basePct + span * (0.04 + 0.36 * p / 100));
  });
  try {
    qshotProgress(`${name} · 抽页…`, basePct + span * 0.46);
    const pick = await rdPickShotPage(doc);
    const total = doc.numPages || 1;
    qshotProgress(`${name} · 渲染第 ${pick.page} / ${total} 页…`, basePct + span * 0.62);
    const { dataUrl, ext } = await rdRenderShotPage(doc, pick.page);
    qshotProgress(`${name} · 上传到图床…`, basePct + span * 0.82);
    return await rdSaveShot(g, withFile.id, pick.page, total, dataUrl, ext);
  } finally {
    try { await doc.destroy(); } catch (e) { /* 释放 worker 内存 */ }
  }
}

/* 入口 1：单个分组（分组行相机图标 / 抽屉 / 发布卡片） */
async function shotPdfGroup(gid) {
  const g = groupById(gid);
  if (!g) return;
  if (!lskyConfigured()) { toast(LSKY_HINT, 'warn'); return; }
  if (QSHOT.running) {
    toast(QSHOT.gid === gid ? '这本正在截图，稍等…' : '正在给另一本截图，等它完成再点', 'warn');
    return;
  }
  QSHOT.running = true;
  QSHOT.gid = gid;
  QSHOT.bulk = false;
  QSHOT.stop = false;
  qshotBusy(gid, true);
  try {
    const shot = await qshotOne(g, 0, 100);
    rdAfterShot(g);
    qshotProgress(`${g.title || g.name} · 完成`, 100);
    toast(`随机抽到第 ${shot.page} / ${shot.pages} 页，清晰度图已插入简介`, 'ok');
    setTimeout(qshotProgressHide, 900);
  } catch (e) {
    toast('截图失败：' + ((e && e.message) || e), 'err');
    qshotProgressHide();
  } finally {
    qshotBusy(gid, false);
    QSHOT.running = false;
    QSHOT.gid = '';
  }
}

/* 入口 2：第 4 步「补齐清晰度图」，把还没有截图的 PDF 挨个处理 */
async function shotAllPdfGroups() {
  if (!lskyConfigured()) { toast(LSKY_HINT, 'warn'); return; }
  if (QSHOT.running) { toast('正在截图，等当前这本完成再点', 'warn'); return; }
  const lack = S.groups.filter(g => groupIsPdf(g) && !(g.pdfShot && g.pdfShot.url));
  const targets = lack.filter(g => qshotPickPdf(g).withFile);
  const noFile = lack.length - targets.length;
  if (!targets.length) {
    if (noFile) toast(`有 ${noFile} 本 PDF 还缺清晰度图，但文件没接上：到第 1 步点「重新选择文件夹」后再试`, 'warn');
    else toast('所有 PDF 都已经有清晰度图了', 'ok');
    return;
  }
  QSHOT.running = true;
  QSHOT.bulk = true;
  QSHOT.stop = false;
  let ok = 0;
  let fail = 0;
  for (let i = 0; i < targets.length; i++) {
    if (QSHOT.stop) break;
    const g = targets[i];
    QSHOT.gid = g.id;
    qshotBusy(g.id, true);
    qshotProgress(`${g.title || g.name}（${i + 1} / ${targets.length}）`, i / targets.length * 100);
    try {
      await qshotOne(g, i / targets.length * 100, 100 / targets.length);
      ok++;
      rdAfterShot(g);
    } catch (e) {
      fail++;
      console.warn('[随机截图]', g.title || g.name, e);
    } finally {
      qshotBusy(g.id, false);
    }
    if (typeof updateShotAllBtn === 'function') updateShotAllBtn();
  }
  const stopped = QSHOT.stop && (ok + fail) < targets.length;
  QSHOT.running = false;
  QSHOT.gid = '';
  QSHOT.stop = false;
  QSHOT.bulk = false;
  qshotProgressHide();
  if (typeof updateShotAllBtn === 'function') updateShotAllBtn();
  const tail = (noFile ? `；另有 ${noFile} 本没接上文件，先重新选择文件夹` : '') + (stopped ? '；已按你的要求停下，剩下的下次再补' : '');
  if (ok) toast(`已为 ${ok} 本 PDF 生成清晰度图${fail ? `，${fail} 本失败（多为文件没接上）` : ''}${tail}`, 'ok');
  else if (fail) toast(`这 ${fail} 本都没截成：先确认文件接上了、图床能上传${tail}`, 'err');
}

/* 绑定独立入口（这些按钮是静态 DOM，脚本在 body 末尾加载，直接绑定即可） */
(function bindQuickShot() {
  const all = $('btnShotAll');
  if (all) all.addEventListener('click', () => shotAllPdfGroups());
  const d = $('btnShotIntro');
  if (d) d.addEventListener('click', () => { if (S.activeGid) shotPdfGroup(S.activeGid); });
})();

/* ---------------- 从一个文件里认出「分册」 ----------------
 *
 * 套装书（「…（套装16册）」）本身就是一个文件装了十几本，发种时要把各册书名写进标题。
 * 最可靠的线索是书自己的目录页：AZW3 开头通常有一页「目录 / Contents」，下面一行一本，
 * 然后是正文。这里就按这个形状捞：找到目录标记 → 往后收连续短行 → 遇到版权页/正文章节停。
 *
 * 认不出来很正常（有的书目录是图片、或者用 01/02 代替书名），这时返回空数组，
 * 让用户自己在抽屉里一行一行填。
 */
const RD_TOC_MARK = /(^|[\s　])(目\s*录|总\s*目\s*录|總\s*目\s*錄|contents|table of contents)$/i;
const RD_TOC_STOP = /^(cover|contents|目\s*录|总\s*目\s*录|總\s*目\s*錄|封面|封底|书脊|图书在版编目.*|版\s*权(信息|页)?|版权信息|版权页|copyright.*|title page|书名页|目录页|出版信息|内容简介|作者简介|译者简介)$/i;
/* 版权页那种「书名：xxx」「作者：xxx」「ISBN：xxx」的键值行不是目录项 */
const RD_TOC_KEYVAL = /^(书\s*名|作\s*者|译\s*者|出版社|出版日期|出版时间|出版年|isbn|定\s*价|字\s*数|开\s*本|印\s*张|装\s*帧|丛书名|丛\s*书|出品方|出品|原作名|页\s*数|版\s*次|印\s*次|上架建议|分类)\s*[:：]/i;
const RD_CHAPTER = /^第[〇零一二三四五六七八九十百千0-9]{1,5}[章节回卷篇部]/;
/* 没写章节名的页，Kindle 目录里就印成「无标题」，当分册名收进去纯属噪声 */
const RD_TOC_NO_NAME = /^(无标题|無標題|未命名|无名|无题|untitled|untitled document|document|正文|全文|text)$/i;

/* Kindle 的正文 HTML 拍平成「一行一段」，标签当分隔符，别把 <p>书名</p> 拼成一句 */
function rdHtmlToLines(text) {
  return text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|td|th|section|blockquote|figure)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .split(/[\r\n]+/)
    .map(s => s.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter(Boolean);
}

function rdGuessVolumes(text, opt) {
  const o = opt || {};
  const max = o.max || 64;
  const lines = rdHtmlToLines(text);
  let start = -1;
  for (let i = 0; i < Math.min(lines.length, 6000); i++) {
    if (RD_TOC_MARK.test(lines[i])) { start = i + 1; break; }
  }
  if (start < 0) return [];

  const out = [];
  for (let i = start; i < lines.length && out.length < max; i++) {
    const s = lines[i];
    if (RD_TOC_NO_NAME.test(s)) continue;                                // 「无标题」这类占位名直接跳过
    if (/^\d{1,4}$/.test(s)) { if (out.length) break; continue; }        // 页码 / 章节编号
    if (RD_TOC_STOP.test(s) || RD_TOC_KEYVAL.test(s)) { if (out.length) break; continue; }
    if (RD_CHAPTER.test(s)) { if (out.length) break; continue; }
    if (s.length > 34) { if (out.length) break; continue; }              // 长句＝正文了
    if (/^[\d\s.·、（）()]+$/.test(s)) { continue; }
    if (out[out.length - 1] === s) continue;                             // 相邻重复（目录+书眉）
    out.push(s);
  }
  /* 少于 2 条基本是误判（把正文里「目录」两个字当成了目录页） */
  return out.length >= 2 ? out : [];
}

/* 给 app.js 用：读一个文件，猜它里面装了几本书 */
async function rdDetectVolumes(file) {
  const name = String((file && file.name) || '');
  if (!/\.(azw3?|mobi|prc)$/i.test(name)) {
    throw new Error('只有 AZW3 / MOBI 能自动认分册，EPUB/PDF 请手动填');
  }
  const buf = await file.arrayBuffer();
  const P = rdMobiParse(buf);
  return rdGuessVolumes(P.text);
}

/* 供 app.js 调用的入口 */
window.openReader = openReader;
window.rdClose = rdClose;
window.shotPdfGroup = shotPdfGroup;
window.shotAllPdfGroups = shotAllPdfGroups;
window.rdDetectVolumes = rdDetectVolumes;
