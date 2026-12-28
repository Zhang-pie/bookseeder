'use strict';

/* ============================================================
 * 聆音club拆书籍大包工具
 * 纯本地运行：读取文件 → 按文件名解析归类 → 生成私有 .torrent
 * （不含 tracker，由站点上传时自动写入）
 * → 生成 BBCode 简介与 auto_feed 转载链接
 * ============================================================ */

/* ---------------- 常量 ---------------- */

const BOOK_EXTS = new Set([
  'epub', 'mobi', 'azw', 'azw3', 'pdf', 'djvu', 'djv', 'fb2', 'cbz', 'cbr', 'cbt',
  'txt', 'doc', 'docx', 'rtf', 'chm', 'lit', 'pdb', 'html', 'htm', 'md',
  'zip', 'rar', '7z', 'tar', 'gz'
]);

const FORMAT_LABEL = {
  epub: 'EPUB', mobi: 'MOBI', azw: 'AZW', azw3: 'AZW3', pdf: 'PDF', djvu: 'DJVU',
  djv: 'DJVU', fb2: 'FB2', cbz: 'CBZ', cbr: 'CBR', cbt: 'CBT', txt: 'TXT',
  doc: 'DOC', docx: 'DOCX', rtf: 'RTF', chm: 'CHM', lit: 'LIT', pdb: 'PDB',
  html: 'HTML', htm: 'HTML', md: 'MD', zip: 'ZIP', rar: 'RAR', '7z': '7Z',
  tar: 'TAR', gz: 'GZ'
};

/* info.txt 是书目录里附带的书籍简介 / 说明，不是正文。
   名字固定，所以任何时候都排除（不受「只保留电子书格式」那个勾选影响）。 */
const META_BASENAME_RE = /^info\.txt$/i;
function isMetaFile(name) {
  return META_BASENAME_RE.test(String(name || '').trim());
}

const DEFAULT_RULES = [
  '小说|文学|名著|fiction|novel => 小说文学',
  '科幻|奇幻|魔幻|sci-?fi|fantasy => 科幻奇幻',
  '武侠|仙侠|玄幻 => 武侠仙侠',
  '历史|史记|history => 历史',
  '哲学|思想|宗教|philosophy => 哲学宗教',
  '心理|psycholog => 心理',
  '经济|金融|投资|理财|管理|business|econom => 经管',
  '计算机|编程|程序|python|java|linux|算法|数据库|技术 => 计算机技术',
  '科学|数学|物理|化学|生物|科普|science => 科学科普',
  '教材|教程|考试|辅导|课本|textbook => 教材教辅',
  '漫画|comic|manga|绘本|画集 => 漫画绘本',
  '传记|回忆录|自传|biography|memoir => 传记',
  '社科|社会|政治|法律|军事|law => 社科法律',
  '语言|词典|字典|语法|dictionary => 语言工具',
  '童书|儿童|少儿|青少年|children => 童书',
  '艺术|设计|音乐|摄影|art|design => 艺术设计',
  '国学|古籍|经史子集 => 国学古籍'
].join('\n');

const DEFAULT_TEMPLATE = [
  '[img]{cover}[/img]',
  '[b]书名[/b]　{title}',
  '[b]作者[/b]　{author}',
  '[b]系列[/b]　{series}',
  '[b]格式[/b]　{formats}',
  '[b]大小[/b]　{size}',
  '[b]数量[/b]　{count} 个文件',
  '',
  '[b]简介[/b]',
  '{intro}',
  '',
  '[b]文件列表[/b]',
  '[code]{filelist}[/code]'
].join('\n');

const MAX_FILELIST = 300;
const TOKENS = ['{title}', '{author}', '{series}', '{formats}', '{size}', '{count}', '{filelist}', '{intro}', '{cover}', '{group}', '{year}', '{date}'];

const STEP_META = {
  1: ['导入电子书', '选择或拖入电子书文件夹，自动解析文件名并归类'],
  2: ['分类整理', '确认识别结果，按需调整分类与标题，可一键抓取豆瓣书籍信息'],
  3: ['生成种子', '设置分片大小与根目录，为每个分组生成私有种子（不含 tracker）'],
  4: ['简介与发布', '生成 BBCode 简介，一键打开上传页自动填充']
};

/* ---------------- 状态 ---------------- */

const S = {
  step: 1,
  files: [],
  groups: [],
  rootName: '电子书',
  activeGid: null,
  busy: false,
  search: '',
  publishSearch: '',
  hidePublished: false,  // 第 4 步「只看未发布」
  settings: null,
  seq: 1,
  bookProxy: false,
  pgMeta: null,
  pgList: [],
  selected: [],          // 第 2 步里勾选的分组 id（用于合并）
  drawerSel: null        // 抽屉里勾选的文件 id（用于拆出 / 移动）
};

/* ---------------- 工具 ---------------- */

const $ = (id) => document.getElementById(id);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function fmtSize(n) {
  if (!n || n < 0) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (i === 0 ? Math.round(v) : v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)) + ' ' + u[i];
}

function fmtInt(n) {
  return Number(n || 0).toLocaleString('zh-CN');
}

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function sanitizeName(s, fallback) {
  let out = String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim();
  out = out.replace(/^[.\s]+|[.\s]+$/g, '');
  if (out.length > 120) out = out.slice(0, 120).trim();
  return out || fallback || 'ebook';
}

function uniq(arr) { return Array.from(new Set(arr)); }

function toast(msg, type) {
  const wrap = $('toastWrap');
  const el = document.createElement('div');
  el.className = 'toast ' + (type || '');
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s ease, transform .25s ease';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 260);
  }, type === 'err' ? 5200 : 3000);
}

async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg || '已复制到剪贴板', 'ok');
    return true;
  } catch (e) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      toast(okMsg || '已复制到剪贴板', 'ok');
      return true;
    } catch (e2) {
      toast('复制失败，请手动选择文本复制', 'err');
      return false;
    }
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function debounce(fn, wait) {
  let t = 0;
  return function () {
    const args = arguments;
    clearTimeout(t);
    t = setTimeout(() => fn.apply(null, args), wait || 200);
  };
}

/* ---------------- 设置 ---------------- */

const SETTINGS_KEY = 'lyclub.settings.v1';
const THEME_KEY = 'lyclub.theme';

function defaultSettings() {
  return {
    siteBase: 'https://pt.soulvoice.club',
    uploadPath: '/upload.php',
    typeValue: '书籍',
    piece: 0,
    /* 种子根目录：留空＝自动用导入时的顶层文件夹名（数组里的每个种子都用它） */
    rootName: '',
    /* 目录结构版本：2 = 种子内完整保留原目录层级（不再压平） */
    layoutRev: 2,
    privateFlag: true,
    comment: 'https://pt.soulvoice.club',
    template: DEFAULT_TEMPLATE,
    rules: DEFAULT_RULES,
    skipNonBook: true,
    /* 分组方式：file=每个文件一组，name=按文件名（同名各格式合一），其余见 #groupMode */
    groupMode: 'file',
    minGroup: 1,
    corsProxy: '',
    lskyApi: '',
    lskyToken: ''
  };
}

function loadSettings() {
  const base = defaultSettings();
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return base;
    const saved = JSON.parse(raw);
    const merged = Object.assign(base, saved);
    /* 老版本存过 linkMode: 'raw'（明文链接），它在部分脚本版本里会触发 atob 报错，统一丢弃 */
    delete merged.linkMode;
    /* 老版本用 rootMode 在「共享/独立」之间切，独立模式下会把书名目录压平；
       现在种子内一律完整保留原目录，这两个旧字段直接丢掉 */
    delete merged.rootMode;
    if (!Array.isArray(merged.rules) && typeof merged.rules !== 'string') merged.rules = DEFAULT_RULES;
    return merged;
  } catch (e) {
    return base;
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(S.settings));
  } catch (e) { /* 隐私模式下忽略 */ }
}

function currentRulesText() {
  return typeof S.settings.rules === 'string' ? S.settings.rules : DEFAULT_RULES;
}

/* 分组方式记在设置里：下次打开还是上次选的那个（按文件名 / 按作者…） */
function rememberGroupMode() {
  S.settings.groupMode = $('groupMode').value || 'file';
  S.settings.minGroup = Number($('minGroup').value) || 1;
  saveSettings();
}

/* ---------------- 进度记忆（IndexedDB） ----------------
 *
 * 只存「状态」，不复制电子书文件本体。
 * 之前那版把整包字节灌进浏览器存储，结果就是：导入时硬盘一直转、占掉几 GB，
 * 而且大包在字节复制完之前根本来不及写状态 —— 一刷新还是空的。
 *
 * 现在存的是：文件清单（名字/大小/解析结果）、分组、标题简介、种子字节、
 * 查重与已发布标记、当前步骤 —— 全部加起来通常只有几百 KB，写一次几毫秒。
 * 文件本身靠两种方式接回来：
 *   ① 「选择文件夹」导入的，把目录句柄一起存下，刷新后按句柄重新遍历（不复制字节）；
 *   ② 拖放 / 多选文件的，让用户重选一次，按「相对路径 + 大小」把旧记录接回去。
 */

const P = {
  enabled: false,      // 本地存储可用
  booted: false,       // 首次恢复完成前不写
  saving: false,
  again: false,
  timer: 0,
  failCount: 0,
  state: 'idle',       // idle | ok | need-files | quota | err | off
  savedAt: 0,
  restored: null,      // 本次恢复了什么，用于提示
  savedSig: new Map(), // 文件记录签名，避免重复写
  hand: null,          // FileSystemDirectoryHandle
  srcKind: '',         // 'dir' | 'files'
  dirName: '',
  reconnecting: false,
  quotaWarned: false,
  handUnsupported: false,
  purgedMeta: 0,       // 本次恢复时清掉的 info.txt 数量
  importNotice: null,  // 刚导入进来的包（提示条上要换个说法）
  suppressRowClick: false   // 滑动框选后的那一次 click 不打开抽屉
};

function fileSig(f) {
  const p = f.parsed;
  return (f.relPath || '') + '\u0001' + (f.size || 0) + '\u0001' +
    (p ? [p.title || '', p.author || '', p.series || '', p.ext || ''].join('\u0002') : '');
}

function groupForSave(g) {
  const o = Object.assign({}, g);
  if (g.torrent) {
    o.torrent = {
      infoHash: g.torrent.infoHash,
      filename: g.torrent.filename,
      pieceLength: g.torrent.pieceLength,
      total: g.torrent.total,
      title: g.torrent.title,
      files: g.torrent.files,
      bytes: g.torrent.bytes
    };
  } else {
    o.torrent = null;
  }
  return o;
}

function sessionMeta() {
  return {
    step: S.step,
    rootName: S.rootName,
    seq: S.seq,
    activeGid: S.activeGid,
    selected: S.selected,
    publishSearch: S.publishSearch,
    hidePublished: S.hidePublished,
    groups: S.groups.map(groupForSave),
    /* 目录句柄可以直接存进 IndexedDB，刷新后重新遍历即可，不用复制文件 */
    source: {
      kind: P.srcKind || (P.hand ? 'dir' : ''),
      dirName: P.dirName || (P.hand ? P.hand.name : ''),
      hand: P.hand || null
    },
    savedAt: Date.now(),
    ver: 2
  };
}

/* 还缺文件本体的记录（刷新后、或换了台机器打开） */
function pendingFiles() {
  return S.files.filter(f => !f.file);
}

function hasPendingFiles() {
  return S.files.some(f => !f.file);
}

function fileKey(rel, size) { return rel + '\u0001' + size; }

/* 把刚选到的文件按「相对路径 + 大小」接到旧记录上，返回接上的个数 */
function reattachFiles(list) {
  const byKey = new Map();
  S.files.forEach(f => { if (!f.file) byKey.set(fileKey(f.rel, f.size), f); });
  if (!byKey.size) return 0;
  let hit = 0;
  (list || []).forEach(item => {
    const file = item && item.file;
    if (!file) return;
    const rel = String(item.rel || file.name).replace(/\\/g, '/');
    const size = file.size;
    let old = byKey.get(fileKey(rel, size));
    if (!old) {
      /* 拖放时 rel 可能少一层目录名，退一步只比文件名 + 大小 */
      const base = rel.split('/').pop();
      old = S.files.find(f => !f.file && f.name === base && f.size === size);
    }
    if (!old) return;
    old.file = file;
    old.mtime = file.lastModified || old.mtime;
    byKey.delete(fileKey(old.rel, old.size));
    hit++;
  });
  return hit;
}

function scheduleSave(delay) {
  if (!P.enabled || !P.booted) return;
  clearTimeout(P.timer);
  P.timer = setTimeout(() => { saveSession(); }, delay == null ? 700 : delay);
}

async function saveSession() {
  if (!P.enabled || !P.booted) return;
  if (P.saving) { P.again = true; return; }
  P.saving = true;
  try {
    /* 1. 已经不在列表里的文件：删掉那条小记录 */
    const live = new Set(S.files.map(f => f.id));
    const gone = Array.from(P.savedSig.keys()).filter(id => !live.has(id));
    if (gone.length) {
      await LYStore.dropFiles(gone);
      gone.forEach(id => P.savedSig.delete(id));
    }

    /* 2. 文件清单（名字 / 大小 / 解析结果，一条几百字节） */
    const changed = S.files.filter(f => P.savedSig.get(f.id) !== fileSig(f));
    if (changed.length) {
      await LYStore.putFiles(changed.map(f => ({
        id: f.id,
        name: f.name,
        rel: f.rel,
        relPath: f.relPath,
        size: f.size,
        mtime: f.mtime,
        ext: f.ext,
        parsed: f.parsed
      })));
      changed.forEach(f => P.savedSig.set(f.id, fileSig(f)));
    }

    /* 3. 分组与界面状态：这一条最要紧，刷新后靠它把界面还原回来 */
    const meta = sessionMeta();
    try {
      await LYStore.saveMeta(meta);
    } catch (e1) {
      /* 个别浏览器版本不允许把目录句柄存进 IndexedDB：退一步只存状态 */
      if (meta.source && meta.source.hand) {
        meta.source.hand = null;
        await LYStore.saveMeta(meta);
        P.handUnsupported = true;
        if (window.console) console.warn('[进度保存] 目录句柄存不了，已改为只存状态', e1 && e1.name);
      } else {
        throw e1;
      }
    }

    P.savedAt = Date.now();
    P.failCount = 0;
    P.state = hasPendingFiles() ? 'need-files' : 'ok';
    updatePersistNote();
  } catch (e) {
    P.failCount++;
    if (window.console) console.warn('[进度保存]', e && (e.name + ': ' + e.message));
    if (LYStore.isQuota(e)) {
      P.state = 'quota';
      updatePersistNote();
      if (!P.quotaWarned) {
        P.quotaWarned = true;
        toast('浏览器存储空间不够，进度没能存下来；先把种子生成完下载好再关页面', 'warn');
      }
    } else if (P.failCount >= 2) {
      P.state = 'err';
      updatePersistNote();
    }
  } finally {
    P.saving = false;
    if (P.again) { P.again = false; scheduleSave(300); }
  }
}

/* 关闭 / 切走页面时尽力补一次 */
function flushSave() {
  if (!P.enabled || !P.booted) return;
  clearTimeout(P.timer);
  saveSession();
}

function updatePersistNote() {
  const el = $('persistNote');
  if (!el) return;
  const pend = pendingFiles().length;
  const put = (cls, html) => {
    el.className = 'dz-note persist-note ' + cls;
    el.innerHTML = html;
    el.hidden = false;
  };

  if (!P.enabled) {
    put('warn', '这次没法记住进度（浏览器禁用了本地存储，或还有别的本工具标签页占着数据库）。'
      + '把其它标签页关掉再刷新一次；不关也能继续用，只是刷新会丢。');
    return;
  }
  if (P.state === 'quota') {
    put('warn', '浏览器存储空间不够，进度没能保存。页面先别刷新，把种子生成完下载下来。');
    return;
  }
  if (P.state === 'err') {
    put('warn', '进度保存失败，稍后会自动重试；刷新前请确认种子已经下载。');
    return;
  }
  const bar = $('needFilesBar');
  if (bar) {
    const show = pend > 0;
    bar.hidden = !show;
    if (show) {
      const t = $('needFilesText');
      const imp = P.importNotice;
      if (t && imp) {
        t.textContent = `已导入「${imp.pkg || '另一个包'}」的进度：${fmtInt(S.groups.length)} 个分组 · `
          + `${fmtInt(S.files.length)} 个文件的名字。重新指一下那个文件夹就能接着发，`
          + '书名、分组、种子和「已发布」标记全都接着用。';
      } else if (t) {
        t.textContent = `刷新后已接回进度：${fmtInt(S.groups.length)} 个分组 · `
          + `${fmtInt(S.files.length - pend)}/${fmtInt(S.files.length)} 个文件。`
          + '重新指一下那个文件夹就能接着生成种子、读正文（分组和已生成的种子都不会动）。';
      }
      const auto = $('btnReattachAutoBar');
      if (auto) auto.hidden = !P.hand || P.handUnsupported;
    }
  }

  if (!S.files.length) {
    put('', '进度会自动存在这台电脑的浏览器里（只存书名和分组，不复制文件）：刷新、误关页面都还在，点「清空重来」才会删。');
    return;
  }
  if (pend) {
    /* 缺文件的说明由页面上方的常驻提示条负责，这里不再重复一遍 */
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  const totalSize = S.files.reduce((a, f) => a + (f.size || 0), 0);
  const t = P.savedAt ? new Date(P.savedAt) : null;
  const hhmm = t ? ('0' + t.getHours()).slice(-2) + ':' + ('0' + t.getMinutes()).slice(-2) : '';
  put('ok', `进度已存在本机：${fmtInt(S.files.length)} 个文件 · ${fmtSize(totalSize)}`
    + (S.groups.length ? ` · ${fmtInt(S.groups.length)} 个分组` : '')
    + (hhmm ? ` · ${hhmm} 保存` : '')
    + '（不复制文件，只记书名与分组；换新包会覆盖）');
}

/* 重新连上上次的目录：不复制字节，只重新遍历拿 File */
async function reconnectDir(ask) {
  if (!P.hand) return 'none';
  if (P.reconnecting) return 'busy';
  P.reconnecting = true;
  try {
    let perm = 'granted';
    if (P.hand.queryPermission) perm = await P.hand.queryPermission({ mode: 'read' });
    if (perm !== 'granted' && ask && P.hand.requestPermission) {
      perm = await P.hand.requestPermission({ mode: 'read' });
    }
    if (perm !== 'granted') return 'need-gesture';
    const out = [];
    await walkDirectory(P.hand, P.dirName || P.hand.name, out);
    const hit = reattachFiles(out);
    if (hit) {
      renderImport();
      renderGroups();
      renderTorrents();
      renderPublish();
      updateNav();
      P.state = hasPendingFiles() ? 'need-files' : 'ok';
      scheduleSave(200);
      toast(`文件已接上：${fmtInt(hit)} 个，分组、标题、种子都没动`, 'ok');
      return 'ok';
    }
    return 'no-match';
  } catch (e) {
    return 'fail';
  } finally {
    P.reconnecting = false;
    updatePersistNote();
  }
}

/* 「清空重来」：内存和本地存储一起清 */
async function clearSaved() {
  P.savedSig.clear();
  P.savedAt = 0;
  P.hand = null;
  P.srcKind = '';
  P.dirName = '';
  clearTimeout(P.timer);
  try { await LYStore.clear(); } catch (e) { /* 忽略 */ }
  updatePersistNote();
}

/* ---------------- 发种进度存档（导出 / 导入） ----------------
 *
 * 浏览器里同一个账号只放得下一个包：新包一导入就把旧的进度覆盖掉。
 * 而实际用起来经常是「A 包发一半，先去做 B 包，回头再发 A」，
 * 所以这里把当前包的全部状态（文件名、分组、标题、简介、种子、已发布标记）
 * 序列化成一个 .json；换包前存一份，回来导入，重新指一下文件夹就能接着发。
 *
 * 不含电子书本体：文件靠「相对路径 + 大小」在重新选文件夹时接回（见 reattachFiles）。
 */

const PROJ_FILE_KIND = 'lyclub-project-progress';
const PROJ_FILE_VER = 1;
const PROJ_NOTICE_KEY = 'lyclub.importedNotice';

/* 分组里值得存档的字段（种子字节单独转 base64，blob 不存） */
const PROJ_GROUP_FIELDS = [
  'id', 'name', 'fileIds', 'author', 'series', 'title', 'subtitle',
  'cover', 'coverHosted', 'book', 'intro', 'typeValue', 'edited', 'manual',
  'publisher', 'deduped', 'pdfShot', 'published',
  'setOn', 'setList', 'setMerge',   // 合集（一个文件装多本）的清单
  'setBooks', 'setOpts', 'setIntroIn', 'setIntroAuto'   // 合集：各册简介正文与排版结果
];

function bytesToBase64(u8) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) {
    s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  }
  return btoa(s);
}

