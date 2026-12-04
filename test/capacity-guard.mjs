// 离线：容量校验口径必须**按后端**取。
//
// 背景（真实缺陷）：
//   lib/upload.js 原来一律用 snap.capacityBytes（给 QQ 邮箱手填的 12 GiB 基线）
//   当上传上限。切到百度网盘后：
//     · 用一个跟网盘毫无关系的手填值当上限 → 5 TB 的账号被 12 GiB 拦住；
//     · 百度明明能给出真实 quota（used / total），却完全没用上。
//
// 修复后的规则（谁有真实数据谁说了算）：
//   ① adapter 声明了 capacityGuard() → 用它
//   ② 没声明 → 回落 snap.capacityBytes（qqmail 路径，行为不变）
//   ③ 都没有 → 不校验
//
// 本套验证的重点是**口径**，不是数字：
//   · 网盘里存满了与本插件无关的文件，不该导致本插件传不上去
//   · 手填基线不该跨后端生效
//   · 保护不能退化成「一律放行」（那等于没有保护）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const { imp } = await import('./cred.mjs');
const { createSettings } = await imp('settings.js');
const { runUpload } = await imp('upload.js');
const { randomVersionId } = await imp('util.js');
const { createBaidupanAdapter } = await imp('storage/baidupan.js');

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

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-capguard-'));
const sourceDir = path.join(root, 'src');
fs.mkdirSync(sourceDir, { recursive: true });
// 随机数据：确保体积可预期（不被压缩）
fs.writeFileSync(path.join(sourceDir, 'a.bin'), randomBytes(300 * 1024));
const SOURCE_BYTES = fs.statSync(path.join(sourceDir, 'a.bin')).size;

const logger = { info() {}, warn() {}, error() {}, debug() {} };

/** 造一个最小 adapter，只关心容量相关能力。 */
function makeAdapter({ capacityGuard, capacity } = {}) {
  const store = [];
  let seq = 0;
  const a = {
    id: 'fake',
    displayName: '假后端',
    volumeBytes: 64 * 1024,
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
      if (!hit) throw new Error('not found');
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
    async lockInspect() { return { holder: null, serverTimeMs: null }; },
    async lockRenew() { return { ok: true }; },
    async lockRelease() { return { released: true }; },
    async capacity() { return capacity || { totalBytes: 0, exact: false, note: '' }; },
  };
  if (capacityGuard) a.capacityGuard = capacityGuard;
  return a;
}

async function tryUpload(storage, settings, options = {}) {
  try {
    const res = await runUpload({
      storage, settings, logger,
      project: `P-${randomVersionId()}`,
      localDir: sourceDir,
      options,
      reporter: {},
      dataFolder: 'Testing',
    });
    return { ok: true, res };
  } catch (err) {
    return { ok: false, err };
  }
}

function mkSettings(tag, cfg = {}) {
  const dataDir = path.join(root, `data-${tag}`);
  fs.mkdirSync(dataDir, { recursive: true });
  return createSettings({ dataDir, ...cfg }, { env: { ...process.env, DSH_HOME: dataDir } });
}

// ── 用例 1：后端声明了 capacityGuard → 以它为准，手填基线不参与
{
  const settings = mkSettings('declared', { capacityBytes: 1024 }); // 基线故意极小
  const storage = makeAdapter({
    capacityGuard: async () => ({ totalBytes: 100 * 1024 ** 3, usedBytes: 0, label: '网盘' }),
  });
  const { ok, res, err } = await tryUpload(storage, settings);
  check('有 capacityGuard 时用手填基线会被忽略（1024 字节不再拦住上传）',
    ok === true, err?.code || err?.message);
  check('上传确实产出了分卷', (res?.volumeCount || 0) > 0, String(res?.volumeCount));
}

// ── 用例 2：没有 capacityGuard → 回落手填基线（qqmail 行为不变）
{
  const settings = mkSettings('fallback', { capacityBytes: 1024 });
  const storage = makeAdapter();
  const { ok, err } = await tryUpload(storage, settings);
  check('无 capacityGuard 时仍按手填基线拦（qqmail 路径不变）',
    ok === false && err?.code === 'CAPACITY_EXCEEDED', err?.code || 'uploaded');
}

// ── 用例 3：**核心场景** —— 网盘整账号快满了，但占用的都是别人的文件
//           本插件只占很少，应该放行（否则用户永远传不上去）
{
  const settings = mkSettings('accountfull', { capacityBytes: 1024 });
  const storage = makeAdapter({
    capacityGuard: async ({ usedOwnBytes }) => ({
      // 总量 100 GiB，整账号已用 99 GiB（都是无关文件），本插件只占 1 MiB
      totalBytes: 100 * 1024 ** 3,
      usedBytes: Number(usedOwnBytes) || 0,
      label: '百度网盘',
    }),
  });
  const { ok, err } = await tryUpload(storage, settings, { usedBytes: 1024 * 1024 });
  check('整账号被无关文件占满、本插件只占少量 → 放行（关键：别人的文件不该拦我们）',
    ok === true, err?.code || err?.message);
}

