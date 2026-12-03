// 离线：下载侧三个长阶段的进度（merging / extracting / mirroring）。
//
// 背景：这三个阶段以前完全没有 percent，界面只显示一行静止文字：
//   · merging     拼包（读一遍写一遍）+ 整包 SHA-256（再读一遍）
//   · extracting  解包，几万个文件逐个开句柄写入 —— 下载链路最慢的一步
//   · mirroring   删除多余文件，逐个 rmSync
// GB 级归档上光这三步就要几分钟，用户完全无法判断是否卡死。
//
// 本测试用**真实 runDownload + 内存假 adapter** 走完整链路，验证：
//   1. 三个阶段都上报了 percent，且单调不减、不超 100%、收尾到 100%
//   2. merging 的进度覆盖「合并 + 整包哈希」两段，不是只报合并
//   3. extracting 上报文件计数（第 k/N 个）
//   4. mirroring 按文件个数推进
//   5. 前端 DOWNLOAD_STAGE_ORDER 列全了这些阶段（否则有进度也不画）
//   6. 底层函数（mergeVolumes / extractArchive / sha256File）都支持 onProgress
//   7. 回调抛异常不影响下载
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const { imp, WORKSPACE_ROOT } = await import('./cred.mjs');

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

const { createArchive, mergeVolumes, extractArchive } = await imp('archive.js');
const { runDownload } = await imp('download.js');
const { sha256File } = await imp('util.js');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-dl-progress-'));

// ── 1. 底层函数支持 onProgress ──────────────────────────────────
{
  // sha256File
  const f = path.join(tmpRoot, 'hash.bin');
  const buf = crypto.randomBytes(300 * 1024);
  fs.writeFileSync(f, buf);
  const shaSamples = [];
  const got = await sha256File(f, {
    onProgress: ({ doneBytes, totalBytes }) => shaSamples.push({ doneBytes, totalBytes }),
  });
  check('sha256File 上报了进度', shaSamples.length > 0, `${shaSamples.length} 次`);
  check('sha256File 进度单调', shaSamples.every((s, i) => i === 0 || s.doneBytes >= shaSamples[i - 1].doneBytes));
  check('sha256File 总量正确', shaSamples[shaSamples.length - 1].totalBytes === buf.length);
  check('sha256File 结果仍正确', got === sha256(buf));

  // mergeVolumes
  const a = path.join(tmpRoot, 'v1');
  const b = path.join(tmpRoot, 'v2');
  const pa = crypto.randomBytes(100 * 1024);
  const pb = crypto.randomBytes(60 * 1024);
  fs.writeFileSync(a, pa);
  fs.writeFileSync(b, pb);
  const merged = path.join(tmpRoot, 'merged.bin');
  const mSamples = [];
  await mergeVolumes([a, b], merged, {
    onProgress: ({ doneBytes, totalBytes }) => mSamples.push({ doneBytes, totalBytes }),
  });
  check('mergeVolumes 上报了进度', mSamples.length > 0, `${mSamples.length} 次`);
  check('mergeVolumes 进度单调', mSamples.every((s, i) => i === 0 || s.doneBytes >= mSamples[i - 1].doneBytes));
  check('mergeVolumes 总量 = 两卷之和', mSamples[0].totalBytes === pa.length + pb.length,
    `${mSamples[0].totalBytes} vs ${pa.length + pb.length}`);
  check('mergeVolumes 收尾 = 总量', mSamples[mSamples.length - 1].doneBytes === pa.length + pb.length);

  // 不传 onProgress 时行为不变（向后兼容）
  const merged2 = path.join(tmpRoot, 'merged2.bin');
  await mergeVolumes([a, b], merged2);
  check('mergeVolumes 不传 onProgress 仍工作',
    fs.readFileSync(merged2).equals(Buffer.concat([pa, pb])));
}

