// 离线：存储适配器契约 + 通用租约层测试。
//
// 这一步不改动核心流程，所以本套测试只验证「新抽出来的那层自己是对的」：
//   · adapter 接口形状符合契约（缺方法要在启动期就报错，不是运行时）
//   · qqmail 的分卷常量符合实测依据（40 MiB / 51 MiB）
//   · meta 校验能挡住结构错误
//   · 租约状态机：陈锁判定必须用服务器时间、拿不到时间不许判陈、
//     release 不许删别人的锁、空锁要等满心跳周期
//
// 全程不联网：用一个内存假 adapter 驱动租约层。
import { pathToFileURL } from 'node:url';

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

const { assertAdapter, validateMeta, COLLECTIONS } = await imp('storage/adapter.js');
const { createStorageAdapter, STORAGE_KINDS } = await imp('storage/index.js');
const { QQMAIL_VOLUME_BYTES, QQMAIL_MAX_OBJECT_BYTES } = await imp('storage/qqmail.js');
const { LeaseGuard } = await imp('lease.js');

const MB = 1024 * 1024;

// ── 1. 契约校验：缺方法必须在构造期就炸，不能等到运行时
check('assertAdapter 拒绝空值', (() => {
  try {
    assertAdapter(null);
    return false;
  } catch {
    return true;
  }
})());

const missingMethod = {
  id: 'x',
  volumeBytes: 1024,
  maxObjectBytes: null,
  open() {},
  close() {},
  ping() {},
  put() {},
  get() {},
  list() {},
  remove() {},
  lockTryCreate() {},
  lockInspect() {},
  lockRenew() {},
  // 故意漏 lockRelease
  capacity() {},
};
check('assertAdapter 能发现缺失的方法', (() => {
  try {
    assertAdapter(missingMethod);
    return false;
  } catch (err) {
    return /lockRelease/.test(err.message);
  }
})());

check('assertAdapter 拒绝非正数 volumeBytes', (() => {
  try {
    assertAdapter({ ...missingMethod, lockRelease() {}, volumeBytes: 0 });
    return false;
  } catch (err) {
    return /volumeBytes/.test(err.message);
  }
})());

check('assertAdapter 允许 maxObjectBytes 为 null（无上限后端）', (() => {
  try {
    assertAdapter({ ...missingMethod, lockRelease() {}, maxObjectBytes: null });
    return true;
  } catch {
    return false;
  }
})());

// ── 2. 工厂
check('工厂能构造 qqmail', (() => {
  const a = createStorageAdapter('qqmail', { makeSession: async () => null });
  return a.id === 'qqmail' && typeof a.put === 'function';
})());

check('工厂对未知后端明确报错', (() => {
  try {
    createStorageAdapter('smb-not-yet', {});
    return false;
  } catch (err) {
    return /未知的存储后端/.test(err.message);
  }
})());

check('STORAGE_KINDS 里登记了 qqmail', Object.prototype.hasOwnProperty.call(STORAGE_KINDS, 'qqmail'));

// ── 3. qqmail 常量必须符合实测依据
check('分卷大小 = 40 MiB（51 MiB 上限留 11 MiB 余量）', QQMAIL_VOLUME_BYTES === 40 * MB, String(QQMAIL_VOLUME_BYTES / MB));
check('单封上限 = 51 MiB（实测值）', QQMAIL_MAX_OBJECT_BYTES === 51 * MB, String(QQMAIL_MAX_OBJECT_BYTES / MB));
check('分卷大小不超过单封上限', QQMAIL_VOLUME_BYTES <= QQMAIL_MAX_OBJECT_BYTES);

const qa = createStorageAdapter('qqmail', { makeSession: async () => null });
check('adapter 暴露 volumeBytes', qa.volumeBytes === QQMAIL_VOLUME_BYTES);
check('adapter 暴露 maxObjectBytes', qa.maxObjectBytes === QQMAIL_MAX_OBJECT_BYTES);
check('adapter 有 displayName', typeof qa.displayName === 'string' && qa.displayName.length > 0);

// ── 3b. volumeGapMs 是可选属性，缺省语义是「沿用配置」
// 邮件后端需要卷间间隔（连发多封易被判垃圾邮件），所以不声明，走配置的 600 ms。
check('qqmail 不声明 volumeGapMs（沿用配置的卷间间隔）',
  qa.volumeGapMs === undefined, String(qa.volumeGapMs));