function base64ToBytes(b64) {
  const bin = atob(String(b64 || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function projPkgName() {
  const dir = String(P.dirName || '').trim();
  if (dir) return dir;
  const rn = String(S.rootName || '').trim();
  return rn || '电子书';
}

function projSafeName(s) {
  return String(s || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40) || '未命名';
}

function projTimeText(ts) {
  const d = new Date(Number(ts) || Date.now());
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function projFileStamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function projStats() {
  const size = S.files.reduce((a, f) => a + (f.size || 0), 0);
  return {
    files: S.files.length,
    size,
    groups: S.groups.length,
    torrents: S.groups.filter(g => g.torrent).length,
    published: S.groups.filter(g => isPublished(g)).length
  };
}

function groupForExport(g) {
  const o = {};
  PROJ_GROUP_FIELDS.forEach(k => { if (g[k] !== undefined) o[k] = g[k]; });
  o.fileIds = (g.fileIds || []).slice();
  if (g.torrent && g.torrent.bytes) {
    o.torrent = {
      infoHash: g.torrent.infoHash || '',
      filename: g.torrent.filename || '',
      pieceLength: Number(g.torrent.pieceLength) || 0,
      total: Number(g.torrent.total) || 0,
      title: g.torrent.title || '',
      files: g.torrent.files || [],
      bytesB64: bytesToBase64(g.torrent.bytes)
    };
  } else {
    o.torrent = null;
  }
  return o;
}

function buildProjectFile() {
  const st = S.settings || {};
  const now = Date.now();
  return {
    app: 'lyclub-bookpack',
    kind: PROJ_FILE_KIND,
    ver: PROJ_FILE_VER,
    exportedAt: now,
    exportedText: projTimeText(now),
    package: projPkgName(),
    rootName: S.rootName || '',
    step: S.step,
    seq: S.seq,
    source: {
      kind: P.srcKind || 'dir',
      dirName: P.dirName || ''
    },
    stats: projStats(),
    settings: {
      rootName: st.rootName || '',
      groupMode: st.groupMode || 'file',
      minGroup: Number(st.minGroup) || 1,
      piece: Number(st.piece) || 0,
      privateFlag: !!st.privateFlag,
      comment: st.comment || '',
      typeValue: st.typeValue || ''
    },
    files: S.files.map(f => ({
      id: f.id,
      name: f.name,
      rel: f.rel,
      relPath: f.relPath || f.rel,
      size: f.size || 0,
      mtime: f.mtime || 0,
      ext: f.ext || extOf(f.name),
      parsed: f.parsed || null
    })),
    groups: S.groups.map(groupForExport)
  };
}

function updateProjModal() {
  const now = $('projNow');
  if (!now) return;
  const btnExp = $('btnProjExport');
  const sizeEl = $('projSize');
  const n = S.files.length;
  if (!n) {
    now.className = 'proj-now is-empty';
    now.innerHTML = '现在还没有导入任何包，没有可导出的进度。';
    if (btnExp) btnExp.disabled = true;
    if (sizeEl) sizeEl.textContent = '';
    return;
  }
  const st = projStats();
  const parts = [
    `<span class="pn-name">${esc(projPkgName())}</span>`,
    `<span class="pn-num">${fmtInt(st.files)}</span> 个文件`,
    esc(fmtSize(st.size)),
    `<span class="pn-num">${fmtInt(st.groups)}</span> 个分组`,
    `<span class="pn-num">${fmtInt(st.torrents)}</span> 个已生成种子`,
    `<span class="pn-num">${fmtInt(st.published)}</span> 个已发布`
  ];
  if (P.savedAt) parts.push(`${projTimeText(P.savedAt).slice(11)} 保存`);
  now.className = 'proj-now';
  now.innerHTML = parts.join('<span class="pn-sep">·</span>');
  if (btnExp) btnExp.disabled = false;

  if (sizeEl) {
    sizeEl.textContent = '';
    try {
      const len = JSON.stringify(buildProjectFile()).length;
      sizeEl.textContent = `约 ${fmtSize(len)}`;
    } catch (e) { /* 估不出来就不显示 */ }
  }
}

function openProj() {
  updateProjModal();
  $('projMask').hidden = false;
}

function closeProj() {
  $('projMask').hidden = true;
}

function exportProjectProgress() {
  if (!S.files.length) {
    toast('现在还没有导入任何包，没有可导出的进度', 'warn');
    return;
  }
  let data;
  let json;
  try {
    data = buildProjectFile();
    json = JSON.stringify(data);
  } catch (e) {
    toast('导出失败：' + ((e && e.message) || e), 'err');
    return;
  }
  const name = `聆音发种进度-${projSafeName(data.package)}-${projFileStamp()}.json`;
  downloadBlob(new Blob([json], { type: 'application/json;charset=utf-8' }), name);
  const st = data.stats;
  toast(`已导出「${data.package}」：${fmtInt(st.files)} 个文件 · ${fmtInt(st.groups)} 个分组`
    + `（${fmtSize(json.length)}）${st.torrents ? `，含 ${fmtInt(st.torrents)} 个种子` : ''}`, 'ok');
  if ($('projSize')) $('projSize').textContent = `${fmtSize(json.length)} · 刚导出`;
}

/* 校验 + 归一化：老版本文件、字段缺失都尽量兜住 */
function checkProjectFile(data) {
  if (!data || typeof data !== 'object') return { ok: false, msg: '进度文件内容为空' };
  if (Number(data.ver) > PROJ_FILE_VER) {
    return { ok: false, msg: '这个进度文件来自更新版本的工具，先更新工具再导入' };
  }
  if (!Array.isArray(data.files) || !data.files.length) {
    return { ok: false, msg: '这不是有效的进度文件（没有文件清单）' };
  }
  if (!Array.isArray(data.groups) || !data.groups.length) {
    return { ok: false, msg: '这不是有效的进度文件（没有分组记录）' };
  }
  const ids = new Set(data.files.map(f => f && f.id).filter(Boolean));
  const groups = data.groups.filter(g => g && Array.isArray(g.fileIds) && g.fileIds.some(id => ids.has(id)));
  if (!groups.length) {
    return { ok: false, msg: '进度文件里的分组和文件对不上，可能文件记录不完整' };
  }
  return {
    ok: true,
    files: data.files.length,
    groups: groups.length,
    published: groups.filter(g => g.published && g.published.at).length,
    pkg: String(data.package || (data.source && data.source.dirName) || '未命名包'),
    exportedText: String(data.exportedText || (data.exportedAt ? projTimeText(data.exportedAt) : ''))
  };
}

/* 写进内存 + 本地存储，之后调用方会刷新页面，让「接回文件」流程从头走一遍 */
async function applyProjectFile(data) {
  /* 先停掉自动保存：否则写完之后、reload 之前，旧会话可能又被写回去 */
  P.enabled = false;
  P.booted = false;
  clearTimeout(P.timer);
  P.savedSig.clear();
  P.hand = null;
  P.handUnsupported = false;

  const files = (data.files || []).filter(f => f && f.name).map((r, i) => ({
    id: r.id || ('f' + (i + 1)),
    name: String(r.name),
    rel: String(r.rel || r.name).replace(/\\/g, '/'),
    relPath: String(r.relPath || r.rel || r.name).replace(/\\/g, '/'),
    size: Number(r.size) || 0,
    mtime: Number(r.mtime) || 0,
    ext: r.ext || extOf(String(r.name)),
    parsed: r.parsed || null
  }));
  const ids = new Set(files.map(f => f.id));

  const groups = [];
  (data.groups || []).forEach((raw, i) => {
    if (!raw) return;
    const fileIds = (raw.fileIds || []).filter(id => ids.has(id));
    if (!fileIds.length) return;
    const g = Object.assign({}, raw);
    g.id = raw.id || ('g' + (i + 1));
    g.fileIds = fileIds;
    g.progress = 0;
    g.error = '';
    g.status = 'idle';
    if (raw.torrent && raw.torrent.bytesB64) {
      try {
        const bytes = base64ToBytes(raw.torrent.bytesB64);
        g.torrent = {
          infoHash: raw.torrent.infoHash || '',
          filename: raw.torrent.filename || '',
          pieceLength: Number(raw.torrent.pieceLength) || 0,
          total: Number(raw.torrent.total) || 0,
          title: raw.torrent.title || '',
          files: raw.torrent.files || [],
          bytes,
          blob: new Blob([bytes], { type: 'application/x-bittorrent' })
        };
        g.status = 'ok';
      } catch (e) {
        g.torrent = null;
      }
    } else {
      g.torrent = null;
    }
    groups.push(g);
  });

  let seq = Math.max(1, Number(data.seq) || 1);
  files.forEach(f => { seq = Math.max(seq, countSeq(f.id) + 1); });
  groups.forEach(g => { seq = Math.max(seq, countSeq(g.id) + 1); });

  const src = data.source || {};
  const meta = {
    step: Math.min(4, Math.max(1, Number(data.step) || (groups.length ? 2 : 1))),
    rootName: data.rootName || (files[0] && files[0].rel.includes('/') ? files[0].rel.split('/')[0] : ''),
    seq,
    activeGid: null,
    selected: [],
    publishSearch: '',
    hidePublished: false,
    groups: groups.map(groupForSave),
    source: {
      kind: src.kind === 'files' ? 'files' : 'dir',
      dirName: String(src.dirName || data.package || ''),
      hand: null
    },
    savedAt: Date.now(),
    ver: 2
  };

  /* 项目相关的设置一起带过来；站点/图床那些全局配置不动 */
  const st = S.settings || loadSettings();
  const s2 = data.settings || {};
  if (typeof s2.rootName === 'string') st.rootName = s2.rootName;
  if (s2.groupMode) st.groupMode = s2.groupMode;
  if (s2.minGroup) st.minGroup = Number(s2.minGroup) || 1;
  S.settings = st;
  saveSettings();

  await LYStore.clear();
  await LYStore.putFiles(files);
  await LYStore.saveMeta(meta);
  return { files: files.length, groups: groups.length };
}

function pickProjectFile() {
  const inp = $('projInput');
  if (!inp) return;
  inp.value = '';
  inp.click();
}

async function importProjectProgress(file) {
  if (!file) return;
  let data;
  try {
    const text = await file.text();
    data = JSON.parse(text);
  } catch (e) {
    toast('这个文件读不出来（不是 .json 进度文件？）', 'err');
    return;
  }
  const chk = checkProjectFile(data);
  if (!chk.ok) {
    toast(chk.msg, 'err');
    return;
  }
  if (S.files.length) {
    const cur = `当前进度「${projPkgName()}」：${fmtInt(S.files.length)} 个文件 · ${fmtInt(S.groups.length)} 个分组`;
    const ok = confirm(`导入「${chk.pkg}」（${fmtInt(chk.files)} 个文件 · ${fmtInt(chk.groups)} 个分组`
      + `${chk.exportedText ? '，导出于 ' + chk.exportedText : ''}）\n\n`
      + `${cur}会被替换掉。\n\n`
      + '当前进度要是还没导出，先取消，点「导出进度文件」存一份再回来。继续导入吗？');
    if (!ok) return;
  }
  let done;
  try {
    done = await applyProjectFile(data);
  } catch (e) {
    toast('导入失败：' + ((e && e.message) || e), 'err');
    return;
  }
  try {
    sessionStorage.setItem(PROJ_NOTICE_KEY, JSON.stringify({
      pkg: chk.pkg,
      files: done.files,
      groups: done.groups,
      published: chk.published
    }));
  } catch (e) { /* 隐私模式下忽略，只是少一句提示 */ }
  closeProj();
  location.reload();
}

function countSeq(id) {
  const n = parseInt(String(id || '').slice(1), 10);
  return isNaN(n) ? 0 : n;
}

async function restoreSession() {
  const ok = await LYStore.ready();
  if (!ok) {
    P.enabled = false;
    P.booted = true;
    P.state = 'off';
    updatePersistNote();
    return false;
  }
  P.enabled = true;

  let data = null;
  try { data = await LYStore.load(); } catch (e) { data = null; }

  if (!data || (!data.files.length && !(data.meta && (data.meta.groups || []).length))) {
    P.booted = true;
    updatePersistNote();
    LYStore.persist();
    return false;
  }

  /* 文件清单：这里只有元信息，File 要等重新连接目录 / 重选文件夹才拿到 */
  S.files = (data.files || []).map(r => ({
    id: r.id,
    file: null,
    name: r.name,
    rel: r.rel,
    relPath: r.relPath || r.rel,
    size: r.size || 0,
    mtime: r.mtime || 0,
    ext: r.ext || extOf(r.name),
    parsed: r.parsed || null
  }));

  /* 老记录里可能还带着 info.txt（书籍简介）：清掉；受影响分组的旧种子也一并作废 */
  const metaIds = new Set(S.files.filter(f => isMetaFile(f.name)).map(f => f.id));
  if (metaIds.size) {
    S.files = S.files.filter(f => !metaIds.has(f.id));
    P.purgedMeta = metaIds.size;
  }

  const meta = data.meta || {};
  const alive = new Set(S.files.map(f => f.id));
  S.groups = (meta.groups || []).map(g => {
    const o = Object.assign({}, g);
    o.progress = 0;
    o.error = '';
    if (g.torrent && g.torrent.bytes) {
      const bytes = g.torrent.bytes instanceof Uint8Array ? g.torrent.bytes : new Uint8Array(g.torrent.bytes);
      o.torrent = Object.assign({}, g.torrent, {
        bytes,
        blob: new Blob([bytes], { type: 'application/x-bittorrent' })
      });
    } else if (g.torrent) {
      o.torrent = null;
      o.status = 'idle';
    }
    return o;
  }).map(g => {
    /* 记录还在就保留分组（哪怕文件内容暂时没接上） */
    const hadMeta = (g.fileIds || []).some(id => metaIds.has(id));
    g.fileIds = (g.fileIds || []).filter(id => alive.has(id));
    if (hadMeta) {          // 文件集合变了，旧种子的分片哈希已经不成立
      g.torrent = null;
      g.status = 'idle';
      g.progress = 0;
      g.error = '';
    }
    return g;
  }).filter(g => g.fileIds.length);

  S.rootName = meta.rootName || S.rootName;
  S.selected = Array.isArray(meta.selected) ? meta.selected.filter(id => S.groups.some(g => g.id === id)) : [];
  S.publishSearch = meta.publishSearch || '';
  S.hidePublished = !!meta.hidePublished;
  S.activeGid = S.groups.some(g => g.id === meta.activeGid) ? meta.activeGid : null;

  let maxSeq = 0;
  S.files.forEach(f => { maxSeq = Math.max(maxSeq, countSeq(f.id)); });
  S.groups.forEach(g => { maxSeq = Math.max(maxSeq, countSeq(g.id)); });
  S.seq = Math.max(Number(meta.seq) || 1, maxSeq + 1);

  S.files.forEach(f => P.savedSig.set(f.id, fileSig(f)));

  const src = meta.source || {};
  P.srcKind = src.kind || '';
  P.dirName = src.dirName || '';
  P.hand = src.hand || null;

  P.restored = {
    files: S.files.length,
    groups: S.groups.length,
    step: Number(meta.step) || 1,
    pending: hasPendingFiles()
  };
  P.savedAt = Number(meta.savedAt) || 0;
  P.booted = true;
  P.state = hasPendingFiles() ? 'need-files' : 'ok';
  updatePersistNote();
  LYStore.persist();

  /* 有目录句柄、且浏览器已经给过权限 → 直接静默接上，用户完全无感 */
  if (P.hand && hasPendingFiles()) {
    await reconnectDir(false);
  }
  return true;
}

/* ---------------- 文件名解析 ---------------- */

const SURNAMES = new Set('赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦昌马苗凤花方俞任袁柳鲍史唐费廉岑薛雷贺倪汤滕殷罗毕郝邬安常乐于时傅皮卞齐康伍余元卜顾孟平黄和穆萧尹姚邵湛汪祁毛禹狄米贝明臧计伏成戴谈宋茅庞熊纪舒屈项祝董梁杜阮蓝闵席季麻强贾路娄危江童颜郭梅盛林刁钟徐邱骆高夏蔡田樊胡凌霍虞万支柯昝管卢莫经房裘缪干解应宗丁宣贲邓郁单杭洪包诸左石崔吉钮龚程嵇邢滑裴陆荣翁荀羊於惠甄曲家封芮羿储靳汲邴糜松井段富巫乌焦巴弓牧隗山谷车侯宓蓬全郗班仰秋仲伊宫宁仇栾暴甘钭厉戎祖武符刘景詹束龙叶幸司韶郜黎蓟薄印宿白怀蒲邰从鄂索咸籍赖卓蔺屠蒙池乔阴郁胥能苍双闻莘党翟谭贡劳逄姬申扶堵冉宰郦雍却璩桑桂濮牛寿通边扈燕冀郏浦尚农温别庄晏柴瞿阎充慕连茹习宦艾鱼容向古易慎戈廖庾终暨居衡步都耿满弘匡国文寇广禄阙东欧殳沃利蔚越夔隆师巩厍聂晁勾敖融冷訾辛阚那简饶空曾毋沙乜养鞠须丰巢关蒯相查后荆红游竺权逯盖益桓公');

const NOISE_TAG = /[\[【(（]\s*(ocr|扫描版?|影印版?|精校|校对|全本|完结|全集|合集|下载|电子书|高清|彩图|插图|文字版|简体|繁体|中文|英文|中英|双语|epub|mobi|azw3?|pdf|txt|珍藏版?|修订版?|第[一二三四五六七八九十\d]+版)\s*[\]】)）]/gi;

function stripExt(name) {
  const m = name.match(/\.([A-Za-z0-9]{1,5})$/);
  return m ? name.slice(0, name.length - m[0].length) : name;
}

function extOf(name) {
  const m = name.match(/\.([A-Za-z0-9]{1,5})$/);
  return m ? m[1].toLowerCase() : '';
}

function authorScore(s) {
  let t = String(s || '').trim().replace(/^[\s\-—–:：·,，.。]+|[\s\-—–:：·,，.。]+$/g, '');
  if (!t || t.length > 30) return -99;
  /* 「全六册」「套装共12册」是套装的册数，不是作者 */
  if (/^(?:套装|全套|共|全|计|总)?\s*[0-9〇零一二三四五六七八九十百千万两]+\s*[册卷部集本]\s*$/.test(t)) return -99;
  let score = 0;
  if (/[著编编译绘]$/.test(t)) score += 4;
  if (/^[\u4e00-\u9fa5]{1,3}\s*[著编编译]$/.test(t)) score += 2;
  if (/[·•]/.test(t)) score += 3;
  if (/^[A-Z][a-zA-Z.'\-]+,\s*[A-Z]/.test(t)) score += 4;
  if (/^[A-Z][a-zA-Z.'\-]+(\s+[A-Z][a-zA-Z.'\-]+)+$/.test(t)) score += 3;
  if (/^[A-Z][a-z]{3,}$/.test(t)) score += 2;
  if (/^[\u4e00-\u9fa5]{2,4}$/.test(t)) score += 1;
  if (/^[\u4e00-\u9fa5]{1,3}[·•][\u4e00-\u9fa5]{1,6}$/.test(t)) score += 3;
  if (SURNAMES.has(t[0]) && t.length <= 4) score += 2;
  if (/^(作者|佚名|未知|不详|anonymous|unknown)$/i.test(t)) score += 2;
  if (/[《》（）()\[\]【】]/.test(t)) score -= 3;
  if (/\d{3,}/.test(t)) score -= 2;
  return score;
}

function cleanTitle(s) {
  let t = String(s || '');
  t = t.replace(NOISE_TAG, ' ');
  t = t.replace(/[\[【(（]\s*(z-?lib(\.org)?|www\.[^\]】)）]+|[\w.-]+\.(com|net|org|cn|me))\s*[\]】)）]/gi, ' ');
  t = t.replace(/\s*[-—–]{2,}\s*/g, ' ');
  t = t.replace(/^[\s\-—–:：·,，.。、]+|[\s\-—–:：·,，.。、]+$/g, '');
  t = t.replace(/\s{2,}/g, ' ').trim();
  return t;
}

function splitDash(base) {
  const parts = base.split(/\s+[-–—－]\s+/).map(s => s.trim()).filter(Boolean);
  if (parts.length > 1) {
    // 「1 - 6 册」这种册数区间不是「书名 - 作者」，拆了会把书名截断
    const isRange = parts.every(p => /^[0-9〇零一二三四五六七八九十百]*\s*[册卷部集本]?$/.test(p));
    return isRange ? [base] : parts;
  }
  // 没有空格的「书名-作者」：仅在两侧都含中文时尝试拆分
  // 但「1-6册」「第1-3卷」这种册数区间不能拆，否则书名会被截成「某书（1」
  const m = base.match(/^([^-–—－]{1,80})[-–—－]([^-–—－]{1,40})$/);
  if (m && /[\u4e00-\u9fa5]/.test(m[1]) && /[\u4e00-\u9fa5]/.test(m[2])
      && !/\d\s*$/.test(m[1]) && !/^\s*\d/.test(m[2])) {
    return [m[1].trim(), m[2].trim()];
  }
  // 下划线分隔：鬼吹灯全集_天下霸唱
  const u = base.match(/^([^_]{1,80})_([^_]{1,40})$/);
  if (u && /[\u4e00-\u9fa5]/.test(u[1]) && /[\u4e00-\u9fa5]/.test(u[2])) {
    return [u[1].trim(), u[2].trim()];
  }
  return parts;
}

/**
 * 解析单个文件名
 * @param {string} rawName 文件名（含扩展名）
 * @param {string} rel 相对路径
 * @param {function} freq 作者候选词频（第二次解析时传入）
 */
function parseName(rawName, rel, freq) {
  const ext = extOf(rawName);
  let base = cleanTitle(stripExt(rawName));
  const tags = [];
  let year = '', volume = '', series = '', author = '', title = '';
  const cands = [];
  const f = freq || (() => 0);

  // 版本、版次等噪声
  base = base.replace(/[\(（\[【][^()（）\[\]【】]{0,14}(第\s*\d+\s*版|修订版|增订版|原书第\s*\d+\s*版|典藏版)[^()（）\[\]【】]{0,6}[\)）\]】]/g, ' ');
  base = base.replace(/\b\d{1,2}(st|nd|rd|th)\s+edition\b/ig, ' ').trim();

  // 年份
  const ym = base.match(/[\(\[【（]\s*((?:19|20)\d{2})\s*[\)\]】）]/) || base.match(/\s((?:19|20)\d{2})\s*年?$/);
  if (ym) { year = ym[1]; base = base.replace(ym[0], ' ').trim(); }

  /* 卷册：只认「第 3 册 / 第 3 卷 / Vol.3 / #3」这种明确的卷号。
     「套装共 6 册」「全 12 卷」「1-6 册」是整个套装的册数，不是第几卷：
     以前把它们当卷号删掉，书名会变成「（套装共 ）」，数字连同后面的字一起消失 */
  const vm = base.match(/第\s*(\d{1,3})\s*[册卷部集本]/)
    || base.match(/\b(?:vol\.?|book|part)\s*(\d{1,3})\b/i)
    || base.match(/[#＃]\s*(\d{1,3})(?!\d)/);
  if (vm) {
    volume = vm[1];
    /* 卷号不从书名里删：几卷本的书删掉「第 3 册」后标题会一模一样，发布时根本分不清 */
  } else {
    const cn = base.match(/[\(\[【（]\s*([上中下续])\s*[\)\]】）]\s*$/);
    if (cn) { volume = cn[1]; base = base.replace(cn[0], ' ').trim(); }
  }

  // 开头的方括号：可能是作者、系列或版本标签
  let lead = null;
  const lm = base.match(/^\s*[\[【]([^\]】]{1,40})[\]】]\s*/);
  if (lm) {
    const inner = lm[1].trim();
    base = base.slice(lm[0].length).trim();
    if (/^[美英法德日俄意西加澳韩]/.test(inner) && inner.length <= 3) {
      tags.push(inner);
    } else if (/系列|丛书|文集|全集|合集|vol|book|第.{1,3}卷/i.test(inner)) {
      series = inner;
    } else if (authorScore(inner) >= 3) {
      author = inner;
      cands.push(inner);
    } else {
      lead = inner;
    }
  }

  /* 编号前缀：「0001. 」「0095．」是批量整理时加的序号，不是书名的一部分，先摘掉再解析。
     只认带前导 0 的编号，像《1984》《2001》这种用数字开头的书名原样保留。 */
  base = base.replace(/^\s*0\d{1,4}\s*[.、．:：]\s*/, '');

  /* 书名号：《》既可能是「这是书名」，也可能是正文里顺嘴提到的别的书名——
     「11 年来销量首超《海贼王》」「韩少功称之为“中国的《百年孤独》”」。
     老逻辑见《》就抽出来当标题，再把它从原句里删掉，于是
       「0167. 无愁河的浪荡汉子…（…称之为“中国的《百年孤独》”…）」
     变成了「百年孤独 0167. 无愁河…（…称之为“中国的 ”…）」—— 抽走的书名在原句里留下一个洞。
     现在只有《》就在开头（前面只剩序号或作者）、并且后面只剩作者 / 册数时，才把里面的字当书名；
     其它情况整串原样当书名，《》留在原地。 */
  const bm = base.match(/《([^》]{1,90})》/);
  let tookBm = false;
  if (bm) {
    const before0 = base.slice(0, bm.index).trim().replace(/[\s\-—–:：·,，.。]+$/, '');
    const tail = base.slice(bm.index + bm[0].length).trim()
      .replace(/^[\s\-—–:：·,，.。、]+|[\s\-—–:：·,，.。、]+$/g, '');
    const beforeIsAuthor = !!before0 && /^[\u4e00-\u9fa5]{2,6}$/.test(before0) && authorScore(before0) >= 1;
    const tailIsAuthor = !!tail && tail.length <= 24 && !/[（）()【】\[\]《》]/.test(tail) && authorScore(tail) >= 3;
    /* 书名号后面紧跟的「（全三册）」「(套装共6册)」是册数，算书名的一部分 */
    const tailIsVol = !!tail && /^[（(][^（）()]{0,24}[）)]$/.test(tail)
      && /册|卷|部|集|本|套装|全套|全集|版|辑/.test(tail);
    if ((!before0 || beforeIsAuthor) && !author && (!tail || tailIsAuthor || tailIsVol)) {
      title = cleanTitle(bm[1] + (tailIsVol ? tail : ''));
      if (beforeIsAuthor) {
        author = before0;
        cands.push(before0);
      } else if (tailIsAuthor) {
        author = tail.replace(/[著编编译]$/, '').trim();
        cands.push(tail);
      }
      tookBm = true;
    }
  }
  if (!tookBm) {
    // 结尾括号：作者或译者
    const tail = base.match(/[\(（]\s*([^()（）]{1,24})\s*[\)）]\s*$/);
    if (tail && authorScore(tail[1]) >= 3) {
      author = tail[1].replace(/[著编编译]$/, '').trim();
      cands.push(tail[1]);
      base = base.slice(0, tail.index).trim();
    }

    const parts = splitDash(base);
    if (parts.length >= 2) {
      const scores = parts.map(p => authorScore(p) + f(p) * 1.6);
      let bestIdx = 0;
      for (let i = 1; i < scores.length; i++) if (scores[i] > scores[bestIdx]) bestIdx = i;
      const best = parts[bestIdx];
      const secondBest = scores.slice().sort((a, b) => b - a)[1] || -99;

      if (scores[bestIdx] >= 2 && scores[bestIdx] >= secondBest + 0.3) {
        if (!author) { author = best.replace(/[著编编译]$/, '').trim(); cands.push(best); }
        const rest = parts.filter((p, i) => i !== bestIdx && !/出版社|出版|press|publishing/i.test(p));
        title = rest.join(' - ');
      } else {
        // 无法确定作者，默认「书名 - 作者」顺序，并记下候选
        title = parts[0];
        author = parts.slice(1).join(' - ');
        cands.push(parts[0], parts[1]);
      }
    } else {
      title = base;
    }

    // 下划线分隔
    if (!title && base.includes('_')) {
      const ps = base.split('_').map(s => s.trim()).filter(Boolean);
      if (ps.length === 2) {
        const a = authorScore(ps[0]) + f(ps[0]) * 1.6;
        const b = authorScore(ps[1]) + f(ps[1]) * 1.6;
        if (a > b) { author = ps[0]; title = ps[1]; }
        else { title = ps[0]; author = ps[1]; }
        cands.push(ps[0], ps[1]);
      }
    }
  }

  title = cleanTitle(title);
  if (!title) title = cleanTitle(base) || cleanTitle(stripExt(rawName));

  author = cleanTitle(author).replace(/[著编编译]$/, '').trim();

  // 系列：开头标签、或书名中「XXX 系列」
  if (!series && lead) {
    if (lead.length <= 16 && !/^\d+$/.test(lead)) series = lead;
  }
  if (!series) {
    const sm = title.match(/^(.{2,20}?)(?:系列|丛书|文集|全集)$/);
    if (sm) series = sm[1];
  }

  title = cleanTitle(title);

  const lang = /繁体|繁體|正体/.test(rawName) ? '繁体' : (/英文|English/i.test(rawName) ? '英文' : '');
  const searchText = [rel, rawName, title, author, series].join(' ');

  return {
    title: title || cleanTitle(stripExt(rawName)),
    author: author || '',
    series: series || '',
    volume: volume || '',
    year: year || '',
    tags,
    ext,
    lang,
    searchText,
    cands
  };
}

function parseAll(rawFiles) {
  // 第一遍：收集候选，统计词频
  const first = rawFiles.map(r => parseName(r.name, r.rel, null));
  const freqMap = new Map();
  first.forEach(p => {
    p.cands.forEach(c => {
      const k = String(c).trim();
      if (!k) return;
      freqMap.set(k, (freqMap.get(k) || 0) + 1);
    });
  });
  const freq = (s) => freqMap.get(String(s).trim()) || 0;
  // 第二遍：带词频重新解析
  return rawFiles.map(r => Object.assign({}, r, { parsed: parseName(r.name, r.rel, freq) }));
}

/* 标题被「挖空」的样子：
   「（套装共6册）」被删掉数字后成了「（套装共 ）」——括号里只剩数量词 + 一个空格；
   老数据里还可能留下「（套装共）」「（全 ）」这种。 */
const HOLE_RE = /[（(][^（）()]{0,12}[\s\u3000][）)]|[（(]\s*(?:套装共|套装全|全套共|全套全|套装|全套|共|计|总|全)\s*[）)]/;
function looksSwallowed(t) {
  return HOLE_RE.test(String(t || ''));
}

/* 组里最常见（同票数取更长的）的文件标题，用来兜底 */
function majorityTitle(g) {
  const cnt = new Map();
  groupFiles(g).forEach(f => {
    const t = (f.parsed && f.parsed.title) || '';
    if (!t || looksSwallowed(t)) return;
    cnt.set(t, (cnt.get(t) || 0) + 1);
  });
  if (!cnt.size) return '';
  return Array.from(cnt.entries())
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0][0];
}

/* 老版本把「套装共6册」「全12卷」当成第 6 卷，把「6册」从书名里删掉了，
   存下来的进度里书名就是「“失落的经典”系列（套装共 ）」。
   这里按原始文件名重解析一遍，把被挖空的标题补回来（作者/简介/封面等字段一律不动）。
     · 默认只补「标题还是当初自动生成的那个」，手动改过的不动；
     · force=true（标题里明明有被挖空的括号）时，连 manual / edited 的组也补，
       并且不依赖旧标题比对——因为旧标题可能已经被上一次「重新分组」写成了挖空版。 */
function repairParsedTitles(opts) {
  const force = !!(opts && opts.force);
  if (!S.files.length) return 0;
  const oldAuto = new Map(S.groups.map(g => [g.id, autoTitle(g)]));
  S.files = parseAll(S.files.map(f => ({ file: f.file, name: f.name, rel: f.rel })))
    .map((r, i) => Object.assign(S.files[i], { parsed: r.parsed }));

  let fixed = 0;
  S.groups.forEach(g => {
    const was = oldAuto.get(g.id) || '';
    const cur = String(g.title || '') || String(g.name || '');
    const hole = looksSwallowed(cur);
    if (!hole && (!was || cur !== was)) return;
    let now = autoTitle(g);
    /* autoTitle 对「多本书合并的组」会退回到 g.name，那样补不回来：改用组内最常见的书名 */
    if (!now || now === cur || looksSwallowed(now)) now = majorityTitle(g) || now;
    if (!now || now === cur || looksSwallowed(now)) return;
    g.title = now;
    if (String(g.name || '') === cur || !g.name) g.name = now;
    if (!g.edited) g.subtitle = autoSubtitle(g);
    fixed++;
  });
  return fixed;
}

/* ---------------- 分组 ---------------- */

function parseRules(text) {
  const out = [];
  String(text || '').split(/\r?\n/).forEach(line => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const idx = t.indexOf('=>');
    if (idx < 0) return;
    const pattern = t.slice(0, idx).trim();
    const name = t.slice(idx + 2).trim();
    if (!pattern || !name) return;
    try {
      out.push({ re: new RegExp(pattern, 'i'), name });
    } catch (e) {
      out.push({ bad: true, pattern, name });
    }
  });
  return out;
}

function letterBucket(s) {
  const ch = String(s || '').trim()[0] || '#';
  if (/[A-Za-z]/.test(ch)) return ch.toUpperCase();
  if (/[0-9]/.test(ch)) return '0-9';
  return '中文';
}

function groupKeyFor(file, mode, rules) {
  const p = file.parsed;
  switch (mode) {
    /* 每个文件一组：键必须唯一，名字用书名（同名的书也不会被合到一起） */
    case 'file': return { key: 'f:' + file.id, name: p.title || stripExt(file.name) || '未命名' };
    /* 按文件名：去掉扩展名后同名的合到一组（同一本书的 epub/mobi/azw3 会自动并成一个种子） */
    case 'name': {
      const base = stripExt(file.name).replace(/\s+/g, ' ').trim();
      return { key: 'n:' + base.toLowerCase(), name: p.title || base || '未命名' };
    }
    case 'author': return { key: 'a:' + (p.author || '未识别作者'), name: p.author || '未识别作者' };
    case 'series': return { key: 's:' + (p.series || '未归类'), name: p.series || '未归类' };
    case 'ext': {
      const label = (FORMAT_LABEL[p.ext] || p.ext || '其他').toUpperCase();
      return { key: 'e:' + label, name: label };
    }
    case 'letter': {
      const b = letterBucket(p.title);
      return { key: 'l:' + b, name: b };
    }
    case 'all': return { key: 'all', name: '全部电子书' };
    case 'keyword':
    default: {
      for (const r of rules) {
        if (r.bad) continue;
        if (r.re.test(p.searchText)) return { key: 'k:' + r.name, name: r.name };
      }
      return { key: 'k:其他', name: '其他' };
    }
  }
}

function fileById(id) { return S.files.find(f => f.id === id); }
function groupById(id) { return S.groups.find(g => g.id === id); }
function groupFiles(g) { return g.fileIds.map(fileById).filter(Boolean); }

function groupStats(g) {
  const fs = groupFiles(g);
  const size = fs.reduce((a, f) => a + f.size, 0);
  const formats = uniq(fs.map(f => FORMAT_LABEL[f.parsed.ext] || f.parsed.ext || '其他'));
  return { fs, size, formats };
}

function commonOf(arr) {
  if (!arr.length) return '';
  const first = arr[0];
  if (!first) return '';
  return arr.every(x => x === first) ? first : '';
}

/* 站点的《电子书发布规范》：
 *   标题  ＝ 中文名 [外文名]
 *           例：哥伦布与大航海时代 The Life and Voyages of Christopher Columbus
 *   副标题＝ 作者 | 出版年份 | 出版社 | 文件格式 [其他补充信息]
 *           例：[美]华盛顿·欧文 | 2020 | 中国友谊出版公司 | EPUB/MOBI/AZW3/PDF
 * 所以标题里不再带「作者 - 」前缀，副标题也不再是「出版社 | 年 | [格式]」。
 */

/* 多个作者用「 / 」分隔；豆瓣的「[美] 华盛顿·欧文」统一成「[美]华盛顿·欧文」 */
function normAuthor(s) {
  return String(s || '')
    .replace(/([\[［][^\]］]{1,6}[\]］])\s+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function autoTitle(g) {
  const { fs } = groupStats(g);
  if (!fs.length) return g.name;
  if (fs.length === 1) {
    const p = fs[0].parsed;
    return p.title || g.name;
  }
  const author = commonOf(fs.map(f => f.parsed.author));
  const series = commonOf(fs.map(f => f.parsed.series));
  const title = commonOf(fs.map(f => f.parsed.title));
  const titles = uniq(fs.map(f => f.parsed.title).filter(Boolean));
  /* 同一本书的多个格式 / 分卷：标题就写书名，文件数与格式都放在副标题里 */
  if (title) return title;
  if (series) return `${series}（${fs.length}册）`;
  if (g.manual && titles.length > 1) return `${titles[0]} 等 ${titles.length} 本`;
  if (author && g.name !== author) return `${g.name}（${fs.length}册）`;
  if (author) return `${author} 作品集（${fs.length}册）`;
  if (g.name === '未识别作者' || g.name === '其他') return `电子书合集（${fs.length}册）`;
  return `${g.name}（${fs.length}册）`;
}

/* 文件格式写成站点的样子：EPUB/MOBI/AZW3（斜杠、不带方括号） */
function formatList(g) {
  const { formats } = groupStats(g);
  return formats.length ? formats.join('/') : '电子书';
}

/* 副标题：作者 | 出版年份 | 出版社 | 文件格式 [其他补充信息] */
function autoSubtitle(g) {
  const { fs, size } = groupStats(g);
  const author = normAuthor((g && g.author) || commonOf(fs.map(f => f.parsed.author)));
  const yearRaw = String((g && g.year) || '').trim();
  const ym = yearRaw.match(/\d{4}/);                 // 豆瓣可能给「2008-5」，站点只要年份
  const year = ym ? ym[0] : yearRaw;
  const publisher = String((g && g.publisher) || '').trim();
  const fields = [author, year, publisher, formatList(g)].filter(Boolean);
  const extra = [];
  if (fs.length > 1) {
    extra.push(`${fs.length} 个文件`);
    extra.push(fmtSize(size));
  }
  return fields.join(' | ') + (extra.length ? `（${extra.join(' / ')}）` : '');
}

function autoIntro(g) {
  const { fs, size, formats } = groupStats(g);
  if (!fs.length) return '';
  const author = g.author || commonOf(fs.map(f => f.parsed.author));
  if (fs.length === 1) {
    const p = fs[0].parsed;
    return `《${p.title}》${author ? `，作者 ${author}` : ''}，${formats.join(' / ')} 格式，单文件 ${fmtSize(size)}。`;
  }
  return `本包共收录 ${fs.length} 个电子书文件${author ? `，作者 ${author}` : ''}，包含 ${formats.join(' / ')} 格式，合计 ${fmtSize(size)}。`;
}

/* ---------------- 合集：一个文件里装了好几本 ----------------
 *
 * 亚马逊那种「…（套装16册）」文件，本身就是一个种子装了十几本书。
 * 发种时三处要跟着变：
 *   标题   各册书名用「 & 」连起来（站点标题一栏就能看全）
 *   副标题 各册副标题用「 & 」连起来；没写副标题就用「作者 | 年 | 出版社 | 格式（共 N 册）」
 *   简介   正文前加一段「本合集共 N 册」的清单，下载的人一眼看得出里面有几本
 *
 * 分册清单就存在 g.setList 里（一行一本），也支持「书名｜副标题」——
 * 分隔符用全角竖线，因为站点副标题本身是半角 | 拼的。
 */

function setLinesOf(g) {
  return String((g && g.setList) || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

/* 「魍魉之匣（上）」「魍魉之匣（下）」这类分卷，合并选项开着时并成一条 */
function mergeVolumes(items) {
  const seen = new Set();
  const out = [];
  const base = s => s.replace(/[（(]\s*(上|中|下|一|二|三|四|五|六|七|八|九|十|\d{1,2})\s*[）)]\s*$/, '').trim();
  items.forEach((it) => {
    const b = base(it.title) || it.title;
    if (seen.has(b)) return;
    seen.add(b);
    out.push({ title: b, sub: it.sub });
  });
  return out;
}

/* 目录里没写章节名的页（Kindle 印成「无标题」）当成空行，不占分册位、不进简介 */
const SET_NO_NAME = /^(无标题|無標題|未命名|无名|无题|untitled|untitled document|document|正文|全文|text)$/i;
/* 扉页/版权页/目录页的标题行（总目录、封面、版权信息、书名：xxx 这类）：不是书，直接过滤 */
const SET_JUNK = /^(版权信息|版权页|版\s*权|copyright.*|图书在版编目.*|出版信息|内容简介|作者简介|译者简介|总\s*目\s*录|總\s*目\s*錄|目\s*录|封面|封底|书脊|书名页|目录页|扉页)$/i;
const SET_KEYVAL = /^(书\s*名|作\s*者|译\s*者|出版社|出版日期|出版时间|出版年|isbn|定\s*价|字\s*数|开\s*本|印\s*张|装\s*帧|丛书名|丛\s*书|出品方|出品|原作名|页\s*数|版\s*次|印\s*次|上架建议|分类)\s*[:：]/i;

function setItemIsBlank(title) {
  const t = String(title || '').trim();
  return !t || SET_NO_NAME.test(t) || SET_JUNK.test(t) || SET_KEYVAL.test(t) || /^isbn[\s:：]*\d/i.test(t);
}

function setItemsOf(g) {
  const items = setLinesOf(g).map((line) => {
    const i = line.indexOf('｜');
    if (i < 0) return { title: line, sub: '' };
    return { title: line.slice(0, i).trim(), sub: line.slice(i + 1).trim() };
  }).filter(it => !setItemIsBlank(it.title));
  return (g && g.setMerge !== false) ? mergeVolumes(items) : items;
}

/* 合集生效条件：勾了「是合集」且清单里有东西 */
function setItemsOn(g) {
  return (g && g.setOn) ? setItemsOf(g) : [];
}

function setIntroBlock(g) {
  if (!g) return '';
  /* 各册简介已经排进 g.intro 了，这里再插一遍清单就成了重复 */
  const books = Array.isArray(g.setBooks) ? g.setBooks : [];
  if (g.setIntroIn && books.some(b => String(b.i || '').trim())) return '';
  const items = setItemsOn(g);
  if (!items.length) return '';
  const L = [];
  L.push(`[b]本合集共 ${items.length} 册[/b]`);
  items.forEach((it, i) => L.push(`${i + 1}. ${it.title}`));
  return L.join('\n');
}

/* ---------------- 合集：分册简介排版 ----------------
 *
 * 光列个书名说不清里面是什么，「（套装16册）」这种包得把每本书的简介正文也带上。
 * 做法：分册清单 → 每册配一段简介（抓豆瓣 / 手打 / 粘贴）→ 勾选要放进简介的那几册
 *      → 排版区按顺序拼成一份完整简介 → 写入本组简介。
 *
 * 数据：
 *   g.setBooks   [{ t 册名, s 副标题, i 简介正文, on 是否放进简介, m 出版社/年份/评分, src }]
 *   g.setOpts    { list 开头列册数清单, title 每册加小标题, meta 带出版信息 }
 *   g.setIntroIn 简介正文里已经排进各册简介（为真时不再重复插「本合集共 N 册」清单）
 *   g.setIntroAuto 上次自动排出的全文，用来判断 g.intro 有没有被手改过
 */

/* 合集主标题 / 副标题的默认文本（也用于「按分册重填」）：
   主标题 = 各册书名用 & 连接；副标题 = 各册副标题用 & 连接，没写副标题就自动补「作者 | 年 | 出版社 | 格式（共 N 册）」 */
function setHeadDefaults(g) {
  if (!g) return { title: '', subtitle: '' };
  const items = setItemsOn(g);
  const n = items.length || (Array.isArray(g.setBooks) ? g.setBooks.length : 0);
  const title = items.length ? items.map(i => i.title).join(' & ') : (g.setBooks || []).map(b => b.t).join(' & ');
  const subs = items.map(i => i.sub).filter(Boolean);
  let subtitle;
  if (subs.length) {
    subtitle = subs.join(' & ');
  } else {
    let sub = autoSubtitle(g);
    /* autoSubtitle 里多文件组会带「（3 个文件 / 12 MB）」，把册数并进同一个括号 */
    subtitle = /（[^）]*）$/.test(sub)
      ? sub.replace(/（([^）]*)）$/, `（$1，共 ${n} 册）`)
      : `${sub}（共 ${n} 册）`;
  }
  return { title, subtitle };
}

/* 点了某册的豆瓣链接后，按各册豆瓣条目重排合集主标题 / 副标题（站点电子书规范）：
 *   主标题 ＝ 每册「中文名 外文名（豆瓣原作名）」用 & 连接
 *   副标题 ＝ 作者 | 出版年份 | 出版社 | 文件格式（共 N 册）
 * 同一字段跨册重复的（比如几册都是鲁迅、同一家出版社、同一年）只留一次，不重复写 */
function setHeadByMeta(g) {
  if (!g) return { title: '', subtitle: '' };
  const books = Array.isArray(g.setBooks) ? g.setBooks : [];
  const pushUniq = (arr, seen, val) => {
    const s = String(val || '').trim();
    if (!s) return;
    const k = s.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    arr.push(s);
  };
  const titles = [], seenT = new Set();
  const authors = [], seenA = new Set();
  const years = [], seenY = new Set();
  const pubs = [], seenP = new Set();
  books.forEach((b) => {
    const m = b.m || {};
    /* 中文名：豆瓣词条名（有副标题按单册命名惯例接上），没抓到条目的册用分册名 */
    let cn = String(m.title || b.t || '').trim();
    if (m.subtitle && cn && !cn.includes(m.subtitle)) cn += '：' + m.subtitle;
    const foreign = String(m.original || '').trim();
    const one = cn + (foreign && !cn.toLowerCase().includes(foreign.toLowerCase()) ? (cn ? ' ' : '') + foreign : '');
    pushUniq(titles, seenT, one);
    const au = Array.isArray(m.authors) ? m.authors : String(m.authors || '').split(/\s*\/\s*/);
    au.forEach(a => { const na = normAuthor(a); if (na) pushUniq(authors, seenA, na); });
    const ym = String(m.year || '').match(/\d{4}/);
    if (ym) pushUniq(years, seenY, ym[0]);
    if (m.publisher) pushUniq(pubs, seenP, String(m.publisher).replace(/\s+/g, ' '));
  });
  /* 一册豆瓣条目都没有对应字段时，退回本组上的作者 / 出版年 / 出版社 */
  if (!authors.length) pushUniq(authors, seenA, normAuthor(g.author));
  if (!years.length) { const ym = String(g.year || '').match(/\d{4}/); if (ym) years.push(ym[0]); }
  if (!pubs.length) pushUniq(pubs, seenP, String(g.publisher || '').replace(/\s+/g, ' '));
  const n = books.length || setItemsOn(g).length;
  const fields = [authors.join(' / '), years.join(' / '), pubs.join(' / '), formatList(g)].filter(Boolean);
  const sub = fields.join(' | ') + (n ? `（共 ${n} 册）` : '');
  return { title: titles.join(' & '), subtitle: sub };
}

function setIntroOpts(g) {
  const o = (g && g.setOpts) || {};
  /* v2 之前「条目信息」默认是关的，老存档里的 false 不是用户选的，统一按新默认（开）算 */
  const v2 = o.v === 2;
  return {
    list: o.list !== false,
    title: o.title !== false,
    cover: v2 ? o.cover !== false : true,   // 每册海报：默认带，简介里有图才好认
    meta: v2 ? o.meta !== false : true,     // 豆瓣条目信息：默认带，这些字段本来就是要进简介的
    link: o.link !== false                  // 豆瓣链接：默认带上，个别站不想放可以直接关掉
  };
}

/* 一册的豆瓣条目信息：和「粘贴豆瓣 / PT-Gen」那套用同一组标签（◎标签　值），空字段自动跳过。
   顺序照豆瓣词条：原作名 → 译者 → 出版社 → 出版年 → 页数 → 定价 → 装帧 → ISBN → 丛书 → 评分 → 链接 */
function setMetaLines(m, o) {
  if (!m) return [];
  const L = [];
  const add = (label, v) => { if (v) L.push('◎' + label + '　' + v); };
  const tz = Array.isArray(m.translators) ? m.translators.join(' / ') : (m.translators || '');
  add('原作名', m.original);
  add('译　　者', tz);
  add('出版社', m.publisher);
  add('出版年', m.year);
  add('页　　数', m.pages);
  add('定　　价', m.price);
  add('装　　帧', m.binding);
  add('ISBN', m.isbn);
  add('丛　　书', m.series);
  add('豆瓣评分', m.rating ? `${m.rating}${m.votes ? `（${m.votes} 人评价）` : ''}` : '');
  if (!o || o.link !== false) add('豆瓣链接', m.url);
  return L;
}

/* 分册海报地址：优先图床（豆瓣原图有防盗链，时间久了会裂图），没有就用豆瓣原图 */
function setCoverOf(b) {
  if (!b) return '';
  const hosted = String(b.cv || '').trim();
  if (hosted) return hosted;
  return String((b.m && b.m.cover) || '').trim();
}

/* 把 setBooks 和分册清单对齐：册名保留已抓的正文，清单里删掉的册一起丢掉 */
function setSyncBooks(g) {
  if (!g) return [];
  if (!g.setOn) return Array.isArray(g.setBooks) ? g.setBooks : [];
  const old = new Map();
  (Array.isArray(g.setBooks) ? g.setBooks : []).forEach((b) => {
    if (b && b.t) old.set(String(b.t), b);
  });
  const next = setItemsOn(g).map((it) => {
    const o = old.get(it.title);
    return {
      t: it.title,
      s: it.sub || (o && o.s) || '',
      i: (o && o.i) || '',
      on: !(o && o.on === false),
      m: (o && o.m) || null,
      cv: (o && o.cv) || '',        // 已转存到图床的海报地址
      src: (o && o.src) || ''
    };
  });
  g.setBooks = next;
  if (!next.length) { g.setIntroIn = false; g.setIntroAuto = ''; }
  return next;
}

/* 排版：按清单顺序拼成一段简介。勾选框只管「这一册的正文要不要」，
   册数清单和编号始终按完整分册走，否则「本合集共 N 册」会和实际册数对不上 */
function setIntroText(g, opts) {
  const o = Object.assign(setIntroOpts(g), opts || {});
  const all = Array.isArray(g.setBooks) ? g.setBooks : [];
  const withI = [];
  all.forEach((b, i) => { if (b.on && String(b.i || '').trim()) withI.push({ b, n: i + 1 }); });
  if (!withI.length) return '';
  const L = [];
  /* 主标题、副标题是组上的独立字段，不写进简介正文 */
  if (o.list) {
    L.push(`[b]本合集共 ${all.length} 册[/b]`);
    all.forEach((b, i) => L.push(`${i + 1}. ${b.t}${b.s ? '：' + b.s : ''}`));
    L.push('');
  }
  withI.forEach(({ b, n }) => {
    const cv = setCoverOf(b);
    if (o.cover && cv) L.push(`[img]${cv}[/img]`);
    if (o.title) L.push(`[b]${n}. ${b.t}[/b]`);
    if (o.meta && b.m) {
      const ml = setMetaLines(b.m, { link: o.link });
      if (ml.length) ml.forEach(s => L.push(s));
      L.push('');
    } else if (o.link && b.m && b.m.url) {
      L.push('◎豆瓣链接　' + b.m.url);
      L.push('');
    }
    L.push(String(b.i).trim());
    L.push('');
  });
  return L.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/* 分册清单、合并开关一变，自动排过的那份简介跟着重排（手改过的不动） */
function refreshSetIntroIfAuto(g) {
  if (!g || !g.setIntroIn || !g.setIntroAuto) return false;
  if (String(g.intro || '') !== String(g.setIntroAuto)) return false;
  const txt = setIntroText(g, setIntroOpts(g));
  if (!txt) return false;
  g.intro = txt;
  g.setIntroAuto = txt;
  if (S.activeGid === g.id && $('dIntro')) $('dIntro').value = txt;
  updateDrawerPreview();
  return true;
}

/* 抽屉里那行提示：抓了几册、排进简介没有 */
function updateSetIntroNote(g) {
  const el = $('dSetIntroNote');
  if (!el) return;
  if (!g || !g.setOn) { el.textContent = ''; return; }
  const books = (Array.isArray(g.setBooks) ? g.setBooks : []);
  if (!books.length) { el.textContent = ''; return; }
  const got = books.filter(b => String(b.i || '').trim()).length;
  const meta = books.filter(b => b.m && (b.m.title || b.m.publisher || b.m.isbn)).length;
  const on = books.filter(b => b.on).length;
  el.innerHTML = got
    ? `分册简介：<b>${got}</b> / ${books.length} 册已填（勾选 ${on} 册）`
      + (meta ? ` · 豆瓣条目 <b>${meta}</b> 册` : '')
      + (g.setIntroIn ? ` · 简介里已排入约 <b>${fmtInt(String(g.intro || '').length)}</b> 字` : ' · 点「分册简介排版…」排进简介')
    : `分册简介还没抓（共 ${books.length} 册）· 点「分册简介排版…」可以一次抓齐`;
}

/* ---------------- 分册简介弹窗 ---------------- */

const SM = { gid: '', dirty: false, busy: false, timer: 0 };

function smStatus(text, kind) {
  const el = $('smStatus') || $('smNote');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('set-warn', kind === 'err');
}

function updateSmCounts(g) {
  const books = (g && g.setBooks) || [];
  const got = books.filter(b => String(b.i || '').trim()).length;
  const on = books.filter(b => b.on).length;
  const txt = $('smLayout') ? $('smLayout').value : '';
  if ($('smCount')) $('smCount').textContent = `（${books.length} 册，勾选 ${on} 册，已填 ${got} 册）`;
  if ($('smLen')) {
    $('smLen').textContent = `约 ${fmtInt(txt.length)} 字` + (SM.dirty ? ' · 已手改' : '')
      + (txt.length > 20000 ? ' · 偏长，站点可能截断' : '');
  }
}

function smBadgeOf(b) {
  const len = String(b.i || '').trim().length;
  if (!len) {
    return b.m ? '<span class="sm-badge">有条目 · 无简介</span>' : '<span class="sm-badge">还没有简介</span>';
  }
  const src = b.src === 'douban' ? '豆瓣' : '已填';
  return `<span class="sm-badge is-ok">${src} · ${fmtInt(len)} 字</span>`;
}

/* 一行小字：只核对「抓的是不是同一本书」（词条名 / 年 / 出版社 / 评分）。
   原作名、译者、页数、定价这些是简介正文里要用的，这里不再摊开显示 */
function smMetaLine(b) {
  const m = b.m;
  if (!m) return '';
  const fit = metaTitleFits(b.t, m.title);
  const bits = [];
  if (m.year) bits.push(m.year);
  if (m.publisher) bits.push(m.publisher);
  if (m.rating) bits.push(m.rating + ' 分' + (m.votes ? `（${fmtInt(m.votes)} 人）` : ''));
  const name = m.title ? `词条「${m.title}」` : '豆瓣词条';
  const dbUrl = String(m.url || (m.id ? `${DOUBAN_API}/subject/${m.id}/` : '')).trim();
  return `<div class="sm-meta${fit ? '' : ' is-off'}">`
    + `<b>${esc(name)}</b>`
    + (bits.length ? ' · ' + esc(bits.join(' · ')) : '')
    + (fit ? '' : '<span class="sm-warn">词条可能不对</span>')
    + (dbUrl ? `<a href="${esc(dbUrl)}" target="_blank" rel="noreferrer" data-act="fillhead" title="点击打开豆瓣条目，同时按各册豆瓣信息重填合集主标题 / 副标题（重复的作者、年份、出版社自动合并）">豆瓣链接</a>` : '')
    + `<a href="#" data-act="switch">换词条</a>`
    + '</div>';
}

/* 每册都留一个搜索 / 候选面板（还没抓到豆瓣条目的册也要能搜） */
function smSwitchHTML() {
  return '<div class="sm-switch" hidden>'
    + '<input type="text" data-act="switch-q" spellcheck="false" placeholder="书名关键词 / 豆瓣链接 / 豆瓣 ID，如「魍魉之匣 京极夏彦」；也可以在上面正文里划一段字再点「搜豆瓣」">'
    + '<button class="btn small primary" data-act="switch-go">搜索</button>'
    + '<button class="btn small ghost" data-act="switch-cancel">取消</button>'
    + '<div class="sm-cands" hidden></div>'
    + '</div>';
}

/* 每册一张小海报：有图就显示；图裂了 / 没图都留占位文字，行高不跳 */
function smShotHTML(b) {
  const cv = setCoverOf(b);
  if (!cv) return '<div class="sm-shot is-none" title="还没有封面：点「抓取」拿到豆瓣条目后就有"><span>无<br>封面</span></div>';
  const tip = b.cv ? '已转存图床，简介里用的是这个地址' : '豆瓣原图（有防盗链，建议点「转存图床」）';
  return `<div class="sm-shot${b.cv ? ' is-hosted' : ''}" title="${tip}">`
    + '<span class="sm-shot-ph">图<br>裂了</span>'
    + `<img src="${esc(coverSrc(cv))}" alt="" loading="lazy" referrerpolicy="no-referrer"`
    + ' onerror="this.remove()">'
    + '</div>';
}

/* ---- 合集：搜索候选 / 划词搜索 ---- */

/* 候选条目列表：封面 + 书名 + 作者/出版社/年份。样式复用抽屉的 .pg-item */
function smCandHTML(list) {
  return list.slice(0, 20).map((c) => {
    const url = c.id ? `${DOUBAN_API}/subject/${c.id}/` : '';
    return `<div class="sm-cand-row">
      <button class="pg-item sm-cand" data-act="cand" data-id="${esc(c.id)}" title="选《${esc(c.title || '未命名')}》用它填这一册（同时重填主副标题）">
        ${c.cover ? `<img src="${esc(coverSrc(c.cover))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">` : '<span class="pg-item-noimg"></span>'}
        <span class="pg-item-body">
          <span class="pg-item-title">${esc(c.title || '未命名')}</span>
          <span class="pg-item-sub">${esc([c.author, c.publisher, c.year].filter(Boolean).join(' · ') || '—')}</span>
        </span>
      </button>
      ${url ? `<a class="sm-cand-link" href="${esc(url)}" target="_blank" rel="noreferrer" title="新标签打开这条豆瓣条目页，核对数据；不会填进这一册">豆瓣链接</a>` : ''}
    </div>`;
  }).join('');
}

/* 把候选 / 提示写进某册的 .sm-cands 区并展开 */
function smShowCands(row, html) {
  const box = row && row.querySelector('.sm-cands');
  if (!box) return;
  box.hidden = false;
  box.innerHTML = html || '';
  const sw = row.querySelector('.sm-switch');
  if (sw) sw.hidden = false;
}

/* 按各册豆瓣条目重填弹窗里的合集主标题 / 副标题输入框（不落库，等点「写入」才生效） */
function smFillHeadByMeta(g) {
  if (!g) return null;
  const d = setHeadByMeta(g);
  if ($('smHeadTitle')) $('smHeadTitle').value = d.title;
  if ($('smHeadSub')) $('smHeadSub').value = d.subtitle;
  return d;
}

/* 抓一册（q 可以是书名、豆瓣链接 / ID）：覆盖手写正文前先确认，抓完刷新整行与排版 */
async function smGrabOne(g, b, q, btn) {
  if (!g || !b) return false;
  if (String(b.i || '').trim() && b.src !== 'douban') {
    if (!confirm(`「${b.t}」现在这段正文是你自己写的，重抓会用豆瓣简介替换掉。继续吗？`)) return false;
  }
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '抓取中…'; }
  smStatus(q ? `按「${q}」抓取这一册…` : `正在抓取「${b.t}」…`);
  try {
    const ok = await grabSetIntro(g, b, q || undefined);
    /* 抓成功就顺手按最新条目重填合集主标题 / 副标题，不用再去点「豆瓣链接」 */
    if (ok) smFillHeadByMeta(g);
    if (!ok) smStatus(q ? `「${q}」没找到豆瓣条目` : `「${b.t}」豆瓣没搜到，手动粘贴一下，或点「换词条」搜索`, 'err');
    else if (!String(b.i || '').trim()) smStatus(`「${b.t}」抓到条目（${(b.m && b.m.title) || ''}），但没有内容简介；主副标题已重填`, 'warn');
    else smStatus(`「${b.t}」已抓：${fmtInt(String(b.i).length)} 字 · 条目「${(b.m && b.m.title) || ''}」${metaTitleFits(b.t, b.m && b.m.title) ? '' : '（看着不太像这本书，点「换词条」重搜）'}；主副标题已重填`);
    SM.dirty = false;          // 重抓就是明说要重排
    renderSmList(g);
    rebuildSmLayout(true);
    updateSetIntroNote(g);
    scheduleSave(400);
    return ok;
  } catch (err) {
    smStatus('抓取失败：' + ((err && err.message) || '未知错误'), 'err');
    return false;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label || '抓取'; }
  }
}

/* 在一册行内按关键词搜索豆瓣，把候选列出来让用户挑（不再默认取第一条）。
   填的是豆瓣链接 / ID 就直接抓；关键词搜不到时去掉卷次再搜一次 */
async function smSearchRow(g, b, row) {
  if (!g || !b || !row) return;
  const inp = row.querySelector('input[data-act="switch-q"]');
  const q = String((inp && inp.value) || '').trim() || b.t;
  if (!proxyReady()) {
    smShowCands(row, '<div class="sm-cands-note">抓取服务没启动：用「启动-…bat」打开才有本地抓取，也可以手动粘贴简介</div>');
    return;
  }
  if (doubanIdOf(q)) {
    const box = row.querySelector('.sm-switch');
    if (box) box.hidden = true;
    const go = row.querySelector('button[data-act="switch-go"]');
    await smGrabOne(g, b, q, go);
    return;
  }
  const go = row.querySelector('button[data-act="switch-go"]');
  if (go) { go.disabled = true; go.textContent = '搜索中…'; }
  smShowCands(row, `<div class="sm-cands-note">正在豆瓣搜索「${esc(q)}」…</div>`);
  try {
    let list = await doubanSearch(q);
    let used = q;
    if (!list.length) {
      const alt = cleanVolumeName(q);
      if (alt && alt !== q) { used = alt; list = await doubanSearch(alt); }
    }
    if (!list.length) {
      smShowCands(row, `<div class="sm-cands-note">没搜到「${esc(used)}」的豆瓣条目：换个短一点的词再搜，或贴豆瓣链接 / ID</div>`);
      return;
    }
    smShowCands(row, `<div class="sm-cands-head">「${esc(used)}」找到 ${list.length} 条，点一本用它填这一册（自动重填合集主副标题）；右边的「豆瓣链接」可跳去豆瓣核对数据：</div>` + smCandHTML(list));
  } catch (e) {
    smShowCands(row, `<div class="sm-cands-note">搜索失败：${esc((e && e.message) || String(e))}</div>`);
  } finally {
    if (go) { go.disabled = false; go.textContent = '搜索'; }
  }
}

/* 划词搜索：在弹窗里选中的文字旁边浮一个「搜豆瓣」按钮 */
const SM_PICK = { text: '', row: -1 };
let smPickBtn = null;

function smPickClean(s) {
  let t = String(s || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^[《〈「『【\["'（(]+/, '').replace(/[》〉」』】\]"'）)]+$/, '').trim();
  t = t.replace(/^(书名|作者|译者|出版社|出版日期|出版时间|出版年|ISBN|定价)\s*[:：]\s*/i, '').trim();
  return t;
}

function smPickHide() {
  SM_PICK.text = '';
  SM_PICK.row = -1;
  if (smPickBtn) smPickBtn.hidden = true;
}

function smPickInit() {
  if (smPickBtn) return smPickBtn;
  smPickBtn = document.createElement('button');
  smPickBtn.id = 'smPickBtn';
  smPickBtn.type = 'button';
  smPickBtn.className = 'sm-pickbtn';
  smPickBtn.textContent = '搜豆瓣';
  smPickBtn.hidden = true;
  smPickBtn.addEventListener('mousedown', (e) => e.preventDefault());   // 别让点击把选区清掉
  smPickBtn.addEventListener('click', smPickGo);
  $('setMask').appendChild(smPickBtn);
  return smPickBtn;
}

/* 排版区里划中的字属于哪一册：往上找最近的 [b]n. 标题行 */
function smRowAtLayoutPos(pos) {
  const ta = $('smLayout');
  if (!ta) return null;
  const before = String(ta.value || '').slice(0, Math.max(0, pos));
  const ms = before.match(/^\[b\](\d+)\.\s/gm);
  if (!ms || !ms.length) return null;
  const n = parseInt(ms[ms.length - 1].replace(/[^\d]/g, ''), 10);
  const rows = $('smList') ? $('smList').querySelectorAll('.sm-row') : [];
  return rows[n - 1] || null;
}

function smPickFromMouse(e) {
  if (!SM.gid || !$('setMask') || $('setMask').hidden) return;
  if (e && e.target && e.target.closest && e.target.closest('#smPickBtn')) return;
  const btn = smPickInit();
  let text = '';
  let row = null;
  const ae = document.activeElement;
  const isTaSel = (el) => el && el.tagName === 'TEXTAREA' && typeof el.selectionStart === 'number' && el.selectionEnd > el.selectionStart;
  let ta = null;
  if (isTaSel(ae) && (ae.closest('.sm-row') || ae.id === 'smLayout')) ta = ae;
  else if (e && isTaSel(e.target) && (e.target.closest('.sm-row') || e.target.id === 'smLayout')) ta = e.target;
  if (ta) {
    text = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    row = ta.id === 'smLayout' ? smRowAtLayoutPos(ta.selectionStart) : ta.closest('.sm-row');
  } else {
    const sel = window.getSelection ? window.getSelection() : null;
    if (sel && sel.rangeCount && !sel.isCollapsed) {
      text = sel.toString();
      let node = sel.anchorNode;
      if (node) {
        const el = node.nodeType === 1 ? node : node.parentElement;
        if (el && el.closest) row = el.closest('.sm-row');
      }
    }
  }
  text = smPickClean(text);
  if (!text || text.length > 80 || !row) { smPickHide(); return; }
  SM_PICK.text = text;
  SM_PICK.row = Number(row.dataset.i);
  const x = e && typeof e.clientX === 'number' ? e.clientX : 140;
  const y = e && typeof e.clientY === 'number' ? e.clientY : 140;
  const vw = window.innerWidth || 1200, vh = window.innerHeight || 800;
  btn.style.left = Math.max(8, Math.min(vw - 92, x + 8)) + 'px';
  btn.style.top = Math.max(8, Math.min(vh - 46, y + 14)) + 'px';
  btn.hidden = false;
  btn.title = `搜豆瓣：${text}`;
}

function smPickGo() {
  const g = groupById(SM.gid);
  const text = SM_PICK.text;
  const idx = SM_PICK.row;
  smPickHide();
  const rows = $('smList') ? $('smList').querySelectorAll('.sm-row') : [];
  const row = rows[idx];
  if (!g || !row) return;
  const b = (g.setBooks || [])[Number(row.dataset.i)];
  if (!b) return;
  const box = row.querySelector('.sm-switch');
  const inp = row.querySelector('input[data-act="switch-q"]');
  if (box) box.hidden = false;
  if (inp) inp.value = text;
  try { row.scrollIntoView({ block: 'nearest' }); } catch (err) { /* 忽略 */ }
  smSearchRow(g, b, row);
}

function renderSmList(g) {
  const books = (g && g.setBooks) || [];  if ($('smCount')) $('smCount').textContent = `（${books.length} 册）`;
  if (!books.length) {
    $('smList').innerHTML = '<div class="sm-empty">分册清单是空的。先关掉这里，在抽屉里点「从正文目录识别」，或一行一本手动填。</div>';
    updateSmCounts(g);
    return;
  }
  $('smList').innerHTML = books.map((b, i) => `
    <div class="sm-row${b.on ? '' : ' is-off'}" data-i="${i}">
      <label title="勾上才会放进简介"><input type="checkbox" data-act="on"${b.on ? ' checked' : ''}></label>
      ${smShotHTML(b)}
      <div class="sm-main">
        <div class="sm-name"><span>${i + 1}. ${esc(b.t)}</span>${smBadgeOf(b)}</div>
        ${smMetaLine(b)}
        ${smSwitchHTML()}
        <textarea data-act="intro" rows="4" spellcheck="false" placeholder="这一册的简介正文：可以点右边的「抓取」，也可以直接粘贴 / 手打">${esc(b.i || '')}</textarea>
      </div>
      <div class="sm-acts">
        <button class="btn small" data-act="grab" title="按书名去豆瓣搜索，列出候选条目后挑一本抓简介、条目信息和封面">抓取</button>
        <button class="btn small ghost" data-act="host"${b.cv || !setCoverOf(b) ? ' disabled' : ''}
          title="${b.cv ? '海报已转存' : (setCoverOf(b) ? '把豆瓣原图传到自己的图床，简介里就不会裂图' : '先点「抓取」拿到封面')}">${b.cv ? '已转存' : '转存图床'}</button>
      </div>
    </div>`).join('');
  updateSmCounts(g);
}

function rebuildSmLayout(force) {
  const g = groupById(SM.gid);
  if (!g) return;
  if (!force && SM.dirty) return;
  const txt = setIntroText(g, setIntroOpts(g));
  $('smLayout').value = txt;
  SM.dirty = false;
  updateSmCounts(g);
}

function openSetModal() {
  const g = groupById(S.activeGid);
  if (!g) return;
  if (!g.setOn) { toast('先勾上「这个文件是合集」', 'warn'); return; }
  const books = setSyncBooks(g);
  if (!books.length) { toast('分册清单还是空的：先点「从正文目录识别」，或一行一本填上', 'warn'); return; }
  SM.gid = g.id;
  SM.dirty = false;
  const o = setIntroOpts(g);
  $('smHeadTitle').value = String(g.title || '');
  $('smHeadSub').value = String(g.subtitle || '');
  $('smWithList').checked = o.list;
  $('smWithTitle').checked = o.title;
  $('smWithCover').checked = o.cover;
  $('smWithMeta').checked = o.meta;
  $('smWithLink').checked = o.link;
  const name = String(g.title || g.name || '').trim();
  $('smTitle').textContent = name.length > 42 ? name.slice(0, 42) + '…' : name;
  smStatus('');
  $('setMask').hidden = false;
  renderSmList(g);
  rebuildSmLayout(true);
  setTimeout(() => { const t = $('smLayout'); if (t) t.scrollTop = 0; }, 40);
}

function closeSetModal() {
  if (SM.busy) { toast('正在抓简介，等这一轮抓完再关', 'warn'); return; }
  $('setMask').hidden = true;
  smPickHide();
  SM.gid = '';
  SM.dirty = false;
}

/* 豆瓣：书名 → 条目 → 结构化字段（只取这一册要用的，抓 16 册也不会把存档撑大） */
async function fetchBookMetaLite(q) {
  const kw = String(q || '').trim();
  if (!kw) return null;
  let id = doubanIdOf(kw);
  if (!id) {
    const list = await doubanSearch(kw);
    if (!list.length) return null;
    id = list[0].id;
  }
  const url = `${DOUBAN_API}/subject/${id}/`;
  const html = await proxyFetch(url);
  const meta = parseDoubanBook(html, url);
  if (!meta.title) throw new Error('豆瓣页面解析失败（可能被风控）');
  meta.id = id;
  if (!meta.url || !/^https?:/.test(meta.url)) meta.url = url;
  return meta;
}

/* 抓到的整条豆瓣信息压成一小份（原作名、译者、页数、定价、装帧、ISBN、丛书、评分、链接），
   空白字段不存，几百册也不占地方 */
function bookMetaLite(meta, id) {
  const m = {
    id: id || meta.id || '',
    title: meta.title || '',
    original: meta.original || '',
    authors: Array.isArray(meta.authors) ? meta.authors.join(' / ') : (meta.authors || ''),
    translators: (meta.translators || []).join(' / '),
    publisher: meta.publisher || '',
    year: meta.year || '',
    pages: meta.pages || '',
    price: meta.price || '',
    binding: meta.binding || '',
    isbn: meta.isbn || '',
    series: meta.series || '',
    rating: meta.rating || '',
    votes: meta.votes || '',
    cover: meta.cover || '',
    url: meta.url || (meta.id ? `${DOUBAN_API}/subject/${meta.id}/` : '')
  };
  Object.keys(m).forEach((k) => { if (!m[k]) delete m[k]; });
  return m;
}

/* 抓一册的简介正文；返回 true 表示抓到了。q 可以是书名，也可以指定豆瓣链接 / ID /
   关键词（搜错词条时用「换词条」） */
async function grabSetIntro(g, book, q, opts) {
  const keepIntro = !!(opts && opts.keepIntro);
  if (!proxyReady()) {
    throw new Error('抓取服务没启动：用「启动-聆音club拆书籍大包工具.bat」打开会自动启用本地抓取');
  }
  let meta = await fetchBookMetaLite(q || book.t);
  /* 套装里的卷名常带「（上）」「（下）」「卷三」，豆瓣词条不一定这么写，去掉再试一次 */
  if (!meta && !String(q || '').trim()) {
    const alt = cleanVolumeName(book.t);
    if (alt && alt !== book.t) meta = await fetchBookMetaLite(alt);
  }
  if (!meta) return false;
  const intro = String(meta.intro || '').trim();
  book.m = bookMetaLite(meta, meta.id);      // 条目信息先存下：没有内容简介也能排出版信息
  if (intro && !keepIntro) {
    book.i = intro;
    book.src = 'douban';
  }
  return true;
}

/* 「魍魉之匣（下）」「姑获鸟之夏 卷三」→ 去掉卷次括号/后缀，用于搜不到时再试一次 */
function cleanVolumeName(t) {
  return String(t || '')
    .replace(/[（(【\[]\s*(上|中|下|全\s*\d+\s*册|\d+)\s*[）)】\]]\s*$/g, '')
    .replace(/\s*(卷|第)\s*[一二三四五六七八九十百零\d]+\s*(卷|册|部)?\s*$/g, '')
    .replace(/\s*(上|中|下)册?\s*$/g, '')
    .trim();
}

/* 词条名和册名对不对得上：用来提示「可能抓错条目」 */
function metaTitleFits(bookTitle, metaTitle) {
  if (!metaTitle) return true;
  const norm = (s) => String(s || '').toLowerCase()
    .replace(/[\s\u3000·・:：,，.。!！?？"'"'《》〈〉()（）\[\]【】\-—_/\\]/g, '');
  const a = norm(bookTitle), b = norm(metaTitle);
  if (!a || !b) return true;
  return a === b || a.includes(b) || b.includes(a)
    || (a.length >= 3 && b.startsWith(a.slice(0, 3)));
}

/* 一次抓完还没填的册：逐本抓，中间停一下，避免被豆瓣风控。
   已经有简介但没条目信息的册，只补条目、不动手写的简介 */
async function grabAllSetIntros(g) {
  const todo = (g.setBooks || [])
    .filter(b => !String(b.i || '').trim() || !b.m || !setCoverOf(b))   // 缺简介 / 缺条目 / 缺海报都补
    .map(b => ({ t: b.t, metaOnly: !!String(b.i || '').trim() }));
  if (!todo.length) { toast('每一册的简介、条目信息和海报都有了', 'ok'); return; }
  if (!proxyReady()) {
    smStatus('抓取服务没启动：用「启动-…bat」打开才有本地抓取，也可以手动粘贴简介', 'err');
    toast('抓取服务没启动，只能手动粘贴简介', 'warn');
    return;
  }
  const btn = $('btnSmGrab');
  SM.busy = true;
  if (btn) { btn.disabled = true; btn.textContent = '抓取中…'; }
  let ok = 0, fail = 0, metaOnly = 0;
  try {
    for (let i = 0; i < todo.length; i++) {
      const it = todo[i];
      smStatus(`正在抓第 ${i + 1} / ${todo.length} 册：${it.t}${it.metaOnly ? '（只补条目信息）' : ''}`);
      const book = (g.setBooks || []).find(b => b.t === it.t);
      if (book) {
        try {
          if (await grabSetIntro(g, book, undefined, { keepIntro: it.metaOnly })) {
            ok++;
            if (it.metaOnly) metaOnly++;
          } else fail++;
        } catch (e) { fail++; }
      } else { fail++; }
      renderSmList(g);
      rebuildSmLayout(false);
      scheduleSave(500);
      if (i < todo.length - 1) await new Promise(r => setTimeout(r, 1300));
    }
    smStatus(`抓完：成功 ${ok} 册${metaOnly ? `（其中 ${metaOnly} 册只补了条目，简介没动）` : ''}`
      + (fail ? `，没抓到 ${fail} 册（可手动粘贴，或用「换词条」指定豆瓣条目）` : ''));
    toast(`抓完：成功 ${ok} 册${fail ? `，${fail} 册没抓到` : ''}`, fail ? 'warn' : 'ok');
  } finally {
    SM.busy = false;
    if (btn) { btn.disabled = false; btn.textContent = '抓简介 / 条目'; }
    updateSetIntroNote(groupById(SM.gid) || groupById(S.activeGid));
    scheduleSave(300);
  }
}

/* 每册海报转存到自己的图床：豆瓣原图有防盗链、几个月就会裂图。
   hosted 地址存在 b.cv，排版时优先用它；同一张图按原地址缓存，不会重复上传 */
async function hostSetCovers(g, only) {
  if (!g) return 0;
  if (!lskyConfigured()) { toast(LSKY_HINT, 'warn'); return 0; }
  const books = (only ? [only] : (g.setBooks || [])).filter(b => setCoverOf(b) && !b.cv);
  if (!books.length) { toast(only ? '这册的海报已经转存过了' : '每册的海报都已经转存过了', 'ok'); return 0; }
  const api = String(S.settings.lskyApi).trim();
  const token = String(S.settings.lskyToken).trim();
  const cache = hostCache();
  let ok = 0, fail = 0, lastErr = '';
  SM.busy = true;
  try {
    for (let i = 0; i < books.length; i++) {
      const b = books[i];
      const src = String((b.m && b.m.cover) || '').trim();
      if (books.length > 1) smStatus(`转存海报 ${i + 1} / ${books.length}：${b.t}`);
      try {
        if (src && cache[src]) b.cv = cache[src];
        else {
          const j = await lskyRequest({ api, token, url: src });
          b.cv = j.url;
          if (src) { cache[src] = j.url; saveHostCache(cache); }
        }
        ok++;
      } catch (e) {
        fail++;
        lastErr = (e && e.message) || String(e);
      }
      await new Promise(r => setTimeout(r, 180));
    }
  } finally {
    SM.busy = false;
  }
  const cur = groupById(SM.gid) || g;
  renderSmList(cur);
  rebuildSmLayout(false);
  updateSetIntroNote(cur);
  scheduleSave(400);
  if (books.length > 1) smStatus(`海报转存完成：成功 ${ok} 张${fail ? `，失败 ${fail} 张（${lastErr}）` : ''}`, fail ? 'err' : '');
  toast(`海报转存完成：成功 ${ok} 张${fail ? `，${fail} 张失败（${lastErr}）` : ''}`, fail ? 'err' : 'ok');
  return ok;
}

/* 把主副标题和排版区写进本组 */
function writeSetIntro() {
  const g = groupById(SM.gid) || groupById(S.activeGid);
  if (!g) return;
  const txt = String($('smLayout').value || '').trim();
  const newTitle = String(($('smHeadTitle') || {}).value || '').trim();
  const newSub = String(($('smHeadSub') || {}).value || '').trim();
  const oldTitle = String(g.title || '').trim();
  const oldSub = String(g.subtitle || '').trim();
  const titleChanged = newTitle !== oldTitle;
  const subChanged = newSub !== oldSub;
  if (!txt && !titleChanged && !subChanged) { smStatus('排版区是空的：先勾几册，或抓一下简介', 'err'); return; }
  if (txt) {
    const prev = String(g.intro || '');
    const mine = g.setIntroIn && prev === String(g.setIntroAuto || '');
    if (prev && !mine) {
      if (!confirm('本组现在的简介不是这里排出来的，写入会整段替换掉（封面、清晰度参考这些由模板负责，不受影响）。继续吗？')) return;
    }
  }
  /* 主标题、副标题是组上的字段：改了才写，简介正文不受影响 */
  if (titleChanged) {
    g.title = newTitle;
    g.deduped = null;   // 主标题换了，旧的查重结果不再作数
    if ($('dTitle')) $('dTitle').value = newTitle;
    if ($('drawerTitle')) $('drawerTitle').textContent = g.title || g.name;
    if (g.torrent) g.torrent.filename = sanitizeName(g.title || g.name, 'ebook') + '.torrent';
  }
  if (subChanged) {
    g.subtitle = newSub;
    if ($('dSubtitle')) $('dSubtitle').value = newSub;
  }
  if (titleChanged || subChanged) {
    g.edited = true;
    updateDrawerTorrent(g);
    updateDedupUI();
    if (S.step === 3) renderTorrents();
    if (S.step === 4) renderPublish();
  }
  let got = 0;
  if (txt) {
    got = (g.setBooks || []).filter(b => b.on && String(b.i || '').trim()).length;
    g.intro = txt;
    g.setIntroIn = true;
    g.setIntroAuto = SM.dirty ? '' : txt;   // 手改过就不再自动重排，免得把改动冲掉
    g.edited = true;
    /* 本组还没有海报时，用第一册的豆瓣封面顶上：种子简介开头那张图不能空着 */
    if (!String(g.cover || '').trim()) {
      const first = (g.setBooks || []).find(b => b.on && String(b.i || '').trim()) || (g.setBooks || [])[0];
      const cv = String((first && first.m && first.m.cover) || '').trim();
      if (cv) {
        g.cover = cv;
        g.coverHosted = String((first && first.cv) || '').trim() || hostCache()[cv] || '';
        if ($('dCover')) $('dCover').value = g.cover;
      }
    }
    if ($('dIntro')) $('dIntro').value = txt;
  }
  updateDrawerPreview();
  updateSetIntroNote(g);
  renderGroups();
  scheduleSave(300);
  closeSetModal();
  const parts = [];
  if (txt) parts.push(`排进 ${got} 册的简介（约 ${fmtInt(txt.length)} 字）`);
  if (titleChanged) parts.push('主标题已更新');
  if (subChanged) parts.push('副标题已更新');
  toast(parts.length ? `已写入：${parts.join('，')}` : '没有变化', 'ok');
}

/* 从正文目录认分册（只有 AZW3/MOBI 认得出） */

/* 把清单按 & 拼进标题 / 副标题 */
function applySet(g, opts) {
  const items = setItemsOn(g);
  if (!g || !items.length) return false;
  const d = setHeadDefaults(g);
  g.title = d.title;
  g.subtitle = d.subtitle;
  g.edited = true;
  if (!opts || !opts.silent) {
    const t = $('dTitle'), s = $('dSubtitle');
    if (t) t.value = g.title;
    if (s) s.value = g.subtitle;
    if ($('drawerTitle')) $('drawerTitle').textContent = g.title || g.name;
    if (g.torrent) g.torrent.filename = sanitizeName(g.title || g.name, 'ebook') + '.torrent';
    updateDrawerPreview();
    updateDrawerTorrent(g);
    if (S.step === 3) renderTorrents();
    if (S.step === 4) renderPublish();
  }
  return true;
}

/* 合集提示行：几册、标题多长、有没有超站点上限 */
function updateSetNote() {
  const el = $('dSetNote');
  if (!el) return;
  const g = groupById(S.activeGid);
  if (!g) { el.textContent = ''; return; }
  const items = setItemsOn(g);
  if (!g.setOn) { el.textContent = '勾上以后，标题会变成「书A & 书B & …」'; return; }
  if (!items.length) { el.textContent = '清单是空的：点「从正文目录识别」，或一行一本手动填'; return; }
  const tLen = items.map(i => i.title).join(' & ').length;
  const sLen = String(g.subtitle || '').length;
  el.innerHTML = `已填 <b>${items.length}</b> 册 · 标题 <b>${tLen}</b> 字 · 副标题 <b>${sLen}</b> 字`
    + (tLen > 180 ? ' · <b class="set-warn">标题偏长，站点可能截断</b>' : '');
}

/* 从正文目录认分册（只有 AZW3/MOBI 认得出） */
async function detectSet(g) {
  const { fs } = groupStats(g);
  if (!fs.length) return;
  const f = fs.find(x => /\.(azw3?|mobi|prc)$/i.test(x.name)) || fs[0];
  if (!f.file) { toast('这个文件没接上，先重新选择文件夹', 'err'); return; }
  const btn = $('btnSetDetect');
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '识别中…'; }
  try {
    if (!window.rdDetectVolumes) throw new Error('阅读器脚本没加载，刷新一下页面');
    const names = (await window.rdDetectVolumes(f.file)).filter(n => !setItemIsBlank(n));
    if (!names.length) {
      toast('这本的目录认不出来（可能是图片目录或只有页码），手动填一下分册名', 'err');
      return;
    }
    g.setOn = true;
    g.setList = names.join('\n');
    $('dSetOn').checked = true;
    $('dSetBody').hidden = false;
    $('dSetList').value = g.setList;
    setSyncBooks(g);
    applySet(g);
    refreshSetIntroIfAuto(g);
    updateSetNote();
    updateSetIntroNote(g);
    renderGroups();
    scheduleSave(300);
    const merged = setItemsOf(g).length;
    toast(`从正文目录认出 ${names.length} 册`
      + (merged !== names.length ? `，把上下卷并成 ${merged} 册` : '')
      + '，已按 & 填进标题和副标题', 'ok');
  } catch (e) {
    toast(e.message || '识别失败', 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label || '从正文目录识别'; }
  }
}


/* 列表按标题排序：一包几百本书时，按体积排会显得很乱 */
function sortGroups() {
  S.groups.sort((a, b) => {
    /* 已发布的一律沉到列表最下方：剩下没发的永远在手边，不用往下翻 */
    const pa = isPublished(a) ? 1 : 0;
    const pb = isPublished(b) ? 1 : 0;
    if (pa !== pb) return pa - pb;
    const c = String(a.title || a.name || '').localeCompare(String(b.title || b.name || ''), 'zh-CN');
    if (c !== 0) return c;
    return groupStats(b).size - groupStats(a).size;
  });
}

/**
 * 自动分组。
 * 手动合并 / 拆分过的分组带 manual 标记，重新分组会丢掉它们，所以先确认一次。
 * 「每个文件一组」模式下 minGroup 没有意义（会把所有单文件都并进「其他」），强制忽略。
 * @returns {boolean} 是否真的执行了
 */
function rebuildGroups(opts) {
  const mode = opts.mode;
  const minGroup = mode === 'file' ? 1 : (Number(opts.minGroup) || 1);
  const rules = parseRules(opts.rulesText);

  if (!opts.force && !opts.silent && S.groups.some(g => g.manual)) {
    if (!confirm('重新分组会丢弃手动合并 / 拆分的结果，继续吗？')) return false;
  }

  const old = new Map();
  S.groups.forEach(g => old.set(g.fileIds.slice().sort().join(','), g));

  const buckets = new Map();
  S.files.forEach(f => {
    const info = groupKeyFor(f, mode, rules);
    if (!buckets.has(info.key)) buckets.set(info.key, { name: info.name, ids: [] });
    buckets.get(info.key).ids.push(f.id);
  });

  // 小组并入「其他」
  if (minGroup > 1) {
    const other = [];
    Array.from(buckets.keys()).forEach(k => {
      const b = buckets.get(k);
      if (b.ids.length < minGroup && b.name !== '其他') {
        other.push(...b.ids);
        buckets.delete(k);
      }
    });
    if (other.length) {
      const prevOther = buckets.get('k:其他');
      buckets.set('k:其他', { name: '其他', ids: (prevOther ? prevOther.ids : []).concat(other) });
    }
  }

  const groups = [];
  buckets.forEach((b, key) => {
    const fs = groupFilesOf(b.ids);
    const author = commonOf(fs.map(f => f.parsed.author));
    const series = commonOf(fs.map(f => f.parsed.series));
    const idsSig = b.ids.slice().sort().join(',');
    const prev = old.get(idsSig);
    const g = {
      id: prev ? prev.id : 'g' + (S.seq++),
      name: b.name,
      fileIds: b.ids,
      author: prev && prev.edited ? prev.author : (author || ''),
      series: prev && prev.edited ? prev.series : (series || ''),
      title: '',
      subtitle: '',
      cover: prev ? prev.cover : '',
      coverHosted: prev ? prev.coverHosted : '',
      book: prev ? prev.book : null,
      intro: '',
      typeValue: prev ? prev.typeValue : '',
      edited: prev ? prev.edited : false,
      manual: false,
      torrent: prev && prev.edited ? prev.torrent : null,
      status: prev && prev.edited && prev.torrent ? 'ok' : 'idle',
      error: '',
      progress: 0
    };
    g.title = prev && prev.edited ? prev.title : autoTitle(g);
    g.subtitle = prev && prev.edited ? prev.subtitle : autoSubtitle(g);
    g.intro = prev && prev.edited ? prev.intro : '';
    /* 合集标记和分册简介跟着走：重新分组后同一批文件还是那本套装 */
    if (prev) {
      ['setOn', 'setList', 'setMerge', 'setBooks', 'setOpts', 'setIntroIn', 'setIntroAuto'].forEach((k) => {
        if (prev[k] !== undefined) g[k] = prev[k];
      });
    }
    // 未手动编辑过的分组，沿用旧种子（文件集合完全一致）
    if (!g.edited && prev && prev.torrent) {
      g.torrent = prev.torrent;
      g.status = 'ok';
    }
    groups.push(g);
  });

  S.groups = groups;
  sortGroups();
  S.selected = S.selected.filter(id => S.groups.some(g => g.id === id));
  return true;
}

function groupFilesOf(ids) {
  return ids.map(fileById).filter(Boolean);
}

/* ---------------- 手动分组 ----------------
 *
 * 自动分组只是起点：大包里经常出现「书名规则拆不开」「同一本书多个版本要合成一个种子」，
 * 所以这里留出手动空间：
 *   · 第 2 步勾选多个分组 → 合并成一个分组（简介会拼在一起）
 *   · 抽屉里勾选文件 → 拆成新分组 / 移动到其他分组
 * 任何结构变化都会让该组已有的种子失效（piece 哈希变了），必须重新生成。
 */

function makeGroupFromFiles(ids) {
  const fs = groupFilesOf(ids);
  const p = (fs[0] && fs[0].parsed) || {};
  const author = commonOf(fs.map(f => f.parsed.author));
  const g = {
    id: 'g' + (S.seq++),
    name: p.title || author || '新分组',
    fileIds: ids.slice(),
    author: author || '',
    series: commonOf(fs.map(f => f.parsed.series)) || '',
    title: '',
    subtitle: '',
    cover: '',
    coverHosted: '',
    book: null,
    intro: '',
    typeValue: '',
    edited: true,
    manual: true,
    torrent: null,
    status: 'idle',
    error: '',
    progress: 0
  };
  g.title = autoTitle(g);
  g.subtitle = autoSubtitle(g);
  return g;
}

/* 文件集合变了：旧种子的 piece 哈希作废 */
function invalidateGroup(g) {
  if (!g) return;
  g.torrent = null;
  g.status = 'idle';
  g.progress = 0;
  g.error = '';
}

function afterStructureChange() {
  S.selected = S.selected.filter(id => S.groups.some(g => g.id === id));
  renderGroups();
  if (S.step === 3) renderTorrents();
  if (S.step === 4) renderPublish();
  updateNav();
}

function updateBulkBar() {
  const bar = $('bulkBar');
  if (!bar) return;
  S.selected = S.selected.filter(id => S.groups.some(g => g.id === id));
  const n = S.selected.length;
  bar.hidden = n === 0;
  if (n) {
    $('bulkCount').textContent = `已勾选 ${n} 个分组`;
    $('btnMergeSel').disabled = n < 2;
  }
  const all = $('groupCheckAll');
  if (all) {
    all.checked = S.groups.length > 0 && n === S.groups.length;
    all.indeterminate = n > 0 && n < S.groups.length;
  }
}

function mergeSelected() {
  const gs = S.selected.map(groupById).filter(Boolean);
  if (gs.length < 2) { toast('至少勾选两个分组才能合并', 'warn'); return; }

  const target = gs[0];
  const fileIds = uniq(gs.reduce((a, g) => a.concat(g.fileIds), []));
  const fs = groupFilesOf(fileIds);
  const author = commonOf(fs.map(f => f.parsed.author));
  const series = commonOf(fs.map(f => f.parsed.series));

  const withIntro = gs.filter(g => (g.intro || '').trim());
  let intro = '';
  if (withIntro.length === 1) intro = withIntro[0].intro.trim();
  else if (withIntro.length > 1) {
    intro = withIntro.map(g => `[b]《${g.title || g.name}》[/b]\n${g.intro.trim()}`).join('\n\n');
  }
  const withCover = gs.find(g => g.cover);
  const withBook = gs.find(g => g.book);

  target.fileIds = fileIds;
  target.author = author || '';
  target.series = series || '';
  const titles = uniq(fs.map(f => f.parsed.title).filter(Boolean));
  target.name = author || (titles.length ? (titles.length > 1 ? `${titles[0]} 等` : titles[0]) : '合并分组');
  target.cover = withCover ? withCover.cover : '';
  target.coverHosted = withCover ? (withCover.coverHosted || '') : '';
  target.book = withBook ? withBook.book : null;
  target.intro = intro;
  target.manual = true;
  target.edited = true;
  invalidateGroup(target);
  target.title = autoTitle(target);
  target.subtitle = autoSubtitle(target);

  S.groups = S.groups.filter(g => g === target || gs.indexOf(g) < 0);
  S.selected = [];
  sortGroups();
  afterStructureChange();
  toast(`已合并 ${gs.length} 个分组为「${target.title}」，记得重新生成种子`, 'ok');
}

function splitFilesToNewGroup(g, ids) {
  ids = ids.filter(id => g.fileIds.indexOf(id) >= 0);
  if (!ids.length) { toast('先在下面勾选要拆出的文件', 'warn'); return null; }
  const keep = g.fileIds.filter(id => ids.indexOf(id) < 0);
  if (!keep.length) { toast('不能把全部文件都拆出去：本组至少留一个文件', 'warn'); return null; }

  g.fileIds = keep;
  g.manual = true;
  invalidateGroup(g);
  g.subtitle = autoSubtitle(g);
  if (!g.edited) g.title = autoTitle(g);

  const ng = makeGroupFromFiles(ids);
  S.groups.push(ng);
  sortGroups();
  afterStructureChange();
  return ng;
}

function moveFilesTo(from, to, ids) {
  if (!from || !to || from === to) return false;
  ids = ids.filter(id => from.fileIds.indexOf(id) >= 0);
  if (!ids.length) return false;

  from.fileIds = from.fileIds.filter(id => ids.indexOf(id) < 0);
  to.fileIds = uniq(to.fileIds.concat(ids));
  [from, to].forEach(g => {
    g.manual = true;
    invalidateGroup(g);
    g.subtitle = autoSubtitle(g);
    if (!g.edited) g.title = autoTitle(g);
  });
  if (!from.fileIds.length) S.groups = S.groups.filter(g => g !== from);
  sortGroups();
  return true;
}

/* ---------------- 简介与链接 ---------------- */

/* 简介里优先用图床地址：豆瓣原图有防盗链，几个月后基本都会裂图 */
function bbCoverOf(g) {
  return String((g && (g.coverHosted || g.cover)) || '').trim();
}

function buildBbcode(g) {
  const { fs, size, formats } = groupStats(g);
  const files = fs.slice().sort((a, b) => a.relPath.localeCompare(b.relPath, 'zh-CN'));
  const list = files.slice(0, MAX_FILELIST)
    .map(f => `· ${f.relPath}  (${fmtSize(f.size)})`)
    .join('\n');
  const more = files.length > MAX_FILELIST ? `\n· … 另有 ${files.length - MAX_FILELIST} 个文件` : '';

  const vars = {
    title: g.title || g.name,
    author: g.author || '—',
    series: g.series || '—',
    formats: formats.join(' / ') || '—',
    size: fmtSize(size),
    count: String(fs.length),
    filelist: list + more,
    intro: (g.intro && g.intro.trim()) || autoIntro(g),
    cover: bbCoverOf(g),
    group: g.name,
    year: (fs[0] && fs[0].parsed.year) || '—',
    date: todayStr()
  };

  let tpl = S.settings.template || DEFAULT_TEMPLATE;
  if (!vars.cover) {
    tpl = tpl.split('\n').filter(line => !/\{cover\}/.test(line)).join('\n');
    tpl = tpl.replace(/\[img\]\s*\[\/img\]/gi, '');
  }
  let out = tpl.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  out = out.replace(/\n{3,}/g, '\n\n').trim();

  /* 封面固定放最上面：模板里没写 {cover}、或者写在别处，都统一挪到第一行 */
  if (vars.cover) {
    const re = new RegExp('\\[img(?:=[^\\]]*)?\\]\\s*' + escapeRe(vars.cover) + '\\s*\\[/img\\]', 'gi');
    out = out.replace(re, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  /* 头部：封面 → PDF 清晰度参考（截图） → 合集清单 → 模板正文 */
  const head = [];
  if (vars.cover) head.push('[img]' + vars.cover + '[/img]');
  if (g.pdfShot && g.pdfShot.url) {
    const pg = fmtInt(g.pdfShot.page || 1);
    const tot = g.pdfShot.pages ? ' / ' + fmtInt(g.pdfShot.pages) : '';
    head.push('[b]清晰度参考 · 第 ' + pg + tot + ' 页[/b]');
    head.push('[img]' + hostUrlFix(g.pdfShot.url) + '[/img]');
  }
  const setBlock = setIntroBlock(g);
  if (setBlock) head.push(setBlock);
  if (head.length) out = (head.join('\n') + '\n\n' + out).trim();
  return out;
}

/* 这个组里有没有 PDF（有就得考虑放一张清晰度截图） */
function groupIsPdf(g) {
  return groupStats(g).formats.some(f => /^pdf$/i.test(f));
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* ---- auto_feed 转载链接（协议照抄 greasyfork 424132 的 dictToString / stringToDict） ----
 *
 *   <上传页>#separator#<btoa(encodeURIComponent("键#linkstr#值#linkstr#键#linkstr#值"))>
 *
 * 脚本 stringToDict 的还原方式：先剥掉 #separator# 前缀 → atob → decodeURIComponent
 * → split('#linkstr#') → 按下标奇偶还原字典（i % 2 === 0 的是键）。
 * 所以：① 键名必须和上传页表单字段同名；② 键值必须严格交替；
 *      ③ 任何值里一旦出现 #linkstr# / #separator# 就会把整串冲垮，必须先清洗。
 */
const AF_SEP = '#separator#';
const AF_LINK = '#linkstr#';

/* .torrent 直接随链接走：base64url 后当一个自定义值带走。
 *
 * auto_feed 的「转种」确实能把 .torrent 自动挂到上传页（build_blob_from_torrent：
 * GM_xmlhttpRequest 拉 torrent_url → Blob → new File → DataTransfer → input.files），
 * 但它要的是一个能被脚本下载的 URL。我们的种子是在浏览器里现算的，没有公网地址
 * （localhost 会被 https→http 的混合内容 / 私有网络访问拦掉），写 torrent_url 只会多一次
 * 「种子文件加载失败」。所以反过来：把种子字节本身塞进链接，「一键补填」书签解码后自己挂。
 * 书签和脚本一样跑在页面里，DataTransfer 这条路是通的，也不依赖装没装油猴。
 *
 * 电子书的 .torrent 很小：200 本书 × 32KB 分片，pieces 也就几 KB，base64 之后仍是几 KB。
 * 超过 AF_TORRENT_MAX 就不塞（链接会长到几十万字符，聊天工具必截断），改回手动选文件。
 */
const AF_TORRENT_KEY = 'lyclub_torrent';
const AF_TORRENT_MAX = 150000;

function bytesToB64u(bytes) {
  let s = '';
  const STEP = 0x8000;
  for (let i = 0; i < bytes.length; i += STEP) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + STEP));
  }
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/* 脚本 dictToString 里 for..in 的真实输出顺序，这里按同一顺序产出，便于和官方链接互相对照 */
const AF_KEY_ORDER = [
  'name', 'small_descr', 'url', 'dburl', 'descr',
  'log_info', 'tracklist', 'music_type', 'music_media', 'edition_info',
  'music_name', 'music_author', 'animate_info', 'anidb', 'torrentName', 'images',
  'torrent_name', 'torrent_url', 'type',
  'source_sel', 'standard_sel', 'audio-codec_sel', 'codec_sel', 'medium_sel',
  'origin_site', 'origin_url', 'golden_torrent',
  'mediainfo_cmct', 'imgs_cmct', 'full_mediainfo', 'subtitles', 'youtube_url',
  'ptp_poster', 'comparisons', 'version_info', 'multi_mediainfo', 'labels',
  'distributor', 'region'
];

/* auto_feed 里写死的站点分类映射（源码 forward_site == 'SoulVoice' 分支）。
   脚本只认这张表：type 文本查不到就直接回落到 fallback，站点分类因此会跑偏。 */
const AF_SITE_TYPE = {
  'pt.soulvoice.club': {
    label: '聆音club',
    fallback: 409,
    dict: { '电影': 401, '剧集': 402, '动漫': 405, '综艺': 403, '音乐': 408, '纪录': 404, '体育': 409, '软件': 409, '学习': 407, '游戏': 409, 'MV': 406 }
  },
  'pterclub.net': {
    label: 'PTer',
    fallback: null,
    dict: { '电影': 401, '剧集': 404, '动漫': 403, '综艺': 405, '音乐': 406, '纪录': 402, '体育': 407, '软件': 410, '学习': 411, '书籍': 408, 'MV': 413 }
  }
};

/* ---- 聆音club「特别区 → 电子书」的上传表单 ----
 *
 * 上传页有两套分类下拉框（同一行里只能选一个）：
 *   种子区 #browsecat(name=type, data-mode=4) → 401 电影 / 402 电视剧 / … / 409 其它
 *   特别区 #specialcat(name=type, data-mode=8) → 500 电子书 / 499 有声书
 * 选了特别区，页面才会显示 mode_8 那几行：质量(source_sel/audiocodec_sel/processing_sel)、H&R、标签。
 * auto_feed 的分类表里只有种子区的 401~409，所以「电子书」这条路它永远走不到，只能靠一键补填书签。
 *
 * 电子书那三组下拉框的 name 后缀都是 [8]（mode 号）：
 *   source_sel[8]      语言  1 中文 / 2 英文 / 3 其它
 *   audiocodec_sel[8]  编码  1 AZW/AZW3 / 2 EPUB / 3 MOBI / 18 PDF / 19 Other
 *   processing_sel[8]  类别  1 历史传记 … 13 耽美
 */
const EB_MODE = 8;
const EB_TYPE_EBOOK = 500;
const EB_LANG_CN = 1;
const EB_CODEC_NAMES = { 1: 'AZW/AZW3', 2: 'EPUB', 3: 'MOBI', 18: 'PDF', 19: 'Other' };
const EB_CAT_NAMES = {
  1: '历史传记', 2: '小说文学', 3: '人文社科', 4: '励志成功', 5: '经济管理',
  6: '学习教育', 7: '生活时尚', 8: '英文原版', 9: '其它', 10: '网络小说',
  11: '轻小说', 12: '漫画', 13: '耽美'
};

/* 类别判断：越具体越靠前，命中即停；豆瓣标签优先，其次书名/丛书，最后才看简介开头 */
const EB_CAT_RULES = [
  [12, /漫画|绘本|画集|连环画|comics?|manga|graphic\s*novel/i],
  [13, /耽美|纯爱|danmei/i],
  [11, /轻小说|light\s*novel/i],
  [10, /网络小说|网文|玄幻|仙侠|修真|穿越|重生|无限流|起点|晋江|番茄小说/i],
  [1, /历史|传记|自传|回忆录|口述|人物志|史记|biography|memoir|history/i],
  [5, /经济|管理|金融|投资|理财|商业|营销|创业|职场|会计|business|econom|management|finance|invest/i],
  [4, /励志|成功学|自我管理|时间管理|情绪|习惯|自律|沟通技巧|self-?help|motivat/i],
  [6, /教育|教材|教辅|考试|考研|学习法|教学|课本|词典|textbook|education|study|exam/i],
  [7, /生活|时尚|美食|烹饪|食谱|旅行|健康|养生|家居|手工|园艺|穿搭|fashion|cook|lifestyle|travel/i],
  [3, /社科|社会|哲学|心理|政治|法律|宗教|文化|人类学|伦理|思想|philosophy|sociolog|psycholog|politic|law|religion/i],
  [2, /小说|文学|散文|诗歌|随笔|短篇|故事|名著|戏剧|novel|fiction|literature|poetry|essay/i]
];

function looksEnglish(g) {
  const t = String(g.title || g.name || '');
  const cjk = (t.match(/[\u4e00-\u9fa5]/g) || []).length;
  return cjk === 0 && /[a-z]{3}/i.test(t);
}

function ebookCatOf(g) {
  const tags = (g.book && g.book.tags) || [];
  const head = [
    tags.join(' '),
    (g.book && g.book.title) || '',
    g.title || '',
    g.series || ''
  ].filter(Boolean).join(' ');
  const scan = (blob) => {
    if (!blob) return 0;
    for (let i = 0; i < EB_CAT_RULES.length; i++) {
      if (EB_CAT_RULES[i][1].test(blob)) return EB_CAT_RULES[i][0];
    }
    return 0;
  };
  const hit = scan(head) || scan(String(g.intro || '').slice(0, 240));
  if (hit) return hit;
  if (looksEnglish(g)) return 8;
  return 9;
}

/* 编码：副标题第 4 段是「EPUB/MOBI/AZW3」，老格式是末尾 [EPUB]，两种都认；
   从后往前找，免得出版社名字里恰好带 PDF 之类。 */
function ebookCodecOf(g) {
  const sub = String(g.subtitle || '');
  const segs = sub.split('|');
  let probe = '';
  for (let i = segs.length - 1; i >= 0; i--) {
    if (/epub|pdf|mobi|azw3?|txt|docx?|djvu|fb2|chm/i.test(segs[i])) { probe = segs[i]; break; }
  }
  probe += ' ' + ((g.torrent && g.torrent.filename) || '') + ' ' + (g.name || '');
  const hit = probe.match(/epub|pdf|mobi|azw3?|txt|docx?|djvu|fb2|chm/i);
  const t = hit ? hit[0].toLowerCase() : '';
  if (t === 'epub') return 2;
  if (t === 'pdf') return 18;
  if (t === 'mobi') return 3;
  if (t === 'azw' || t === 'azw3') return 1;
  return 19;
}

function ebookPlan(g) {
  const codec = ebookCodecOf(g);
  const cat = ebookCatOf(g);
  return {
    lang: EB_LANG_CN,
    codec: codec,
    cat: cat,
    codecName: EB_CODEC_NAMES[codec] || 'Other',
    catName: EB_CAT_NAMES[cat] || '其它'
  };
}

/* 站点地址 / 上传页路径容错：允许把整条地址粘进任一个输入框 */
function normalizeTarget() {
  const st = S.settings;
  let base = String(st.siteBase || '').trim();
  let path = String(st.uploadPath || '').trim();

  if (/^https?:\/\//i.test(path)) {
    try { const u = new URL(path); base = u.origin; path = u.pathname + u.search; } catch (e) { path = '/upload.php'; }
  }
  base = base.replace(/\s+/g, '').replace(/\/+$/, '');
  const m = base.match(/^(https?:\/\/[^/]+)(\/.+)$/i);
  if (m) {                                  // 站点地址里误带了 /upload.php
    base = m[1];
    if (!path || path === '/upload.php') path = m[2];
  }
  if (!/^https?:\/\//i.test(base)) base = 'https://' + base.replace(/^\/+/, '');
  if (!/^https?:\/\/[^/]+$/i.test(base)) base = 'https://pt.soulvoice.club';
  if (!path) path = '/upload.php';
  if (!path.startsWith('/')) path = '/' + path;
  return { base, path, url: base + path };
}

function siteTypeInfo(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch (e) { return null; }
  const key = Object.keys(AF_SITE_TYPE).find(h => host === h || host.endsWith('.' + h));
  return key ? { host: key, ...AF_SITE_TYPE[key] } : null;
}

/* 空字段也必须写出去：auto_feed 在 fill_raw_info 前后会无条件执行
   raw_info.full_mediainfo.replace(...)、raw_info.tracklist.replace(...) 一类操作，
   键不存在就是 TypeError: Cannot read properties of undefined (reading 'replace')，
   整段填表直接中断。脚本自己的 dictToString() 同样是整本字典（含空值）全写。 */
function buildPayload(g) {
  const type = (g.typeValue || S.settings.typeValue || '').trim();
  const map = {
    name: g.title || g.name,
    small_descr: g.subtitle || '',
    descr: buildBbcode(g)
  };
  if (g.book && g.book.url) map.dburl = g.book.url;      // 豆瓣条目，脚本会填进「豆瓣」一栏
  if (type) map.type = type;
  if (g.torrent && g.torrent.filename) map.torrent_name = g.torrent.filename;
  /* 种子本体随链接走，书签会把它挂到上传页的文件框（见 AF_TORRENT_KEY 注释） */
  if (g.torrent && g.torrent.bytes && g.torrent.bytes.length <= AF_TORRENT_MAX) {
    map[AF_TORRENT_KEY] = bytesToB64u(g.torrent.bytes);
  }

  const rows = AF_KEY_ORDER.map(k => [k, map[k] == null ? '' : map[k]]);
  /* 电子书的「语言|编码|类别」是脚本不认识的字段，单独塞一个自定义键，
     一键补填书签读它就能把特别区那三组下拉框选对（脚本会忽略不认识的键）。 */
  const info = siteTypeInfo(normalizeTarget().url);
  if (!info || info.host === 'pt.soulvoice.club') {
    const p = ebookPlan(g);
    rows.push(['lyclub_ebook', `${p.lang}|${p.codec}|${p.cat}`]);
  }
  if (map[AF_TORRENT_KEY]) rows.push([AF_TORRENT_KEY, map[AF_TORRENT_KEY]]);
  return rows;
}

function sanitizeField(v) {
  return String(v == null ? '' : v)
    .replace(/#separator#/gi, '# separator #')
    .replace(/#linkstr#/gi, '# linkstr #');
}

function buildLink(g) {
  const t = normalizeTarget();
  const raw = buildPayload(g).map(([k, v]) => k + AF_LINK + sanitizeField(v)).join(AF_LINK);
  /* 只发 Base64：脚本自己的 dictToString() 就是这个格式。
     明文（encodeURIComponent）形式在部分脚本版本里会被 decodeURI() 留下 %23linkstr%23，
     于是脚本判定「没有 #linkstr#」→ 对含中文的串调用 atob → 抛
     InvalidCharacterError: ... contains characters outside of the Latin1 range。 */
  const payload = btoa(encodeURIComponent(raw));
  return { url: t.url + AF_SEP + payload, raw, size: (t.url + AF_SEP + payload).length, uploadUrl: t.url };
}

/* 反向解析：完全照抄脚本的 extractTransferPayload + stringToDict，用来自检链接能不能被吃下 */
function parseAutoFeedLink(url) {
  let s = String(url || '').trim();
  try { const u = new URL(s); if (u.hash) s = decodeURIComponent(u.hash); } catch (e) { /* 不是合法 URL 就按原串处理 */ }
  const i = s.indexOf(AF_SEP);
  if (i >= 0) s = s.slice(i + AF_SEP.length).trim();
  s = s.replace(/^[?&=]+/, '');
  try { const dec = decodeURIComponent(s); if (dec.includes(AF_LINK)) s = dec; } catch (e) { /* 保持原样 */ }
  /* 旧版脚本用 decodeURI() 解地址：%23 不会被还原，于是 #linkstr# 变成 %23linkstr%23，
     再被当成「没有分隔符」的串去 atob。这里把它还原回来，保证自检和书签都不被这种链接骗到。 */
  for (let round = 0; round < 2 && !s.includes(AF_LINK); round++) {
    const alt = s.replace(/%23linkstr%23/gi, AF_LINK);
    if (alt === s) break;
    s = alt;
  }
  if (!s.includes(AF_LINK)) {
    const m = s.match(/^[A-Za-z0-9+/=]+/);
    if (m) s = m[0];
    try { s = decodeURIComponent(atob(s)); } catch (e) { return {}; }
  }
  const arr = s.split(AF_LINK);
  const out = {};
  for (let k = 0; k < arr.length; k += 2) out[arr[k]] = arr[k + 1] == null ? '' : arr[k + 1];
  return out;
}

/* 链接体检：把「脚本会怎么吃这条链接」直接摆到界面上 */
function linkDiagnostics(g, link) {
  const parsed = parseAutoFeedLink(link.url);
  const info = siteTypeInfo(link.url);
  const allKeys = Object.keys(parsed);
  const keys = allKeys.filter(k => String(parsed[k]).trim() !== '');
  const emptyCount = allKeys.length - keys.length;
  const issues = [];
  const type = (parsed.type || '').trim();

  if (!parsed.name) issues.push({ level: 'err', text: '缺少 name：上传页标题不会被填写。' });
  if (!parsed.descr) issues.push({ level: 'err', text: '缺少 descr：上传页简介不会被填写。' });
  if (isPublished(g)) {
    issues.push({ level: 'warn', text: '这一组已标记为「已发布」：站点上应该已经有同一个种子了，确认不再重复发就行；如果上次没发成功，点「✓ 已发布」取消标记再发。' });
  }

  if (info) {
    if (!type) {
      issues.push({ level: 'warn', text: `未指定分类：auto_feed 会把「${info.label}」分类直接设成 ${info.fallback}（其它），打开后请手动选。` });
    } else if (!Object.prototype.hasOwnProperty.call(info.dict, type)) {
      issues.push({ level: 'warn', text: `auto_feed 内置的「${info.label}」分类表里没有「${type}」，脚本会回落到 ${info.fallback}。点「一键补填」书签可以改成特别区的电子书，不用手动点。` });
    }
  } else {
    issues.push({ level: 'warn', text: '站点不在 auto_feed 内置分类表里，脚本无法预判分类，需手动选择。' });
  }
  if (!g.torrent) {
    issues.push({ level: 'warn', text: '还没生成种子：编辑分组里点「生成种子」后，.torrent 会一起写进链接，书签会自动挂到上传页的文件框。' });
  } else if (!parsed[AF_TORRENT_KEY]) {
    issues.push({ level: 'warn', text: `种子 ${fmtSize((g.torrent.bytes || []).length)}，超过 ${fmtSize(AF_TORRENT_MAX)} 不写进链接（链接会过长），打开上传页后请手动选这个 .torrent。` });
  } else {
    issues.push({ level: 'info', text: `链接里带了种子（${fmtSize((g.torrent.bytes || []).length)}）：点「一键补填」书签会把它自动挂到上传页的文件框。` });
  }
  if (groupIsPdf(g) && !(g.pdfShot && g.pdfShot.url)) {
    issues.push({
      level: 'warn',
      text: '这本是 PDF：点卡片上的「随机截图」（或工具栏「补齐清晰度图」），会直接从 PDF 正文抽一页原图放进简介，下载的人能判断清晰度。'
    });
  } else if (g.pdfShot && g.pdfShot.url && !hostUrlComplete(g.pdfShot.url)) {
    issues.push({
      level: 'warn',
      text: '简介里的清晰度截图地址看起来不完整（缺文件名/扩展名，可能是以前的版本被空格截断了）：再点一次「换一张截图」就好。'
    });
  }
  if (g.cover && !g.coverHosted) {
    issues.push({ level: 'warn', text: '简介顶部的封面还是豆瓣原图：豆瓣有防盗链，时间久了会失效，建议点「转存封面」传到你自己的图床。' });
  }
  if (!info || info.host === 'pt.soulvoice.club') {
    const p = ebookPlan(g);
    issues.push({
      level: 'info',
      text: `一键补填会选：特别区 → 电子书 · 中文 · ${p.codecName} · ${p.catName}`
        + `（编码取自副标题第 4 段的文件格式，类别按豆瓣标签判断；猜得不准就在上传页直接改下拉框）。`
    });
    issues.push({
      level: 'info',
      text: '不带 torrent_url / origin_site：auto_feed 的转种分支要一个它自己能下载的 .torrent 地址，'
        + '我们的种子是本地现算的、没有公网 URL，所以改成把种子字节塞进链接（lyclub_torrent），由「一键补填」书签挂到文件框。'
    });
  }
  if (link.size > 60000) issues.push({ level: 'warn', text: `链接 ${fmtInt(link.size)} 字符（含种子）：浏览器地址栏放得下，但个别聊天工具会截断，必要时改用「下载 .torrent」手动选。` });
  const bad = keys.filter(k => /#linkstr#|#separator#/i.test(parsed[k]));
  if (bad.length) issues.push({ level: 'err', text: `字段 ${bad.join('、')} 里混入了分隔符，已被清洗。` });

  return { parsed, keys, emptyCount, issues, info };
}

/* 设置面板里的实时预览：把最终拼接地址和脚本的分类映射摆出来 */
function updateTargetPreview() {
  const el = $('setLinkPreview');
  if (!el) return;
  const t = normalizeTarget();
  const info = siteTypeInfo(t.url);
  const cur = String(S.settings.typeValue || '').trim();
  const lines = [`实际拼接 → ${t.url}`];
  if (info) {
    const dictKeys = Object.keys(info.dict);
    lines.push(`脚本内置「${info.label}」分类：${dictKeys.join(' / ')}`);
    if (cur && !dictKeys.includes(cur)) {
      lines.push(`⚠ 「${cur}」不在上表，脚本会把分类设成 ${info.fallback}，打开上传页后需手动选。`);
    } else if (!cur) {
      lines.push(`⚠ 未填分类时，脚本会把分类设成 ${info.fallback}。`);
    }
  } else {
    lines.push('该站点不在 auto_feed 内置分类表里，分类需手动选择。');
  }
  el.textContent = lines.join('\n');
}

/* 第 3 步顶部的配置摘要：设置都挪进了弹窗，这里只显示当前生效的值 */
function fmtPiece(v) {
  const n = Number(v) || 0;
  if (!n) return '自动分片';
  return n >= 1048576 ? (n / 1048576) + ' MB' : Math.round(n / 1024) + ' KB';
}

/* 根目录名留空＝按导入的顶层文件夹名自动来；把自动值挂在 placeholder 上 */
function updateRootPlaceholder() {
  const el = $('setRootName');
  if (!el) return;
  el.placeholder = `自动：${S.rootName || '电子书'}`;
}

function renderSettingsSummary() {
  const st = S.settings || {};
  const siteEl = $('sumSite');
  if (siteEl) {
    const t = normalizeTarget();
    siteEl.textContent = String(t.url).replace(/^https?:\/\//, '');
    siteEl.title = t.url;
  }
  const typeEl = $('sumType');
  if (typeEl) {
    const cur = String(st.typeValue || '').trim();
    typeEl.textContent = cur || '未填（会用脚本兜底值）';
    typeEl.classList.toggle('warn', !cur);
  }
  const seedEl = $('sumSeed');
  if (seedEl) {
    seedEl.textContent = [
      seedRootName(),
      fmtPiece(st.piece),
      st.privateFlag ? '私有' : '非私有'
    ].join(' · ');
  }
  const lskyEl = $('sumLsky');
  if (lskyEl) {
    const ok = lskyConfigured();
    lskyEl.textContent = ok ? '已配置' : '未配置（封面用豆瓣原图）';
    lskyEl.classList.toggle('warn', !ok);
  }
}

/* ---------------- 设置弹窗 ---------------- */

const SET_TABS = ['site', 'torrent', 'lsky', 'douban'];

function showSettingsTab(name) {
  const tab = SET_TABS.includes(name) ? name : 'site';
  document.querySelectorAll('#setTabs .set-tab').forEach((b) => {
    b.classList.toggle('is-active', b.dataset.tab === tab);
  });
  document.querySelectorAll('#settingsMask .set-pane').forEach((p) => {
    p.hidden = p.dataset.pane !== tab;
  });
}

function openSettings(tab) {
  renderSettingsSummary();
  updateTargetPreview();
  showSettingsTab(tab || 'site');
  $('settingsMask').hidden = false;
}

function closeSettings() {
  $('settingsMask').hidden = true;
  renderSettingsSummary();
}

/* 一键补填书签：不依赖 auto_feed。
 *
 * 为什么需要它：脚本里 forward_site == 'SoulVoice' 的分支只写了种子区的分类下拉框
 * （browsecat / medium_sel / codec_sel / standard_sel / team_sel），内置分类表里也没有「书籍」，
 * type=书籍 会落到 409（其它）。而这本书要发的是「特别区 → 电子书」，
 * 上传页为此准备了另一套下拉框：specialcat=500，以及 mode_8 那几行的
 *   source_sel[8] 语言 / audiocodec_sel[8] 编码 / processing_sel[8] 类别。
 * 脚本一律不管这些，所以「打开链接 → 自动填表」这条链路在这个站上天生缺一大块。
 *
 * 这个书签把 stringToDict 的逻辑复刻了一遍，自己解析地址栏里的 payload，然后：
 *   ① 分类：特别区 → 电子书（并把种子区退回「请选择」，再把 mode_8 的行显示出来）；
 *   ② 语言：中文；
 *   ③ 编码：读副标题里那段文件格式（EPUB/MOBI/AZW3/PDF）；
 *   ④ 类别：读链接里的 lyclub_ebook（由豆瓣标签推出来），没有就按书名/简介关键词猜；
 *   ⑤ 标题 / 副标题 / 豆瓣 / 简介照写；
 *   ⑥ 种子：链接里的 lyclub_torrent 是 .torrent 的 base64url，解码成 File 后经 DataTransfer
 *      塞进上传页的 file input —— 这一点 auto_feed 的「转种」也能做，但它要 torrent_url 去下载，
 *      我们的种子是在浏览器里现算的、没有公网 URL，所以自己带字节更靠谱。
 * 数据全部来自地址栏，所以同一个书签对每一本书都通用，不用重新拖。
 */
function buildFillBookmarklet() {
  const code = 'javascript:' + [
    String.raw`(function(){`,
    String.raw`function p(s){try{var u=new URL(s);if(u.hash)s=decodeURIComponent(u.hash)}catch(e){}`,
    String.raw`var i=s.indexOf("#separator#");if(i>=0)s=s.slice(i+11).trim();s=s.replace(/^[?&=]+/,"");`,
    String.raw`try{var d=decodeURIComponent(s);if(d.indexOf("#linkstr#")>=0)s=d}catch(e){}`,
    String.raw`if(s.indexOf("#linkstr#")<0){var s2=s.replace(/%23linkstr%23/gi,"#linkstr#");if(s2.indexOf("#linkstr#")>=0)s=s2}`,
    String.raw`if(s.indexOf("#linkstr#")<0){var m=s.match(/^[A-Za-z0-9+/=]+/);if(m)s=m[0];try{s=decodeURIComponent(atob(s))}catch(e){return null}}`,
    String.raw`var a=s.split("#linkstr#"),o={};for(var k=0;k<a.length;k+=2)o[a[k]]=a[k+1]==null?"":a[k+1];return o}`,
    String.raw`var r=p(location.href);`,
    String.raw`if(!r||!r.name){alert("地址栏里没有 auto_feed 数据：\n请确认 #separator# 后面的内容没被截断（有的聊天工具会把长链接截短）");return}`,
    String.raw`function Q(n){var e=document.querySelector('select[name="'+n+'"]');if(e)return e;`,
    String.raw`var b=n.split("[")[0],l=document.querySelectorAll('select[name^="'+b+'["]');return l.length?l[l.length-1]:null}`,
    String.raw`function O(e,w,v){if(!e)return null;var os=e.options||[],i;for(i=0;i<os.length;i++){if(v!=null&&String(os[i].value)===String(v))return os[i]}`,
    String.raw`if(w)for(i=0;i<os.length;i++){if(os[i].text.replace(/\s/g,"").indexOf(w)>-1)return os[i]}return null}`,
    String.raw`function F(e){if(!e)return;try{e.dispatchEvent(new Event("change",{bubbles:true}))}catch(x){}}`,
    String.raw`function S(e,o){if(!e||!o)return 0;e.value=o.value;F(e);return 1}`,
    String.raw`function T(e){return e&&e.options&&e.options[e.selectedIndex]?e.options[e.selectedIndex].text:"—"}`,
    /* ① 分类：特别区 → 电子书。别的站点（比如 PTer）没有这个选项，就完全不碰它的分类 */
    String.raw`var sc=document.getElementById("specialcat")||Q("specialcat"),eo=sc?O(sc,"电子书","500"):null,ok=0,j,oo;`,
    String.raw`if(!eo){var ss=document.querySelectorAll("select");for(j=0;j<ss.length;j++){oo=O(ss[j],"电子书","500");if(oo){sc=ss[j];eo=oo;break}}}`,
    String.raw`var md="8";if(eo){var bc=document.getElementById("browsecat")||Q("type"),z;`,
    String.raw`if(bc&&bc!==sc){z=O(bc,null,"0");if(z){bc.value=z.value;F(bc)}}`,
    String.raw`ok=S(sc,eo);md=(sc&&sc.getAttribute("data-mode"))||"8";`,
    /* 显式写 table-row：有的主题把 .mode_8 藏在 CSS 里，清空 style 也显示不出来 */
    String.raw`var rs=document.querySelectorAll('tr[class*="mode_"]'),q;`,
    String.raw`for(q=0;q<rs.length;q++){var tr=rs[q];tr.style.display=(" "+tr.className+" ").indexOf(" mode_"+md+" ")>-1?"table-row":"none"}}`,
    String.raw`var plan=String(r.lyclub_ebook||"").split("|"),sm=String(r.small_descr||"");`,
    String.raw`var sg=sm.split("|"),fmt="",yy;for(yy=sg.length-1;yy>=0;yy--){if(/epub|pdf|mobi|azw3?|txt|docx?/i.test(sg[yy])){fmt=sg[yy];break}}`,
    String.raw`if(!fmt){fmt=(sm.match(/\[([^\]]+)\]\s*$/)||[])[1]||""}`,
    String.raw`var lang=parseInt(plan[0],10)||1,codec=parseInt(plan[1],10),cat=parseInt(plan[2],10);`,
    String.raw`if(!codec){var f=(fmt+" "+(r.torrent_name||"")+" "+(r.name||"")).match(/epub|pdf|mobi|azw3?/i);`,
    String.raw`f=f?f[0].toLowerCase():"";codec=f==="epub"?2:f==="pdf"?18:f==="mobi"?3:(f.indexOf("azw")===0?1:19)}`,
    String.raw`if(!cat){var B=[r.name,sm,String(r.descr||"").slice(0,300),r.dburl].join(" ");`,
    String.raw`var C=[[12,"漫画|绘本|画集"],[13,"耽美"],[11,"轻小说"],[10,"网络小说|玄幻|仙侠|修真|网文"],[1,"历史|传记|回忆录|自传"],`,
    String.raw`[5,"经济|管理|金融|投资|理财|商业|营销"],[4,"励志|成功学|自我管理"],[6,"教育|教材|考试|教辅"],`,
    String.raw`[7,"生活|时尚|美食|旅行|健康|养生"],[3,"社科|社会|哲学|心理|政治|法律|宗教"],[2,"小说|文学|散文|诗歌"]];`,
    String.raw`for(var x=0;x<C.length;x++){if(new RegExp(C[x][1]).test(B)){cat=C[x][0];break}}`,
    String.raw`if(!cat){var z2=String(r.name||"");cat=(z2.replace(/[^\u4e00-\u9fa5]/g,"").length===0&&/[a-z]{3}/i.test(z2))?8:9}}`,
    String.raw`var lSel=ok?Q("source_sel["+md+"]"):null,cSel=ok?Q("audiocodec_sel["+md+"]"):null,kSel=ok?Q("processing_sel["+md+"]"):null;`,
    String.raw`S(lSel,O(lSel,"中文",lang));S(cSel,O(cSel,null,codec));S(kSel,O(kSel,null,cat));`,
    /* ④ 文本字段 */
    String.raw`function set(n,v){if(v==null||v==="")return;var e=document.getElementsByName(n)[0]||document.getElementById(n);if(!e)return;`,
    String.raw`try{var pr=e.tagName==="TEXTAREA"?HTMLTextAreaElement:HTMLInputElement;var d=Object.getOwnPropertyDescriptor(pr.prototype,"value");`,
    String.raw`if(d&&d.set){d.set.call(e,v)}else{e.value=v}}catch(err){e.value=v}`,
    String.raw`F(e);try{e.dispatchEvent(new Event("input",{bubbles:true}))}catch(x){}}`,
    String.raw`set("name",r.name);set("small_descr",r.small_descr);set("descr",r.descr);set("dburl",r.dburl);`,
    String.raw`if(r.dburl)set("pt_gen",r.dburl);`,
    /* ⑤ 种子：base64url → File → DataTransfer → input.files（和 auto_feed 挂图的做法一样） */
    String.raw`function b64(s){s=String(s||"").replace(/-/g,"+").replace(/_/g,"/");while(s.length%4)s+="=";return atob(s)}`,
    String.raw`var tg=-9,tname=String(r.torrent_name||"ebook.torrent");`,
    String.raw`if(r.lyclub_torrent){try{var bb=b64(r.lyclub_torrent),uu=new Uint8Array(bb.length),ii;`,
    String.raw`for(ii=0;ii<bb.length;ii++)uu[ii]=bb.charCodeAt(ii);`,
    String.raw`var fl=new File([uu],tname,{type:"application/x-bittorrent"}),dt=new DataTransfer();dt.items.add(fl);`,
    String.raw`var ti=document.getElementById("torrent")||document.querySelector('input[type=file][name=file]')||document.querySelector('input[type=file]');`,
    String.raw`if(!ti){tg=-2}else{try{ti.files=dt.files}catch(e6){}tg=(ti.files&&ti.files.length)?1:-1;if(tg===1)F(ti)}}catch(e5){tg=-3}}`,
    String.raw`var ts=tg===1?"已自动挂上 "+tname:(tg===-2?"页面上没找到文件框，请手动选":"链接里没带种子，请手动选");`,
    String.raw`alert("已补填："+r.name+"\n\n分类："+(ok?T(sc)+"（特别区）":"这个站没有「电子书」，沿用脚本给的分类")+(ok?"\n语言："+T(lSel)+"　编码："+T(cSel)+"　类别："+T(kSel):"")+"\n简介："+(r.descr||"").length+" 字\n种子："+ts+"\n\n看一眼没问题就点发布。");`,
    String.raw`})();`
  ].join('');
  return code;
}

function updateCatHelper() {
  const box = $('catHelper');
  if (!box) return;
  const info = siteTypeInfo(normalizeTarget().url);
  const type = String(S.settings.typeValue || '').trim() || '书籍';
  const inTable = !!info && Object.prototype.hasOwnProperty.call(info.dict, type);
  const isSoul = !info || info.host === 'pt.soulvoice.club';

  box.hidden = false;
  const why = $('catHelperWhy');
  if (why) {
    /* 这里用 innerHTML 是为了保留 <code> 样式；type 来自设置，先转义 */
    why.innerHTML = isSoul
      ? 'auto_feed 的聆音分类表里没有电子书，脚本最多把分类停在 409（其它）。'
        + '点这个书签，它会把分类改成 <code>特别区 → 电子书</code>，顺手选好 '
        + '<code>语言=中文</code>、<code>编码=副标题里的文件格式</code>、<code>类别=按豆瓣标签判断</code>。'
      : inTable
        ? `脚本内置分类表里有「<code>${esc(type)}</code>」，打开链接后如果标题/简介没填上（脚本没跑、版本不符或报错），点它兜底。`
        : `auto_feed 给「${esc(info ? info.label : '该站')}」写死的分类表里没有「<code>${esc(type)}</code>」，`
          + `脚本会把分类停在 ${esc(String(info ? info.fallback : '默认'))}（其它），需要点它补全。`;
  }
  const code = buildFillBookmarklet();
  const a = $('catBookmarklet');
  a.setAttribute('href', code);
  a.dataset.code = code;
  $('btnCopyCat').dataset.code = code;
}

/* ---------------- 图床：封面转存（兰空图床 v1） ----------------
 *
 * 简介最上面那张图就是封面。豆瓣图片有防盗链 + 会失效，所以把图片上传到
 * 自己的图床再引用，是最稳的做法：
 *   1. 右上角「设置 → 图床」里填「兰空图床 API 地址」和「API 令牌」；
 *   2. 第 4 步点「转存封面到图床」（或卡片 / 抽屉里的同名按钮）；
 *   3. 转存成功后简介里的 [img] 会自动换成图床地址。
 *
 * 上传走本地服务 /api/lsky：浏览器直连图床会被 CORS 拦住，
 * 令牌只在本机浏览器和本地服务之间传递。
 */

const HOST_CACHE_KEY = 'lyclub.hosted.v1';

function hostCache() {
  try { return JSON.parse(localStorage.getItem(HOST_CACHE_KEY) || '{}') || {}; } catch (e) { return {}; }
}

function saveHostCache(obj) {
  try { localStorage.setItem(HOST_CACHE_KEY, JSON.stringify(obj)); } catch (e) { /* 忽略配额错误 */ }
}

function lskyConfigured() {
  return !!(String(S.settings.lskyApi || '').trim() && String(S.settings.lskyToken || '').trim());
}

async function lskyRequest(payload) {
  if (!/^https?:/i.test(location.protocol)) {
    throw new Error('图床转存需要本地服务，请用「启动」脚本打开');
  }
  let r;
  try {
    r = await fetch('/api/lsky', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch (e) {
    throw new Error('连不上本地服务，请用「启动」脚本打开');
  }
  let j = null;
  try { j = await r.json(); } catch (e) { /* 非 JSON */ }
  if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || ('上传失败（HTTP ' + r.status + '）'));
  /* 兜底：老版本本地服务可能把带空格的地址截断，也可能返回含空格的地址。
     地址里的空格按 %20 处理，这样 [img] 标签和浏览器都能正确取到图。 */
  if (j.url) j.url = hostUrlFix(j.url);
  return j;
}

function hostUrlFix(u) {
  return String(u || '').trim().replace(/ /g, '%20');
}

/* 图床地址是否「看起来是完整的」：截断的地址通常缺文件名和扩展名 */
function hostUrlComplete(u) {
  const s = String(u || '').trim();
  if (!/^https?:\/\//i.test(s)) return false;
  return /\.[a-z0-9]{2,5}(\?|#|$)/i.test(s);
}

function makeTestPng() {
  const c = document.createElement('canvas');
  c.width = 48; c.height = 48;
  const x = c.getContext('2d');
  x.fillStyle = '#3b5bdb';
  x.fillRect(0, 0, 48, 48);
  x.fillStyle = '#ffffff';
  x.font = 'bold 15px sans-serif';
  x.textAlign = 'center';
  x.textBaseline = 'middle';
  x.fillText('LY', 24, 25);
  return c.toDataURL('image/png');
}

/* 图床没配置时统一用这句提示，所有入口保持一致 */
const LSKY_HINT = '先在右上角「设置 → 图床」里填好兰空图床地址与令牌';

/* 转存单张封面；同一张图只上传一次（localStorage 里按原图地址缓存） */
async function hostOneCover(g) {
  const src = String(g.cover || '').trim();
  if (!src) throw new Error('这个分组还没有封面');
  if (!lskyConfigured()) throw new Error(LSKY_HINT);
  const cache = hostCache();
  if (cache[src]) { g.coverHosted = cache[src]; return cache[src]; }
  const j = await lskyRequest({
    api: String(S.settings.lskyApi).trim(),
    token: String(S.settings.lskyToken).trim(),
    url: src
  });
  cache[src] = j.url;
  saveHostCache(cache);
  g.coverHosted = j.url;
  return j.url;
}

async function hostAllCovers() {
  if (!lskyConfigured()) { toast(LSKY_HINT, 'warn'); return; }
  const todo = S.groups.filter(g => String(g.cover || '').trim() && !g.coverHosted);
  if (!todo.length) { toast('没有需要转存的封面（都已经转存或还没有封面）', 'ok'); return; }

  const btn = $('btnHostAll');
  const old = btn.textContent;
  btn.disabled = true;
  let ok = 0, fail = 0, lastErr = '';
  for (let i = 0; i < todo.length; i++) {
    btn.textContent = `转存中 ${i + 1}/${todo.length}`;
    try {
      await hostOneCover(todo[i]);
      ok++;
    } catch (e) {
      fail++;
      lastErr = e && e.message ? e.message : String(e);
    }
    await new Promise(r => setTimeout(r, 200));
  }
  btn.disabled = false;
  btn.textContent = old;
  renderPublish();
  if (S.activeGid) updateCoverUI();
  if (fail) toast(`转存完成：成功 ${ok} 个，失败 ${fail} 个（${lastErr}）`, 'err');
  else toast(`已转存 ${ok} 张封面到图床`, 'ok');
}

/* 批量补封面：按书名在豆瓣搜索，只取第一张封面，不动标题和简介。
 * 一组一次请求、间隔 1.3 秒以上，失败 5 次就停，尽量不触发豆瓣风控。 */
function coverQueryOf(g) {
  const p = (groupStats(g).fs[0] || {}).parsed || {};
  return String(p.title || g.name || g.title || '')
    .replace(/[（(][^（()）]{0,20}[)）]\s*$/, ' ')
    .trim();
}

function upscaleCover(url) {
  return String(url || '').replace(/\/(s|m|small)\/public\//, '/l/public/');
}

async function batchFetchCovers() {
  if (!proxyReady()) { toast('抓封面需要本地抓取服务，请用「启动」脚本打开', 'warn'); return; }
  const todo = S.groups.filter(g => !g.cover && coverQueryOf(g));
  if (!todo.length) { toast('没有缺封面的分组（或分组没有可用书名）', 'ok'); return; }

  const max = Math.min(todo.length, 60);
  if (!confirm(`将按书名在豆瓣依次搜索封面，最多处理 ${max} 组，每组间隔约 1.5 秒。\n豆瓣可能限流，失败的分组可以稍后再试；已有封面不会被覆盖。继续吗？`)) return;

  const btn = $('btnFetchCovers');
  const old = btn.textContent;
  btn.disabled = true;
  let ok = 0, fail = 0, streak = 0;

  for (let i = 0; i < max; i++) {
    const g = todo[i];
    btn.textContent = `抓封面 ${i + 1}/${max}`;
    try {
      /* 封面只有联想接口带，所以这里用它（搜索页没有缩略图），拿不到再退回搜索页的第一本 */
      let list = await doubanSuggest(coverQueryOf(g)).catch(() => []);
      if (!list.some(x => x.cover)) list = await doubanSearch(coverQueryOf(g)).catch(() => []);
      const hit = list.find(x => x.cover);
      if (hit) {
        g.cover = upscaleCover(hit.cover);
        g.edited = true;
        ok++;
        streak = 0;
      } else { fail++; streak++; }
    } catch (e) {
      fail++; streak++;
    }
    if (streak >= 5) { toast('连续多次失败，可能被豆瓣限流了，先停一下', 'warn'); break; }
    await new Promise(r => setTimeout(r, 1300 + Math.random() * 500));
  }

  btn.disabled = false;
  btn.textContent = old;
  renderPublish();
  toast(`封面抓取完成：成功 ${ok} 组，失败或无结果 ${fail} 组`, ok ? 'ok' : 'warn');
}

function setLskyState(text, isErr) {  const el = $('lskyState');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'lsky-state' + (isErr ? ' err' : text ? ' ok' : '');
}

async function lskyTest() {
  const api = $('setLskyApi').value.trim();
  const token = $('setLskyToken').value.trim();
  S.settings.lskyApi = api;
  S.settings.lskyToken = token;
  saveSettings();
  if (!api || !token) { toast('先填图床地址和 API 令牌', 'warn'); return; }

  const btn = $('btnLskyTest');
  btn.disabled = true;
  setLskyState('正在上传测试图…');
  try {
    const j = await lskyRequest({ api, token, data: makeTestPng(), filename: 'lyclub-test.png' });
    setLskyState('连接正常：' + j.url);
    toast('图床连接正常', 'ok');
  } catch (e) {
    setLskyState('失败：' + (e.message || e), true);
    toast('图床测试失败：' + (e.message || e), 'err');
  } finally {
    btn.disabled = false;
    renderSettingsSummary();
  }
}


/* ---------------- 豆瓣登录态（Cookie） ----------------
 *
 * 豆瓣对「异常 IP」会 302 到 sec.douban.com 并提示「有异常请求从你的 IP 发出」，
 * 不带登录态抓什么都失败。这里两条路：
 *   1. 点「用浏览器登录豆瓣」→ 本地服务拉起一个独立 Chrome/Edge → 用户登录一次
 *      → 通过 CDP 把 douban.com 的 cookie 读回来（不用碰 F12）
 *   2. 自己从浏览器复制 Cookie 粘进来
 * 拿到的 cookie 存在 localStorage，proxyFetch 每次请求都带上（X-Lyclub-Cookie）。
 */

const DB_LOGIN = { timer: 0, busy: false, deadline: 0 };

function setDoubanState(text, kind) {
  const el = $('doubanState');
  if (!el) return;
  el.textContent = text || '';
  /* kind: true/'err' 红字；'wait' 灰字（正在等登录）；默认绿字（成功） */
  const cls = (kind === true || kind === 'err') ? ' err' : (kind === 'wait' ? '' : (text ? ' ok' : ''));
  el.className = 'lsky-state' + cls;
}

function doubanStateSummary() {
  const ck = doubanCookie();
  if (!ck) return '未导入 Cookie（豆瓣要求登录时会抓不到）';
  const logged = /dbcl2=/.test(ck);
  return logged
    ? `已导入登录态 Cookie（${ck.split(';').filter(Boolean).length} 项）`
    : '已导入 Cookie，但里面没有 dbcl2：可能没登录，抓取仍会被拦';
}

async function dbApi(action) {
  const r = await fetch('/api/douban-login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: action })
  });
  let j = null;
  try { j = await r.json(); } catch (e) { j = null; }
  if (!r.ok || !j) throw new Error(`本地服务没有响应（HTTP ${r.status}）：用「启动」脚本或 exe 打开才能自动导入`);
  return j;
}

function stopDoubanPoll() {
  if (DB_LOGIN.timer) clearTimeout(DB_LOGIN.timer);
  DB_LOGIN.timer = 0;
  DB_LOGIN.busy = false;
  const b = $('btnDbLogin');
  if (b) { b.disabled = false; b.textContent = '用浏览器登录豆瓣，自动导入 Cookie'; }
}

async function doubanLoginFlow() {
  if (DB_LOGIN.busy) return;
  if (!/^https?:/i.test(location.protocol)) {
    toast('自动导入 Cookie 需要本地服务，请用「启动」脚本或 exe 打开', 'warn');
    return;
  }
  DB_LOGIN.busy = true;
  const btn = $('btnDbLogin');
  if (btn) { btn.disabled = true; btn.textContent = '等待登录…'; }
  try {
    const j = await dbApi('start');
    if (!j.ok) throw new Error(j.error || '启动浏览器失败');
    setDoubanState('已打开豆瓣登录窗口：登录完成后会自动导入（也可以登录后点「测试豆瓣连接」）', 'wait');
    DB_LOGIN.deadline = Date.now() + 5 * 60 * 1000;
    pollDoubanLogin();
  } catch (e) {
    stopDoubanPoll();
    setDoubanState('失败：' + (e.message || e), true);
    toast('自动导入 Cookie 失败：' + (e.message || e), 'err');
  }
}

async function pollDoubanLogin() {
  if (!DB_LOGIN.busy) return;
  if (Date.now() > DB_LOGIN.deadline) {
    stopDoubanPoll();
    setDoubanState('等了 5 分钟还没读到登录态：登录后再点一次「用浏览器登录豆瓣」，或手动粘贴 Cookie', true);
    return;
  }
  try {
    const j = await dbApi('poll');
    if (j.ok && j.logged && j.cookie) {
      setDoubanCookie(j.cookie);
      stopDoubanPoll();
      if ($('setDoubanCookie')) $('setDoubanCookie').value = j.cookie;
      doubanBlockNotified = false;
      setDoubanState('已导入登录态 Cookie（' + j.count + ' 项），现在可以抓豆瓣了');
      updatePgBadge();
      toast('豆瓣 Cookie 已导入，可以抓简介了', 'ok');
      return;
    }
    if (j.ok && !j.logged) setDoubanState('已连上登录窗口，还没读到登录态：请在那个窗口里完成登录（扫码或账号）…', 'wait');
    else if (j.waiting) setDoubanState('浏览器正在启动…', 'wait');
    else if (j.error) setDoubanState('读取失败：' + j.error, true);
  } catch (e) {
    /* 轮询期间偶发失败不打断，下一轮再说 */
  }
  DB_LOGIN.timer = setTimeout(pollDoubanLogin, 1800);
}

async function doubanTest() {
  const btn = $('btnDbTest');
  const ck = doubanCookie();
  if (btn) btn.disabled = true;
  setDoubanState('正在试抓豆瓣条目…', 'wait');
  try {
    const html = await proxyFetch('https://book.douban.com/subject/3011123/');
    if (/v:itemreviewed|subject\//.test(html)) {
      setDoubanState(ck ? '抓取正常（用的是你导入的 Cookie）' : '抓取正常（没带 Cookie 也能通，说明当前 IP 没被拦）');
      toast('豆瓣抓取正常', 'ok');
    } else {
      setDoubanState('抓回来的不是条目页，可能被重定向了', true);
    }
  } catch (e) {
    setDoubanState('抓取失败：' + (e.message || e), true);
  } finally {
    if (btn) btn.disabled = false;
  }
}



/* ---------------- SHA-1 / Bencode ---------------- */

let subtleOK = null;

function sha1Bytes(bytes) {
  const ml = bytes.length;
  const total = Math.ceil((ml + 9) / 64) * 64;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[ml] = 0x80;
  const dv = new DataView(buf.buffer);
  const bits = ml * 8;
  dv.setUint32(total - 8, Math.floor(bits / 4294967296));
  dv.setUint32(total - 4, bits >>> 0);

  let h0 = 0x67452301, h1 = 0xEFCDAB89, h2 = 0x98BADCFE, h3 = 0x10325476, h4 = 0xC3D2E1F0;
  const w = new Uint32Array(80);

  for (let i = 0; i < total; i += 64) {
    for (let j = 0; j < 16; j++) w[j] = dv.getUint32(i + j * 4);
    for (let j = 16; j < 80; j++) {
      const n = w[j - 3] ^ w[j - 8] ^ w[j - 14] ^ w[j - 16];
      w[j] = (n << 1) | (n >>> 31);
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let j = 0; j < 80; j++) {
      let fn, k;
      if (j < 20) { fn = (b & c) | ((~b) & d); k = 0x5A827999; }
      else if (j < 40) { fn = b ^ c ^ d; k = 0x6ED9EBA1; }
      else if (j < 60) { fn = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
      else { fn = b ^ c ^ d; k = 0xCA62C1D6; }
      const t = (((a << 5) | (a >>> 27)) + fn + e + k + w[j]) >>> 0;
      e = d; d = c; c = ((b << 30) | (b >>> 2)) >>> 0; b = a; a = t;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
  }

  const out = new Uint8Array(20);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, h0); odv.setUint32(4, h1); odv.setUint32(8, h2);
  odv.setUint32(12, h3); odv.setUint32(16, h4);
  return out;
}

async function sha1(bytes) {
  if (subtleOK === null) {
    subtleOK = !!(window.crypto && window.crypto.subtle && typeof window.crypto.subtle.digest === 'function');
  }
  if (subtleOK) {
    try {
      const buf = await window.crypto.subtle.digest('SHA-1', bytes);
      return new Uint8Array(buf);
    } catch (e) {
      subtleOK = false;
    }
  }
  return sha1Bytes(bytes);
}

function toHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

function concatBytes(list) {
  const len = list.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(len);
  let off = 0;
  list.forEach(b => { out.set(b, off); off += b.length; });
  return out;
}

const TE = new TextEncoder();

function bencode(obj) {
  const chunks = [];
  const walk = (o) => {
    if (o === null || o === undefined) { chunks.push(TE.encode('0:')); return; }
    if (typeof o === 'number') { chunks.push(TE.encode('i' + Math.floor(o) + 'e')); return; }
    if (typeof o === 'string') {
      const b = TE.encode(o);
      chunks.push(TE.encode(b.length + ':'), b);
      return;
    }
    if (o instanceof Uint8Array) {
      chunks.push(TE.encode(o.length + ':'), o);
      return;
    }
    if (Array.isArray(o)) {
      chunks.push(TE.encode('l'));
      o.forEach(walk);
      chunks.push(TE.encode('e'));
      return;
    }
    if (typeof o === 'object') {
      chunks.push(TE.encode('d'));
      Object.keys(o).sort().forEach(k => {
        const kb = TE.encode(k);
        chunks.push(TE.encode(kb.length + ':'), kb);
        walk(o[k]);
      });
      chunks.push(TE.encode('e'));
      return;
    }
  };
  walk(obj);
  return concatBytes(chunks);
}

function autoPiece(total) {
  if (total <= 32 * 1024 * 1024) return 32768;
  if (total <= 128 * 1024 * 1024) return 65536;
  if (total <= 512 * 1024 * 1024) return 262144;
  if (total <= 2 * 1024 * 1024 * 1024) return 524288;
  return 1048576;
}

async function hashPieces(files, pieceLength, onProgress) {
  const pieces = [];
  const buf = new Uint8Array(pieceLength);
  let filled = 0, processed = 0;
  const total = files.reduce((a, f) => a + f.size, 0);

  for (const f of files) {
    const reader = f.file.stream().getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      let off = 0;
      while (off < value.length) {
        const take = Math.min(pieceLength - filled, value.length - off);
        buf.set(value.subarray(off, off + take), filled);
        filled += take;
        off += take;
        processed += take;
        if (filled === pieceLength) {
          pieces.push(await sha1(buf.slice(0, pieceLength)));
          filled = 0;
        }
      }
      if (onProgress) onProgress(processed, total);
    }
  }
  if (filled > 0) pieces.push(await sha1(buf.slice(0, filled)));
  return concatBytes(pieces);
}

/* 种子根目录名：设置里填了就用填的，留空就用导入时的顶层文件夹名。
   所有分组共用一个根目录，这样整包放在同一目录下就能同时为多个种子做种；
   根目录之下保持原目录结构（书名/子目录/文件名），一层都不删。 */
function seedRootName() {
  const custom = String((S.settings && S.settings.rootName) || '').trim();
  return sanitizeName(custom || S.rootName || '电子书', 'ebook');
}

function torrentPiecesFor(g) {
  const { fs } = groupStats(g);
  return fs.slice().sort((a, b) => a.relPath.localeCompare(b.relPath, 'en'));
}

async function buildTorrent(g, onProgress) {
  const st = S.settings;
  const files = torrentPiecesFor(g);
  if (!files.length) throw new Error('该分组没有文件');

  const total = files.reduce((a, f) => a + f.size, 0);
  const pieceLength = Number(st.piece) > 0 ? Number(st.piece) : autoPiece(total);
  const pieces = await hashPieces(files, pieceLength, onProgress);

  const root = seedRootName(g);

  const info = {
    name: root,
    'piece length': pieceLength,
    pieces: pieces,
    private: st.privateFlag ? 1 : 0,
    files: files.map(f => {
      /* 种子里的路径＝原目录结构原样照搬：书名/子目录/文件名，一层都不删。
         根目录固定用顶层文件夹名，所以这里直接用相对根目录的完整路径。 */
      let segs = f.relPath.split('/').filter(Boolean);
      if (!segs.length) segs = [f.name];
      return { length: f.size, path: segs };
    })
  };

  // 不写 announce：私有站上传时会由站点写入带 passkey 的 tracker
  const torrent = {
    'created by': '聆音club拆书籍大包工具',
    'creation date': Math.floor(Date.now() / 1000),
    encoding: 'UTF-8',
    info: info
  };
  if (st.comment) torrent.comment = st.comment;

  const bytes = bencode(torrent);
  const infoHash = toHex(sha1Bytes(bencode(info)));
  return { bytes, infoHash, pieceLength, total };
}

/* ---------------- CRC32 / ZIP ---------------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function makeZip(entries) {
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2)) & 0xFFFF;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  entries.forEach(e => {
    const nameBytes = TE.encode(e.name);
    const crc = crc32(e.data);
    const local = new Uint8Array(30 + nameBytes.length);
    const dv = new DataView(local.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(6, 0x0800, true);
    dv.setUint16(8, 0, true);
    dv.setUint16(10, dosTime, true);
    dv.setUint16(12, dosDate, true);
    dv.setUint32(14, crc, true);
    dv.setUint32(18, e.data.length, true);
    dv.setUint32(22, e.data.length, true);
    dv.setUint16(26, nameBytes.length, true);
    dv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    localParts.push(local, e.data);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, e.data.length, true);
    cv.setUint32(24, e.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    centralParts.push(cd);

    offset += local.length + e.data.length;
  });

  const cdSize = centralParts.reduce((a, c) => a + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  return new Blob(localParts.concat(centralParts, [end]), { type: 'application/zip' });
}

/* ---------------- 导入 ---------------- */

function acceptFiles(list) {
  const st = S.settings;
  const out = [];
  let skipped = 0;
  let metaSkipped = 0;

  /* 上次的进度在等文件：先按「相对路径 + 大小」接回去。
     接齐了就只补文件，绝不重建分组（标题、简介、种子、标记全都原样保留）。 */
  const pend = pendingFiles();
  if (pend.length && S.groups.length) {
    const hit = reattachFiles(list);
    if (hit >= pend.length) {
      renderImport();
      renderGroups();
      renderTorrents();
      renderPublish();
      updateNav();
      P.state = 'ok';
      updatePersistNote();
      scheduleSave(150);
      toast(`已接上次的进度：${fmtInt(hit)} 个文件全部找到，分组、标题、种子都没动`, 'ok');
      return;
    }
    if (hit) toast(`接上 ${fmtInt(hit)} 个文件，其余按新包处理`, 'warn');
  }

  list.forEach(item => {
    const file = item.file;
    const rel = String(item.rel || file.name).replace(/\\/g, '/');
    const base = rel.split('/').pop();
    if (!base || base.startsWith('.') || /^(thumbs\.db|desktop\.ini)$/i.test(base)) { skipped++; return; }
    /* info.txt 是书目录里的书籍简介/说明，不是正文，永远不进种子 */
    if (isMetaFile(base)) { skipped++; metaSkipped++; return; }
    const ext = extOf(base);
    if (st.skipNonBook && !BOOK_EXTS.has(ext)) { skipped++; return; }
    if (file.size === 0) { skipped++; return; }
    out.push({
      id: 'f' + (S.seq++),
      file,
      name: base,
      rel,
      relPath: '',
      size: file.size,
      mtime: file.lastModified || 0,
      ext,
      parsed: null
    });
  });

  if (!out.length) {
    toast('没有找到可用的电子书文件', 'warn');
    return;
  }

  // 去重
  const seen = new Set();
  const unique = out.filter(f => {
    const k = f.rel + '|' + f.size;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  // 根目录名
  const firstSeg = unique[0].rel.includes('/') ? unique[0].rel.split('/')[0] : '';
  S.rootName = firstSeg || '电子书';
  unique.forEach(f => {
    const segs = f.rel.split('/');
    f.relPath = (firstSeg && segs[0] === firstSeg && segs.length > 1) ? segs.slice(1).join('/') : f.rel;
  });

  S.files = unique;
  if (metaSkipped) {
    toast(`已剔除 ${metaSkipped} 个 info.txt（书籍简介文件，不放进种子）`
      + (skipped ? `，另有 ${skipped} 个非电子书或空文件被忽略` : ''), 'warn');
  } else if (skipped) {
    toast(`已忽略 ${skipped} 个非电子书或空文件`, 'warn');
  }

  /* 多选文件 / 拖文件时浏览器不给目录，种子只能平铺；早点说清楚，免得发出去才发现少了层级 */
  if (unique.length > 1 && unique.every(f => !f.rel.includes('/'))) {
    toast('这批文件没有目录信息（浏览器只在「选择文件夹」时才给路径），种子里会是平铺的；'
      + '要保留书名/子目录，请用第 1 步的「选择文件夹」或把整个文件夹拖进来', 'warn');
  }

  renderImport();
  updateRootPlaceholder();
  scheduleSave(200);            // 只写名字/大小/解析结果这种小记录，几毫秒
  parseAndGroup(true);
}

async function walkDirectory(dirHandle, prefix, out) {
  for await (const [name, handle] of dirHandle.entries()) {
    const rel = prefix ? prefix + '/' + name : name;
    if (handle.kind === 'file') {
      try {
        const file = await handle.getFile();
        out.push({ file, rel });
      } catch (e) { /* 忽略无法读取的文件 */ }
    } else if (handle.kind === 'directory') {
      await walkDirectory(handle, rel, out);
    }
  }
}

async function pickDirectory() {
  if (window.showDirectoryPicker) {
    try {
      const dir = await window.showDirectoryPicker({ mode: 'read', id: 'lyclub-books' });
      /* 记住目录句柄：下次刷新直接按句柄重新遍历，不复制任何文件字节 */
      P.hand = dir;
      P.srcKind = 'dir';
      P.dirName = dir.name;
      const out = [];
      await walkDirectory(dir, dir.name, out);
      acceptFiles(out);
      return;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      // 回退到 input
    }
  }
  P.hand = null;
  P.srcKind = 'files';
  $('inputDir').click();
}

/* 没有句柄的导入方式（拖放 / 多选文件）：只能靠重选来接回，清掉旧句柄 */
function markFilesSource() {
  P.hand = null;
  P.srcKind = 'files';
  P.dirName = '';
}

async function readEntry(entry, prefix, out) {
  if (entry.isFile) {
    try {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ file, rel: prefix ? prefix + '/' + entry.name : entry.name });
    } catch (e) { /* ignore */ }
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    const entries = await new Promise((res, rej) => {
      const all = [];
      const read = () => reader.readEntries(batch => {
        if (!batch.length) return res(all);
        all.push.apply(all, batch);
        read();
      }, rej);
      read();
    });
    for (const e of entries) {
      await readEntry(e, prefix ? prefix + '/' + entry.name : entry.name, out);
    }
  }
}

async function handleDrop(dt) {
  const items = Array.from(dt.items || []);
  const entries = items.map(it => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null)).filter(Boolean);
  if (entries.length) {
    const out = [];
    for (const e of entries) {
      await readEntry(e, e.name, out);
    }
    markFilesSource();
    acceptFiles(out);
    return;
  }
  const files = Array.from(dt.files || []);
  if (files.length) {
    markFilesSource();
    acceptFiles(files.map(f => ({ file: f, rel: f.webkitRelativePath || f.name })));
  }
}

/* ---------------- 解析流程 ---------------- */

function parseAndGroup(silent) {
  if (!S.files.length) return;
  if (hasPendingFiles()) {
    toast(`还有 ${fmtInt(pendingFiles().length)} 个文件的内容没接上：可以继续分组，但生成种子前要先重新选择文件夹`, 'warn');
  }
  S.files = parseAll(S.files.map(f => ({ file: f.file, name: f.name, rel: f.rel })))
    .map((r, i) => Object.assign(S.files[i], { parsed: r.parsed }));

  const mode = $('groupMode').value;
  const minGroup = $('minGroup').value;
  const ok = rebuildGroups({ mode, minGroup, rulesText: currentRulesText(), silent: !!silent });
  if (!ok) return;

  renderGroups();
  renderImport();
  updateNav();
  scheduleSave(300);
  if (!silent) toast(`已分为 ${S.groups.length} 组`, 'ok');
}

/* ---------------- 渲染：导航与导入 ---------------- */

function updateNav() {
  $('miniFiles').textContent = fmtInt(S.files.length);
  $('miniGroups').textContent = fmtInt(S.groups.length);
  $('navHint1').textContent = S.files.length ? `${fmtInt(S.files.length)} 个文件` : '未选择';
  $('navHint2').textContent = S.groups.length ? `${S.groups.length} 组` : '—';
  const done = S.groups.filter(g => g.torrent).length;
  $('navHint3').textContent = done ? `${done}/${S.groups.length}` : '—';
  $('navHint4').textContent = done ? `${done} 个可发布` : '—';

  $$('#stepNav .step').forEach(btn => {
    const n = Number(btn.dataset.step);
    btn.classList.toggle('is-active', n === S.step);
    btn.classList.toggle('is-done', n < S.step && (n === 1 ? S.files.length > 0 : true));
  });
}

function renderImport() {
  const row = $('fileStats');
  const preview = $('filePreview');
  if (!S.files.length) {
    row.hidden = true;
    preview.hidden = true;
    $('importHint').textContent = '尚未选择文件';
    $('btnParse').disabled = true;
    return;
  }
  row.hidden = false;
  preview.hidden = false;

  const total = S.files.reduce((a, f) => a + f.size, 0);
  const formats = new Map();
  S.files.forEach(f => {
    const k = FORMAT_LABEL[f.parsed ? f.parsed.ext : f.ext] || (f.parsed ? f.parsed.ext : f.ext) || '其他';
    formats.set(k, (formats.get(k) || 0) + 1);
  });
  const fmtSorted = Array.from(formats.entries()).sort((a, b) => b[1] - a[1]);
  const authors = new Set(S.files.map(f => f.parsed && f.parsed.author).filter(Boolean));

  $('statFiles').textContent = fmtInt(S.files.length);
  $('statFilesSub').textContent = `根目录：${S.rootName}`;
  $('statSize').textContent = fmtSize(total);
  $('statAuthors').textContent = fmtInt(authors.size);
  $('statFormats').textContent = fmtSorted.slice(0, 2).map(x => x[0]).join(' / ') || '—';
  $('statFormatsSub').textContent = fmtSorted.slice(0, 4).map(x => `${x[0]} ${x[1]}`).join(' · ');
  $('importHint').textContent = `已选择 ${fmtInt(S.files.length)} 个文件，共 ${fmtSize(total)}`;
  $('btnParse').disabled = false;
  $('btnParse').textContent = S.groups.length ? '重新解析并分组' : '解析并分组';

  const rows = S.files.slice(0, 50).map(f => {
    const p = f.parsed || {};
    const info = p.title
      ? `<b>${esc(p.title)}</b>${p.author ? ` · ${esc(p.author)}` : ''}${p.series ? ` · ${esc(p.series)}` : ''}${p.volume ? ` · 第${esc(p.volume)}册` : ''}`
      : '—';
    return `<tr>
      <td><div class="fname">${esc(f.relPath || f.rel)}</div></td>
      <td class="num">${fmtSize(f.size)}</td>
      <td><div class="fparse">${info}</div></td>
    </tr>`;
  }).join('');
  $('previewBody').innerHTML = rows;
  $('previewCount').textContent = S.files.length > 50 ? `显示前 50 个，共 ${fmtInt(S.files.length)} 个` : `共 ${fmtInt(S.files.length)} 个`;
}

/* ---------------- 渲染：分组 ---------------- */

function statusBadge(g) {
  if (g.status === 'busy') return `<span class="badge busy">生成中 ${Math.round(g.progress * 100)}%</span>`;
  if (g.status === 'err') return `<span class="badge err" title="${esc(g.error)}">失败</span>`;
  if (g.torrent) return `<span class="badge ok">已生成</span>`;
  return '<span class="badge idle">未生成</span>';
}

/* 分组行上的发布标记：和「阅读正文」「聆音club查重」并排放在操作列，
   已发布的显示「✓ 已发布」，没发布的显示「标记发布」，点一下就切换 */
function pubTagOf(g) {
  if (isPublished(g)) {
    return `<button type="button" class="btn small pub-mark on" data-act="unpub"
      title="已标记为发布过（${fmtAgo(g.published.at)}）；点一下取消标记">✓ 已发布</button>`;
  }
  return `<button type="button" class="btn small pub-mark" data-act="pub"
    title="点一下标记为已发布：这一行会自动排到列表最下方（再点一下可以取消）">标记发布</button>`;
}

function renderGroups() {
  const kw = S.search.trim().toLowerCase();
  const list = S.groups.filter(g => {
    if (!kw) return true;
    const hay = [g.name, g.title, g.author, g.series].join(' ').toLowerCase();
    return hay.includes(kw);
  });

  $('groupBody').innerHTML = list.map(g => {
    const { fs, size, formats } = groupStats(g);
    let sub;
    if (fs.length > 1) {
      const sample = fs.slice(0, 2).map(f => f.parsed.title).filter(Boolean).join(' · ');
      sub = sample ? `${sample}${fs.length > 2 ? ` 等 ${fs.length} 本` : ''}` : g.name;
    } else {
      sub = g.name;
    }
    if (g.manual) sub += ' · 手动调整';
    else if (g.edited) sub += ' · 已手动调整';
    const setN = setItemsOn(g).length;
    if (setN) sub += ` · 合集 ${setN} 册`;
    const checked = S.selected.indexOf(g.id) >= 0;
    return `<tr data-gid="${g.id}" class="${checked ? 'is-checked' : ''}${isPublished(g) ? ' is-published' : ''}">
      <td class="check-cell"><input type="checkbox" class="g-check" data-gid="${g.id}" ${checked ? 'checked' : ''} aria-label="勾选分组"></td>
      <td>
        <div class="g-name">
          <span class="g-dot"></span>
          <div style="min-width:0">
            <div class="g-title" title="${esc(g.title)}"><span class="g-tt">${esc(g.title || g.name)}</span></div>
            <div class="g-path" title="${esc(sub)}">${esc(sub)}</div>
          </div>
        </div>
      </td>
      <td class="${g.author ? '' : 'g-muted'}">${esc(g.author || '—')}</td>
      <td class="num">${fmtInt(fs.length)}</td>
      <td class="num">${fmtSize(size)}</td>
      <td class="g-muted">${esc(formats.slice(0, 3).join(' / '))}${formats.length > 3 ? '…' : ''}</td>
      <td>${statusBadge(g)}</td>
      <td class="g-ops"><div class="ops">
        <button class="btn small" data-act="dedup" title="聆音club查重：按书名搜索，看有没有人发过">聆音club查重</button>
        <button class="btn small" data-act="read" title="阅读正文：确认这个文件是不是这本书">阅读正文</button>
        ${pubTagOf(g)}
        <button class="btn small" data-act="edit">编辑</button>
        <button class="btn small" data-act="torrent">种子</button>
        ${groupIsPdf(g) ? `<button class="btn small dedup-ico shot-ico" data-act="shot" data-shot-gid="${g.id}" title="${g.pdfShot && g.pdfShot.url ? `换一张随机截图（现在是第 ${fmtInt(g.pdfShot.page || 1)}${g.pdfShot.pages ? ' / ' + fmtInt(g.pdfShot.pages) : ''} 页）` : '独立随机截图：不用打开阅读器，直接从 PDF 正文抽一页传到图床写进简介'}">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5h3.2l1.4-2h6.8l1.4 2H20a1 1 0 0 1 1 1v8.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9.5a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.2"/></svg>
        </button>` : ''}
      </div></td>
    </tr>`;
  }).join('');

  $('groupEmpty').hidden = list.length > 0;
  updateBulkBar();

  const totalSize = S.files.reduce((a, f) => a + f.size, 0);
  const allAuthors = new Set(S.files.map(f => f.parsed && f.parsed.author).filter(Boolean));
  const generated = S.groups.filter(g => g.torrent).length;
  const manualCount = S.groups.filter(g => g.manual).length;
  const pubCount = S.groups.filter(isPublished).length;
  $('groupChips').innerHTML = [
    `<span class="chip accent"><b>${fmtInt(S.groups.length)}</b> 个分组</span>`,
    `<span class="chip"><b>${fmtInt(S.files.length)}</b> 个文件</span>`,
    `<span class="chip"><b>${fmtSize(totalSize)}</b> 总体积</span>`,
    `<span class="chip"><b>${fmtInt(allAuthors.size)}</b> 位作者</span>`,
    `<span class="chip"><b>${fmtInt(generated)}</b> 个种子已生成</span>`,
    pubCount ? `<span class="chip ok"><b>${fmtInt(pubCount)}</b> 个已发布</span>` : '',
    manualCount ? `<span class="chip"><b>${fmtInt(manualCount)}</b> 个手动分组</span>` : ''
  ].join('');

  updateNav();
}

/* ---------------- 渲染：种子 ---------------- */

function renderTorrents() {
  $('torrentBody').innerHTML = S.groups.map(g => {
    const { fs, size } = groupStats(g);
    const hash = g.torrent ? g.torrent.infoHash : '';
    return `<tr data-gid="${g.id}">
      <td>
        <div class="g-title" title="${esc(g.title)}"><span class="g-tt">${esc(g.title || g.name)}</span></div>
        <div class="g-path">${esc(g.name)}</div>
      </td>
      <td class="num">${fmtInt(fs.length)}</td>
      <td class="num">${fmtSize(size)}</td>
      <td><span class="hash" title="${esc(hash)}">${hash ? hash.slice(0, 10) + '…' : '—'}</span></td>
      <td>${statusBadge(g)}</td>
      <td>
        <button class="btn small" data-act="dl" ${g.torrent ? '' : 'disabled'}>下载</button>
        <button class="btn small" data-act="gen" ${g.status === 'busy' ? 'disabled' : ''}>${g.torrent ? '重生成' : '生成'}</button>
      </td>
    </tr>`;
  }).join('');

  const generated = S.groups.filter(g => g.torrent).length;
  $('btnDownloadZip').disabled = generated === 0;
  $('btnGenerateAll').disabled = S.busy || !S.groups.length;
  $('btnDownloadZip').textContent = generated ? `打包下载 ${generated} 个 .torrent` : '打包下载全部 .torrent';
  updateNav();
}

/* ---------------- 渲染：发布 ---------------- */

function renderPublish() {
  const kw = S.publishSearch.trim().toLowerCase();
  const list = S.groups.filter(g => (!kw || (g.title + ' ' + g.name).toLowerCase().includes(kw))
    && (!S.hidePublished || !isPublished(g)));

  $('publishList').innerHTML = list.map((g, i) => {
    const link = buildLink(g);
    const bb = buildBbcode(g);
    const diag = linkDiagnostics(g, link);
    const dst = dedupStateOf(g);
    const dtx = dedupTextOf(dst);
    const meta = [];
    if (g.name && g.name !== g.author) meta.push(g.name);
    if (g.subtitle) meta.push(g.subtitle);
    const coverImg = g.cover
      ? `<img class="pub-cover" src="${esc(coverSrc(g.cover))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">`
      : '<span class="pub-cover empty">无封面</span>';
    return `<article class="pub-card${isPublished(g) ? ' is-published' : ''}" data-gid="${g.id}">
      <div class="pub-head">
        ${coverImg}
        <div class="pub-main">
          <div class="pub-title">${esc(g.title || g.name)}</div>
          <div class="pub-sub">${esc(meta.join(' · '))}</div>
        </div>
        <div class="pub-actions">
          <span class="pub-flag ${g.coverHosted ? 'ok' : (g.cover ? 'warn' : '')}">${g.coverHosted ? '封面已转存' : (g.cover ? '封面未转存' : '无封面')}</span>
          <span class="pub-flag ${g.torrent ? 'ok' : ''}">${g.torrent ? '种子已就绪' : '未生成种子'}</span>
          <span class="pub-flag${dst.fresh ? ' ok' : (dst.q ? ' warn' : '')}" data-flag="dedup" title="${esc(dtx.title)}">${dst.q ? (dst.fresh ? '已查重' : '未查重') : '待查重'}</span>
          ${groupIsPdf(g) ? `<span class="pub-flag ${g.pdfShot && g.pdfShot.url ? 'ok' : 'warn'}">${g.pdfShot && g.pdfShot.url ? `清晰度图 · 第 ${fmtInt(g.pdfShot.page || 1)}${g.pdfShot.pages ? ' / ' + fmtInt(g.pdfShot.pages) : ''} 页` : '缺清晰度图'}</span>` : ''}
          ${g.cover && !g.coverHosted ? '<button class="btn small" data-act="hostcover">转存封面</button>' : ''}
          ${groupIsPdf(g) ? `<button class="btn small" data-act="shot" data-shot-gid="${g.id}" title="${g.pdfShot && g.pdfShot.url ? '再从 PDF 正文随机抽一页，换掉现在的清晰度图' : '从 PDF 正文真随机抽一页，传到图床并写进简介（不用打开阅读器）'}">${g.pdfShot && g.pdfShot.url ? '换一张截图' : '随机截图'}</button>` : ''}
          <button class="btn small" data-act="dedup" title="${esc(dtx.title)}">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.5" cy="10.5" r="6"/><path d="m15 15 5 5"/><path d="m7.7 10.4 1.7 1.7 3.1-3.4"/></svg>
            查重
          </button>
          <button class="btn small pub-mark${isPublished(g) ? ' on' : ''}" data-act="markpub" title="${esc(pubMarkText(g).title)}">${esc(pubMarkText(g).text)}</button>
          <button class="btn small" data-act="copy">复制简介</button>
          <button class="btn${isPublished(g) ? '' : ' primary'} small" data-act="open"${isPublished(g) ? ' title="这一组已标记为发布过，确认要重发再点"' : ''}>打开上传页</button>
          <button class="toggle-body" data-act="toggle">详情</button>
        </div>
      </div>
      <div class="pub-body" hidden>
        <pre>${esc(bb)}</pre>
        <div class="link-box">
          <input type="text" readonly value="${esc(link.url)}">
          <button class="btn small" data-act="copylink">复制链接</button>
        </div>
        <div class="link-spec">
          <div class="link-spec-head">
            <span class="link-spec-title">auto_feed 会填充</span>
            ${diag.keys.map(k => `<span class="kchip${k === 'name' || k === 'descr' ? ' key' : ''}">${esc(k)}</span>`).join('')}
            ${diag.emptyCount ? `<span class="kchip empty" title="这些字段留空但必须存在，否则脚本会报 undefined.replace">+${diag.emptyCount} 空字段</span>` : ''}
            <span class="link-spec-size">${fmtInt(link.size)} 字符</span>
          </div>
          ${diag.issues.map(it => `<div class="link-note ${it.level}">${esc(it.text)}</div>`).join('')}
        </div>
      </div>
    </article>`;
  }).join('');

  $('publishHint').textContent = S.groups.length ? '' : '还没有分组';
  updatePubHint();
  updateHidePubBtn();
  updateShotAllBtn();
  const needHost = S.groups.filter(g => g.cover && !g.coverHosted).length;
  const hostBtn = $('btnHostAll');
  if (hostBtn) {
    hostBtn.disabled = !needHost || !lskyConfigured();
    hostBtn.title = !lskyConfigured()
      ? LSKY_HINT
      : (needHost ? `把 ${needHost} 张封面转存到图床` : '没有需要转存的封面');
    hostBtn.textContent = needHost ? `转存封面（${needHost}）` : '封面已全部转存';
  }
  const coverBtn = $('btnFetchCovers');
  if (coverBtn) {
    const noCover = S.groups.filter(g => !g.cover).length;
    coverBtn.disabled = !noCover || !S.groups.length || !proxyReady();
    coverBtn.title = !proxyReady()
      ? '需要本地抓取服务（用「启动」脚本打开）'
      : (noCover ? `${noCover} 个分组还没有封面` : '所有分组都已有封面');
  }
  $('btnCopyAll').disabled = !S.groups.length;
  updateCatHelper();
  updateNav();
}

/* ---------------- 抽屉 ---------------- */

function openDrawer(gid) {
  const g = groupById(gid);
  if (!g) return;
  S.activeGid = gid;
  S.drawerSel = new Set();
  $('drawerTitle').textContent = g.title || g.name;
  $('drawerSub').textContent = `${g.name} · ${groupStats(g).fs.length} 个文件`;
  $('dName').value = g.name;
  $('dTitle').value = g.title;
  $('dSubtitle').value = g.subtitle;
  $('dAuthor').value = g.author;
  $('dSeries').value = g.series;
  $('dCover').value = g.cover;
  $('dIntro').value = g.intro;
  $('dType').value = g.typeValue || '';
  $('dSetOn').checked = !!g.setOn;
  $('dSetMerge').checked = g.setMerge !== false;
  $('dSetList').value = g.setList || '';
  $('dSetBody').hidden = !g.setOn;
  if (g.setOn) setSyncBooks(g);
  renderDrawerFiles(g);
  renderMoveTargets(g);
  updateCoverUI();
  updateDrawerShot(g);
  updateDrawerPreview();
  updateSetNote();
  updateSetIntroNote(g);
  renderMoveTargets(g);
  updateCoverUI();
  updateDrawerShot(g);
  updateDrawerPreview();
  updateSetNote();
  updateDrawerTorrent(g);
  resetPgPanel(g);

  $('drawerMask').hidden = false;
  $('drawer').hidden = false;
  /* 抽屉先显示，再刷新「查重 / 已发布」这些依赖可见性的状态 */
  updateDedupUI();
}

/* 抽屉里的文件列表：勾选后可拆出 / 移动 */
function renderDrawerFiles(g) {
  const fs = groupStats(g).fs;
  $('dFileCount').textContent = `（${fs.length}）`;
  const shown = fs.slice(0, 200);
  $('dFiles').innerHTML = shown.map(f =>
    `<label class="fchip sel" title="${esc(f.relPath)}"><input type="checkbox" value="${f.id}"><span>${esc(f.relPath)}</span></label>`
  ).join('') + (fs.length > shown.length ? `<span class="fchip">…还有 ${fs.length - shown.length} 个</span>` : '');
  updateFileOps();
}

function updateFileOps() {
  const g = groupById(S.activeGid);
  const sel = S.drawerSel ? Array.from(S.drawerSel) : [];
  const total = g ? g.fileIds.length : 0;
  const btn = $('btnSplitFiles');
  if (btn) {
    btn.disabled = !sel.length || sel.length >= total;
    btn.textContent = sel.length ? `拆成新分组（${sel.length}）` : '拆成新分组';
    btn.title = sel.length >= total ? '本组至少要留一个文件' : '';
  }
  const mv = $('dMoveTarget');
  if (mv) {
    mv.disabled = !sel.length || !mv.options || mv.options.length < 2;
    mv.value = '';
  }
  const hint = $('dFileSelHint');
  if (hint) hint.textContent = sel.length ? `已勾选 ${sel.length} 个文件` : '勾选文件后可以拆出或移动';
}

function renderMoveTargets(g) {
  const sel = $('dMoveTarget');
  if (!sel) return;
  const others = S.groups.filter(x => x !== g);
  sel.innerHTML = '<option value="">移动到其他分组…</option>' + others.map(x =>
    `<option value="${x.id}">${esc((x.title || x.name).slice(0, 34))}（${x.fileIds.length}）</option>`
  ).join('');
  sel.disabled = true;
}

function updateCoverUI() {
  const g = groupById(S.activeGid);
  if (!g) return;
  const img = $('dCoverPreview');
  const src = g.cover ? coverSrc(g.cover) : '';
  if (img) {
    img.hidden = !src;
    if (src) img.setAttribute('src', src); else img.removeAttribute('src');
  }
  const state = $('dCoverState');
  if (state) {
    if (g.coverHosted) {
      state.textContent = '已转存图床';
      state.className = 'cover-state ok';
      state.title = g.coverHosted;
    } else if (g.cover) {
      state.textContent = '未转存（简介仍引用原图，可能失效）';
      state.className = 'cover-state warn';
      state.title = '';
    } else {
      state.textContent = '还没有封面';
      state.className = 'cover-state';
      state.title = '';
    }
  }
  const btn = $('btnHostCover');
  if (btn) {
    btn.disabled = !g.cover || !lskyConfigured();
    btn.textContent = g.coverHosted ? '已转存' : '转存到图床';
    btn.title = !lskyConfigured() ? LSKY_HINT : (g.cover ? '' : '先填封面地址或抓豆瓣');
  }
}

function closeDrawer() {
  $('drawerMask').hidden = true;
  $('drawer').hidden = true;
  S.activeGid = null;
}

/* 抽屉里的「随机截图」：PDF 分组才显示，已截过的显示当前抽到第几页 */
function updateDrawerShot(g) {
  g = g || groupById(S.activeGid);
  const btn = $('btnShotIntro');
  const st = $('dShotState');
  if (!btn || !g) return;
  const isPdf = groupIsPdf(g);
  btn.hidden = !isPdf;
  if (st) st.hidden = !isPdf;
  if (!isPdf) { btn.dataset.shotGid = ''; return; }
  btn.dataset.shotGid = g.id;
  const has = !!(g.pdfShot && g.pdfShot.url);
  btn.textContent = has ? '换一张随机页' : '随机截图';
  btn.disabled = false;
  btn.title = lskyConfigured()
    ? '不用打开阅读器：直接读 PDF 总页数，从正文真随机抽一页，传到图床并写进简介'
    : LSKY_HINT;
  if (st) {
    if (has) {
      st.textContent = `第 ${fmtInt(g.pdfShot.page || 1)}${g.pdfShot.pages ? ' / ' + fmtInt(g.pdfShot.pages) : ''} 页`;
      st.className = 'shot-state ok';
      st.title = g.pdfShot.url || '';
    } else {
      st.textContent = '未截图';
      st.className = 'shot-state';
      st.title = '';
    }
  }
}

/* 第 4 步工具栏：缺清晰度图的 PDF 数量 + 一键补齐 */
function updateShotAllBtn() {
  const btn = $('btnShotAll');
  if (!btn) return;
  const all = S.groups.filter(groupIsPdf);
  const lack = all.filter(g => !(g.pdfShot && g.pdfShot.url));
  btn.hidden = !all.length;
  if (!all.length) return;
  if (QSHOT_RUNNING()) {
    btn.disabled = true;
    btn.textContent = '截图中…';
    return;
  }
  btn.disabled = !lack.length || !lskyConfigured();
  btn.textContent = lack.length ? `补齐清晰度图（${lack.length}）` : '清晰度图已齐';
  btn.title = !lskyConfigured()
    ? LSKY_HINT
    : (lack.length ? `按顺序给这 ${lack.length} 本 PDF 各抽一页随机截图（文件没接上的会自动跳过）` : '所有 PDF 都已经有清晰度图了');
}

/* reader.js 里的批量状态；reader.js 后加载，这里做存在性判断 */
function QSHOT_RUNNING() {
  try { return !!(typeof QSHOT !== 'undefined' && QSHOT.running); } catch (e) { return false; }
}

function updateDrawerPreview() {
  const g = groupById(S.activeGid);
  if (!g) return;
  $('dPreview').textContent = buildBbcode(g);
}

/* 抽屉里的种子状态 / 进度 / 提示 */
function updateDrawerTorrent(g) {
  g = g || groupById(S.activeGid);
  const btn = $('btnDrawerGen');
  if (!btn || !g) return;
  const t = g.torrent;
  const busy = g.status === 'busy';
  const st = $('dTorrentState');
  const dl = $('btnDrawerDl');
  const meta = $('dTorrentMeta');
  const barWrap = $('dTorrentBarWrap');
  const pct = Math.round((g.progress || 0) * 100);

  btn.disabled = busy;
  btn.textContent = busy ? `生成中 ${pct}%` : (t ? '重新生成' : '生成种子');
  if (dl) dl.disabled = !t || busy;
  if (barWrap) barWrap.hidden = !busy;
  if (busy && $('dTorrentBar')) $('dTorrentBar').style.width = pct + '%';

  if (st) {
    st.className = 'torrent-state';
    if (busy) {
      st.textContent = `生成中 ${pct}%`;
    } else if (g.status === 'err' && g.error) {
      st.classList.add('err');
      st.textContent = '生成失败：' + g.error;
    } else if (t) {
      st.classList.add('ok');
      st.textContent = `已生成 · ${fmtSize((t.bytes || []).length)}`;
    } else {
      st.textContent = '未生成';
    }
  }

  if (meta) {
    const lines = [];
    if (t && !busy) {
      lines.push(`<code>${esc(t.filename)}</code> · 分片 ${esc(fmtPiece(t.pieceLength))} · 内容 ${esc(fmtSize(t.total || 0))}`);
      lines.push(`InfoHash <code>${esc(t.infoHash || '')}</code>`);
      const filesNow = (g.fileIds || []).slice().sort().join('|');
      if (t.title != null && t.title !== (g.title || '')) {
        lines.push('<span class="warn">标题改过了：种子里的文件夹名还是旧的，点「重新生成」同步一下。</span>');
      } else if (t.files && filesNow && t.files !== filesNow) {
        lines.push('<span class="warn">文件有增减，种子内容和现在不一致，建议「重新生成」。</span>');
      } else if ((t.bytes || []).length > AF_TORRENT_MAX) {
        lines.push(`<span class="warn">种子 ${fmtSize(t.bytes.length)} 太大，没写进链接（会超长），打开上传页时请手动选它。</span>`);
      } else {
        lines.push('已写进转载链接：上传页点「一键补填」书签，会自动挂到文件框上。');
      }
    }
    meta.hidden = !lines.length;
    meta.innerHTML = lines.join('<br>');
  }
}

function bindDrawerField(id, key) {
  $(id).addEventListener('input', () => {
    const g = groupById(S.activeGid);
    if (!g) return;
    g[key] = $(id).value;
    g.edited = true;
    if (key === 'name') {
      g.name = $(id).value;
      $('drawerSub').textContent = `${g.name} · ${groupStats(g).fs.length} 个文件`;
    }
    if (key === 'title') {
      g.deduped = null;   // 主标题可能是「换了一本书」，旧的查重结果不再作数
      $('drawerTitle').textContent = g.title || g.name;
      if (g.torrent) g.torrent.filename = sanitizeName(g.title || g.name, 'ebook') + '.torrent';
      updateDrawerTorrent(g);
    }
    if (key === 'author') g.deduped = null;
    if (key === 'cover') {
      /* 换封面时，如果这张图之前转存过就直接复用图床地址 */
      const v = $(id).value.trim();
      g.coverHosted = v ? (hostCache()[v] || '') : '';
      updateCoverUI();
    }
    updateDrawerPreview();
    renderGroups();
    if (S.step === 3) renderTorrents();
    if (S.step === 4) renderPublish();
  });
}

/* ---------------- 事件 ---------------- */

function go(step) {
  if (step === 2 && !S.groups.length) {
    toast(S.files.length ? '请先解析并分组' : '请先导入文件', 'warn');
    return;
  }
  if (step === 3 && !S.groups.length) {
    toast('请先完成分组', 'warn');
    return;
  }
  if (step === 4 && !S.groups.length) {
    toast('请先完成分组', 'warn');
    return;
  }
  S.step = step;
  [1, 2, 3, 4].forEach(n => { $('panel-' + n).hidden = n !== step; });
  const meta = STEP_META[step];
  $('pageTitle').textContent = meta[0];
  $('pageSub').textContent = meta[1];
  if (step === 2) renderGroups();
  if (step === 3) { renderSettingsSummary(); updateRootPlaceholder(); renderTorrents(); }
  if (step === 4) renderPublish();
  updateNav();
  scheduleSave(400);          // 记住停在第几步
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function generateOne(g, autoDownload) {
  const miss = groupFiles(g).filter(f => !f.file);
  if (miss.length) {
    g.status = 'err';
    g.error = `有 ${miss.length} 个文件还没接上，先在第 1 步点「重新选择文件夹」`;
    renderTorrents();
    if (S.activeGid === g.id) updateDrawerTorrent(g);
    toast(`「${g.title || g.name}」的文件还没接上：到第 1 步点「重新选择文件夹」再接一次`, 'warn');
    return false;
  }
  g.status = 'busy';
  g.progress = 0;
  g.error = '';
  renderTorrents();
  if (S.activeGid === g.id) updateDrawerTorrent(g);
  try {
    const res = await buildTorrent(g, (done, total) => {
      const p = total ? done / total : 0;
      if (p - g.progress > 0.02) {
        g.progress = p;
        const el = $('torrentBody') && $('torrentBody').querySelector(`tr[data-gid="${g.id}"] .badge`);
        if (el) el.textContent = `生成中 ${Math.round(p * 100)}%`;
        if (S.step === 3) {
          $('genBar').style.width = Math.round(p * 100) + '%';
          $('genText').textContent = `${g.name} · ${Math.round(p * 100)}%`;
        }
        if (S.activeGid === g.id) updateDrawerTorrent(g);
      }
    });
    const name = sanitizeName((g.title || g.name) + '', 'ebook') + '.torrent';
    g.torrent = {
      blob: new Blob([res.bytes], { type: 'application/x-bittorrent' }),
      bytes: res.bytes,
      infoHash: res.infoHash,
      filename: name,
      pieceLength: res.pieceLength,
      total: res.total,
      /* 记下生成时的标题/文件集合：之后改了标题或增删文件，界面上会提示重新生成 */
      title: g.title || '',
      files: (g.fileIds || []).slice().sort().join('|')
    };
    g.status = 'ok';
    g.progress = 1;
    scheduleSave(200);          // 种子字节也一起存，刷新后不用重算
    if (autoDownload) downloadBlob(g.torrent.blob, name);
    renderTorrents();
    if (S.step === 4) renderPublish();
    if (S.activeGid === g.id) updateDrawerTorrent(g);
    return true;
  } catch (e) {
    g.status = 'err';
    g.error = e && e.message ? e.message : String(e);
    renderTorrents();
    if (S.activeGid === g.id) updateDrawerTorrent(g);
    toast(`「${g.name}」生成失败：${g.error}`, 'err');
    return false;
  }
}

async function generateAll() {
  if (S.busy) return;
  if (!S.groups.length) { toast('没有可生成的分组', 'warn'); return; }

  S.busy = true;
  $('btnGenerateAll').disabled = true;
  $('btnGenerateAll').textContent = '生成中…';
  $('genProgress').hidden = false;
  $('genBar').style.width = '0%';

  let ok = 0;
  for (let i = 0; i < S.groups.length; i++) {
    const g = S.groups[i];
    $('genText').textContent = `(${i + 1}/${S.groups.length}) ${g.name}`;
    const r = await generateOne(g, false);
    if (r) ok++;
    $('genBar').style.width = Math.round(((i + 1) / S.groups.length) * 100) + '%';
    await new Promise(res => setTimeout(res, 0));
  }

  S.busy = false;
  $('btnGenerateAll').textContent = '生成全部种子';
  $('btnGenerateAll').disabled = false;
  $('genProgress').hidden = true;
  renderTorrents();
  toast(`完成：${ok}/${S.groups.length} 个种子生成成功`, ok === S.groups.length ? 'ok' : 'warn');
}

function downloadGroup(g) {
  if (!g.torrent) return;
  downloadBlob(g.torrent.blob, g.torrent.filename);
}

function downloadZip() {
  const ready = S.groups.filter(g => g.torrent);
  if (!ready.length) { toast('还没有生成种子', 'warn'); return; }
  const entries = [];
  const used = new Set();
  ready.forEach(g => {
    let name = g.torrent.filename;
    if (used.has(name)) {
      let i = 2;
      const base = name.replace(/\.torrent$/i, '');
      while (used.has(`${base} (${i}).torrent`)) i++;
      name = `${base} (${i}).torrent`;
    }
    used.add(name);
    entries.push({ name, data: g.torrent.bytes });
  });
  const zip = makeZip(entries);
  downloadBlob(zip, `聆音club-书籍种子-${todayStr()}.zip`);
  toast(`已打包 ${entries.length} 个种子`, 'ok');
}

function openUpload(g) {
  const link = buildLink(g);
  const a = document.createElement('a');
  a.href = link.url;
  a.target = '_blank';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/* ---------------- 绑定 ---------------- */

function bind() {
  $$('#stepNav .step').forEach(btn => {
    btn.addEventListener('click', () => go(Number(btn.dataset.step)));
  });

  $('btnPickDir').addEventListener('click', (e) => { e.stopPropagation(); pickDirectory(); });
  $('btnPickFiles').addEventListener('click', (e) => { e.stopPropagation(); $('inputFiles').click(); });
  $('dropzone').addEventListener('click', () => pickDirectory());

  $('inputDir').addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    markFilesSource();
    acceptFiles(files.map(f => ({ file: f, rel: f.webkitRelativePath || f.name })));
    e.target.value = '';
  });

  $('inputFiles').addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    markFilesSource();
    acceptFiles(files.map(f => ({ file: f, rel: f.webkitRelativePath || f.name })));
    e.target.value = '';
  });

  const dz = $('dropzone');
  ['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, (e) => {
    e.preventDefault();
    e.stopPropagation();
    dz.classList.add('is-drag');
  }));
  ['dragleave', 'dragend'].forEach(ev => dz.addEventListener(ev, (e) => {
    e.preventDefault();
    dz.classList.remove('is-drag');
  }));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    dz.classList.remove('is-drag');
    if (e.dataTransfer) handleDrop(e.dataTransfer);
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  $('btnParse').addEventListener('click', () => {
    parseAndGroup(false);
    go(2);
  });

  $('groupMode').addEventListener('change', () => {
    $('minGroup').disabled = $('groupMode').value === 'file';
    rememberGroupMode();
    if (rebuildGroups({ mode: $('groupMode').value, minGroup: $('minGroup').value, rulesText: currentRulesText() })) {
      renderGroups();
    }
  });
  $('minGroup').addEventListener('change', () => {
    rememberGroupMode();
    if (rebuildGroups({ mode: $('groupMode').value, minGroup: $('minGroup').value, rulesText: currentRulesText() })) {
      renderGroups();
    }
  });
  $('btnRegroup').addEventListener('click', () => {
    if (!rebuildGroups({ mode: $('groupMode').value, minGroup: $('minGroup').value, rulesText: currentRulesText() })) return;
    renderGroups();
    toast(`重新分组完成，共 ${S.groups.length} 组`, 'ok');
  });
  /* 手动兜底：书名被老版本「吞字 / 挪位」过时，一键按原始文件名重解析补回来 */
  if ($('btnFixTitles')) $('btnFixTitles').addEventListener('click', () => {
    const before = S.groups.filter(g => looksSwallowed(g.title || g.name)).length;
    let n = 0;
    try { n = repairParsedTitles(); } catch (e) { n = 0; }
    S.settings.parseRev = 4;
    saveSettings();
    S.groups.forEach(g => { if (!g.edited) g.subtitle = autoSubtitle(g); });
    sortGroups();
    renderGroups();
    renderTorrents();
    renderPublish();
    scheduleSave(200);
    if (n) toast(`已按原始文件名重解析 ${fmtInt(n)} 个书名（吞掉的数字、被挪到前面的《书名》都还原了），这些组请重新生成种子`, 'warn');
    else toast(before ? '这些书名没能自动补回，请在「编辑」里手动改一下' : '没有发现需要修复的书名', before ? 'warn' : 'ok');
  });
  $('groupSearch').addEventListener('input', (e) => { S.search = e.target.value; renderGroups(); });

  $('btnEditRules').addEventListener('click', () => {
    const box = $('rulesEditor');
    box.hidden = !box.hidden;
    if (!box.hidden) {
      $('rulesInput').value = currentRulesText();
      $('rulesInput').focus();
    }
  });
  $('btnRulesReset').addEventListener('click', () => { $('rulesInput').value = DEFAULT_RULES; });
  $('btnRulesApply').addEventListener('click', () => {
    S.settings.rules = $('rulesInput').value;
    saveSettings();
    rebuildGroups({ mode: $('groupMode').value, minGroup: $('minGroup').value, rulesText: currentRulesText() });
    renderGroups();
    toast(`规则已应用，共 ${S.groups.length} 组`, 'ok');
  });

  $('groupBody').addEventListener('click', (e) => {
    /* 刚用「按住滑动」框选过：这一下 click 不要打开抽屉 */
    if (P.suppressRowClick) { P.suppressRowClick = false; return; }
    const tr = e.target.closest('tr[data-gid]');
    if (!tr) return;
    if (e.target.closest('input[type="checkbox"]')) return;   // 复选框交给 change 处理
    const gid = tr.dataset.gid;
    const btn = e.target.closest('button[data-act]');
    if (btn) {
      e.stopPropagation();
      if (btn.dataset.act === 'edit') openDrawer(gid);
      if (btn.dataset.act === 'read') openReader(gid);
      if (btn.dataset.act === 'dedup') openDedup(gid);
      if (btn.dataset.act === 'shot') shotPdfGroup(gid);
      if (btn.dataset.act === 'unpub' || btn.dataset.act === 'pub') togglePublished(gid);
      if (btn.dataset.act === 'torrent') {
        const g = groupById(gid);
        if (g) { go(3); generateOne(g, true); }
      }
      return;
    }
    openDrawer(gid);
  });

  $('groupBody').addEventListener('change', (e) => {
    const cb = e.target.closest('.g-check');
    if (!cb) return;
    const gid = cb.dataset.gid;
    const i = S.selected.indexOf(gid);
    if (cb.checked && i < 0) S.selected.push(gid);
    if (!cb.checked && i >= 0) S.selected.splice(i, 1);
    const row = cb.closest('tr');
    if (row) row.classList.toggle('is-checked', cb.checked);
    updateBulkBar();
  });

  $('groupCheckAll').addEventListener('change', (e) => {
    S.selected = e.target.checked ? S.groups.map(g => g.id) : [];
    renderGroups();
  });

  /* 分组列表：按住鼠标往下/往上划，划过的行依次勾上（方便批量合并）。
     和「点一下打开抽屉」共存：位移超过 6px 才算滑动，抬手后吃掉那一次 click。
     按「起点行 → 当前行」整段勾选，快速划过也不会漏行。 */
  let dragSel = null;
  const groupRowList = () => Array.from($('groupBody').querySelectorAll('tr[data-gid]'));
  $('groupBody').addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, input, a, label')) return;
    const tr = e.target.closest('tr[data-gid]');
    if (!tr) return;
    dragSel = { x: e.clientX, y: e.clientY, moved: false, anchor: groupRowList().indexOf(tr) };
  });
  document.addEventListener('pointermove', (e) => {
    if (!dragSel) return;
    if (!dragSel.moved) {
      if (Math.abs(e.clientX - dragSel.x) + Math.abs(e.clientY - dragSel.y) < 6) return;
      dragSel.moved = true;
      document.body.classList.add('is-row-drag');
      const sel = window.getSelection && window.getSelection();
      if (sel && sel.removeAllRanges) sel.removeAllRanges();
    }
    e.preventDefault();
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const tr = el && el.closest ? el.closest('#groupBody tr[data-gid]') : null;
    if (!tr) return;
    const rows = groupRowList();
    const cur = rows.indexOf(tr);
    if (cur < 0) return;
    const from = Math.min(dragSel.anchor, cur);
    const to = Math.max(dragSel.anchor, cur);
    let added = 0;
    for (let i = from; i <= to; i++) {
      const row = rows[i];
      const gid = row.dataset.gid;
      if (S.selected.indexOf(gid) >= 0) continue;
      S.selected.push(gid);
      row.classList.add('is-checked');
      const cb = row.querySelector('.g-check');
      if (cb) cb.checked = true;
      added++;
    }
    if (added) updateBulkBar();
  }, { passive: false });
  const endDragSel = () => {
    if (!dragSel) return;
    if (dragSel.moved) {
      P.suppressRowClick = true;
      document.body.classList.remove('is-row-drag');
      /* click 一般紧接着 pointerup 就来了；万一没来（松手在表格外）也别把这个标志留下 */
      setTimeout(() => { P.suppressRowClick = false; }, 200);
    }
    dragSel = null;
  };
  document.addEventListener('pointerup', endDragSel);
  document.addEventListener('pointercancel', endDragSel);

  $('btnMergeSel').addEventListener('click', mergeSelected);
  $('btnClearSel').addEventListener('click', () => { S.selected = []; renderGroups(); });

  $('btnDrawerClose').addEventListener('click', closeDrawer);
  $('drawerMask').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      /* 合集排版弹窗是抽屉里开的，先关它，别把抽屉一起关掉 */
      if (!$('setMask').hidden) { closeSetModal(); return; }
      if (!$('drawer').hidden) closeDrawer();
      if (!$('settingsMask').hidden) closeSettings();
      if (!$('helpMask').hidden) $('helpMask').hidden = true;
    }
  });

  bindDrawerField('dName', 'name');
  bindDrawerField('dTitle', 'title');
  bindDrawerField('dSubtitle', 'subtitle');
  bindDrawerField('dAuthor', 'author');
  bindDrawerField('dSeries', 'series');
  bindDrawerField('dCover', 'cover');
  bindDrawerField('dIntro', 'intro');
  bindDrawerField('dType', 'typeValue');

  /* ---- 合集：勾选 / 清单 / 识别 / 合并 ---- */
  $('dSetOn').addEventListener('change', () => {
    const g = groupById(S.activeGid);
    if (!g) return;
    g.setOn = $('dSetOn').checked;
    $('dSetBody').hidden = !g.setOn;
    if (g.setOn) {
      if (String(g.setList || '').trim()) {
        setSyncBooks(g);
        applySet(g);
        refreshSetIntroIfAuto(g);
      } else {
        detectSet(g);              // 一勾就先试着从正文目录认，省得手打
      }
    } else {
      updateSetNote();
      updateDrawerPreview();
    }
    updateSetIntroNote(g);
    renderGroups();
    scheduleSave(400);
  });

  $('dSetMerge').addEventListener('change', () => {
    const g = groupById(S.activeGid);
    if (!g) return;
    g.setMerge = $('dSetMerge').checked;
    if (g.setOn) {
      setSyncBooks(g);
      applySet(g);
      refreshSetIntroIfAuto(g);
    }
    updateSetNote();
    updateSetIntroNote(g);
    renderGroups();
    scheduleSave(400);
  });

  $('dSetList').addEventListener('change', () => {
    const g = groupById(S.activeGid);
    if (!g) return;
    g.setList = $('dSetList').value;
    if (g.setOn) {
      setSyncBooks(g);              // 分册增减：保留已抓的简介，删掉的册一起丢
      applySet(g);                  // 清单改完就同步到标题/副标题
      refreshSetIntroIfAuto(g);     // 简介是自动排的就跟着重排
    }
    updateSetNote();
    updateSetIntroNote(g);
    renderGroups();
    scheduleSave(400);
  });

  $('btnSetDetect').addEventListener('click', () => {
    const g = groupById(S.activeGid);
    if (g) detectSet(g);
  });

  $('btnSetApply').addEventListener('click', () => {
    const g = groupById(S.activeGid);
    if (!g) return;
    const items = setItemsOn(g);
    if (!items.length) { toast('先勾上「是合集」并填好分册清单', 'warn'); return; }
    applySet(g);
    scheduleSave(300);
    toast(`已把 ${items.length} 册用 & 拼进标题和副标题`, 'ok');
  });

  /* ---- 合集：分册简介排版弹窗 ---- */
  $('btnSetIntro').addEventListener('click', openSetModal);
  $('btnSmClose').addEventListener('click', closeSetModal);
  $('btnSmCancel').addEventListener('click', closeSetModal);
  $('setMask').addEventListener('click', (e) => { if (e.target.id === 'setMask') closeSetModal(); });
  $('btnSmWrite').addEventListener('click', writeSetIntro);
  $('btnSmRebuild').addEventListener('click', () => {
    SM.dirty = false;
    rebuildSmLayout(true);
    toast('已按选项重排', 'ok');
  });

  $('btnSmHeadFill').addEventListener('click', () => {
    const g = groupById(SM.gid);
    if (!g) return;
    if (!setItemsOn(g).length) { smStatus('分册清单是空的：先填清单再重填主副标题', 'err'); return; }
    const d = setHeadDefaults(g);
    $('smHeadTitle').value = d.title;
    $('smHeadSub').value = d.subtitle;
    smStatus('主标题、副标题已按分册重填，点「写入主副标题和简介」生效');
  });

  ['smWithList', 'smWithTitle', 'smWithCover', 'smWithMeta', 'smWithLink'].forEach((id) => {
    $(id).addEventListener('change', () => {
      const g = groupById(SM.gid);
      if (!g) return;
      g.setOpts = {
        v: 2,
        list: $('smWithList').checked,
        title: $('smWithTitle').checked,
        cover: $('smWithCover').checked,
        meta: $('smWithMeta').checked,
        link: $('smWithLink').checked
      };
      SM.dirty = false;             // 改选项就是明说要重排，手改内容让位
      rebuildSmLayout(true);
      if (g.setIntroIn && String(g.intro || '') === String(g.setIntroAuto || '')) refreshSetIntroIfAuto(g);
      scheduleSave(400);
    });
  });

  $('btnSmHost').addEventListener('click', () => {
    const g = groupById(SM.gid);
    if (g) hostSetCovers(g);
  });

  $('btnSmAll').addEventListener('click', () => {
    const g = groupById(SM.gid);
    if (!g) return;
    (g.setBooks || []).forEach(b => { b.on = true; });
    renderSmList(g);
    rebuildSmLayout(true);
    scheduleSave(400);
  });

  $('btnSmNone').addEventListener('click', () => {
    const g = groupById(SM.gid);
    if (!g) return;
    (g.setBooks || []).forEach(b => { b.on = false; });
    renderSmList(g);
    rebuildSmLayout(true);
    scheduleSave(400);
  });

  $('btnSmClear').addEventListener('click', () => {
    const g = groupById(SM.gid);
    if (!g) return;
    const got = (g.setBooks || []).filter(b => String(b.i || '').trim()).length;
    if (!got) return;
    if (!confirm(`清空这 ${got} 册的简介正文？（可以从豆瓣重抓，或重新粘贴）`)) return;
    (g.setBooks || []).forEach((b) => { b.i = ''; b.src = ''; b.m = null; });
    renderSmList(g);
    rebuildSmLayout(true);
    scheduleSave(400);
  });

  $('btnSmGrab').addEventListener('click', () => {
    const g = groupById(SM.gid);
    if (g) grabAllSetIntros(g);
  });

  /* 分册列表：勾选 / 改正文 / 单册抓取 */
  $('smList').addEventListener('change', (e) => {
    const cb = e.target.closest('input[data-act="on"]');
    if (!cb) return;
    const g = groupById(SM.gid);
    if (!g) return;
    const row = cb.closest('.sm-row');
    const b = (g.setBooks || [])[Number(row && row.dataset.i)];
    if (!b) return;
    b.on = cb.checked;
    row.classList.toggle('is-off', !b.on);
    rebuildSmLayout(false);
    scheduleSave(400);
  });

  $('smList').addEventListener('input', (e) => {
    const ta = e.target.closest('textarea[data-act="intro"]');
    if (!ta) return;
    const g = groupById(SM.gid);
    if (!g) return;
    const row = ta.closest('.sm-row');
    const b = (g.setBooks || [])[Number(row && row.dataset.i)];
    if (!b) return;
    b.i = ta.value;
    if (b.src !== 'douban') b.src = b.i.trim() ? 'manual' : '';
    /* 徽标跟着字数走，但不重排整块 HTML（会丢光标） */
    const badge = row.querySelector('.sm-badge');
    if (badge) {
      const len = b.i.trim().length;
      badge.className = 'sm-badge' + (len ? ' is-ok' : '');
      badge.textContent = len ? `${b.src === 'douban' ? '豆瓣' : '已填'} · ${fmtInt(len)} 字` : '还没有简介';
    }
    clearTimeout(SM.timer);
    SM.timer = setTimeout(() => {
      rebuildSmLayout(false);
      updateSetIntroNote(g);
      scheduleSave(700);
    }, 450);
  });

  $('smList').addEventListener('click', async (e) => {
    const g0 = groupById(SM.gid);
    if (!g0) return;

    /* 「豆瓣链接」：照常在新标签打开豆瓣条目，同时按各册豆瓣信息重填合集主标题 / 副标题（重复字段合并） */
    const headLink = e.target.closest('a[data-act="fillhead"]');
    if (headLink) {
      const d = setHeadByMeta(g0);
      if ($('smHeadTitle')) $('smHeadTitle').value = d.title;
      if ($('smHeadSub')) $('smHeadSub').value = d.subtitle;
      smStatus(`已按豆瓣条目重填合集主标题 / 副标题（${(g0.setBooks || []).length} 册，重复的作者、年份、出版社已合并），点「写入主副标题和简介」生效`);
      return;
    }

    /* 「换词条」：展开一行输入，填豆瓣链接 / ID / 别名搜 */
    const sw = e.target.closest('a[data-act="switch"]');
    if (sw) {
      e.preventDefault();
      const row = sw.closest('.sm-row');
      const box = row && row.querySelector('.sm-switch');
      if (!box) return;
      box.hidden = !box.hidden;
      if (!box.hidden) {
        const inp = box.querySelector('input[data-act="switch-q"]');
        if (inp) { inp.value = ''; inp.focus(); }
      }
      return;
    }
    const cancel = e.target.closest('button[data-act="switch-cancel"]');
    if (cancel) {
      const box = cancel.closest('.sm-switch');
      if (box) box.hidden = true;
      return;
    }

    /* 候选条目：点了就抓这一条（豆瓣链接直达，不再走搜索） */
    const cand = e.target.closest('button[data-act="cand"]');
    if (cand) {
      const row0 = cand.closest('.sm-row');
      const b0 = (g0.setBooks || [])[Number(row0 && row0.dataset.i)];
      const id = cand.dataset.id;
      if (!b0 || !id) return;
      const box0 = row0.querySelector('.sm-switch');
      if (box0) box0.hidden = true;
      await smGrabOne(g0, b0, `${DOUBAN_API}/subject/${id}/`, cand);
      return;
    }

    const btn = e.target.closest('button[data-act="grab"], button[data-act="switch-go"], button[data-act="host"]');
    if (!btn) return;
    const isGrab = btn.dataset.act === 'grab';
    const isSwitch = btn.dataset.act === 'switch-go';
    const row = btn.closest('.sm-row');
    const b = (g0.setBooks || [])[Number(row && row.dataset.i)];
    if (!b) return;

    /* 单册海报转存：不用等抓简介那一套，传完只换这一册的图 */
    if (btn.dataset.act === 'host') {
      btn.disabled = true;
      btn.textContent = '转存中…';
      await hostSetCovers(g0, b);
      return;
    }

    /* 抓取 / 换词条搜索：先列候选，让用户挑一条，不再默认取第一条 */
    const box = row.querySelector('.sm-switch');
    const inp = row.querySelector('input[data-act="switch-q"]');
    if (isGrab) {
      if (box) box.hidden = false;
      if (inp) inp.value = b.t;
      try { row.scrollIntoView({ block: 'nearest' }); } catch (err) { /* 忽略 */ }
    } else if (isSwitch && !String((inp && inp.value) || '').trim()) {
      smStatus('先填豆瓣链接 / ID，或换个书名关键词', 'err');
      if (inp) inp.focus();
      return;
    }
    await smSearchRow(g0, b, row);
  });

  $('smLayout').addEventListener('input', () => {
    SM.dirty = true;
    updateSmCounts(groupById(SM.gid));
  });

  /* 划词搜索：在某册正文 / 排版区里选中一段文字，旁边浮出「搜豆瓣」 */
  $('setMask').addEventListener('mouseup', (e) => {
    if (e.target && e.target.closest && e.target.closest('#smPickBtn')) return;
    setTimeout(() => smPickFromMouse(e), 30);
  });
  $('setMask').addEventListener('keyup', (e) => {
    if (e.key === 'Escape') { smPickHide(); return; }
    if (e.shiftKey) setTimeout(() => smPickFromMouse({ clientX: 160, clientY: 160 }), 30);
  });

  /* 「换词条」输入框里回车 = 搜索 */
  $('smList').addEventListener('keydown', (e) => {
    const inp = e.target.closest('input[data-act="switch-q"]');
    if (!inp || e.key !== 'Enter') return;
    e.preventDefault();
    const go = inp.closest('.sm-switch').querySelector('button[data-act="switch-go"]');
    if (go) go.click();
  });
  /* 改了书名 / 作者 / 分组名，查重用的关键词也跟着变 */
  ['dTitle', 'dAuthor', 'dName'].forEach((id) => {
    $(id).addEventListener('input', updateDedupUI);
  });

  /* ---- 抽屉里的文件整理：勾选 → 拆出 / 移动到其他分组 ---- */
  $('dFiles').addEventListener('change', (e) => {
    const cb = e.target.closest('input[type="checkbox"]');
    if (!cb) return;
    if (!S.drawerSel) S.drawerSel = new Set();
    if (cb.checked) S.drawerSel.add(cb.value); else S.drawerSel.delete(cb.value);
    updateFileOps();
  });

  $('btnSplitFiles').addEventListener('click', () => {
    const g = groupById(S.activeGid);
    if (!g) return;
    const ng = splitFilesToNewGroup(g, Array.from(S.drawerSel || []));
    if (!ng) return;
    openDrawer(ng.id);
    toast(`已拆出新分组「${ng.title}」，两组的种子都要重新生成`, 'ok');
  });

  $('dMoveTarget').addEventListener('change', (e) => {
    const g = groupById(S.activeGid);
    const target = groupById(e.target.value);
    if (!g || !target) return;
    const ids = Array.from(S.drawerSel || []);
    if (!moveFilesTo(g, target, ids)) { updateFileOps(); return; }
    S.drawerSel = new Set();
    afterStructureChange();
    if (!groupById(g.id)) {
      closeDrawer();
      toast(`已把 ${ids.length} 个文件移到「${target.title}」，原分组已空并移除`, 'ok');
      return;
    }
    renderDrawerFiles(g);
    renderMoveTargets(g);
    updateCoverUI();
    updateDrawerShot(g);
    updateDrawerPreview();
    $('drawerSub').textContent = `${g.name} · ${g.fileIds.length} 个文件`;
    toast(`已移动 ${ids.length} 个文件到「${target.title}」，种子需重新生成`, 'ok');
  });

  $('btnHostCover').addEventListener('click', async () => {
    const g = groupById(S.activeGid);
    if (!g) return;
    const btn = $('btnHostCover');
    btn.disabled = true;
    btn.textContent = '转存中…';
    try {
      const url = await hostOneCover(g);
      g.edited = true;
      updateCoverUI();
      updateDrawerPreview();
      renderGroups();
      if (S.step === 4) renderPublish();
      toast('封面已转存：' + url, 'ok');
    } catch (e) {
      toast('转存失败：' + (e && e.message ? e.message : e), 'err');
    } finally {
      updateCoverUI();
    }
  });

  $('btnCopyBbcode').addEventListener('click', () => {
    const g = groupById(S.activeGid);
    if (g) copyText(buildBbcode(g), '简介已复制');
  });
  $('btnOpenLink').addEventListener('click', () => {
    const g = groupById(S.activeGid);
    if (g) openUpload(g);
  });
  $('btnDedupIntro').addEventListener('click', () => openDedup());
  $('btnMarkPub').addEventListener('click', () => togglePublished());
  $('btnDrawerGen').addEventListener('click', async () => {
    const g = groupById(S.activeGid);
    if (!g || g.status === 'busy') return;
    const ok = await generateOne(g, false);
    updateDrawerTorrent(g);
    if (ok) toast(`种子已生成：${g.torrent.filename}（已随转载链接带走）`, 'ok');
  });
  $('btnReadGroup').addEventListener('click', () => {
    const g = groupById(S.activeGid);
    if (g) openReader(g.id);
  });
  $('btnDrawerDl').addEventListener('click', () => {
    const g = groupById(S.activeGid);
    if (g && g.torrent) downloadBlob(g.torrent.blob, g.torrent.filename);
  });

  // 豆瓣抓取面板
  $('btnPgFetch').addEventListener('click', pgFetch);
  $('btnDedup').addEventListener('click', () => openDedup());
  $('pgQuery').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); pgFetch(); }
  });
  $('pgQuery').addEventListener('input', () => {
    const ta = $('pgQuery');
    const lines = Math.min(4, Math.max(1, ta.value.split('\n').length));
    ta.rows = lines;
    ta.style.height = (34 + (lines - 1) * 18) + 'px';
    /* 用户自己打了字，就不再沿用手划选的词 */
    pgDropSelection();
    updatePgBtnLabel();
    pgRefreshInputState();
  });
  $('btnPgClear').addEventListener('click', () => {
    pgSetQuery('');
    pgDropSelection();
    pgSay('已清空，直接输入书名 / 豆瓣链接 / 豆瓣 ID 就能搜。');
    $('pgQuery').focus();
  });
  /* 划词搜索：点按钮会清掉选区，所以先记住抽屉里划中的文字 */
  document.addEventListener('selectionchange', pgRememberSelection);
  $('drawer').addEventListener('mouseup', pgRememberSelection);
  $('pgResults').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'pick') {
      const id = btn.dataset.id;
      const item = S.pgList.find(x => String(x.id) === String(id));
      const all = Array.from($('pgResults').querySelectorAll('[data-act="pick"]'));
      all.forEach(b => { b.disabled = true; });
      if (btn.classList) btn.classList.add('is-active');
      try {
        await loadDoubanDetail(id, { fallbackCover: item && item.cover });
      } catch (err) {
        pgSay('抓取失败：' + esc(err && err.message ? err.message : String(err)), 'err');
      } finally {
        all.forEach(b => { b.disabled = false; });
        if (btn.classList) btn.classList.remove('is-active');
      }
    }
    if (act === 'fill') {
      const g = groupById(S.activeGid);
      if (g && S.pgMeta) applyBookMeta(g, S.pgMeta);
      else toast('没有可填入的数据，先抓取一次', 'warn');
    }
    if (act === 'copyisbn' && S.pgMeta && S.pgMeta.isbn) {
      copyText(S.pgMeta.isbn, 'ISBN 已复制');
    }
  });

  // 设置
  const bindSetting = (id, key, type) => {
    const el = $(id);
    el.addEventListener(type === 'check' ? 'change' : 'input', () => {
      S.settings[key] = type === 'check' ? el.checked : el.value;
      saveSettings();
      if (key === 'template') {
        renderPublish();
      }
      if (key === 'siteBase' || key === 'uploadPath' || key === 'typeValue') {
        updateTargetPreview();
        if (S.step === 4) renderPublish();
      }
      renderSettingsSummary();
    });
  };
  bindSetting('setSiteBase', 'siteBase');
  bindSetting('setUploadPath', 'uploadPath');
  bindSetting('setType', 'typeValue');
  bindSetting('setComment', 'comment');
  $('setCorsProxy').addEventListener('input', () => {
    S.settings.corsProxy = $('setCorsProxy').value.trim();
    saveSettings();
    updatePgBadge();
  });
  bindSetting('setLskyApi', 'lskyApi');
  bindSetting('setLskyToken', 'lskyToken');
  $('btnLskyTest').addEventListener('click', lskyTest);
  $('btnDbLogin').addEventListener('click', doubanLoginFlow);
  $('btnDbTest').addEventListener('click', doubanTest);
  const onCookieEdit = () => {
    setDoubanCookie($('setDoubanCookie').value);
    setDoubanState(doubanStateSummary());
    updatePgBadge();
  };
  $('setDoubanCookie').addEventListener('input', onCookieEdit);
  $('setDoubanCookie').addEventListener('change', onCookieEdit);
  $('setPiece').addEventListener('change', () => { S.settings.piece = Number($('setPiece').value); saveSettings(); renderSettingsSummary(); });
  $('setRootName').addEventListener('input', () => {
    S.settings.rootName = $('setRootName').value.trim();
    saveSettings();
    updateRootPlaceholder();
    renderSettingsSummary();
  });
  $('setRootName').addEventListener('change', () => {
    /* 根目录名写进了种子 info，改了旧种子的 info hash 全部作废 */
    const n = S.groups.filter(g => g.torrent).length;
    if (!n) return;
    S.groups.forEach(g => { if (g.torrent) { g.torrent = null; g.status = 'idle'; g.progress = 0; g.error = ''; } });
    renderTorrents(); renderPublish(); updateNav();
    toast(`${n} 个种子已作废（根目录名变了），重新生成即可`, 'warn');
  });
  $('setPrivate').addEventListener('change', () => { S.settings.privateFlag = $('setPrivate').checked; saveSettings(); renderSettingsSummary(); });
  $('setSkipNonBook').addEventListener('change', () => {
    S.settings.skipNonBook = $('setSkipNonBook').checked;
    saveSettings();
    if (S.files.length) toast('已更新过滤规则，重新导入后生效', 'warn');
  });

  $('btnGenerateAll').addEventListener('click', generateAll);
  $('btnDownloadZip').addEventListener('click', downloadZip);
  $('btnToPublish').addEventListener('click', () => go(4));
  $('btnBackToTorrent').addEventListener('click', () => go(3));
  $('btnToTorrent').addEventListener('click', () => go(3));

  $('torrentBody').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const tr = btn.closest('tr[data-gid]');
    const g = groupById(tr.dataset.gid);
    if (!g) return;
    if (btn.dataset.act === 'gen') generateOne(g, true);
    if (btn.dataset.act === 'dl') downloadGroup(g);
  });

  $('tplInput').addEventListener('input', debounce(() => {
    S.settings.template = $('tplInput').value;
    saveSettings();
    if (S.step === 4) renderPublish();
  }, 300));
  $('btnResetTpl').addEventListener('click', () => {
    $('tplInput').value = DEFAULT_TEMPLATE;
    S.settings.template = DEFAULT_TEMPLATE;
    saveSettings();
    renderPublish();
    toast('模板已恢复默认', 'ok');
  });

  $('tokenRow').innerHTML = TOKENS.map(t => `<button class="token" data-token="${t}">${t}</button>`).join('');
  $('tokenRow').addEventListener('click', (e) => {
    const btn = e.target.closest('.token');
    if (!btn) return;
    const ta = $('tplInput');
    const token = btn.dataset.token;
    const start = ta.selectionStart || 0;
    const end = ta.selectionEnd || 0;
    ta.value = ta.value.slice(0, start) + token + ta.value.slice(end);
    ta.focus();
    ta.selectionStart = ta.selectionEnd = start + token.length;
    S.settings.template = ta.value;
    saveSettings();
    renderPublish();
  });

  $('publishSearch').addEventListener('input', debounce((e) => {
    S.publishSearch = e.target.value;
    renderPublish();
  }, 180));

  $('publishList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const card = btn.closest('.pub-card');
    const g = groupById(card.dataset.gid);
    if (!g) return;
    const act = btn.dataset.act;
    if (act === 'toggle') {
      const body = card.querySelector('.pub-body');
      body.hidden = !body.hidden;
      btn.textContent = body.hidden ? '详情' : '收起';
    }
    if (act === 'copy') copyText(buildBbcode(g), '简介已复制');
    if (act === 'dedup') openDedup(g.id);
    if (act === 'markpub') togglePublished(g.id);
    if (act === 'copylink') copyText(buildLink(g).url, '转载链接已复制');
    if (act === 'open') openUpload(g);
    if (act === 'shot') shotPdfGroup(g.id);
    if (act === 'hostcover') {
      btn.disabled = true;
      btn.textContent = '转存中…';
      hostOneCover(g).then((url) => {
        g.edited = true;
        renderPublish();
        toast('封面已转存：' + url, 'ok');
      }).catch((err) => {
        btn.disabled = false;
        btn.textContent = '转存封面';
        toast('转存失败：' + (err && err.message ? err.message : err), 'err');
      });
    }
  });

  $('btnHostAll').addEventListener('click', hostAllCovers);
  $('btnFetchCovers').addEventListener('click', batchFetchCovers);
  $('btnHidePub').addEventListener('click', () => {
    S.hidePublished = !S.hidePublished;
    renderPublish();
  });

  $('catBookmarklet').addEventListener('click', (e) => {
    e.preventDefault();
    copyText($('catBookmarklet').dataset.code || '', '书签代码已复制：新建书签，把代码粘到「网址」里');
  });
  $('btnCopyCat').addEventListener('click', () => {
    copyText($('btnCopyCat').dataset.code || '', '书签代码已复制');
  });

  $('btnCopyAll').addEventListener('click', () => {
    if (!S.groups.length) return;
    const text = S.groups.map(g => `【${g.title || g.name}】\n${buildBbcode(g)}`).join('\n\n----------\n\n');
    copyText(text, `已复制 ${S.groups.length} 条简介`);
  });

  $('btnSiteSettings').addEventListener('click', () => openSettings());
  $('btnOpenSettings').addEventListener('click', () => openSettings());

  /* 发种进度存档：换包前导出，回到这个包时导入 */
  $('btnProgress').addEventListener('click', openProj);
  $('btnProjClose').addEventListener('click', closeProj);
  $('btnProjOk').addEventListener('click', closeProj);
  $('projMask').addEventListener('click', (e) => { if (e.target === $('projMask')) closeProj(); });
  $('btnProjExport').addEventListener('click', exportProjectProgress);
  $('btnProjImport').addEventListener('click', pickProjectFile);
  $('projInput').addEventListener('change', () => {
    const inp = $('projInput');
    const f = inp.files && inp.files[0];
    if (f) importProjectProgress(f);
  });
  $('setTabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (b) showSettingsTab(b.dataset.tab);
  });
  $('setSummary').addEventListener('click', (e) => {
    const item = e.target.closest('[data-set-tab]');
    if (item) openSettings(item.dataset.setTab);
  });
  $('btnSettingsOk').addEventListener('click', closeSettings);
  $('btnSettingsClose').addEventListener('click', closeSettings);
  $('settingsMask').addEventListener('click', (e) => { if (e.target === $('settingsMask')) closeSettings(); });

  $('btnReset').addEventListener('click', () => {
    if (S.files.length && !confirm('确定清空当前导入的文件和分组吗？本机保存的进度也会一起删掉，设置保留。')) return;
    S.files = [];
    S.groups = [];
    S.rootName = '电子书';
    S.selected = [];
    S.activeGid = null;
    $('inputDir').value = '';
    $('inputFiles').value = '';
    clearSaved();
    renderImport();
    renderGroups();
    renderTorrents();
    renderPublish();
    updateNav();
    go(1);
    toast('已清空', 'ok');
  });

  $('btnHelp').addEventListener('click', () => { $('helpMask').hidden = false; });
  $('btnHelpClose').addEventListener('click', () => { $('helpMask').hidden = true; });
  $('btnHelpOk').addEventListener('click', () => { $('helpMask').hidden = true; });
  $('helpMask').addEventListener('click', (e) => { if (e.target === $('helpMask')) $('helpMask').hidden = true; });
}