// ── 2. 构造真实多卷归档 ────────────────────────────────────────
async function buildVersion() {
  const srcDir = fs.mkdtempSync(path.join(tmpRoot, 'src-'));
  // 多个中等文件：既有足够的解包文件数，又能切出多卷
  const fileCount = 12;
  for (let i = 0; i < fileCount; i += 1) {
    fs.writeFileSync(path.join(srcDir, `f${String(i).padStart(2, '0')}.bin`), crypto.randomBytes(80 * 1024));
  }
  const outDir = fs.mkdtempSync(path.join(tmpRoot, 'out-'));
  const packed = await createArchive({
    sourceDir: srcDir, outDir, baseName: 'SS-DL', volumeBytes: 200 * 1024, level: 0,
  });
  const volumes = packed.volumeFiles.map((file, i) => {
    const body = fs.readFileSync(file);
    return { index: i + 1, file, body, bytes: body.length, sha256: sha256(body) };
  });
  // 整包哈希 = 按顺序拼接所有分卷后的 SHA-256（分卷就是同一 zip 的连续字节）
  const whole = sha256(Buffer.concat(volumes.map((v) => v.body)));
  return { srcDir, volumes, archiveBytes: packed.archiveBytes, archiveSha256: whole, fileCount };
}

const built = await buildVersion();
check('归档切出多卷（>1 才有意义）', built.volumes.length > 1, `${built.volumes.length} 卷`);

// ── 3. 内存假 adapter（只读够 runDownload 用） ─────────────────
function createMemAdapter(volumes) {
  const byRef = new Map(volumes.map((v) => [`ref-${v.index}`, v]));
  const totalBytes = volumes.reduce((s, v) => s + v.bytes, 0);
  return {
    id: 'memory',
    displayName: '内存',
    volumeBytes: 200 * 1024,
    maxObjectBytes: null,
    async open() {},
    async close() {},
    async ping() { return { ok: true }; },
    async list() {
      return volumes.map((v) => ({
        ref: `ref-${v.index}`,
        key: `k${v.index}`,
        meta: {
          version: {
            project: 'P',
            version: '20260101T000000',
            versionId: 'SS-DL',
            total: volumes.length,
            archiveBytes: totalBytes,
            archiveSha256: '',
            sourceFiles: volumes.length,
            sourceBytes: 0,
            encrypted: false,
            keepPrev: false,
          },
          volume: { index: v.index, bytes: v.bytes, sha256: v.sha256 },
        },
        sizeBytes: v.bytes,
        createdAtMs: 1,
      }));
    },
    async get({ ref }) {
      const v = byRef.get(ref);
      if (!v) throw new Error(`没有 ${ref}`);
      await new Promise((r) => setTimeout(r, 5));
      return { key: `k${v.index}`, meta: {}, body: v.body };
    },
    async remove() { return { removed: 0 }; },
    async lockTryCreate() { return { acquired: true }; },
    async lockInspect() { return null; },
    async lockRenew() { return { ok: true }; },
    async lockRelease() { return { released: true }; },
    async capacity() { return { totalBytes: 10 ** 9, exact: false, note: '测试' }; },
  };
}

/** runDownload 只需要这些字段的最小实现。 */
function makeSettings() {
  const fetchDir = fs.mkdtempSync(path.join(tmpRoot, 'fetch-'));
  return {
    snapshot: () => ({ archiveLevel: 0 }),
    paths: { fetchDir },
  };
}