check('不声明 volumeGapMs 不影响 assertAdapter 通过', (() => {
  try {
    assertAdapter({ ...missingMethod, lockRelease() {}, volumeBytes: 1024, maxObjectBytes: null });
    return true;
  } catch {
    return false;
  }
})());
// 显式声明时必须是合法数字（0 合法——它表示「完全不空等」，正是百度要的语义）
check('volumeGapMs 允许为 0（不空等）', (() => {
  try {
    assertAdapter({ ...missingMethod, lockRelease() {}, volumeBytes: 1024, maxObjectBytes: null, volumeGapMs: 0 });
    return true;
  } catch {
    return false;
  }
})());

// ── 4. meta 校验
const goodMeta = {
  version: {
    project: '照片归档',
    version: '20261119T152041',
    versionId: 'SS-7K2M9Q',
    total: 2,
    archiveBytes: 1000,
    archiveSha256: 'a'.repeat(64),
    sourceFiles: 10,
    sourceBytes: 2000,
  },
  volume: { index: 1, bytes: 500, sha256: 'b'.repeat(64) },
};
check('合法 meta 通过校验', validateMeta(goodMeta).ok === true, validateMeta(goodMeta).message);
check('缺 version 被拒', validateMeta({ volume: goodMeta.volume }).ok === false);
check('缺 volume 被拒', validateMeta({ version: goodMeta.version }).ok === false);
check('大写哈希被拒（精确比对不允许大小写混用）', (() => {
  const bad = { ...goodMeta, volume: { ...goodMeta.volume, sha256: 'B'.repeat(64) } };
  return validateMeta(bad).ok === false;
})());
check('63 位哈希被拒（少一位必须报错）', (() => {
  const bad = { ...goodMeta, volume: { ...goodMeta.volume, sha256: 'b'.repeat(63) } };
  return validateMeta(bad).ok === false;
})());
check('卷号从 1 开始', (() => {
  const bad = { ...goodMeta, volume: { ...goodMeta.volume, index: 0 } };
  return validateMeta(bad).ok === false;
})());
check('COLLECTIONS 只有 data / config', COLLECTIONS.length === 2 && COLLECTIONS.includes('data') && COLLECTIONS.includes('config'));

// ── 5. 租约状态机（内存假 adapter）
const NOW = Date.now();

function makeFakeAdapter(overrides = {}) {
  const state = {
    tried: [],
    released: [],
    renewed: [],
    tryCreateResult: { acquired: false },
    inspectResult: null,
  };
  const fake = {
    id: 'fake',
    volumeBytes: MB,
    maxObjectBytes: null,
    async open() {},
    async close() {},
    async ping() {
      return { ok: true };
    },
    async put() {
      return { accepted: true };
    },
    async get() {
      return { key: null, meta: null, body: Buffer.alloc(0) };
    },
    async list() {
      return [];
    },
    async remove() {
      return { removed: 0 };
    },
    async lockTryCreate(opts) {
      state.tried.push(opts);
      return state.tryCreateResult;
    },
    async lockInspect() {
      return state.inspectResult;
    },
    async lockRenew(opts) {
      state.renewed.push(opts);
      return { ok: true };
    },
    async lockRelease(opts) {
      state.released.push(opts);
      return { released: true, reason: 'OK' };
    },
    async capacity() {
      return { totalBytes: 0, exact: false, note: '' };
    },
    ...overrides,
  };
  return { fake, state };
}

// 5.1 抢锁成功
{
  const { fake, state } = makeFakeAdapter({});
  state.tryCreateResult = { acquired: true };
  const lease = new LeaseGuard(fake, { machineId: 'MC-ME', heartbeatMs: 60_000, ttlMs: 300_000 });
  const got = await lease.acquire('upload test');
  check('抢锁成功返回 lease', Boolean(got && got.nonce), JSON.stringify(got));
  check('抢锁把 owner/nonce/op 传给 adapter', state.tried.length === 1 && state.tried[0].owner === 'MC-ME');
  await lease.release();
}