/* ============================================================
 * 豆瓣抓取（书籍 PT-Gen）
 * 通过本地抓取服务 /api/proxy 或自填 CORS 代理读取豆瓣图书页，
 * 解析成结构化字段，并生成 PT-Gen 风格的 BBCode 简介
 * ============================================================ */

const DOUBAN_API = 'https://book.douban.com';

function squeeze(s) {
  return String(s == null ? '' : s).replace(/[\s\u00a0]+/g, ' ').trim();
}

function splitMulti(v) {
  return v ? String(v).split(/\s*\/\s*/).map(s => s.trim()).filter(Boolean) : [];
}

function emptyBookMeta() {
  return {
    id: '', url: '', title: '', subtitle: '', original: '',
    authors: [], translators: [], publisher: '', year: '', pages: '',
    price: '', binding: '', isbn: '', series: '', rating: '', votes: '',
    cover: '', intro: '', authorIntro: '', tags: []
  };
}

function hasCorsProxy() {
  return !!String(S.settings && S.settings.corsProxy || '').trim();
}

function proxyReady() {
  return S.bookProxy || hasCorsProxy();
}

function buildProxyUrl(target) {
  const prefix = String(S.settings && S.settings.corsProxy || '').trim();
  if (prefix) {
    return prefix.includes('{url}')
      ? prefix.replace(/\{url\}/g, encodeURIComponent(target))
      : prefix + encodeURIComponent(target);
  }
  return '/api/proxy?url=' + encodeURIComponent(target);
}

