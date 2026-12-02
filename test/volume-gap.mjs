// 离线：卷间间隔（volumeGapMs）的归属语义。
//
// 背景：gapMs 本来是给邮件后端设计的——连续 APPEND 多封容易被服务商判成
// 垃圾邮件，所以要拉开 600 ms。百度网盘没有这个约束（它是硬配额，按请求数
// 计费），照搬 600 ms/卷纯属白等：26 卷 15 秒、100 卷 59 秒。
//
// 所以这个值归 adapter 所有（它才知道自己后端的限流模型）：
//   · adapter 未声明 volumeGapMs → 沿用配置项 volumeGapMs（既有行为不变）
//   · adapter 声明了数字        → 以 adapter 为准（baidupan 声明 0 = 完全不空等）
//
// 本套用真实 runUpload + 内存假 adapter 走完整上传链路，只测这一件事，
// 因为「配置项还在、但被 adapter 的正确值盖住」这种 bug 只有端到端才拦得住。
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { randomBytes } from 'node:crypto';

const { imp } = await import('./cred.mjs');

let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${extra ? ' :: ' + String(extra).slice(0, 250) : ''}`);
  }
};

const { runUpload } = await imp('upload.js');
const { createSettings } = await imp('settings.js');
const { randomVersionId } = await imp('util.js');

const MB = 1024 * 1024;

// ── 内存假 adapter：put/list/get/remove 够 upload 用
function createMemoryAdapter(extra = {}) {
  const store = [];
  let seq = 0;
  return {
    id: 'memory',
    displayName: '内存',
    volumeBytes: 64 * 1024, // 小分卷，保证一次上传产出多卷
    maxObjectBytes: null,
    async open() {},
    async close() {},
    async ping() {
      return { ok: true };
    },
    async put({ key, meta, body }) {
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
        ref: e.ref,
        key: e.key,
        meta: e.meta,
        sizeBytes: e.body.length,
        createdAtMs: e.createdAtMs,
      }));
    },
    async remove({ refs }) {
      let removed = 0;
      for (const r of refs) {
        const i = store.findIndex((e) => e.ref === r);
        if (i >= 0) {
          store.splice(i, 1);
          removed += 1;
        }
      }
      return { removed };
    },
    async lockTryCreate() {
      return { acquired: true };
    },
    async lockInspect() {
      return null;
    },
    async lockRenew() {
      return { ok: true };
    },
    async lockRelease() {
      return { released: true };
    },
    async capacity() {
      return { totalBytes: 10 * MB, exact: false, note: '测试' };
    },
    ...extra,
  };
}

// 造一个源目录：内容随机不可压，确保产出多卷。
// ⚠️ 必须用随机数据：重复字节会被 deflate 压成 1 卷，
//    那样「卷间有没有等待」的用例会退化成空断言（实测踩过）。
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-gap-'));
const sourceDir = path.join(root, 'src');
fs.mkdirSync(sourceDir, { recursive: true });
fs.writeFileSync(path.join(sourceDir, 'a.bin'), randomBytes(200 * 1024));
fs.writeFileSync(path.join(sourceDir, 'b.bin'), randomBytes(200 * 1024));

/**
 * 跑一次上传，返回 { 卷数, 耗时 }。
 * 用真实 runUpload，只替换 adapter —— 这样测的是 upload.js 里的取值逻辑本身。
 */
async function uploadOnce(storage, settings, dataDir, options = {}) {
  const started = Date.now();
  const res = await runUpload({
    storage,
    settings,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    project: `P-${randomVersionId()}`,
    localDir: sourceDir,
    options,
    reporter: {},
    dataFolder: 'Testing',
  });
  return { res, elapsedMs: Date.now() - started };
}

// 每个用例独立 dataDir，避免打包目录互相干扰
function makeSettings(tag) {
  const dataDir = path.join(root, `data-${tag}`);
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    settings: createSettings({ dataDir }, { env: { ...process.env, DSH_HOME: dataDir } }),
    dataDir,
  };
}

// ── 用例 1：adapter 未声明 volumeGapMs → 沿用配置项（这就是 qqmail 的路径）
{
  const { settings } = makeSettings('fallback');
  const snap = settings.snapshot();
  check('配置项 volumeGapMs 可被读取（默认 600）', typeof snap.volumeGapMs === 'number',
    String(snap.volumeGapMs));

  const storage = createMemoryAdapter(); // 不声明 volumeGapMs
  check('未声明时 adapter.volumeGapMs 为 undefined', storage.volumeGapMs === undefined);

  const { res } = await uploadOnce(storage, settings, root);
  check('未声明 volumeGapMs 时上传仍成功（多卷）', Boolean(res?.ok) && res.volumeCount > 1,
    JSON.stringify({ ok: res?.ok, n: res?.volumeCount }));
}

// ── 用例 2：adapter 声明 0 → 必须完全跳过等待。
// 判据用「耗时」不靠谱（机器快慢不一），所以直接数 setTimeout 调用：
// 上传 N 卷时，卷间等待最多 N-1 次。
{
  const { settings } = makeSettings('zero');
  const storage = createMemoryAdapter({ volumeGapMs: 0 });

  const origSetTimeout = globalThis.setTimeout;
  const sleepCalls = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    sleepCalls.push(ms);
    return origSetTimeout(fn, ms, ...rest);
  };
  let res;
  try {
    ({ res } = await uploadOnce(storage, settings, root));
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }

  check('声明 volumeGapMs=0 时上传成功', Boolean(res?.ok), JSON.stringify(res?.ok));
  check('声明 volumeGapMs=0 时产出多卷（否则本用例无效）', res?.volumeCount > 1,
    String(res?.volumeCount));
  // 卷间等待的 setTimeout 就是那批 ms === 0 的调用（其余 setTimeout 来自别处）
  const gapSleeps = sleepCalls.filter((ms) => ms === 0).length;
  check('声明 volumeGapMs=0 时没有任何卷间等待', gapSleeps === 0,
    `见到 ${gapSleeps} 次 0ms sleep（共 ${sleepCalls.length} 次 setTimeout）`);
}

// ── 用例 3：adapter 声明非 0 → 以 adapter 为准，而不是配置项
// 配置项若被错误地优先使用，会看到配置值；这里让 adapter 声明一个
// 与配置不同的值，断言实际等待用的是 adapter 的值。
{
  const { settings } = makeSettings('adapter-wins');
  const snap = settings.snapshot();
  const configured = Number(snap.volumeGapMs);
  const adapterGap = configured + 1234; // 与配置明显不同
  const storage = createMemoryAdapter({ volumeGapMs: adapterGap });

  const origSetTimeout = globalThis.setTimeout;
  const sleepCalls = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    sleepCalls.push(ms);
    return origSetTimeout(fn, ms, ...rest);
  };
  let res;
  try {
    ({ res } = await uploadOnce(storage, settings, root));
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }

  check('声明自定义 volumeGapMs 时上传成功', Boolean(res?.ok), JSON.stringify(res?.ok));
  check('卷间等待用的是 adapter 的值而非配置项',
    sleepCalls.filter((ms) => ms === adapterGap).length > 0,
    `adapter=${adapterGap} 配置=${configured} 实见 ${JSON.stringify([...new Set(sleepCalls)].slice(0, 8))}`);
  check('没有一次等待用的是配置项的值',
    sleepCalls.filter((ms) => ms === configured).length === 0,
    `配置值 ${configured} 出现了 ${sleepCalls.filter((ms) => ms === configured).length} 次`);
}

// ── 用例 4：容量看护在 usedBytes 缺失/为 0 时不能静默失效
// 旧实现是 `if (capacityBytes > 0 && used > 0)`——调用方扫不到远端占用
// （扫描失败、首次使用、后端不支持）时 used=0，整个容量保护就被悄悄关掉，
// 而这恰恰是最需要拦住的时候。改成只要配了基线就检查。
{
  const { settings } = makeSettings('capacity');
  const storage = createMemoryAdapter();

  // ① 基线设成比源目录还小，且不传 usedBytes → 必须拒绝
  const tiny = createSettings(
    { dataDir: path.join(root, 'data-capacity'), capacityBytes: 1024 },
    { env: { ...process.env, DSH_HOME: path.join(root, 'data-capacity') } },
  );
  let err1 = null;
  try {
    await uploadOnce(storage, tiny, root, {}); // 不传 usedBytes
  } catch (e) {
    err1 = e;
  }
  check('未传 usedBytes 时容量保护仍然生效（不能静默关闭）',
    err1?.code === 'CAPACITY_EXCEEDED', err1?.code || err1?.message);

  // ② 显式传 usedBytes=0 也一样
  let err2 = null;
  try {
    await uploadOnce(storage, tiny, root, { usedBytes: 0 });
  } catch (e) {
    err2 = e;
  }
  check('usedBytes=0 时容量保护仍然生效', err2?.code === 'CAPACITY_EXCEEDED', err2?.code);

  // ③ 基线足够大时正常放行（别把保护做成一律拒绝）
  const big = createSettings(
    { dataDir: path.join(root, 'data-capacity2'), capacityBytes: 10 * 1024 * 1024 * 1024 },
    { env: { ...process.env, DSH_HOME: path.join(root, 'data-capacity2') } },
  );
  const { res } = await uploadOnce(storage, big, root, { usedBytes: 0 });
  check('基线充足时正常上传（保护不是一律拒绝）', Boolean(res?.ok), JSON.stringify(res?.ok));
  void settings;
}

// ── 清理
try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {
  /* ignore */
}

console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