// ── 4. 真实 runDownload：三个阶段都要有进度 ────────────────────
{
  const targetDir = fs.mkdtempSync(path.join(tmpRoot, 'target-'));
  // 预先放几个「包里没有」的文件，制造 mirroring 工作量
  for (let i = 0; i < 30; i += 1) {
    fs.writeFileSync(path.join(targetDir, `extra-${i}.tmp`), 'x');
  }

  const byStage = new Map(); // stage -> [{percent, ...}]
  const reporter = {
    onProgress: (evt) => {
      if (!evt.stage) return;
      if (!byStage.has(evt.stage)) byStage.set(evt.stage, []);
      byStage.get(evt.stage).push(evt);
    },
    onConfirm: async () => true,
  };

  const result = await runDownload({
    storage: createMemAdapter(built.volumes),
    session: null,
    settings: makeSettings(),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    project: 'P',
    localDir: targetDir,
    version: {
      version: '20260101T000000',
      versionId: 'SS-DL',
      total: built.volumes.length,
      archiveBytes: built.archiveBytes,
      // ⚠️ 必须给真实的整包哈希，否则 runDownload 走「无哈希」分支，
      //    「merging 覆盖整包校验」这条断言就测不到了（第一版就漏在这）。
      archiveSha256: built.archiveSha256,
      status: 'complete',
      encrypted: false,
      volumes: built.volumes.map((v) => ({ index: v.index, bytes: v.bytes, sha256: v.sha256, ref: `ref-${v.index}` })),
    },
    options: { confirm: true },
    reporter,
    dataFolder: 'Sync-Shuttle',
  });

  check('runDownload 成功', result?.ok === true, JSON.stringify(result?.error || ''));

  for (const stage of ['merging', 'extracting', 'mirroring']) {
    const evts = byStage.get(stage) || [];
    const pcts = evts.filter((e) => typeof e.percent === 'number').map((e) => e.percent);
    check(`${stage} 上报了 percent`, pcts.length > 0, `${pcts.length} 次`);
    check(`${stage} percent 单调不减`, pcts.every((p, i) => i === 0 || p >= pcts[i - 1]), pcts.join(','));
    check(`${stage} percent 不超 100`, pcts.every((p) => p <= 100), `峰值 ${Math.max(...pcts, 0)}`);
    check(`${stage} 收尾到 100%`, pcts[pcts.length - 1] === 100, `${pcts[pcts.length - 1]}`);
    if (pcts.length) {
      const uniq = pcts.filter((p, i) => i === 0 || p !== pcts[i - 1]);
      console.log(`   ${stage} 轨迹: ${uniq.slice(0, 15).join(' → ')}${uniq.length > 15 ? ' …' : ''}`);
    }
  }

  // merging 必须覆盖「合并 + 哈希」两段
  const mergingEvts = (byStage.get('merging') || []).filter((e) => typeof e.message === 'string');
  check('merging 覆盖了整包哈希阶段',
    mergingEvts.some((e) => /SHA-256/.test(e.message)),
    mergingEvts.map((e) => e.message).slice(-3).join(' | '));

  // extracting 必须报文件计数
  const extEvts = (byStage.get('extracting') || []).filter((e) => typeof e.fileDone === 'number');
  check('extracting 上报了文件计数', extEvts.length > 0, `${extEvts.length} 次`);
  check('extracting 文件计数收尾 = 总数',
    extEvts.length > 0 && extEvts[extEvts.length - 1].fileDone === extEvts[extEvts.length - 1].fileTotal,
    JSON.stringify(extEvts.slice(-1)[0] || {}));

  // mirroring 必须按个数推进
  const mirEvts = (byStage.get('mirroring') || []).filter((e) => typeof e.fileDone === 'number');
  check('mirroring 按文件个数推进', mirEvts.length > 0, `${mirEvts.length} 次`);

  check('确实删除了多余文件', result.deleted > 0, `${result.deleted} 个`);
  check('确实写入了文件', result.filesWritten === built.fileCount, `${result.filesWritten} vs ${built.fileCount}`);
}