/* 豆瓣 Cookie：豆瓣会把「异常 IP」的请求跳到 sec.douban.com 要求登录，
   带上登录态（dbcl2）一般就能放行。只存本机 localStorage，不写种子、不随进度导出。 */
const DOUBAN_CK_KEY = 'lyclub.doubanCookie.v1';

function doubanCookie() {
  try { return String(localStorage.getItem(DOUBAN_CK_KEY) || '').trim(); } catch (e) { return ''; }
}

function setDoubanCookie(v) {
  try {
    /* 有人会连「Cookie:」前缀一起复制，也常带换行，这里统一清一下 */
    const s = String(v || '')
      .replace(/^\s*cookie\s*:\s*/i, '')
      .replace(/[\r\n]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (s) localStorage.setItem(DOUBAN_CK_KEY, s);
    else localStorage.removeItem(DOUBAN_CK_KEY);
  } catch (e) { /* 隐私模式写不进去就算了 */ }
}

/* 豆瓣风控时只提示一次，别在批量抓取里刷屏 */
let doubanBlockNotified = false;

function markDoubanBlocked(msg) {
  if (doubanBlockNotified) return;
  doubanBlockNotified = true;
  setTimeout(() => { doubanBlockNotified = false; }, 20000);
  toast(msg, 'err');
}

async function proxyFetch(target) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), 25000) : 0;
  try {
    const ck = doubanCookie();
    const opt = { cache: 'no-store', signal: ctl ? ctl.signal : undefined };
    if (ck) opt.headers = { 'X-Lyclub-Cookie': ck };
    const r = await fetch(buildProxyUrl(target), opt);
    if (!r.ok) {
      /* 本地服务会把「豆瓣要求登录」当 JSON 报回来，原样带出去，用户才知道该做什么 */
      let j = null;
      try { j = await r.json(); } catch (e) { j = null; }
      if (j && j.code === 'DOUBAN_LOGIN') {
        markDoubanBlocked(j.error || '豆瓣要求登录验证');
        throw new Error(j.error || '豆瓣要求登录验证');
      }
      throw new Error((j && j.error) || `抓取失败（HTTP ${r.status}）`);
    }
    return await r.text();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function doubanIdOf(q) {
  const s = String(q || '').trim();
  const m = s.match(/douban\.com\/(?:subject|book)\/(\d+)/i);
  if (m) return m[1];
  if (/^\d{5,9}$/.test(s)) return s;
  return '';
}

/* 把 #info 里的「标签: 值」按行拆成键值对 */
function readInfoFields(info) {
  const clone = info.cloneNode(true);
  /* 用不可见标记代替 <br>，先把源码里的缩进换行压平，避免把一行拆成两行 */
  Array.from(clone.querySelectorAll('br')).forEach(br => br.replaceWith('\u0001'));
  const out = {};
  clone.textContent.replace(/[\s\u00a0]+/g, ' ').split('\u0001').forEach(line => {
    const s = squeeze(line);
    if (!s) return;
    const m = s.match(/^([^:：]{1,10})[:：]\s*(.+)$/);
    if (!m) return;
    const key = m[1].replace(/[\s\u00a0]/g, '');
    const val = m[2].trim();
    if (!key || !val) return;
    out[key] = out[key] ? out[key] + ' / ' + val : val;
  });
  return out;
}

/* HTML 片段 → 纯文本（保留段落） */
function htmlToText(el) {
  if (!el) return '';
  const clone = el.cloneNode(true);
  Array.from(clone.querySelectorAll('style,script,.a_show_full')).forEach(n => n.remove());
  const html = clone.innerHTML
    .replace(/<\/(p|div|h\d)>/gi, '\u0001')
    .replace(/<br\s*\/?>/gi, '\u0001');
  const tmp = document.createElement('div');
  tmp.innerHTML = html;
  return (tmp.textContent || '')
    .split('\u0001')
    .map(s => squeeze(s))
    .filter(Boolean)
    .join('\n');
}

function parseDoubanBook(html, pageUrl) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const meta = emptyBookMeta();
  meta.url = pageUrl || '';

  const t = doc.querySelector('[property="v:itemreviewed"]');
  if (t) meta.title = squeeze(t.textContent);

  const pic = doc.querySelector('#mainpic a.nbg') || doc.querySelector('#mainpic img');
  if (pic) {
    const src = pic.getAttribute('href') || pic.getAttribute('src') || '';
    meta.cover = src.replace(/\/(s|m|small)\/public\//, '/l/public/');
  }

  const info = doc.querySelector('#info');
  if (info) {
    const f = readInfoFields(info);
    meta.authors = splitMulti(f['作者']);
    meta.translators = splitMulti(f['译者']);
    meta.publisher = f['出版社'] || '';
    meta.year = f['出版年'] || f['出版时间'] || '';
    meta.pages = f['页数'] || '';
    meta.price = f['定价'] || '';
    meta.binding = f['装帧'] || '';
    meta.isbn = f['ISBN'] || '';
    meta.subtitle = f['副标题'] || '';
    meta.original = f['原作名'] || '';
    meta.series = f['丛书'] || '';
  }

  const rating = doc.querySelector('.rating_num') || doc.querySelector('[property="v:average"]');
  if (rating) meta.rating = squeeze(rating.textContent);
  const votes = doc.querySelector('[property="v:votes"]');
  if (votes) meta.votes = squeeze(votes.textContent);

  const report = doc.querySelector('#link-report');
  if (report) {
    const full = report.querySelector('.all .intro') || report.querySelector('.intro');
    meta.intro = htmlToText(full);
  }
  const others = Array.from(doc.querySelectorAll('.intro')).filter(el => !report || !report.contains(el));
  if (others.length) meta.authorIntro = htmlToText(others[0]);

  /* 「豆瓣成员常用的标签」——类别（历史传记/小说文学/经济管理…）就靠它判断 */
  const tagBox = doc.querySelector('#db-tags-section');
  if (tagBox) {
    meta.tags = uniq(Array.from(tagBox.querySelectorAll('a'))
      .map(a => squeeze(a.textContent))
      .filter(Boolean));
  }

  return meta;
}

/* PT-Gen 文本里的字段标签（允许中间有全角空格对齐，如「书　　名」） */
const PTGEN_LABELS = [
  ['作者简介', 'authorSection'],
  ['内容简介', 'introSection'],
  ['豆瓣评分', 'rating'],
  ['出版时间', 'year'],
  ['副标题', 'subtitle'],
  ['原作名', 'original'],
  ['出版社', 'publisher'],
  ['出版年', 'year'],
  ['装帧', 'binding'],
  ['定价', 'price'],
  ['页数', 'pages'],
  ['丛书', 'series'],
  ['书名', 'title'],
  ['作者', 'authors'],
  ['译者', 'translators'],
  ['标签', 'tags'],
  ['ISBN', 'isbn'],
  ['简介', 'introSection']
];

function matchPtgenLine(body) {
  for (let i = 0; i < PTGEN_LABELS.length; i++) {
    const label = PTGEN_LABELS[i][0];
    const field = PTGEN_LABELS[i][1];
    const pattern = '^' + Array.from(label)
      .map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[　\\s]*') + '[　:：\\s]*(.*)$';
    const m = body.match(new RegExp(pattern, 'i'));
    if (m) return { field: field, value: (m[1] || '').trim() };
  }
  return null;
}

/* 解析 PT-Gen 风格的纯文本（也可解析本工具生成的简介） */
function parsePtgenText(text) {
  const meta = emptyBookMeta();
  /* 粘贴到单行输入框时换行会丢，这里先按 ◎ 重新断行 */
  const src = String(text || '').replace(/([◎○●])/g, '\n$1');
  const cm = src.match(/\[img\]\s*([^\[\]]+?)\s*\[\/img\]/i);
  if (cm) meta.cover = cm[1].trim();

  let section = '';
  const intro = [];
  const authorIntro = [];

  src.split(/\r?\n/).forEach(rawLine => {
    const line = rawLine.trim();
    if (!line || /^\[img\]/i.test(line)) return;

    const plain = line.replace(/\[\/?b\]/gi, '').trim();
    if (/^(内容简介|简介)$/.test(plain)) { section = 'intro'; return; }
    if (/^作者简介$/.test(plain)) { section = 'author'; return; }

    if (/^[◎○●]/.test(line)) {
      const body = line.replace(/^[◎○●]\s*/, '');
      const hit = matchPtgenLine(body);
      section = '';
      if (!hit) return;
      const v = hit.value;
      if (hit.field === 'authors' || hit.field === 'translators') {
        if (v) meta[hit.field] = splitMulti(v);
        return;
      }
      if (hit.field === 'tags') {
        meta.tags = String(v).split(/[\/、,，]/).map(t => t.trim()).filter(Boolean);
        return;
      }
      if (hit.field === 'rating') {
        const rm = v.match(/([\d.]+)/);
        if (rm) meta.rating = rm[1];
        else if (v) meta.rating = v;
        const vm = v.match(/(\d{2,})\s*(?:users?|人)/i);
        if (vm) meta.votes = vm[1];
        return;
      }
      if (hit.field === 'introSection') {
        section = 'intro';
        if (v) intro.push(v);
        return;
      }
      if (hit.field === 'authorSection') {
        section = 'author';
        if (v) authorIntro.push(v);
        return;
      }
      if (v && !meta[hit.field]) meta[hit.field] = v;
      return;
    }

    if (section === 'intro') intro.push(line);
    else if (section === 'author') authorIntro.push(line);
    else if (!meta.title && intro.length === 0) intro.push(line);
  });

  meta.intro = intro.join('\n').trim();
  meta.authorIntro = authorIntro.join('\n').trim();
  return meta;
}

/* 结构化字段 → PT-Gen 风格简介正文 */
function metaToIntro(meta, opts) {
  const o = opts || {};
  const L = [];
  const add = (label, value) => { if (value) L.push('◎' + label + '　' + value); };

  if (o.includeTitle && meta.title) {
    add('书　　名', meta.title + (meta.subtitle ? '：' + meta.subtitle : ''));
  }
  add('原作名', meta.original);
  if (o.includeAuthor && meta.authors.length) add('作　　者', meta.authors.join(' / '));
  add('译　　者', meta.translators.join(' / '));
  add('出版社', meta.publisher);
  add('出版年', meta.year);
  add('页　　数', meta.pages);
  add('定　　价', meta.price);
  add('装　　帧', meta.binding);
  add('ISBN', meta.isbn);
  add('丛　　书', meta.series);
  add('豆瓣评分', meta.rating ? meta.rating + (meta.votes ? `（${meta.votes} 人评价）` : '') : '');
  add('豆瓣链接', meta.url);

  if (meta.intro) { L.push(''); L.push('[b]内容简介[/b]'); L.push(meta.intro); }
  if (meta.authorIntro) { L.push(''); L.push('[b]作者简介[/b]'); L.push(meta.authorIntro); }
  return L.join('\n');
}

function applyBookMeta(g, meta) {
  if (!g || !meta) return;
  const tpl = String(S.settings.template || '');
  const includeTitle = !/\{title\}/.test(tpl);
  const includeAuthor = !/\{author\}/.test(tpl);

  let bookTitle = meta.title || '';
  if (meta.subtitle && bookTitle && !bookTitle.includes(meta.subtitle)) bookTitle += '：' + meta.subtitle;
  const authorName = normAuthor((meta.authors || []).filter(Boolean).join(' / '));

  /* 主标题：中文名 + 外文名（豆瓣「原作名」）。站点规范要求「中文名 [外文名]」，不写作者前缀 */
  let title = bookTitle;
  const foreign = String(meta.original || '').trim();
  if (title && foreign && !title.toLowerCase().includes(foreign.toLowerCase())) title = title + ' ' + foreign;
  if (title) g.title = title;
  if (authorName) g.author = authorName;
  if (meta.series) g.series = meta.series;
  /* 出版社 / 出版年写进分组，副标题据此生成，之后重新分组也不会丢 */
  if (meta.publisher) g.publisher = meta.publisher;
  if (meta.year) g.year = String(meta.year);
  if (meta.cover) {
    g.cover = meta.cover;
    g.coverHosted = hostCache()[meta.cover] || '';
  }

  const intro = metaToIntro(meta, { includeTitle, includeAuthor });
  /* 合集简介是从各册排出来的，豆瓣整套的简介不能把它冲掉 */
  const setIntroOn = g.setIntroIn && (g.setBooks || []).some(b => String(b.i || '').trim());
  if (intro && !setIntroOn) g.intro = intro;
  g.subtitle = autoSubtitle(g);
  /* 合集：豆瓣抓回来的是「整套」的标题，这里再用各册书名把它盖回去 */
  if (setItemsOn(g).length) applySet(g, { silent: true });
  g.edited = true;
  /* book.title 存豆瓣原始书名（不带作者前缀），查重就用它去站点搜；
     tags 留着判断特别区的「类别」（小说文学 / 历史传记 / 经济管理…） */
  g.book = {
    id: meta.id || '',
    url: meta.url || '',
    isbn: meta.isbn || '',
    title: meta.title || '',
    tags: (meta.tags && meta.tags.length) ? meta.tags : ((g.book && g.book.tags) || [])
  };
  if (g.torrent && title) g.torrent.filename = sanitizeName(g.title || g.name, 'ebook') + '.torrent';

  $('dTitle').value = g.title;
  $('dSubtitle').value = g.subtitle;
  $('dAuthor').value = g.author;
  $('dSeries').value = g.series;
  $('dCover').value = g.cover;
  $('dIntro').value = g.intro;
  $('drawerTitle').textContent = g.title || g.name;
  updateCoverUI();
  updateDrawerPreview();
  updateDedupUI();
  renderGroups();
  if (S.step === 3) renderTorrents();
  if (S.step === 4) renderPublish();
  toast('已按豆瓣信息填好主标题、副标题与简介', 'ok');
}

/* ---------------- 抓取面板 UI ---------------- */

function pgSay(html, type) {
  const el = $('pgStatus');
  if (!el) return;
  el.className = 'pg-status' + (type ? ' ' + type : '');
  el.innerHTML = html || '';
}

function updatePgBadge() {
  const b = $('pgBadge');
  if (!b) return;
  const via = S.bookProxy ? '本地服务' : (hasCorsProxy() ? '代理' : '');
  const ck = /dbcl2=/.test(doubanCookie());
  b.textContent = via ? '就绪 · ' + via + (ck ? ' · 豆瓣登录态' : '') : '未启用';
  b.className = 'pg-badge' + (via ? ' ok' : ' off');
  b.title = '点这里打开「设置 → 豆瓣」：豆瓣要求登录时，在里面导入 Cookie';
  b.style.cursor = 'pointer';
  b.onclick = () => openSettings('douban');
}

function proxyHintHTML() {
  return '抓取服务未启动。<br><span class="pg-tip">用「启动-聆音club拆书籍大包工具.bat」打开会自动启用本地抓取（脚本会自动找 Python 3 或 Node.js）；' +
    '也可以把 PT-Gen 文本直接粘贴到上面的输入框，或在「设置 → 站点」里填一个 CORS 代理。</span>';
}

/* ---------------- 聆音club 查重 ----------------
 * 用豆瓣抓到的书名，直接在新标签页打开站点的搜索页，
 * 看看这本书有没有人发过。参数照站点自己生成的链接来拼。
 */

const DEDUP_QUERY = [
  'incldead=1', 'spstate=0', 'inclbookmarked=0',
  'size_begin=', 'size_end=',
  'seeders_begin=', 'seeders_end=',
  'leechers_begin=', 'leechers_end=',
  'times_completed_begin=', 'times_completed_end=',
  'added_begin=', 'added_end='
].join('&');

/* 取一个适合搜索的书名：优先豆瓣原始书名，其次主标题（去掉尾部外文名，老数据里的「作者 - 」前缀也去掉） */
function dedupKeywordFor(g) {
  if (!g) return '';
  let q = String((g.book && g.book.title) || '').trim();
  if (!q) {
    q = String(g.title || '').trim() || String(g.name || '').trim();
    const au = String(g.author || '').trim();
    const m = q.match(/^(.{1,40}?)\s*[-－—]\s*(.+)$/);
    if (m && au && (m[1].includes(au) || au.includes(m[1]))) q = m[2];
  }
  q = q
    .replace(/（\s*\d+\s*个文件\s*）/g, '')
    .replace(/\(\s*\d+\s*files?\s*\)/gi, '')
    .replace(/^[\[【(（][^\]】)）]{1,8}[\]】)）]\s*/, '')   // 去掉 [美]、【英】这类前缀
    .replace(/[\s　]+[A-Za-z][\x20-\x7E]{6,}$/, '')      // 标题尾部的外文名（中文名搜索更准）
    .replace(/\s+/g, ' ')
    .trim();
  return q;
}

