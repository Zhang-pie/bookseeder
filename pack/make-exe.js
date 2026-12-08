'use strict';

/* ============================================================
 * 打包「单文件 exe」：Node SEA（Single Executable Application）
 *
 *   用法： node pack/make-exe.js [--out 输出路径] [--no-open-check]
 *
 * 做的事：
 *   1. 收集网页资源（index.html / app.js / reader.js / store.js / styles.css /
 *      logo.png / vendor/**），生成资源清单
 *   2. 写 sea-config.json，用 node --experimental-sea-config 生成 blob
 *   3. 复制一份 node.exe，用 postject 把 blob 注入成 exe
 *
 * 只依赖本机已有的 node（20+）与 npm 缓存里的 postject；不修改项目里的其它文件。
 * ============================================================ */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PROJ = path.resolve(__dirname, '..');
const OUT = (() => {
  const i = process.argv.indexOf('--out');
  if (i > 0 && process.argv[i + 1]) return path.resolve(process.argv[i + 1]);
  return path.join(PROJ, '聆音club拆书籍大包工具.exe');
})();

function step(msg) { process.stdout.write('\n• ' + msg + '\n'); }
function ok(msg) { process.stdout.write('  ' + msg + '\n'); }

/* ---------- 1. 收集资源 ---------- */
function walk(dir, base, out) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) walk(full, base, out);
    else if (st.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
}

step('收集网页资源');
const files = [];
for (const f of ['index.html', 'app.js', 'reader.js', 'store.js', 'styles.css', 'logo.png']) {
  const full = path.join(PROJ, f);
  if (!fs.existsSync(full)) { console.error('缺少文件：' + f); process.exit(1); }
  files.push(f);
}
walk(path.join(PROJ, 'vendor'), PROJ, files);
files.sort();

const totalBytes = files.reduce((s, f) => s + fs.statSync(path.join(PROJ, f)).size, 0);
ok(files.length + ' 个文件，共 ' + (totalBytes / 1048576).toFixed(2) + ' MB');
ok('vendor/pdfjs：' + files.filter(f => f.startsWith('vendor/')).length + ' 个');

/* 资源清单：运行时用它判断某个路径是否内嵌，并只放行清单里的文件 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lysea-'));
const manifestPath = path.join(tmp, '__lyclub_manifest.json');
fs.writeFileSync(manifestPath, JSON.stringify(files), 'utf8');

/* ---------- 2. 生成 blob ---------- */
step('生成 SEA blob');
const assets = { '__lyclub_manifest.json': manifestPath };
for (const f of files) assets[f] = path.join(PROJ, f);

const configPath = path.join(tmp, 'sea-config.json');
const blobPath = path.join(tmp, 'sea-prep.blob');
fs.writeFileSync(configPath, JSON.stringify({
  main: path.join(__dirname, 'sea-main.js'),
  output: blobPath,
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: true,
  assets
}, null, 2), 'utf8');

const gen = spawnSync(process.execPath, ['--experimental-sea-config', configPath], {
  cwd: tmp, encoding: 'utf8', stdio: 'pipe'
});
if (gen.status !== 0) {
  console.error(gen.stdout || '');
  console.error(gen.stderr || '');
  console.error('生成 blob 失败');
  process.exit(1);
}
const blobSize = fs.statSync(blobPath).size;
ok('blob ' + (blobSize / 1048576).toFixed(2) + ' MB');

/* ---------- 3. 复制 node.exe 并注入 ---------- */
step('生成 exe');
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.copyFileSync(process.execPath, OUT);
ok('基础可执行文件 node ' + process.versions.node + '（' + (fs.statSync(OUT).size / 1048576).toFixed(1) + ' MB）');

if (!process.argv.includes('--no-inject')) {
  const cache = path.join(os.tmpdir(), 'npmcache');
  fs.mkdirSync(cache, { recursive: true });
  const env = Object.assign({}, process.env, {
    npm_config_cache: cache,
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_loglevel: 'error'
  });

  /* Windows 上 spawn 不能直接执行 .cmd，统一改成「用 node 跑 js 入口」；
     postject 装到临时目录，不污染项目和用户的全局 npm */
  const pkgDir = path.join(tmp, 'pkg');
  fs.mkdirSync(pkgDir, { recursive: true });
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!fs.existsSync(npmCli)) { console.error('找不到 npm-cli.js：' + npmCli); process.exit(1); }

  step('准备 postject');
  /* 先用本地 npm 缓存离线装（秒级）；缓存里没有再去联网，免得网络一慢就卡在这儿 */
  const npmArgs = ['install', 'postject', '--no-audit', '--no-fund', '--loglevel=error'];
  let inst = spawnSync(process.execPath, [npmCli].concat(npmArgs, ['--offline']), {
    cwd: pkgDir, encoding: 'utf8', stdio: 'pipe', env
  });
  if (inst.status !== 0) {
    inst = spawnSync(process.execPath, [npmCli].concat(npmArgs), {
      cwd: pkgDir, encoding: 'utf8', stdio: 'pipe', env
    });
  }
  if (inst.status !== 0) {
    console.error(inst.stdout || '');
    console.error(inst.stderr || '');
    console.error('安装 postject 失败（首次需要联网）');
    process.exit(1);
  }
  ok('postject 就绪');

  const cli = path.join(pkgDir, 'node_modules', 'postject', 'dist', 'cli.js');
  if (!fs.existsSync(cli)) { console.error('找不到 postject cli：' + cli); process.exit(1); }

  const args = [
    cli,
    OUT,
    'NODE_SEA_BLOB',
    blobPath,
    '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'
  ];
  const run = spawnSync(process.execPath, args, { cwd: tmp, encoding: 'utf8', stdio: 'pipe', env });
  if (run.status !== 0) {
    console.error(run.stdout || '');
    console.error(run.stderr || '');
    console.error('注入失败');
    process.exit(1);
  }
  ok('已注入资源段');
}