// 5.2 别人占着 → LOCK_BUSY，且不删别人的锁
{
  const { fake, state } = makeFakeAdapter({});
  state.tryCreateResult = { acquired: false };
  state.inspectResult = {
    holder: { owner: 'MC-OTHER', nonce: 'n-other', op: 'upload x', ttlMs: 300_000 },
    // 服务器时间 = 刚刚 → 远未超期
    serverTimeMs: NOW - 1000,
  };
  const lease = new LeaseGuard(fake, { machineId: 'MC-ME', heartbeatMs: 60_000, ttlMs: 300_000 });
  let err = null;
  try {
    await lease.acquire('upload mine');
  } catch (e) {
    err = e;
  }
  check('被别人占着报 LOCK_BUSY', err?.code === 'LOCK_BUSY', err?.code);
  check('LOCK_BUSY 带持有者信息', err?.detail?.owner === 'MC-OTHER', JSON.stringify(err?.detail));
  check('绝不删别人的活锁', state.released.length === 0, JSON.stringify(state.released));
}

// 5.3 陈锁 → 清理后重试（关键：判定用服务器时间）
{
  const { fake, state } = makeFakeAdapter({});
  state.tryCreateResult = { acquired: false };
  state.inspectResult = {
    holder: { owner: 'MC-OTHER', nonce: 'n-old', op: 'upload', ttlMs: 300_000 },
    // 服务器时间 = 10 分钟前，ttl 5 分钟 + 宽限 1 分钟 → 已超期
    serverTimeMs: NOW - 10 * 60_000,
  };
  const lease = new LeaseGuard(fake, {
    machineId: 'MC-ME',
    heartbeatMs: 60_000,
    ttlMs: 300_000,
    graceMs: 60_000,
  });
  let err = null;
  try {
    await lease.acquire('upload mine');
  } catch (e) {
    err = e;
  }
  check('超期锁判为陈锁并清理', err?.code === 'LOCK_STALE_CLEARED', err?.code);
  check('清理陈锁带 force', state.released.length === 1 && state.released[0].force === true);
}

// 5.4 拿不到服务器时间 → 不许判陈（这一条防的是误抢活锁）
{
  const { fake, state } = makeFakeAdapter({});
  state.tryCreateResult = { acquired: false };
  state.inspectResult = {
    holder: { owner: 'MC-OTHER', nonce: 'n-x', op: 'upload', ttlMs: 300_000 },
    serverTimeMs: null, // 服务器时间拿不到
  };
  const lease = new LeaseGuard(fake, {
    machineId: 'MC-ME',
    heartbeatMs: 60_000,
    ttlMs: 300_000,
    graceMs: 60_000,
  });
  let err = null;
  try {
    await lease.acquire('upload mine');
  } catch (e) {
    err = e;
  }
  check('拿不到服务器时间时按活跃处理（报 LOCK_BUSY 而非清锁）', err?.code === 'LOCK_BUSY', err?.code);
  check('拿不到时间绝不清理别人的锁', state.released.length === 0, JSON.stringify(state.released));
}

// 5.4b 本机时钟比服务器快 → 绝不能因此把活锁误判成陈锁
// 这是「时钟混用」的经典事故：旧实现拿服务器记录的持锁时刻去减本地 Date.now()，
// 本机快 6 分钟就等把别人刚拿到、还在正常续期的锁判成超期并强删（= 抢锁）。
// 修法：同一次 inspect 里同时拿 serverTimeMs 与 serverNowMs，两端同源相减。
{
  const { fake, state } = makeFakeAdapter({});
  state.tryCreateResult = { acquired: false };
  // 服务器视角：持锁时刻比「服务器现在」只早 60 秒 → 远未超期（ttl 300s）
  const srvNow = NOW;
  state.inspectResult = {
    holder: { owner: 'MC-OTHER', nonce: 'n-live', op: 'upload', ttlMs: 300_000 },
    serverTimeMs: srvNow - 60_000,
    serverNowMs: srvNow,
  };
  // 但本机时钟快了 10 分钟
  const realNow = Date.now;
  Date.now = () => realNow() + 10 * 60_000;
  const lease = new LeaseGuard(fake, {
    machineId: 'MC-ME',
    heartbeatMs: 60_000,
    ttlMs: 300_000,
    graceMs: 60_000,
  });
  let err = null;
  try {
    await lease.acquire('upload mine');
  } catch (e) {
    err = e;
  } finally {
    Date.now = realNow;
  }
  check('本机时钟快 10 分钟也不会把活锁误判成陈锁', err?.code === 'LOCK_BUSY', err?.code);
  check('本机时钟快时绝不删别人的活锁', state.released.length === 0, JSON.stringify(state.released));
}