function dedupSearchUrl(keyword) {
  const base = normalizeTarget().base;
  return base + '/special.php?' + DEDUP_QUERY +
    '&search=' + encodeURIComponent(keyword) + '&search_area=0&search_mode=0';
}

/* 查重状态：关键词（书名/作者）改过之后，之前的搜索结果就不作数了 */
function dedupStateOf(g) {
  const q = dedupKeywordFor(g);
  const d = g && g.deduped;
  const fresh = !!(d && q && d.keyword === q);
  return { q, fresh, at: fresh ? (d.at || 0) : 0 };
}

function fmtAgo(ts) {
  const s = Math.max(0, Math.round((Date.now() - (ts || 0)) / 1000));
  if (s < 60) return '刚刚';
  if (s < 3600) return Math.round(s / 60) + ' 分钟前';
  if (s < 86400) return Math.round(s / 3600) + ' 小时前';
  return Math.round(s / 86400) + ' 天前';
}

/* 抽屉「简介」区 + 发布卡片共用同一份状态文案 */
function dedupTextOf(st) {
  if (!st.q) return { text: '填好标题后可查重', title: '先在豆瓣抓一本，或手填发布主标题，查重才知道搜什么', cls: '' };
  if (st.fresh) return { text: '已查重 · ' + fmtAgo(st.at), title: '上次搜的关键词：「' + st.q + '」（' + fmtAgo(st.at) + '）', cls: 'ok' };
  return { text: '未查重', title: '还没查过：点「查重」会在新标签页搜「' + st.q + '」', cls: '' };
}