// ── 用例 4：本插件自己真的占满了 → 必须拦住
{
  const settings = mkSettings('ownfull', { capacityBytes: 1024 });
  const storage = makeAdapter({
    capacityGuard: async ({ usedOwnBytes }) => ({
      totalBytes: 10 * 1024, // 总量 10 KiB，本插件已占 9.9 KiB
      usedBytes: Number(usedOwnBytes) || 0,
      label: '百度网盘',
      hint: '请先删除旧项目。',
    }),
  });
  const { ok, err } = await tryUpload(storage, settings, { usedBytes: 10 * 1024 - 100 });
  check('本插件自身占用接近上限 → 拒绝',
    ok === false && err?.code === 'CAPACITY_EXCEEDED', err?.code || 'uploaded');
  check('错误信息带后端标签（不是「邮箱容量不足」）',
    /百度网盘/.test(err?.message || ''), err?.message);
  check('错误对象带容量明细', Boolean(err?.capacity), JSON.stringify(err?.capacity));
}

// ── 用例 5：capacityGuard 抛错 → 回落手填基线，不阻断上传
{
  const settings = mkSettings('guardthrows', { capacityBytes: 10 * 1024 ** 3 });
  const storage = makeAdapter({
    capacityGuard: async () => { throw new Error('quota 接口挂了'); },
  });
  const { ok, err } = await tryUpload(storage, settings);
  check('capacityGuard 抛错时不阻断上传（回落到足够大的手填基线）', ok === true,
    err?.code || err?.message);
}

// ── 用例 6：capacityGuard 返回无效总量（0/NaN）→ 同样回落，不误拦
{
  const settings = mkSettings('guardinvalid', { capacityBytes: 10 * 1024 ** 3 });
  const storage = makeAdapter({
    capacityGuard: async () => ({ totalBytes: 0, usedBytes: 0 }),
  });
  const { ok, err } = await tryUpload(storage, settings);
  check('capacityGuard 给出 total=0 时回落基线，不误判为已满', ok === true,
    err?.code || err?.message);
}

// ── 用例 7：既无 capacityGuard 也没配基线 → 不校验
{
  const settings = mkSettings('nobase', { capacityBytes: 0 });
  const storage = makeAdapter();
  const { ok, err } = await tryUpload(storage, settings);
  check('基线与 capacityGuard 都没有 → 不校验（放行）', ok === true, err?.code || err?.message);
}

// ── 用例 8：真实的百度 adapter 必须声明 capacityGuard，且口径正确
{
  const settings = mkSettings('realbaidu', { capacityBytes: 12 * 1024 ** 3 });
  // 用假 fetch 模拟 /api/quota：总量 5 TB、整账号已用 4.99 TB（几乎满）
  const TOTAL = 5 * 1024 ** 4;
  const USED_ACCOUNT = Math.floor(TOTAL * 0.998);
  const quotaJson = JSON.stringify({
    errno: 0, total: TOTAL, used: USED_ACCOUNT, free: TOTAL - USED_ACCOUNT,
  });
  const adapter = createBaidupanAdapter({
    appName: 'SyncShuttle',
    logger,
    capacityBytes: settings.snapshot().capacityBytes,
    credentials: { appKey: 'k', appSecret: 's', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 25 * 86400_000, lastRefreshAt: Date.now() },
    fetchImpl: async (url) => {
      if (String(url).includes('/api/quota')) {
        return {
          ok: true, status: 200,
          headers: { get: (n) => (String(n).toLowerCase() === 'date' ? new Date().toUTCString() : null) },
          text: async () => quotaJson,
          json: async () => JSON.parse(quotaJson),
        };
      }
      // 其它请求（uinfo 等）给个能用的空壳
      const j = JSON.stringify({ errno: 0, vip_type: 0, request_id: 1 });
      return {
        ok: true, status: 200,
        headers: { get: () => new Date().toUTCString() },
        text: async () => j,
        json: async () => JSON.parse(j),
      };
    },
  });

  check('百度 adapter 声明了 capacityGuard', typeof adapter.capacityGuard === 'function');
  check('百度 adapter 仍保留展示用 capacity()', typeof adapter.capacity === 'function');

  const g = await adapter.capacityGuard({ usedOwnBytes: 1024 * 1024 });
  check('capacityGuard 用真实总量（不是手填的 12 GiB）', g.totalBytes === TOTAL,
    String(g.totalBytes));
  check('capacityGuard 的 used 用本插件占用，不用整账号已用',
    g.usedBytes === 1024 * 1024, `used=${g.usedBytes} 整账号=${USED_ACCOUNT}`);
  check('提示语带「百度网盘」标签', /百度网盘/.test(g.label || ''), g.label);

  // 展示口径不受影响
  const c = await adapter.capacity();
  check('capacity() 仍返回整账号口径（展示用）', c.usedBytes === USED_ACCOUNT, String(c.usedBytes));
  check('capacity() 仍标 exact:true', c.exact === true);
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
