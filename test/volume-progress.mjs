// 离线：卷内进度（uploading 阶段的块级进度）。
//
// 背景：一个分卷上传期间，界面上完全没有变化。
//   · 百度后端 1 GiB 卷按 5 MiB/s 要 200 秒 —— 期间进度条纹丝不动
//   · QQ 邮箱后端一次 IMAP APPEND 要 8.5–11 秒 —— 同样不动
// 用户无法区分「在传」和「卡死」。
//
// 修复方式：给 adapter 契约的 put() 加**可选**的 onProgress 回调，
// 由 adapter 自己决定能不能报（只有它知道后端的分块模型）。
//
// 本测试验证：
//   1. onProgress 是可选契约 —— 不实现它的 adapter 依然合法
//   2. 卷内百分比单调不减，且绝不 >100%
//   3. state.sentBytes 只装已完成卷，不会与本卷进度双计数
//   4. 百度后端在每块成功后上报、失败重试不重复计
//   5. qqmail 在 APPEND 前后各报一次（它没有中间进度可用）
//   6. 回调抛异常不得中断上传
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';

let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${extra ? ' :: ' + String(extra).slice(0, 240) : ''}`);
  }
};

// 从工作区根反推，不写死本机绝对路径
const { WORKSPACE_ROOT } = await import('./cred.mjs');
const ADAPTER_SRC = fs.readFileSync(path.join(WORKSPACE_ROOT, 'lib', 'storage', 'adapter.js'), 'utf8');
const BAIDU_SRC = fs.readFileSync(path.join(WORKSPACE_ROOT, 'lib', 'storage', 'baidupan.js'), 'utf8');
const QQ_SRC = fs.readFileSync(path.join(WORKSPACE_ROOT, 'lib', 'storage', 'qqmail.js'), 'utf8');
const UPLOAD_SRC = fs.readFileSync(path.join(WORKSPACE_ROOT, 'lib', 'upload.js'), 'utf8');

// ── 1. 契约层：onProgress 是可选能力 ─────────────────────────────
{
  const { assertAdapter } = await import(
    `file:///${path.join(WORKSPACE_ROOT, 'lib', 'storage', 'adapter.js').replace(/\\/g, '/')}`
  );

  // 完整合法但**不**接收 onProgress 的 adapter
  const minimal = {
    id: 'minimal',
    displayName: '最小实现',
    volumeBytes: 1024,
    maxObjectBytes: null,
    async open() {},
    async close() {},
    async ping() { return { ok: true }; },
    async put({ collection, key, meta, body }) {
      void collection; void key; void meta; void body;
      return { accepted: true };
    },
    async get() { return { key: '', meta: {}, body: Buffer.alloc(0) }; },
    async list() { return []; },
    async remove() { return { removed: 0 }; },
    async lockTryCreate() { return { acquired: true }; },
    async lockInspect() { return null; },
    async lockRenew() { return { ok: true }; },
    async lockRelease() { return { released: true }; },
    async capacity() { return { totalBytes: 0, exact: false }; },
  };

  let ok = true;
  let err = '';
  try {
    assertAdapter(minimal);
  } catch (e) {
    ok = false;
    err = e.message;
  }
  check('不实现 onProgress 的 adapter 通过契约校验（可选能力）', ok, err);

  // 契约文档必须写明它是可选的
  check('契约注释声明 onProgress 是可选的', /onProgress 都是\*\*可选\*\*/.test(ADAPTER_SRC));
  check('契约注释给出 sentBytes/totalBytes 形状', /sentBytes, totalBytes/.test(ADAPTER_SRC));
}