function updateDedupUI() {
  const g = groupById(S.activeGid);
  const q = dedupKeywordFor(g);
  const note = $('dedupNote');
  const btn = $('btnDedup');
  if (note && btn) {
    if (q) {
      note.textContent = '将在聆音club搜索「' + q + '」';
      note.title = q;
      btn.title = '在新标签页打开聆音club，搜索「' + q + '」';
    } else {
      note.textContent = '抓豆瓣或先填主标题，再点查重';
      note.title = '';
      btn.title = '用书名在聆音club书籍区搜索';
    }
  }
  const introBtn = $('btnDedupIntro');
  const state = $('dDedupState');
  if (introBtn) introBtn.title = q ? ('在新标签页搜索「' + q + '」，看有没有人发过同一本') : '用书名在聆音club书籍区搜索';
  if (state) {
    const t = dedupTextOf(dedupStateOf(g));
    state.textContent = t.text;
    state.title = t.title;
    state.className = 'dedup-state' + (t.cls ? ' ' + t.cls : '');
  }
  updatePubUI(g);
}

/* 只更新卡片上的查重标记，不整块重绘（重绘会把展开的「详情」收起来） */
function refreshDedupMarks(g) {
  if (!g) return;
  const st = dedupStateOf(g);
  const t = dedupTextOf(st);
  const cards = document.querySelectorAll('.pub-card[data-gid="' + g.id + '"] [data-flag="dedup"]');
  Array.prototype.forEach.call(cards, (el) => {
    el.className = 'pub-flag' + (t.cls ? ' ' + t.cls : (st.q ? ' warn' : ''));
    el.textContent = st.q ? (st.fresh ? '已查重' : '未查重') : '待查重';
    el.title = t.title;
  });
  const btn = document.querySelector('.pub-card[data-gid="' + g.id + '"] [data-act="dedup"]');
  if (btn) btn.title = st.q ? ('在新标签页搜索「' + st.q + '」') : '先填好发布主标题';
  if (!$('drawer').hidden && g.id === S.activeGid) updateDedupUI();
}