const exeSize = fs.statSync(OUT).size;
ok('输出：' + OUT);
ok('体积：' + (exeSize / 1048576).toFixed(1) + ' MB');

step('启动自检');
/* 后台拉起 exe，等它打印地址，再摸一下 /api/health */
const { spawn } = require('child_process');
const probePort = 8900 + Math.floor(Math.random() * 90);
const child = spawn(OUT, ['--no-open'], {
  env: Object.assign({}, process.env, { PORT: String(probePort), LYCLUB_NO_OPEN: '1' }),
  stdio: ['ignore', 'pipe', 'pipe']
});
let out = '';
child.stdout.on('data', d => { out += d.toString(); });

(async () => {
  let health = null;
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 250));
    try {
      const r = await fetch(`http://127.0.0.1:${probePort}/api/health`, { signal: AbortSignal.timeout(500) });
      health = await r.json();
      break;
    } catch (e) { /* 还没起来 */ }
  }
  try { child.kill(); } catch (e) { /* 忽略 */ }

  if (!health || health.app !== 'lyclub-bookpack') {
    console.error('自检失败，输出：\n' + out);
    process.exit(1);
  }
  ok('health: ' + JSON.stringify(health));

  /* 抽查几个静态资源是否真的内嵌进去了 */
  const checks = ['/', '/app.js', '/vendor/pdfjs/pdf.js', '/vendor/pdfjs/pdf.worker.js', '/vendor/pdfjs/cmaps/UniGB-UCS2-H.bcmap'];
  const child2 = spawn(OUT, ['--no-open'], {
    env: Object.assign({}, process.env, { PORT: String(probePort), LYCLUB_NO_OPEN: '1' }),
    stdio: 'ignore'
  });
  await new Promise(r => setTimeout(r, 900));
  for (const p of checks) {
    try {
      const r = await fetch(`http://127.0.0.1:${probePort}${p}`, { signal: AbortSignal.timeout(4000) });
      const buf = Buffer.from(await r.arrayBuffer());
      ok(`GET ${p} → ${r.status} ${(buf.length / 1024).toFixed(0)} KB`);
    } catch (e) {
      ok(`GET ${p} → 失败 ${e.message}`);
    }
  }
  try { child2.kill(); } catch (e) { /* 忽略 */ }

  /* ---------- 7. 打分发用的 zip（exe + 使用说明.txt） ---------- */
  const ZIP = path.join(PROJ, path.basename(OUT, '.exe') + '-单文件版.zip');
  try {
    const entries = [{ name: path.basename(OUT), data: fs.readFileSync(OUT), date: fs.statSync(OUT).mtime }];
    const readme = path.join(PROJ, '使用说明.txt');
    if (fs.existsSync(readme)) {
      entries.push({ name: '使用说明.txt', data: fs.readFileSync(readme), date: fs.statSync(readme).mtime });
    }
    const buf = buildZip(entries);
    fs.writeFileSync(ZIP, buf);
    ok('分发包：' + path.basename(ZIP) + '  ' + (buf.length / 1048576).toFixed(1) + ' MB');
  } catch (e) {
    ok('zip 生成失败（exe 本身没问题）：' + e.message);
  }

  process.stdout.write('\n完成。分发用 zip，自己本机用 exe。\n');
})();

/* ============================================================
 * 手写 zip：文件名带中文，必须置 UTF-8 标志位（bit 11），
 * 否则在资源管理器里解压会变成乱码；不用 zip64（体积远小于 4GB）。
 * ============================================================ */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function dosStamp(d) {
  const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() / 2) & 31);
  const date = (((d.getFullYear() - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { time, date };
}

function buildZip(entries) {
  const zlib = require('zlib');
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const raw = e.data;
    const packed = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = packed.length < raw.length;
    const body = useDeflate ? packed : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);
    const { time, date } = dosStamp(e.date || new Date());

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);          // version needed
    lh.writeUInt16LE(0x0800, 6);      // UTF-8 文件名
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, body);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(0x031e, 4);      // made by: UNIX + 3.0
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(time, 12);
    ch.writeUInt16LE(date, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);          // extra
    ch.writeUInt16LE(0, 32);          // comment
    ch.writeUInt16LE(0, 34);          // disk
    ch.writeUInt16LE(0, 36);          // internal attr
    ch.writeUInt32LE((0o100644 << 16) >>> 0, 38); // external attr: -rw-r--r--
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);

    offset += 30 + nameBuf.length + body.length;
  }

  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([Buffer.concat(locals), cd, eocd]);
}