// 5.4c 有 serverNowMs 时，真超期必须判得出来（同源比较的正向用例）
{
  const { fake, state } = makeFakeAdapter({});
  state.tryCreateResult = { acquired: false };
  const srvNow = NOW;
  state.inspectResult = {
    holder: { owner: 'MC-OTHER', nonce: 'n-dead', op: 'upload', ttlMs: 300_000 },
    // 服务器视角已持锁 10 分钟 > ttl 5 分钟 + 宽限 1 分钟
    serverTimeMs: srvNow - 10 * 60_000,
    serverNowMs: srvNow,
  };
  const lease = new LeaseGuard(fake, {
    machineId: 'MC-ME',
    heartbeatMs: 60_000,
    ttlMs: 300_000,
    graceMs: 60_000,
  });
  let err = null;
  try {
    await lease.acquire('upload mine');
  } catch (e) {
    err = e;
  }
  check('服务器同源判定为超期时正常清陈锁', err?.code === 'LOCK_STALE_CLEARED', err?.code);
}

// 5.5 自己的残留锁 → 直接清
{
  const { fake, state } = makeFakeAdapter({});
  state.tryCreateResult = { acquired: false };
  state.inspectResult = {
    holder: { owner: 'MC-ME', nonce: 'n-mine-old', op: 'upload', ttlMs: 300_000 },
    serverTimeMs: NOW - 1000,
  };
  const lease = new LeaseGuard(fake, { machineId: 'MC-ME', heartbeatMs: 60_000, ttlMs: 300_000 });
  let err = null;
  try {
    await lease.acquire('upload mine');
  } catch (e) {
    err = e;
  }
  check('自己的残留锁被清理', err?.code === 'LOCK_OWN_RESIDUE', err?.code);
  check('清理自己的残留带 force', state.released.length === 1 && state.released[0].force === true);
}

// 5.6 空锁必须等满一个心跳周期才清（防止误抢「刚建好还没写锁信」的活锁）
{
  const { fake, state } = makeFakeAdapter({});
  state.tryCreateResult = { acquired: false };
  state.inspectResult = { holder: null, serverTimeMs: null };
  const lease = new LeaseGuard(fake, { machineId: 'MC-ME', heartbeatMs: 60_000, ttlMs: 300_000 });
  let first = null;
  try {
    await lease.acquire('upload mine');
  } catch (e) {
    first = e;
  }
  check('第一次遇到空锁只等待、不清理', first?.code === 'LOCK_EMPTY_WAIT', first?.code);
  check('第一次遇到空锁时没删任何东西', state.released.length === 0);

  // 再试一次，仍未到心跳周期 → 继续等
  let second = null;
  try {
    await lease.acquire('upload mine');
  } catch (e) {
    second = e;
  }
  check('未满心跳周期仍只等待', second?.code === 'LOCK_EMPTY_WAIT', second?.code);
  check('未满周期仍未清锁', state.released.length === 0);
}

// 5.7 release 遇到锁已易主 → 什么都不删
{
  const { fake, state } = makeFakeAdapter({
    async lockRelease() {
      return { released: false, reason: 'LOCK_TAKEN_OVER', owner: 'MC-OTHER' };
    },
  });
  state.tryCreateResult = { acquired: true };
  const lease = new LeaseGuard(fake, { machineId: 'MC-ME', heartbeatMs: 60_000, ttlMs: 300_000 });
  await lease.acquire('upload');
  const res = await lease.release();
  check('锁易主时 release 报 LOCK_TAKEN_OVER', res.reason === 'LOCK_TAKEN_OVER', JSON.stringify(res));
  check('锁易主时 released=false', res.released === false);
}

// 5.8 status 只读且不清理
{
  const { fake, state } = makeFakeAdapter({});
  state.inspectResult = {
    holder: { owner: 'MC-OTHER', nonce: 'n', op: 'download', ttlMs: 300_000 },
    serverTimeMs: NOW - 5000,
  };
  const lease = new LeaseGuard(fake, { machineId: 'MC-ME', heartbeatMs: 60_000, ttlMs: 300_000 });
  const st = await lease.status();
  check('status 报出持有者', st.holder?.owner === 'MC-OTHER');
  check('status 判定非空闲', st.free === false);
  check('status 不删任何东西', state.released.length === 0);
  check('status 标出不是我的锁', st.isMine === false);
}

