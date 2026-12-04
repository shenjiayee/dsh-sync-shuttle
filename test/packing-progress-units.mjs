// 离线：打包进度的两处观感缺陷。
//
// 1) 单位错位：打包阶段上报的 index/total 是**文件数**，但界面一律写成「卷」，
//    于是一个 5 卷的包被显示成「1234/37739 卷」。
//    修复后单位按阶段取（packing → 文件，其余 → 卷）。
//
// 2) 打包与「校验和」之间有一段无反馈的间隔：
//    打包结束后要调 testArchive() 把归档完整读一遍 + 逐条目重算 CRC32，
//    实测耗时约等于打包的 1/3，而它夹在两个阶段之间、完全不上报进度。
//    修复后它有独立阶段 verify-archive，并带 index/total/percent。
//
// 本套只验证「上报口径」，不关心界面渲染（那是 client 的事）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const { imp } = await import('./cred.mjs');
const { createArchive, testArchive } = await imp('archive.js');
const { createSettings } = await imp('settings.js');
const { runUpload } = await imp('upload.js');
const { randomVersionId } = await imp('util.js');

let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${extra ? ' :: ' + String(extra).slice(0, 300) : ''}`);
  }
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-pgunit-'));

// ── 1. testArchive 的 onProgress 回调
{
  const src = path.join(root, 'arc-src');
  fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
  for (let i = 0; i < 12; i += 1) {
    fs.writeFileSync(path.join(src, `f${String(i).padStart(2, '0')}.txt`), `content ${i} `.repeat(50));
  }
  fs.writeFileSync(path.join(src, 'sub', 'deep.bin'), randomBytes(2048));

  const packed = await createArchive({
    sourceDir: src, outDir: path.join(root, 'arc-out'), baseName: 'PG',
    volumeBytes: 1024 * 1024, level: 1,
  });

  const calls = [];
  const res = await testArchive(packed.archiveFile, {
    onProgress: (done, total, file) => calls.push({ done, total, file }),
  });

  check('testArchive 仍返回 ok', res.ok === true, JSON.stringify(res));
  check('testArchive 上报了进度', calls.length > 0, String(calls.length));
  check('首回调 done=0（让界面立刻显示阶段）', calls[0].done === 0, JSON.stringify(calls[0]));
  // 第一条必须在「读中央目录之前」就发出，此时 total 还未知（报 0）。
  // 否则多卷合并 / 读中央目录那段时间界面仍然是静止的。
  check('首回调 total=0（尚未数出条目数，先让阶段出现）', calls[0].total === 0,
    JSON.stringify(calls[0]));
  check('第二次回调就带上真实 total',
    calls[1] && calls[1].total === res.files, JSON.stringify(calls[1]));
  check('total 等于非目录条目数', calls[1].total === res.files,
    `total=${calls[1]?.total} files=${res.files}`);
  check('末回调 done=total（阶段能收敛到 100%）',
    calls[calls.length - 1].done === res.files, JSON.stringify(calls[calls.length - 1]));
  check('done 单调不减', calls.every((c, i) => i === 0 || c.done >= calls[i - 1].done),
    calls.map((c) => c.done).join(','));
  check('回调次数足够覆盖整段（>= 条目数）', calls.length >= res.files,
    `${calls.length} vs ${res.files}`);
  check('回调带当前文件名', calls.some((c) => typeof c.file === 'string' && c.file.length > 0));

  // 不传 onProgress 时必须照旧工作（向后兼容）
  const res2 = await testArchive(packed.archiveFile);
  check('不传 onProgress 时行为不变', res2.ok === true && res2.files === res.files);
}

// ── 2. 上传流程必须上报 verify-archive 阶段，且紧跟 packing 之后
{
  const src = path.join(root, 'up-src');
  fs.mkdirSync(src, { recursive: true });
  for (let i = 0; i < 30; i += 1) {
    fs.writeFileSync(path.join(src, `u${String(i).padStart(2, '0')}.txt`), `row ${i} `.repeat(80));
  }

  const dataDir = path.join(root, 'data-up');
  fs.mkdirSync(dataDir, { recursive: true });
  const settings = createSettings({ dataDir }, { env: { ...process.env, DSH_HOME: dataDir } });

  // 内存 adapter：只关心阶段序列，不关心真实后端
  const store = [];
  let seq = 0;
  const storage = {
    id: 'memory', displayName: '内存', volumeBytes: 64 * 1024, maxObjectBytes: null,
    async open() {}, async close() {}, async ping() { return { ok: true }; },
    async put({ key, meta, body }) { seq += 1; store.push({ ref: `r${seq}`, key, meta, body, createdAtMs: Date.now() }); return { accepted: true }; },
    async get({ ref }) { const h = store.find((e) => e.ref === ref); if (!h) throw new Error('nf'); return { key: h.key, meta: h.meta, body: h.body }; },
    async list() { return store.map((e) => ({ ref: e.ref, key: e.key, meta: e.meta, sizeBytes: e.body.length, createdAtMs: e.createdAtMs })); },
    async remove({ refs }) { let r = 0; for (const x of refs) { const i = store.findIndex((e) => e.ref === x); if (i >= 0) { store.splice(i, 1); r += 1; } } return { removed: r }; },
    async lockTryCreate() { return { acquired: true }; },
    async lockInspect() { return { holder: null, serverTimeMs: null }; },
    async lockRenew() { return { ok: true }; },
    async lockRelease() { return { released: true }; },
    async capacity() { return { totalBytes: 0, exact: false, note: '' }; },
  };

  const stages = [];
  const packingEvents = [];
  const verifyEvents = [];
  await runUpload({
    storage,
    settings,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    project: `P-${randomVersionId()}`,
    localDir: src,
    options: {},
    reporter: {
      onProgress: (evt) => {
        stages.push(evt.stage);
        if (evt.stage === 'packing') packingEvents.push(evt);
        if (evt.stage === 'verify-archive') verifyEvents.push(evt);
      },
    },
    dataFolder: 'Testing',
  });

  check('上报了 verify-archive 阶段', verifyEvents.length > 0, String(verifyEvents.length));
  check('verify-archive 出现在 packing 之后',
    stages.indexOf('verify-archive') > stages.lastIndexOf('packing'),
    stages.join('>'));
  check('verify-archive 出现在 hashing 之前',
    stages.indexOf('verify-archive') < stages.indexOf('hashing'),
    stages.join('>'));

  const set = new Set(stages.filter((s) => ['packing', 'verify-archive', 'hashing'].includes(s)));
  check('三个阶段的顺序是 packing → verify-archive → hashing',
    [...set].join('>') === 'packing>verify-archive>hashing', [...set].join('>'));

  // 打包阶段的 index/total 是**文件数**，必须与源目录文件数一致
  const lastPacking = packingEvents[packingEvents.length - 1];
  check('打包阶段上报 fileTotal = 源文件数', lastPacking.fileTotal === 30,
    String(lastPacking.fileTotal));
  check('打包阶段上报 fileDone 收敛到总数', lastPacking.fileDone === 30,
    String(lastPacking.fileDone));
  check('打包阶段**不**把文件数塞进 index（否则界面会显示成卷）',
    lastPacking.index === undefined, String(lastPacking.index));

  // verify-archive 的 index/total 是**条目数**
  const lastVerify = verifyEvents[verifyEvents.length - 1];
  check('verify-archive 收尾 percent=100', lastVerify.percent === 100, String(lastVerify.percent));
  check('verify-archive 的 total 是条目数（30 个文件）', lastVerify.total === 30,
    String(lastVerify.total));
}

// ── 3. 客户端单位表：packing 用「文件」，其余用「卷」
{
  const clientSrc = fs.readFileSync('client/client.js', 'utf8');
  check('客户端定义了 STAGE_UNIT 单位表', /const STAGE_UNIT = \{/.test(clientSrc));
  const m = clientSrc.match(/const STAGE_UNIT = \{([\s\S]*?)\};/);
  const body = m ? m[1] : '';
  check('packing 单位是「文件」', /packing:\s*'文件'/.test(body), body.trim().slice(0, 120));
  check('uploading 单位是「卷」', /uploading:\s*'卷'/.test(body), body.trim().slice(0, 120));
  check('hashing 单位是「卷」', /hashing:\s*'卷'/.test(body), body.trim().slice(0, 120));
  check('界面不再硬编码「卷」字',
    !/\$\{info\.index\}\/\$\{info\.total\} 卷/.test(clientSrc));
  check('界面用 STAGE_UNIT 取单位', /STAGE_UNIT\[key\]/.test(clientSrc));
  check('verify-archive 在 STAGE_META 里有图标与名称',
    /'verify-archive':\s*\{[^}]*label:/.test(clientSrc));
  check('verify-archive 在上传阶段顺序里',
    /UPLOAD_STAGE_ORDER = \[[^\]]*'verify-archive'[^\]]*\]/.test(clientSrc));
  check('verify-archive 排在 packing 与 hashing 之间',
    /UPLOAD_STAGE_ORDER = \['packing',\s*'verify-archive',\s*'hashing'/.test(clientSrc));
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