// ── 4b. 速率与剩余时间（downloading + 三个本地阶段） ────────────
// 每个阶段都要能显示「跑得多快」。downloading 是网络速率，另外三个是
// 本地工作量速率（字节或个数），量纲不同但都必须有；且阶段收尾时
// 不能再报速率与剩余（已经结束了，报「剩 0 秒」只会误导）。
{
  const CLIENT = fs.readFileSync(path.join(WORKSPACE_ROOT, 'client', 'client.js'), 'utf8');
  check('前端渲染速率', /info\.rate/.test(CLIENT));
  check('前端渲染剩余时间', /info\.eta/.test(CLIENT));
  check('前端只在当前阶段显示速率', /isCurrent && info\.rate/.test(CLIENT));
  // rpc 层必须在 100% 时清掉 rate/eta，否则倒数第二条会永久挂在界面上
  const RPC = fs.readFileSync(path.join(WORKSPACE_ROOT, 'lib', 'web-rpc.js'), 'utf8');
  check('rpc 层在阶段收尾时清空 rate/eta',
    /evt\.percent >= 100\)\s*\{\s*cur\.rate = '';\s*cur\.eta = '';/.test(RPC));

  // 真实 runDownload：adapter 每卷人为耗时 120 ms，让 downloading 跨过采样窗口
  const targetDir = fs.mkdtempSync(path.join(tmpRoot, 'target-rate-'));
  for (let i = 0; i < 400; i += 1) {
    fs.writeFileSync(path.join(targetDir, `extra-${i}.tmp`), 'x');
  }
  const slowAdapter = createMemAdapter(built.volumes);
  const rawGet = slowAdapter.get.bind(slowAdapter);
  slowAdapter.get = async (arg) => {
    await new Promise((r) => setTimeout(r, 120));
    return rawGet(arg);
  };

  const byStage = new Map();
  const result = await runDownload({
    storage: slowAdapter,
    session: null,
    settings: makeSettings(),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    project: 'P',
    localDir: targetDir,
    version: {
      version: '20260101T000000',
      versionId: 'SS-DL',
      total: built.volumes.length,
      archiveBytes: built.archiveBytes,
      archiveSha256: built.archiveSha256,
      status: 'complete',
      encrypted: false,
      volumes: built.volumes.map((v) => ({ index: v.index, bytes: v.bytes, sha256: v.sha256, ref: `ref-${v.index}` })),
    },
    options: { confirm: true },
    reporter: {
      onProgress: (evt) => {
        if (!evt.stage) return;
        if (!byStage.has(evt.stage)) byStage.set(evt.stage, []);
        byStage.get(evt.stage).push(evt);
      },
      onConfirm: async () => true,
    },
    dataFolder: 'Sync-Shuttle',
  });
  check('（速率场景）runDownload 成功', result?.ok === true, JSON.stringify(result?.error || ''));

  // downloading：一定有速率
  {
    const evts = byStage.get('downloading') || [];
    const withRate = evts.filter((e) => typeof e.rate === 'string' && e.rate !== '-');
    check('downloading 上报了速率', withRate.length > 0, `${withRate.length}/${evts.length} 次`);
    check('downloading 速率形如「数量/单位s」',
      withRate.every((e) => /\/s$/.test(e.rate)),
      withRate.map((e) => e.rate).slice(0, 3).join(' | '));
    if (withRate.length) {
      console.log(`   downloading 速率样例: ${withRate[Math.floor(withRate.length / 2)].rate}`);
    }
    // 有剩余可算时应给 eta
    const withEta = evts.filter((e) => typeof e.eta === 'string' && e.eta);
    check('downloading 上报了剩余时间', withEta.length > 0, `${withEta.length} 次`);
    // 收尾（100%）那条不得再带速率
    const last = evts[evts.length - 1];
    check('downloading 收尾不再报速率',
      !last.rate || last.rate === '-', JSON.stringify(last.rate));
  }

  // 三个本地阶段：速率必须存在，但量纲按阶段区分
  for (const stage of ['merging', 'extracting', 'mirroring']) {
    const evts = byStage.get(stage) || [];
    const withRate = evts.filter((e) => typeof e.rate === 'string' && e.rate !== '-');
    check(`${stage} 上报了速率`, withRate.length > 0, `${withRate.length}/${evts.length} 次`);
    if (stage === 'mirroring') {
      check('mirroring 速率单位是个/s（删除是元数据操作）',
        withRate.every((e) => /个\/s$/.test(e.rate)),
        withRate.map((e) => e.rate).slice(0, 3).join(' | '));
    } else {
      check(`${stage} 速率单位是字节/s`,
        withRate.every((e) => /\/s$/.test(e.rate) && !/个\/s$/.test(e.rate)),
        withRate.map((e) => e.rate).slice(0, 3).join(' | '));
    }
    const last = evts[evts.length - 1];
    check(`${stage} 收尾不再报速率`, !last || !last.rate, JSON.stringify(last?.rate));
  }
}