function openDedup(gid) {
  const g = groupById(gid || S.activeGid);
  const q = dedupKeywordFor(g);
  if (!q) { toast('先抓豆瓣或填好主标题，再用查重', 'warn'); return; }
  const url = dedupSearchUrl(q);
  const win = window.open(url, '_blank');
  if (!win) {
    /* 弹窗被拦：退回复制链接，用户自己粘到地址栏 */
    copyText(url, '新标签页被浏览器拦住了，搜索链接已复制');
    return;
  }
  try { win.opener = null; } catch (e) { /* 忽略 */ }
  g.deduped = { keyword: q, at: Date.now() };
  refreshDedupMarks(g);
  toast('已在聆音club搜索「' + q + '」，看完结果回来记得确认是否重复', 'ok');
}

/* ---- 自己整理的「已发布」标记 ----
 * 查重后如果站点上已经有同一个种子，标一下就把它划掉，
 * 免得同一个分组被发第二遍；标记只在本次会话里记着。
 */
function isPublished(g) {
  return !!(g && g.published && g.published.at);
}

function pubMarkText(g) {
  if (isPublished(g)) return { text: '✓ 已发布', title: '已标记为发布过（' + fmtAgo(g.published.at) + '）：点一下可以取消标记', cls: 'on' };
  return { text: '标记已发布', title: '站点上已经有这个种子时点一下：卡片会标成「已发布」，提醒自己别重复发', cls: '' };
}