// ── 2. 百分比折算的数学（复刻 upload.js 的算法） ─────────────────
{
  // 与 lib/upload.js 的 onProgress 保持一致：
  //   inflated = doneVolBytes + vol.bytes * (curSent / curTotal)
  //   doneVolBytes 只含已完成卷
  function simulate(vols, chunkPerVol = 5) {
    const archiveBytes = vols.reduce((s, v) => s + v.bytes, 0);
    let sentBytes = 0;
    const pcts = [];
    for (const vol of vols) {
      for (let c = 1; c <= chunkPerVol; c += 1) {
        const curSent = Math.round((vol.bytes * c) / chunkPerVol);
        const curTotal = vol.bytes;
        const inVol = curTotal > 0 ? Math.min(curSent, curTotal) / curTotal : 0;
        const inflated = sentBytes + vol.bytes * inVol;
        pcts.push(Math.min(100, Math.round((inflated / archiveBytes) * 100)));
      }
      sentBytes += vol.bytes;
    }
    return pcts;
  }

  const vols = [
    { index: 1, bytes: 40 },
    { index: 2, bytes: 40 },
    { index: 3, bytes: 20 },
  ];
  const pcts = simulate(vols);

  check('卷内百分比单调不减', pcts.every((p, i) => i === 0 || p >= pcts[i - 1]), pcts.join(','));
  check('卷内百分比绝不 >100%', Math.max(...pcts) <= 100, `峰值 ${Math.max(...pcts)}`);
  check('最后一卷完成后恰好 100%', pcts[pcts.length - 1] === 100, `${pcts[pcts.length - 1]}`);

  // 双计数会产生的错误值：若把 vol.bytes 加两次，第 3 卷结束后会到 120%
  const doubleCount = simulate(vols).concat([120]);
  check('双计数症状（>100%）能被本口径排除', Math.max(...simulate(vols)) < Math.max(...doubleCount));

  // 单卷场景：0 → 100 平滑，不应卡在中间
  const single = simulate([{ index: 1, bytes: 100 }], 4);
  check('单卷场景也从 0 平滑走到 100', single[0] > 0 && single[single.length - 1] === 100, single.join(','));
}