// ── 5. 前端阶段顺序必须列全（否则有进度也不画） ────────────────
{
  const CLIENT = fs.readFileSync(path.join(WORKSPACE_ROOT, 'client', 'client.js'), 'utf8');
  const m = /const DOWNLOAD_STAGE_ORDER = \[([\s\S]*?)\]/.exec(CLIENT);
  const order = m ? m[1].split(',').map((s) => s.trim().replace(/['"]/g, '')).filter(Boolean) : [];
  check('DOWNLOAD_STAGE_ORDER 存在', order.length > 0, order.join(','));
  for (const stage of ['merging', 'extracting', 'mirroring']) {
    check(`DOWNLOAD_STAGE_ORDER 含 ${stage}`, order.includes(stage), order.join(','));
  }
  // 顺序必须是执行顺序（downloading 在 merging 之前，extracting 在 mirroring 之前）
  check('阶段顺序符合执行顺序',
    order.indexOf('downloading') < order.indexOf('merging')
      && order.indexOf('merging') < order.indexOf('extracting')
      && order.indexOf('extracting') < order.indexOf('mirroring'),
    order.join(' → '));
}

// ── 6. 回调抛异常不得影响下载 ──────────────────────────────────
{
  const targetDir = fs.mkdtempSync(path.join(tmpRoot, 'target2-'));
  const result = await runDownload({
    storage: createMemAdapter(built.volumes),
    session: null,
    settings: makeSettings(),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    project: 'P',
    localDir: targetDir,
    version: {
      version: '20260101T000000',
      versionId: 'SS-DL',
      total: built.volumes.length,
      archiveBytes: built.archiveBytes,
      archiveSha256: '',
      status: 'complete',
      encrypted: false,
      volumes: built.volumes.map((v) => ({ index: v.index, bytes: v.bytes, sha256: v.sha256, ref: `ref-${v.index}` })),
    },
    options: { confirm: true },
    reporter: {
      // 每条进度回调都抛异常
      onProgress: () => { throw new Error('界面炸了'); },
      onConfirm: async () => true,
    },
    dataFolder: 'Sync-Shuttle',
  });
  check('进度回调抛异常时下载仍然成功', result?.ok === true, JSON.stringify(result?.error || ''));
}

// ── 7. 卷内进度：adapter 边搬边报，download 折算成整体百分比 ────
{
  // 每卷 200 KiB，adapter 分 4 段上报 → 卷内应出现中间百分比
  const perVolume = 200 * 1024;
  const segs = 4;
  const progressCalls = [];
  const slow = createMemAdapter(built.volumes);
  const origGet = slow.get.bind(slow);
  slow.get = async ({ ref, onProgress }) => {
    const v = built.volumes.find((x) => `ref-${x.index}` === ref);
    const step = Math.ceil(v.body.length / segs);
    for (let off = 0; off < v.body.length; off += step) {
      const end = Math.min(off + step, v.body.length);
      onProgress?.({ sentBytes: end, totalBytes: v.body.length });
      await new Promise((r) => setTimeout(r, 30)); // 跨过 300 ms 节流窗口的一部分
    }
    return origGet({ ref });
  };

  const targetDir = fs.mkdtempSync(path.join(tmpRoot, 'target3-'));
  await runDownload({
    storage: slow,
    session: null,
    settings: makeSettings(),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    project: 'P',
    localDir: targetDir,
    version: {
      version: '20260101T000000',
      versionId: 'SS-DL',
      total: built.volumes.length,
      archiveBytes: built.archiveBytes,
      archiveSha256: '',
      status: 'complete',
      encrypted: false,
      volumes: built.volumes.map((v) => ({ index: v.index, bytes: v.bytes, sha256: v.sha256, ref: `ref-${v.index}` })),
    },
    options: { confirm: true },
    reporter: {
      onProgress: (evt) => {
        if (evt?.stage === 'downloading') progressCalls.push(evt.percent || 0);
      },
      onConfirm: async () => true,
    },
    dataFolder: 'Sync-Shuttle',
  });

  // 卷内百分比必须单调不减
  let mono = true;
  for (let i = 1; i < progressCalls.length; i += 1) {
    if (progressCalls[i] < progressCalls[i - 1]) mono = false;
  }
  check('卷内进度单调不减', mono, progressCalls.join(' → '));
  check('卷内进度收尾到 100', progressCalls.at(-1) === 100, String(progressCalls.at(-1)));

  // 关键：必须在「卷完成」之间出现中间值，而不是只在卷边界跳
  const distinct = new Set(progressCalls);
  check('卷内进度有中间值（不是每卷才跳一格）', distinct.size > built.volumes.length, `${distinct.size} 个不同值 / ${built.volumes.length} 卷`);
}

// ── 8. 并发下多卷在途字节要分别累计，不能互相覆盖 ──────────────
{
  const conc = createMemAdapter(built.volumes);
  conc.downloadConcurrency = 3;
  const perGet = [];
  const origGet = conc.get.bind(conc);
  conc.get = async ({ ref, onProgress }) => {
    const v = built.volumes.find((x) => `ref-${x.index}` === ref);
    // 三卷几乎同时开始，各自报到一半就停下（模拟长卷在途）
    onProgress?.({ sentBytes: Math.floor(v.body.length / 2), totalBytes: v.body.length });
    perGet.push({ index: v.index, half: Math.floor(v.body.length / 2) });
    await new Promise((r) => setTimeout(r, 20));
    onProgress?.({ sentBytes: v.body.length, totalBytes: v.body.length });
    return origGet({ ref });
  };

  const targetDir = fs.mkdtempSync(path.join(tmpRoot, 'target4-'));
  const percents = [];
  await runDownload({
    storage: conc,
    session: null,
    settings: makeSettings(),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    project: 'P',
    localDir: targetDir,
    version: {
      version: '20260101T000000',
      versionId: 'SS-DL',
      total: built.volumes.length,
      archiveBytes: built.archiveBytes,
      archiveSha256: '',
      status: 'complete',
      encrypted: false,
      volumes: built.volumes.map((v) => ({ index: v.index, bytes: v.bytes, sha256: v.sha256, ref: `ref-${v.index}` })),
    },
    options: { confirm: true },
    reporter: {
      onProgress: (evt) => { if (evt?.stage === 'downloading') percents.push(evt.percent || 0); },
      onConfirm: async () => true,
    },
    dataFolder: 'Sync-Shuttle',
  });

  let mono = true;
  for (let i = 1; i < percents.length; i += 1) if (percents[i] < percents[i - 1]) mono = false;
  check('并发 3 路时进度仍单调不减', mono, percents.join(' → '));
  check('并发 3 路时进度收尾到 100', percents.at(-1) === 100, String(percents.at(-1)));
  check('并发确实发生了（多卷同时在途）', perGet.length === built.volumes.length, String(perGet.length));
}

// ── 9. 卷内进度不刷 message（否则里程碑日志会被冲掉） ──────────
{
  const src = fs.readFileSync(path.join(WORKSPACE_ROOT, 'lib', 'download.js'), 'utf8');
  // onVolumeBytes 里不得出现 message 字段
  const fnStart = src.indexOf('function onVolumeBytes');
  check('存在 onVolumeBytes 卷内进度函数', fnStart > 0);
  const fnBody = src.slice(fnStart, fnStart + 1400);
  check('卷内进度不上报 message（避免冲掉里程碑）', !/message\s*:/.test(fnBody), fnBody.slice(0, 80));
  check('卷内进度有节流（300ms 窗口）', /now - lastInflightEmit < 300|lastInflightEmit/.test(src));
  check('在途字节按卷分表累计（Map，防并发互相覆盖）', /const inflight = new Map\(\)/.test(src));
  check('重试前清掉本卷在途读数', /inflight\.delete\(vol\.index\)/.test(src));
}

// ── 10. 契约把 onProgress 声明为 get() 的可选能力 ───────────────
{
  const contract = fs.readFileSync(path.join(WORKSPACE_ROOT, 'lib', 'storage', 'adapter.js'), 'utf8');
  check('契约 get() 声明 onProgress', /async get\(\{ collection, ref, onProgress \}\)/.test(contract));
  check('契约说明 put/get 的 onProgress 都可选', /put\(\) \/ get\(\) 的 onProgress 都是\*\*可选\*\*/.test(contract));
  check('契约说明 IMAP 无法中途汇报', /IMAP 是一次 APPEND、一次 FETCH/.test(contract));
}

// ── 11. 后端实现：百度流式上报、QQ 两端点上报 ──────────────────
{
  const baidu = fs.readFileSync(path.join(WORKSPACE_ROOT, 'lib', 'storage', 'baidupan.js'), 'utf8');
  check('百度 get() 接受 onProgress', /async get\(\{ collection, ref, onProgress \}\)/.test(baidu));
  check('百度用流式读 body 边读边报', /for await \(const chunk of res\.body\)/.test(baidu));
  check('百度上报有节流（200ms）', /now - lastEmit >= 200/.test(baidu));
  check('百度收尾补一拍保证落在完整大小', /onProgress\(\{ sentBytes: body\.length/.test(baidu));
  check('百度 headers 缺失时不炸（测试桩兼容）', /res\.headers\?\.get\?\./.test(baidu));

  const qq = fs.readFileSync(path.join(WORKSPACE_ROOT, 'lib', 'storage', 'qqmail.js'), 'utf8');
  check('QQ get() 接受 onProgress', /async get\(\{ collection, ref, onProgress \}\)/.test(qq));
  check('QQ 在开始与取完各报一次', /reportGot\(0, 0\)/.test(qq) && /reportGot\(content\.length, content\.length\)/.test(qq));
  check('QQ 回调异常被吞掉', /上层回调的问题不能影响下载/.test(qq));
}

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