// 5.9 空闲状态
{
  const { fake, state } = makeFakeAdapter({});
  state.inspectResult = null;
  const lease = new LeaseGuard(fake, { machineId: 'MC-ME' });
  const st = await lease.status();
  check('没锁时 status 报空闲', st.free === true && st.holder === null);
}

// ── 6. 清单聚合：同一秒两次上传不得被合并成一个版本
//
// 背景：Version 是**秒级** UTC 时间戳（util.versionStamp）。
// 同一秒内跑两次上传（重试、连续点击、两台机器同时收尾）会产生相同的
// Version 但不同的 Version-Id。若聚合键只取 project+version，
// 两次上传的分卷会被并进同一个版本：卷号重复、sumBytes 与 archiveBytes
// 对不上，界面上看到「字节数不符」，而 queue 里其实有两份完好的数据。
console.log('\n=== 6. 清单聚合：同秒两版必须分开 ===');
{
  const { aggregateVersions, groupByProject } = await imp('manifest.js');

  const mkEntry = (versionId, index, total, archiveBytes, sha) => ({
    ref: `${versionId}#${index}`,
    key: `P\u0000V`,
    meta: {
      version: {
        project: 'P',
        version: '20261201T101010',
        versionId,
        total,
        archiveBytes,
        archiveSha256: sha,
        sourceFiles: 1,
        sourceBytes: 10,
      },
      volume: { index, bytes: 10, sha256: 'a'.repeat(64) },
    },
    sizeBytes: 10,
    createdAtMs: 1_800_000_000_000,
  });

  // 两个 versionId、同一个 Version 时间戳，各 1 卷
  const entries = [
    mkEntry('SS-AAAAAA', 1, 1, 10, 'b'.repeat(64)),
    mkEntry('SS-BBBBBB', 1, 1, 10, 'c'.repeat(64)),
  ];

  const versions = aggregateVersions(entries);
  check('同秒两版聚合成 2 个版本（不是 1 个）', versions.length === 2, `实际 ${versions.length}`);
  check(
    '两版各自 status=complete（没有被判成字节数不符）',
    versions.every((v) => v.status === 'complete'),
    versions.map((v) => `${v.versionId}:${v.status}`).join(','),
  );
  check(
    '两版的 versionId 都保留下来',
    versions.map((v) => v.versionId).sort().join(',') === 'SS-AAAAAA,SS-BBBBBB',
    versions.map((v) => v.versionId).join(','),
  );

  const groups = groupByProject(versions);
  check('同秒两版在同一项目下', groups.length === 1, String(groups.length));
  check('该项目 versionCount = 2', groups[0]?.versionCount === 2, String(groups[0]?.versionCount));
  check(
    'latest + history 覆盖两版，没有丢版本',
    Boolean(groups[0]?.latest) && (groups[0]?.history?.length || 0) === 1,
    JSON.stringify({ latest: groups[0]?.latest?.versionId, hist: groups[0]?.history?.length }),
  );
}

// ── 7. 分卷排序：≥1000 卷时不能按字典序（.1000 会排到 .999 前面）
//
// 分卷的顺序**就是**字节顺序，排错一位整包就坏。零填充只在 1000 以内
// 宽度恒定，所以必须按数值比，不能直接 .sort()。
console.log('\n=== 7. findVolumes 按卷号数值排序 ===');
{
  const { findVolumes } = await imp('archive.js');
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');

  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'ss-fv-'));
  try {
    // 造出跨越 3 位/4 位边界的分卷名
    for (const n of ['999', '1000', '1001', '998']) {
      fsMod.writeFileSync(pathMod.join(dir, `SS-ABC.${n}`), '');
    }
    // 无关文件不应被收进来
    fsMod.writeFileSync(pathMod.join(dir, 'SS-ABC.zip'), '');
    fsMod.writeFileSync(pathMod.join(dir, 'OTHER.001'), '');

    const got = findVolumes(dir, 'SS-ABC').map((p) => pathMod.basename(p));
    check(
      '卷号按数值升序：998,999,1000,1001',
      got.join(',') === 'SS-ABC.998,SS-ABC.999,SS-ABC.1000,SS-ABC.1001',
      got.join(','),
    );
  } finally {
    try {
      fsMod.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