function updatePubUI(g) {
  const btn = $('btnMarkPub');
  if (!btn || !g || $('drawer').hidden || g.id !== S.activeGid) return;
  const t = pubMarkText(g);
  btn.textContent = t.text;
  btn.title = t.title;
  btn.className = 'btn small pub-mark' + (t.cls ? ' ' + t.cls : '');
}

/* 只改卡片上的标记，不整块重绘（重绘会收起展开的「详情」） */
function refreshPubMarks(g) {
  if (!g) return;
  const on = isPublished(g);
  const t = pubMarkText(g);
  const card = document.querySelector('.pub-card[data-gid="' + g.id + '"]');
  if (card) {
    card.classList.toggle('is-published', on);
    const b = card.querySelector('[data-act="markpub"]');
    if (b) {
      b.textContent = t.text;
      b.title = t.title;
      b.className = 'btn small pub-mark' + (t.cls ? ' ' + t.cls : '');
    }
    const open = card.querySelector('[data-act="open"]');
    if (open) {
      open.classList.toggle('primary', !on);
      open.title = on ? '这一组已标记为发布过，确认要重发再点' : '';
    }
  }
  updatePubHint();
  updateHidePubBtn();
  updatePubUI(g);
}

function updateHidePubBtn() {
  const btn = $('btnHidePub');
  if (!btn) return;
  const total = S.groups.filter(isPublished).length;
  btn.classList.toggle('on', !!S.hidePublished);
  btn.textContent = S.hidePublished ? '显示全部' : '只看未发布';
  btn.disabled = !total;
  btn.title = total
    ? (S.hidePublished ? `当前藏起了 ${total} 个已发布的分组，点一下显示全部` : '把已标记为「已发布」的分组藏起来，专心发剩下的')
    : '还没有分组被标记为「已发布」';
}

function updatePubHint() {
  const el = $('publishHint');
  if (!el || !S.groups.length) return;
  const ready = S.groups.filter(g => g.torrent).length;
  const needHost = S.groups.filter(g => g.cover && !g.coverHosted).length;
  const pub = S.groups.filter(isPublished).length;
  el.textContent = `${S.groups.length} 个分组，其中 ${ready} 个已生成种子`
    + (needHost ? `，${needHost} 张封面还没转存` : '')
    + (pub ? `，${pub} 个已标记发布${S.hidePublished ? '（列表里已藏起来）' : '（别重复发）'}` : '')
    + '；建议先下载种子再打开上传页';
}

function togglePublished(gid) {
  const g = groupById(gid || S.activeGid);
  if (!g) return;
  if (isPublished(g)) {
    g.published = null;
    toast('已取消「已发布」标记', 'ok');
  } else {
    g.published = { at: Date.now() };
    toast('已标记为「已发布」：分组列表和发布卡片都会标出来，免得重复发', 'ok');
  }
  refreshPubMarks(g);
  /* 「只看未发布」开着的时候，刚标记完就让它从列表里消失 */
  if (S.hidePublished) renderPublish();
  sortGroups();          // 已发布的排到最下方，取消标记的回到原位
  renderGroups();
  updateNav();
}

/* ---- 搜索关键词（取自文件名）与「划字搜索」 ---- */

function isPastedPtgen(q) {
  return /[◎○]/.test(q) || /\[img\]/i.test(q);
}

/* 抽屉里最近一次划选的文字：点击按钮会把选区清掉，所以先缓存下来 */
let pgSelCache = { text: '', at: 0 };

function pgRememberSelection() {
  const sel = window.getSelection ? window.getSelection() : null;
  const drawer = $('drawer');
  if (!sel || sel.isCollapsed || !drawer) return;
  const node = sel.anchorNode;
  const host = node && (node.nodeType === 1 ? node : node.parentElement);
  if (!host || !drawer.contains(host)) return;
  const text = String(sel.toString()).replace(/\s+/g, ' ').trim();
  if (text) {
    pgSelCache = { text, at: Date.now() };
    updatePgSelState();
  }
}

/* 划词框里显示的「已划选」状态 */
function updatePgSelState() {
  const el = $('pgSelState');
  if (!el) return;
  const fresh = pgSelCache.text && Date.now() - pgSelCache.at < 60000;
  if (fresh) {
    el.textContent = '已划选：' + pgSelCache.text;
    el.title = '点「搜索」就用划中的「' + pgSelCache.text + '」去豆瓣搜';
    el.classList.add('is-on');
  } else {
    el.textContent = '未划选';
    el.title = '';
    el.classList.remove('is-on');
  }
}

/* 作废划选：清缓存 + 取消页面高亮，避免旧的选区又被自动记回来 */
function pgDropSelection() {
  pgSelCache = { text: '', at: 0 };
  const ta = $('pgQuery');
  if (document.activeElement !== ta) {
    try {
      const s = window.getSelection();
      if (s && !s.isCollapsed) s.removeAllRanges();
    } catch (e) { /* 忽略 */ }
  }
  updatePgSelState();
}

/* 划词框：把本组文件名列出来，直接在文件名上划选最直观 */
function renderPgSelFiles(g) {
  const box = $('pgSelFiles');
  if (!box) return;
  const st = g ? groupStats(g) : { fs: [] };
  const names = st.fs
    .map(f => String(f.name || f.relPath || '').split('/').pop())
    .filter(Boolean);
  if (!names.length) {
    box.innerHTML = '<div class="sel-more">这个分组还没有文件</div>';
    return;
  }
  const show = names.slice(0, 4);
  let html = show.map(n => `<div class="sel-file">${esc(n)}</div>`).join('');
  if (names.length > show.length) {
    html += `<div class="sel-more">… 还有 ${names.length - show.length} 个文件，可打开「文件」列表划选</div>`;
  }
  box.innerHTML = html;
}

/* 输入框里有内容时才显示清除按钮 */
function pgRefreshInputState() {
  const ta = $('pgQuery');
  const wrap = ta && ta.closest('.pg-input');
  if (wrap) wrap.classList.toggle('has-value', !!ta.value.trim());
}

/* 划中的字：优先用输入框里手动选中的部分，其次用抽屉里刚划选的内容 */
function pgSelectionText() {
  const ta = $('pgQuery');
  if (ta && document.activeElement === ta && ta.selectionEnd > ta.selectionStart) {
    return ta.value.slice(ta.selectionStart, ta.selectionEnd).trim();
  }
  if (pgSelCache.text && Date.now() - pgSelCache.at < 60000) return pgSelCache.text;
  return '';
}

/* 关键词：优先用文件名解析出来的书名，其次用去掉扩展名的文件名 */
function pgKeywordFor(g) {
  const st = groupStats(g);
  const f = st.fs[0] || {};
  const p = f.parsed || {};
  let s = String(p.title || '').trim();
  if (!s && (f.name || f.relPath)) {
    s = String(f.name || f.relPath).split('/').pop().replace(/\.[a-z0-9]{2,6}$/i, '');
  }
  if (!s) s = String(g.title || g.name || '');
  s = s
    .replace(/[（(]\s*\d+\s*个文件\s*[）)]/g, ' ')
    .replace(/[（(]\s*(?:epub|mobi|azw3?|pdf|txt|docx?|djvu?|chm|fb2|azw)\s*[）)]/ig, ' ')
    .replace(/^\s*[\[【][^\]】]{1,24}[\]】]\s*/, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  /* 「作者 - 书名」只留书名，豆瓣搜索命中率更高 */
  const m = s.match(/^(.{1,30}?)\s*[-–—_]\s*(.+)$/);
  if (m && p.author && s.startsWith(p.author)) s = m[2].trim();
  return s || String(g.name || '');
}

function pgSetQuery(v) {
  const ta = $('pgQuery');
  if (!ta) return;
  ta.value = v || '';
  ta.rows = 1;
  ta.style.height = '';
  updatePgBtnLabel();
  pgRefreshInputState();
}

function updatePgBtnLabel() {
  const textEl = $('btnPgFetchText');
  const btn = $('btnPgFetch');
  const ta = $('pgQuery');
  if (!textEl || !ta) return;
  const q = ta.value.trim();
  const mode = !q ? 'search' : (doubanIdOf(q) ? 'fetch' : (isPastedPtgen(q) ? 'parse' : 'search'));
  textEl.textContent = mode === 'search' ? '搜索' : (mode === 'parse' ? '解析' : '抓取');
  if (btn) btn.title = mode === 'search' ? '按书名在豆瓣搜索' : (mode === 'parse' ? '解析粘贴的 PT-Gen 文本' : '按豆瓣链接 / ID 抓取');
}

function setPgBusy(busy, label) {
  const btn = $('btnPgFetch');
  const textEl = $('btnPgFetchText');
  if (btn) btn.disabled = !!busy;
  if (textEl && label) textEl.textContent = label;
  if (!busy) updatePgBtnLabel();
}

/* 豆瓣图床有防盗链：走本地服务时改成图片代理地址 */
function coverSrc(url) {
  if (!url) return '';
  if (S.bookProxy && /(^|\/\/)([^/]*\.)?(doubanio|douban)\.com/i.test(url)) {
    return '/api/img?url=' + encodeURIComponent(url);
  }
  return url;
}

function pgListHTML(list, activeId) {
  return list.slice(0, 20).map(c => `
    <button class="pg-item${activeId && String(c.id) === String(activeId) ? ' is-active' : ''}" data-act="pick" data-id="${esc(c.id)}" title="选择《${esc(c.title)}》">
      ${c.cover ? `<img src="${esc(coverSrc(c.cover))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">` : '<span class="pg-item-noimg"></span>'}
      <span class="pg-item-body">
        <span class="pg-item-title">${esc(c.title || '未命名')}</span>
        <span class="pg-item-sub">${esc([c.author, c.publisher, c.year].filter(Boolean).join(' · ') || '—')}</span>
      </span>
      <span class="pg-item-check">✓</span>
    </button>`).join('');
}

function renderPgCandidates(list, query) {
  S.pgList = list;
  S.pgMeta = null;
  const box = $('pgResults');
  box.hidden = false;
  box.classList.remove('is-list');
  box.innerHTML = `<div class="pg-list">${pgListHTML(list)}</div>`;
  pgSay(`找到 ${list.length} 个结果${query ? '（' + esc(query) + '）' : ''}，点一本就会抓取并填入主标题、副标题与简介`
    + (list.length >= 10 ? '<br><span class="pg-tip">列表是豆瓣图书搜索的前 15 条，版本多时往下滚一滚；没有你要的版本就换个更短的关键词再搜。</span>' : ''));
}

function renderPgDetail(meta, fromPaste) {
  S.pgMeta = meta;
  const rows = [
    ['书名', [meta.title, meta.subtitle].filter(Boolean).join(' · ')],
    ['作者', meta.authors.join(' / ')],
    ['译者', meta.translators.join(' / ')],
    ['出版社', meta.publisher],
    ['出版年', meta.year],
    ['页数', meta.pages],
    ['定价', meta.price],
    ['装帧', meta.binding],
    ['ISBN', meta.isbn],
    ['丛书', meta.series],
    ['评分', meta.rating ? meta.rating + (meta.votes ? `（${meta.votes} 人）` : '') : '']
  ].filter(r => r[1]);

  const cover = meta.cover
    ? `<img class="pg-cover" src="${esc(coverSrc(meta.cover))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">`
    : '<div class="pg-cover pg-cover-empty">无<br>封面</div>';
  const introText = meta.intro ? meta.intro.slice(0, 240) : '';

  const box = $('pgResults');
  box.hidden = false;
  box.classList.remove('is-list');
  /* 结果多于一本时把候选列表留在上面，方便随时换一个版本 */
  const listHTML = S.pgList.length > 1
    ? `<div class="pg-list">${pgListHTML(S.pgList, meta.id)}</div>`
    : '';
  box.innerHTML = listHTML + `
    <div class="pg-card">
      ${cover}
      <div class="pg-meta">
        <div class="pg-name">${esc(meta.title || '未识别书名')}</div>
        <dl class="pg-dl">${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
      </div>
    </div>
    ${introText ? `<div class="pg-intro">${esc(introText)}${meta.intro.length > 240 ? '…' : ''}</div>` : ''}
    <div class="pg-actions">
      <button class="btn primary small" data-act="fill">${fromPaste ? '填入本组' : '重新填入'}</button>
      ${meta.isbn ? '<button class="btn small" data-act="copyisbn">复制 ISBN</button>' : ''}
      ${meta.url && !fromPaste ? `<a class="btn small" href="${esc(meta.url)}" target="_blank" rel="noreferrer">打开豆瓣页</a>` : ''}
    </div>`;
}

async function loadDoubanDetail(id, opts) {
  const o = opts || {};
  const url = `${DOUBAN_API}/subject/${id}/`;
  pgSay('正在读取豆瓣条目…');
  const html = await proxyFetch(url);
  const meta = parseDoubanBook(html, url);
  meta.id = id;
  if (!meta.title) throw new Error('豆瓣页面解析失败，可能被风控拦截');
  /* 详情页没有封面时，用搜索结果的缩略图兜底 */
  if (!meta.cover && o.fallbackCover) meta.cover = o.fallbackCover;
  renderPgDetail(meta, false);

  const g = groupById(S.activeGid);
  if (o.autoApply !== false && g) {
    applyBookMeta(g, meta);
    pgSay(`已按《${esc(meta.title)}》填好主标题、副标题与简介；点上面其它版本可以换一本，或点「重新填入」再用一次。`, 'ok');
  } else {
    pgSay(`已读取《${esc(meta.title)}》，确认后点「填入本组」`, 'ok');
  }
  return meta;
}

/* 划中的文字直接当关键词往往带着「作者 - 」「.epub」这些壳，先剥掉 */
function pgCleanPicked(text, g) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  let s = raw
    .replace(/\.[a-z0-9]{2,6}$/i, '')
    .replace(/[（(]\s*\d+\s*个文件\s*[）)]/g, ' ')
    .replace(/^\s*[\[【][^\]】]{1,24}[\]】]\s*/, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const author = g ? String(g.author || '').trim() : '';
  if (author && s !== author && s.startsWith(author)) {
    const rest = s.slice(author.length).replace(/^\s*[-–—_·:：]\s*/, '').trim();
    if (rest) s = rest;
  }
  return s || raw;
}

async function pgFetch() {
  const picked = pgSelectionText();
  let q = $('pgQuery').value.trim();
  if (picked) {
    q = pgCleanPicked(picked, groupById(S.activeGid));
    pgSetQuery(q);
    pgDropSelection();
  }
  if (!q) { toast('先输入书名关键词、豆瓣链接或 ID', 'warn'); $('pgQuery').focus(); return; }
  const pasted = isPastedPtgen(q);

  if (!proxyReady() && !pasted) { pgSay(proxyHintHTML(), 'warn'); return; }

  setPgBusy(true, pasted ? '解析中' : '搜索中');
  try {
    if (pasted) {
      const meta = parsePtgenText(q);
      if (!meta.title && !meta.intro && !meta.isbn) throw new Error('没能从粘贴的文本里识别出书籍信息');
      renderPgDetail(meta, true);
      pgSay('已解析粘贴的 PT-Gen 文本，确认后点「填入本组」', 'ok');
    } else {
      const id = doubanIdOf(q);
      if (id) {
        await loadDoubanDetail(id);
      } else {
        pgSay(`正在豆瓣搜索「${esc(q)}」…`);
        const list = await doubanSearch(q);
        if (!list.length) {
          $('pgResults').hidden = true;
          pgSay('没有搜到结果。换个更短的书名关键词，或直接粘贴豆瓣链接试试。', 'warn');
        } else {
          renderPgCandidates(list, q);
        }
      }
    }
  } catch (e) {
    const msg = e && e.name === 'AbortError' ? '抓取超时，请重试' : (e && e.message ? e.message : String(e));
    pgSay('抓取失败：' + esc(msg) + '<br><span class="pg-tip">可以把 PT-Gen 生成的文本直接粘贴到输入框，也同样能识别。</span>', 'err');
  } finally {
    setPgBusy(false);
  }
}

/* 豆瓣「联想」接口：带封面，但只给 1–5 条（它本来是给输入框补全用的） */
async function doubanSuggest(q) {
  const txt = await proxyFetch(`${DOUBAN_API}/j/subject_suggest?q=${encodeURIComponent(q)}`);
  let arr;
  try { arr = JSON.parse(txt); } catch (e) { throw new Error('搜索接口返回异常'); }
  if (!Array.isArray(arr)) throw new Error('搜索接口返回异常');
  return arr
    .filter(x => x && x.id && (x.type === 'b' || !x.type))
    .map(x => ({
      id: String(x.id),
      title: x.title || '',
      author: x.author_name || '',
      year: x.year || '',
      cover: x.pic || '',
      url: x.url || `${DOUBAN_API}/subject/${x.id}/`
    }));
}

/* 从「{」开始按括号配对截一段 JSON（页面里 __DATA__ 后面还跟着别的脚本，不能直接切到 </script>） */
function jsonSliceAt(text, start) {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return '';
}

/* 解析豆瓣图书搜索页里的 window.__DATA__（一次给 15 条，比联想接口多得多） */
function parseDoubanSearchPage(html) {
  const text = String(html || '');
  const k = text.indexOf('window.__DATA__');
  if (k < 0) return [];
  const s = text.indexOf('{', k);
  if (s < 0) return [];
  const raw = jsonSliceAt(text, s);
  if (!raw) return [];
  let data = null;
  try { data = JSON.parse(raw); } catch (e) { return []; }
  const items = Array.isArray(data && data.items) ? data.items : [];
  return items
    .filter(it => it && it.id && /\/subject\/\d+/.test(String(it.url || '')))
    .map(it => {
      /* 摘要形如「刘慈欣 / 重庆出版社 / 2008-5 / 23.00」（多作者时前面会有好几段） */
      const parts = String(it.abstract || '').split(/\s*\/\s*/).map(s => s.trim()).filter(Boolean);
      const di = parts.findIndex(p => /^\d{4}(-\d{1,2})?$/.test(p));
      let author = '', publisher = '', year = '';
      if (di >= 2) {
        author = parts.slice(0, di - 1).join(' / ');
        publisher = parts[di - 1] || '';
        year = (parts[di].match(/\d{4}/) || [''])[0];
      } else if (di === 1) {
        author = parts[0] || '';
        year = (parts[1].match(/\d{4}/) || [''])[0];
      } else {
        author = parts[0] || '';
        publisher = parts[1] || '';
      }
      return {
        id: String(it.id),
        title: it.title || '',
        author,
        publisher,
        year,
        cover: '',
        url: it.url || `${DOUBAN_API}/subject/${it.id}/`
      };
    });
}

/* 搜索：先用搜索页拿 15 条，再用联想接口补封面（搜索页本身不带图）；搜索页解析不出来时退回联想接口 */
async function doubanSearch(q) {
  const kw = String(q || '').trim();
  if (!kw) return [];
  const tasks = [
    proxyFetch(`https://search.douban.com/book/subject_search?search_text=${encodeURIComponent(kw)}&cat=1001`)
      .then(parseDoubanSearchPage)
      .catch(() => []),
    doubanSuggest(kw).catch(() => [])
  ];
  const [page, sug] = await Promise.all(tasks);
  if (!page.length) return sug;
  const picById = {};
  sug.forEach(x => { if (x.id && x.cover) picById[x.id] = x.cover; });
  const seen = {};
  const list = page.filter(x => (seen[x.id] ? false : (seen[x.id] = 1))).map(x => Object.assign({}, x, {
    cover: x.cover || picById[x.id] || ''
  }));
  /* 书名完全一致的排最前，其次是同前缀的（豆瓣的相关度排序把「全集」「典藏本」会打散） */
  const score = x => (x.title === kw ? 0 : (x.title.indexOf(kw) === 0 ? 1 : 2));
  return list
    .map((x, i) => ({ x, i }))
    .sort((a, b) => (score(a.x) - score(b.x)) || (a.i - b.i))
    .map(o => o.x);
}

function resetPgPanel(g) {
  S.pgMeta = null;
  S.pgList = [];
  pgSelCache = { text: '', at: 0 };
  if (!$('pgQuery')) return;
  const kw = g ? pgKeywordFor(g) : '';
  pgSetQuery(kw);
  renderPgSelFiles(g);
  updatePgSelState();
  $('pgResults').hidden = true;
  $('pgResults').classList.remove('is-list');
  $('pgResults').innerHTML = '';
  updatePgBadge();
  updatePgBtnLabel();
  if (!proxyReady()) pgSay(proxyHintHTML(), 'warn');
  else if (kw) pgSay(`已按文件名填好关键词：<b>${esc(kw)}</b>。点「搜索」挑一本，或直接改上面的输入框、在划词框里划一段字再搜。`);
  else pgSay('在输入框里打字搜书名，也可以填豆瓣链接 / 豆瓣 ID，或直接粘贴 PT-Gen 文本。');
  /* 开抽屉就把关键词整段选中，直接打字即可替换 */
  setTimeout(() => {
    const ta = $('pgQuery');
    if (ta && !$('drawer').hidden && document.activeElement !== ta) {
      try { ta.setSelectionRange(0, ta.value.length); } catch (e) { /* 忽略 */ }
    }
  }, 40);
}

async function detectBookProxy() {
  if (!/^https?:/i.test(location.protocol)) {
    S.bookProxy = false;
    updatePgBadge();
    /* 以「本地文件方式」打开时，如果本机服务其实在跑，直接跳过去：
       只有 http 源下豆瓣抓取和封面转存才可用 */
    redirectToLocalServer();
    return;
  }
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 1800);
    const r = await fetch('/api/health', { cache: 'no-store', signal: ctl.signal });
    clearTimeout(timer);
    const j = await r.json();
    S.bookProxy = !!(j && j.ok);
    showBuildTag(j);
  } catch (e) {
    S.bookProxy = false;
  }
  updatePgBadge();
}

/* 左侧栏显示当前跑的是哪个构建，方便一眼看出「换没换成新版」 */
function showBuildTag(j) {
  const el = $('buildTag');
  if (!el) return;
  const t = j && j.buildText;
  if (!t) { el.hidden = true; return; }
  el.textContent = `版本 ${t}${j.mode === 'sea' ? ' · 单文件版' : ''}`;
  el.hidden = false;
}

/* file:// 打开时的兜底：探一下本地服务是否在跑，在跑就自动跳转 */
async function redirectToLocalServer() {
  for (const port of [8787, 8788, 8789, 8790]) {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 900);
      const r = await fetch(`http://127.0.0.1:${port}/api/health`, { cache: 'no-store', signal: ctl.signal });
      clearTimeout(timer);
      const j = await r.json();
      if (j && j.ok && j.app === 'lyclub-bookpack') {
        location.replace(`http://127.0.0.1:${port}/`);
        return;
      }
    } catch (e) {
      /* 换下一个端口 */
    }
  }
}

/* ---------------- 主题 ---------------- */

function currentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}

function applyTheme(theme) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', t);
  const btn = $('btnTheme');
  if (btn) {
    const label = btn.querySelector('.theme-label');
    if (label) label.textContent = t === 'dark' ? '浅色' : '深色';
    btn.setAttribute('title', t === 'dark' ? '切换到浅色主题' : '切换到深色主题');
  }
  try { localStorage.setItem(THEME_KEY, t); } catch (e) { /* 忽略 */ }
}

function initTheme() {
  applyTheme(currentTheme());
  $('btnTheme').addEventListener('click', () => {
    applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
  });
}

/* ---------------- 初始化 ---------------- */

function syncSettingsUI() {
  const st = S.settings;
  $('setSiteBase').value = st.siteBase;
  $('setUploadPath').value = st.uploadPath;
  $('setType').value = st.typeValue;
  $('setPiece').value = String(st.piece || 0);
  $('setRootName').value = st.rootName || '';
  updateRootPlaceholder();
  $('setPrivate').checked = !!st.privateFlag;
  $('setComment').value = st.comment;
  $('setCorsProxy').value = st.corsProxy || '';
  $('setLskyApi').value = st.lskyApi || '';
  $('setLskyToken').value = st.lskyToken || '';
  setLskyState(st.lskyApi && st.lskyToken ? '已配置，可点右侧按钮验证' : '未配置（不影响发种，只是封面会直接引用豆瓣原图）');
  if ($('setDoubanCookie')) $('setDoubanCookie').value = doubanCookie();
  setDoubanState(doubanStateSummary());
  $('setSkipNonBook').checked = !!st.skipNonBook;
  $('tplInput').value = st.template;
  updateTargetPreview();
  renderSettingsSummary();
  $('groupMode').value = st.groupMode || 'file';
  $('minGroup').value = String(st.minGroup || 1);
  $('minGroup').disabled = (st.groupMode || 'file') === 'file';
  $('rulesInput').value = currentRulesText();
}

async function init() {
  S.settings = loadSettings();
  syncSettingsUI();
  bind();
  initTheme();

  /* 先接上次的进度，再渲染，避免闪一下空状态 */
  let restored = false;
  try { restored = await restoreSession(); } catch (e) { restored = false; }

  /* 目录结构升级：老版本（尤其是「独立根目录」模式）生成的种子会把书名目录压平，
     这里一次性作废旧种子，免得继续拿旧种子发出去还是不含层级 */
  let staleSeeds = 0;
  if (Number(S.settings.layoutRev || 0) < 2) {
    staleSeeds = S.groups.filter(g => g.torrent).length;
    if (staleSeeds) {
      S.groups.forEach(g => { g.torrent = null; g.status = 'idle'; g.progress = 0; g.error = ''; });
    }
    S.settings.layoutRev = 2;
    saveSettings();
  }

  /* 标题解析升级：
       · rev2 —— 「套装共6册」里的数字以前会被当卷号删掉，书名成了「（套装共 ）」；
       · rev4 —— 正文里顺嘴提到的《别的书名》以前会被抽出来当标题，原句留下一个洞
                 （「…销量首超《海贼王》…」→「海贼王 …（…销量首超 …）」）；
                 另外「0001. 」这种批量编号不再算进书名。 */
  let titleFixed = 0;
  const rev = Number(S.settings.parseRev || 0);
  /* 除了版本号，还兜一层：不管 parseRev 是多少，只要还有「（套装共 ）」这种被挖空的括号就重解析 */
  const looksHole = S.groups.some(g => looksSwallowed(g.title || g.name));
  if ((rev < 4 || looksHole) && S.files.length) {
    /* 有空洞时强制修（连手改过的也补）；只是版本升级时按老规矩，不动手改过的标题 */
    try { titleFixed = repairParsedTitles({ force: looksHole }); } catch (e) { titleFixed = 0; }
    S.settings.parseRev = 4;
    saveSettings();
    if (titleFixed) scheduleSave(200);
  }

  /* 打开就按「已发布的沉底」排一遍，老数据里的顺序也纠正过来 */
  if (S.groups.length) sortGroups();

  renderImport();
  renderGroups();
  renderTorrents();
  renderPublish();

  const want = restored ? (P.restored.step || 1) : 1;
  const safe = (want >= 2 && !S.groups.length) ? 1 : want;
  go(safe);
  S.step = safe;
  updateNav();
  updatePersistNote();
  detectBookProxy();

  if (restored && P.restored.groups) {
    const r = P.restored;
    if (r.pending && hasPendingFiles()) {
      toast(`已接上次的进度：${fmtInt(r.groups)} 个分组 · ${fmtInt(r.files)} 个文件的名字`
        + `。重新选一次文件夹就能接着生成种子（分组和已生成的种子都还在）`, 'warn');
    } else {
      toast(`已接上次的进度：${fmtInt(r.files)} 个文件 · ${fmtInt(r.groups)} 个分组`, 'ok');
    }
  } else if (restored && P.restored.files) {
    toast(`已恢复 ${fmtInt(P.restored.files)} 个文件的记录（还没分组，点「解析并分组」继续）`, 'ok');
  }

  if (staleSeeds) {
    toast(`目录结构已改为「完整保留」：${staleSeeds} 个旧种子作废，重新生成后种子里就带书名目录了`, 'warn');
  }
  if (titleFixed) {
    toast(`已修正 ${fmtInt(titleFixed)} 个被吞字的书名（「套装共6册」里的数字以前会被当成卷号删掉）`, 'warn');
  }
  if (P.purgedMeta) {
    toast(`已从上次的进度里剔除 ${fmtInt(P.purgedMeta)} 个 info.txt（书籍简介），相关分组请重新生成种子`, 'warn');
    P.purgedMeta = 0;
    scheduleSave(200);
  }

  /* 刚从另一个包导入了进度：说清楚「接下来只要重新指一次文件夹」 */
  try {
    const rawNotice = sessionStorage.getItem(PROJ_NOTICE_KEY);
    if (rawNotice) {
      sessionStorage.removeItem(PROJ_NOTICE_KEY);
      const nt = JSON.parse(rawNotice) || {};
      P.importNotice = nt;
      const pend = hasPendingFiles();
      toast(`已导入「${nt.pkg || '进度'}」的进度：${fmtInt(nt.files)} 个文件 · ${fmtInt(nt.groups)} 个分组`
        + `${nt.published ? ` · ${fmtInt(nt.published)} 个已发布` : ''}`
        + (pend ? '。点上方「重新选择文件夹」接回文件就能接着发，分组和种子都不会动' : ''), 'ok');
      if (pend) updatePersistNote();
    }
  } catch (e) { /* 隐私模式下没有 sessionStorage，忽略 */ }

  armAutoSave();
}

/* 兜底：任何点击 / 输入之后都安排一次保存，避免漏掉某个入口 */
function armAutoSave() {
  if (!P.enabled) return;
  const touch = () => scheduleSave();
  document.addEventListener('click', touch, true);
  document.addEventListener('input', touch, true);
  document.addEventListener('change', touch, true);
  /* 进度里还缺文件时的那两个按钮（提示条是动态生成的，用委托） */
  document.addEventListener('click', (e) => {
    const b = e.target && e.target.closest
      ? e.target.closest('#btnReattach, #btnReattachAuto, #btnReattachBar, #btnReattachAutoBar')
      : null;
    if (!b) return;
    e.preventDefault();
    if (b.id === 'btnReattachAuto' || b.id === 'btnReattachAutoBar') {
      reconnectDir(true).then((r) => {
        if (r === 'need-gesture') toast('浏览器需要你点一下授权，请点「重新选择文件夹」', 'warn');
        else if (r === 'no-match') toast('上次的目录里没找到匹配的文件，请手动选择', 'warn');
        else if (r === 'fail') toast('读取上次的目录失败，请手动选择文件夹', 'warn');
      });
    } else {
      pickDirectory();
    }
  }, true);
  window.addEventListener('pagehide', flushSave);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSave();
  });
}

document.addEventListener('DOMContentLoaded', init);