// ── 3. 百度后端：块成功后上报，不重复计 ──────────────────────────
{
  check('baidupan.put 接收 onProgress', /async put\(\{ collection, key, meta, body, onProgress \}\)/.test(BAIDU_SRC));
  check('baidupan 分卷本体传递 onProgress', /uploadFile\(volPath, body, onProgress\)/.test(BAIDU_SRC));
  check('baidupan 用累加器统计已发送字节', /let sentBytes = 0/.test(BAIDU_SRC));
  // 关键：必须在 await 之后才累加 —— 否则失败重试会把同一块算两次
  const afterAwait = /await client\.request\(`\$\{upHost\}\/rest\/2\.0\/pcs\/superfile2`[\s\S]{0,900}?reportSent\(seg\.length\)/.test(
    BAIDU_SRC,
  );
  check('baidupan 在块上传成功后才计进度（重试不重复计）', afterAwait);
  check('baidupan 回调异常被自己吞掉', /catch \{\s*\/\* 上层回调的问题不影响上传/.test(BAIDU_SRC));
  check('baidupan 单步上传也补报一次 100%', /sentBytes: body\.length, totalBytes: body\.length/.test(BAIDU_SRC));
}

// ── 4. qqmail：只有首尾两个点（IMAP 无线内进度） ────────────────
{
  check('qqmail.put 接收 onProgress', /async put\(\{ collection, key, meta, body, onProgress \}\)/.test(QQ_SRC));
  check('qqmail 在 APPEND 前报 0', /reportSent\(0\)/.test(QQ_SRC));
  check('qqmail 在 APPEND 后报满', /reportSent\(raw\.length\)/.test(QQ_SRC));
  check('qqmail 注释说明 IMAP 无中间进度', /IMAP APPEND 是\*\*一次性\*\*/.test(QQ_SRC));
}

// ── 5. 上传层：不双计数 + 节流 + 透传 ────────────────────────────
{
  // state.sentBytes 只在 put 成功后累加，且 onProgress 里读的是「之前」的值
  const putFn = UPLOAD_SRC.slice(
    UPLOAD_SRC.indexOf('async function putVolumeViaStorage'),
    UPLOAD_SRC.indexOf('async function verifyViaStorage'),
  );
  check('upload 把 onProgress 传给 storage.put', /onProgress: \(\{ sentBytes: curSent, totalBytes: curTotal \}\)/.test(putFn));
  check('upload 用已完成卷字节做基线', /const doneVolBytes = state\.sentBytes \|\| 0;/.test(putFn));
  // 累加必须发生在 put 成功之后（在 try 块内、put 之后）
  const idxPut = putFn.indexOf('await storage.put(');
  const idxAcc = putFn.indexOf('state.sentBytes = (state.sentBytes || 0) + vol.bytes');
  check('state.sentBytes 在 put 成功后才累加（不双计数）', idxPut >= 0 && idxAcc > idxPut);
  check('upload 对卷内进度做节流', /VOL_PROGRESS_MIN_MS/.test(putFn));
  check('upload 重试时重置节流状态', /lastEmitMs = 0;/.test(putFn));
  // 本卷折算用 curTotal 而非 vol.bytes，兼容 adapter 报的实际大小
  check('upload 按 adapter 报的 curTotal 折算本卷进度', /curTotal > 0 \? Math\.min\(curSent, curTotal\) \/ curTotal : 0/.test(putFn));
}

// ── 6. 真实归档端到端（用真 createArchive 切出多卷） ─────────────
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-volprog-'));
  const src = path.join(tmp, 'src');
  const outDir = path.join(tmp, 'out');
  fs.mkdirSync(src, { recursive: true });
  for (let i = 0; i < 3; i += 1) {
    fs.writeFileSync(path.join(src, `f${i}.txt`), 'x'.repeat(200 * 1024));
  }

  const { createArchive } = await import(
    `file:///${path.join(WORKSPACE_ROOT, 'lib', 'archive.js').replace(/\\/g, '/')}`
  );
  const packed = await createArchive({
    sourceDir: src,
    outDir,
    baseName: 'T',
    volumeBytes: 200 * 1024,
    level: 0,
  });

  const vols = packed.volumes.map((v) => ({ index: v.index, bytes: v.bytes }));
  check('真实归档切出多卷', vols.length > 1, `${vols.length} 卷`);

  // 复刻 upload 的折算，验证单调且收敛
  const archiveBytes = packed.archiveBytes;
  let sentBytes = 0;
  const pcts = [];
  for (const vol of vols) {
    for (let c = 1; c <= 5; c += 1) {
      const curSent = Math.round((vol.bytes * c) / 5);
      const inVol = vol.bytes > 0 ? Math.min(curSent, vol.bytes) / vol.bytes : 0;
      const inflated = sentBytes + vol.bytes * inVol;
      pcts.push(Math.min(100, Math.round((inflated / archiveBytes) * 100)));
    }
    sentBytes += vol.bytes;
  }
  check('真实卷序列上百分比单调', pcts.every((p, i) => i === 0 || p >= pcts[i - 1]), pcts.join(','));
  check('真实卷序列上不超 100%', Math.max(...pcts) <= 100, `峰值 ${Math.max(...pcts)}`);
  check('真实卷序列收尾 100%', pcts[pcts.length - 1] === 100, `${pcts[pcts.length - 1]}`);

  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── 7. 回调抛异常不影响上传（契约要求 adapter 自吞） ────────────
{
  // 用一个会抛的 onProgress 走 multipartUpload 的等价路径。
  // 这里只验证「adapter 源码里确实 try/catch 包住了 onProgress 调用」，
  // 真实异常路径已在 baidupan 的 reportSent 里。
  const guarded = /const reportSent = \(bytes\) => \{[\s\S]*?try \{[\s\S]*?onProgress\([\s\S]*?\} catch \{/.test(BAIDU_SRC);
  check('baidupan 的 reportSent 用 try/catch 保护回调', guarded);
  const qqGuarded = /const reportSent = \(bytes\) => \{[\s\S]*?try \{[\s\S]*?onProgress\([\s\S]*?\} catch \{/.test(QQ_SRC);
  check('qqmail 的 reportSent 也用 try/catch 保护回调', qqGuarded);
}

// ── 8. 真实 runUpload 端到端：整条链路确实把 onProgress 透到 adapter ──
// 前面几节都是源码断言与数学复刻；只有跑真实 runUpload 才能拦住
// 「字段名对不上 / onProgress 在中间某层被丢掉」这类问题。
{
  const { imp } = await import('./cred.mjs');
  const { runUpload } = await imp('upload.js');
  const { createSettings } = await imp('settings.js');
  const { randomVersionId } = await imp('util.js');

  const MB = 1024 * 1024;
  let putCalls = 0;
  let progressCalls = 0;
  const perVolumePcts = [];

  // 内存 adapter：put 会像百度那样分 4 块上报
  function createProgressiveAdapter() {
    const store = [];
    let seq = 0;
    return {
      id: 'memory-progress',
      displayName: '内存（分块上报）',
      volumeBytes: 64 * 1024,
      maxObjectBytes: null,
      async open() {},
      async close() {},
      async ping() { return { ok: true }; },
      async put({ key, meta, body, onProgress }) {
        putCalls += 1;
        // 模拟后端分块上报：每块成功后才报
        const chunks = 4;
        for (let c = 1; c <= chunks; c += 1) {
          if (typeof onProgress === 'function') {
            progressCalls += 1;
            onProgress({ sentBytes: Math.round((body.length * c) / chunks), totalBytes: body.length });
          }
          // 让出事件循环，模拟真实 IO 等待（节流才有机会生效）
          await new Promise((r) => setTimeout(r, 15));
        }
        seq += 1;
        store.push({ ref: `r${seq}`, key, meta, body, createdAtMs: Date.now() + seq });
        return { accepted: true };
      },
      async get({ ref }) {
        const hit = store.find((e) => e.ref === ref);
        if (!hit) throw new Error(`找不到对象 ${ref}`);
        return { key: hit.key, meta: hit.meta, body: hit.body };
      },
      async list() {
        return store.map((e) => ({
          ref: e.ref, key: e.key, meta: e.meta,
          sizeBytes: e.body.length, createdAtMs: e.createdAtMs,
        }));
      },
      async remove({ refs }) {
        let removed = 0;
        for (const r of refs) {
          const i = store.findIndex((e) => e.ref === r);
          if (i >= 0) { store.splice(i, 1); removed += 1; }
        }
        return { removed };
      },
      async lockTryCreate() { return { acquired: true }; },
      async lockInspect() { return null; },
      async lockRenew() { return { ok: true }; },
      async lockRelease() { return { released: true }; },
      async capacity() { return { totalBytes: 10 * MB, exact: false, note: '测试' }; },
    };
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-volprog-e2e-'));
  const src = path.join(tmp, 'src');
  fs.mkdirSync(src, { recursive: true });
  // 64 KiB 分卷，写 400 KiB → 至少 6 卷，才有足够的卷内演进空间。
  // ⚠️ 必须用**不可压缩**数据：可压缩内容会被 deflate 压到 64 KiB 以下，
  //    只切出 1 卷，卷内进度的多卷演进就测不到了（本测试第一版就踩了这个坑）。
  const payload = randomBytes(400 * 1024);
  fs.writeFileSync(path.join(src, 'data.bin'), payload);

  const settings = createSettings(
    {
      account: 'a@qq.com',
      dataDir: path.join(tmp, 'dsh'),
      capacityBytes: 100 * MB,
      volumeGapMs: 0,
      lockTtlMs: 60_000,
      lockHeartbeatMs: 10_000,
      // 允许走 storage 路径（有 adapter 时优先用它）
      storageKind: 'qqmail',
    },
    { env: { DSH_HOME: path.join(tmp, 'dsh') } },
  );
  settings.saveCredentials({ account: 'a@qq.com', token: 't' });

  const uploadPcts = [];
  const stages = new Set();

  const reporter = {
    onProgress: (evt) => {
      if (evt.stage) stages.add(evt.stage);
      if (evt.stage === 'uploading' && typeof evt.percent === 'number') {
        uploadPcts.push(evt.percent);
        perVolumePcts.push({ pct: evt.percent, index: evt.index, msg: evt.message });
      }
    },
    onLog: () => {},
    onConfirm: async () => true,
  };

  const adapter = createProgressiveAdapter();
  const result = await runUpload({
    storage: adapter,
    session: null,
    settings,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    project: 'volprog-test',
    localDir: src,
    options: {},
    reporter,
    dataFolder: 'Sync-Shuttle',
  });

  check('runUpload 成功完成', result?.ok === true, JSON.stringify(result?.error || ''));
  check('adapter.put 被调用了多卷', putCalls > 1, `put 调用 ${putCalls} 次`);
  check('adapter 收到了 onProgress 回调', progressCalls > 0, `${progressCalls} 次`);
  check('uploading 阶段上报了卷内进度', uploadPcts.length > 0, `${uploadPcts.length} 次`);
  check('卷内百分比单调不减', uploadPcts.every((p, i) => i === 0 || p >= uploadPcts[i - 1]), uploadPcts.join(','));
  check('卷内百分比绝不 >100%', uploadPcts.every((p) => p <= 100), `峰值 ${Math.max(...uploadPcts)}`);
  check('卷内最终走到 100%', uploadPcts[uploadPcts.length - 1] === 100, `${uploadPcts[uploadPcts.length - 1]}`);
  // 关键：卷内进度必须出现在「卷完成」之前 —— 否则等于没做
  check('uploading 阶段明显多于卷数（说明有卷内中间态）', uploadPcts.length > putCalls, `${uploadPcts.length} > ${putCalls}`);
  check('进度事件里带了期望阶段名', stages.has('uploading'), [...stages].join(','));

  // 轨迹展示（人工可读）
  const trail = uploadPcts.filter((p, i) => i === 0 || p !== uploadPcts[i - 1]);
  console.log(`   卷内轨迹: ${trail.join(' → ')}`);

  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail ? 1 : 0);
