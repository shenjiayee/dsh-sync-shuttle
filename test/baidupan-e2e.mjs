// 真实环境端到端验证：用真 token 跑完整 adapter 链路。
//
// 只写 /apps/SyncShuttle/Testing-data|config|lock（带 Testing- 前缀），
// 与生产目录物理隔离；做完自动清理。
//
// 验证链路：
//   1. open/ping/capacity
//   2. 锁：抢 → 别人抢不到 → 释放 → 再抢
//   3. put 分卷 + sidecar → list 回读 → get 校验
//   4. config collection 独立
//   5. remove 删除
//   6. 清理后 list 为空
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { createStorageAdapter } from '../lib/storage/index.js';
import { validateMeta } from '../lib/storage/adapter.js';

const APP = 'SyncShuttle';
const PREFIX = 'Testing-';

// 从测试 token 文件读凭据
const tokFile = 'tmp-baidu-gate/token.json';
if (!fs.existsSync(tokFile)) {
  console.error('缺少 token，先跑 test/_baidu-gate.mjs auth');
  process.exit(2);
}
const tok = JSON.parse(fs.readFileSync(tokFile, 'utf8'));
const creds = {
  appKey: process.env.BAIDU_APP_KEY || '',
  appSecret: process.env.BAIDU_APP_SECRET || '',
  accessToken: tok.at,
  refreshToken: tok.rt,
  expiresAt: Date.now() + 20 * 24 * 3600 * 1000,
  lastRefreshAt: Date.now(),
};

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

const storage = createStorageAdapter('baidupan', {
  appName: APP,
  folderPrefix: PREFIX,
  credentials: creds,
  logger: {
    info() {},
    warn: (m, d) => console.log(`  [warn] ${m} ${d ? JSON.stringify(d).slice(0, 120) : ''}`),
    error: (m, d) => console.log(`  [err] ${m} ${d ? JSON.stringify(d).slice(0, 120) : ''}`),
    debug() {},
  },
});

const MB = 1024 * 1024;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

console.log('=== 真实环境端到端：baidupan adapter ===');
console.log(`应用 ${APP}，前缀 "${PREFIX}"（与生产隔离）\n`);

// ── 0. 前置清理：清掉上一轮可能的残留（尤其锁文件，否则抢锁必失败）
console.log('--- 0. 前置清理 ---');
for (const coll of ['data', 'config']) {
  try {
    const leftovers = await storage.list({ collection: coll });
    if (leftovers.length) {
      console.log(`  ${coll} 有 ${leftovers.length} 项残留，清理中...`);
      await storage.remove({ collection: coll, refs: leftovers.map((e) => e.ref) });
    }
  } catch (err) {
    console.log(`  清理 ${coll} 失败（可能目录不存在）：${err?.code || err?.message}`);
  }
}
// 锁：强制清理（force=true 且 nonce 为空 → 清目录下所有锁类文件）
try {
  const relRes = await storage.lockRelease({ nonce: null, force: true });
  console.log(`  锁清理：${JSON.stringify(relRes)}`);
} catch (err) {
  console.log(`  锁清理失败（可能本就没有）：${err?.code || err?.message}`);
}
const leftoverLock = await storage.lockInspect().catch(() => null);
check('前置清理后无残留锁', !leftoverLock?.holder, JSON.stringify(leftoverLock?.holder));
console.log('');

// ── 1. open / ping / capacity
console.log('--- 1. 连接与身份 ---');
await storage.open();
check('volumeBytes = 1 GiB', storage.volumeBytes === 1024 * MB, String(storage.volumeBytes));

const ping = await storage.ping();
check('ping ok', ping.ok === true, JSON.stringify(ping.detail).slice(0, 200));
check('ping 报 vipType=2', ping.detail?.vipType === 2, String(ping.detail?.vipType));
check('ping 报 blockBytes=32MiB', ping.detail?.blockBytes === 32 * MB, String(ping.detail?.blockBytes));

const cap = await storage.capacity();
check('capacity exact=true', cap.exact === true);
check('capacity totalBytes > 0', cap.totalBytes > 0, String(cap.totalBytes));
console.log(`     总容量 ${(cap.totalBytes / 1024 ** 3).toFixed(2)} GiB，已用 ${(cap.usedBytes / 1024 ** 3).toFixed(2)} GiB`);

// ── 2. 锁
console.log('\n--- 2. 锁原语 ---');
const me = { owner: 'MC-E2E', nonce: crypto.randomBytes(6).toString('hex'), ttlMs: 300000, op: 'e2e-test' };
const acq = await storage.lockTryCreate(me);
check('抢锁成功', acq.acquired === true, JSON.stringify(acq));

const st = await storage.lockInspect();
check('lockInspect 有 holder', Boolean(st?.holder), JSON.stringify(st?.holder));
check('serverTimeMs 是服务器钟（合理量级）',
  Number.isFinite(st?.serverTimeMs) && st.serverTimeMs > 1.7e12 && st.serverTimeMs < 2.0e12,
  String(st?.serverTimeMs));

// 别人抢不到
const other = { owner: 'MC-OTHER', nonce: crypto.randomBytes(6).toString('hex'), ttlMs: 300000, op: 'x' };
const acq2 = await storage.lockTryCreate(other);
check('已有锁时别人抢不到', acq2.acquired === false, JSON.stringify(acq2));
check('抢失败回传 holder', Boolean(acq2.holder), JSON.stringify(acq2.holder));

// 别人释放不成功（nonce 不符）
const relWrong = await storage.lockRelease({ nonce: other.nonce });
check('nonce 不符时 release 拒绝', relWrong.released === false && relWrong.reason === 'LOCK_TAKEN_OVER',
  JSON.stringify(relWrong));

// 自己续期
const ren = await storage.lockRenew({ nonce: me.nonce });
check('续期成功', ren.ok === true, JSON.stringify(ren));

// 自己释放
const rel = await storage.lockRelease({ nonce: me.nonce });
check('自己释放成功', rel.released === true, JSON.stringify(rel));

const after = await storage.lockInspect();
check('释放后无 holder', !after?.holder, JSON.stringify(after?.holder));

// ── 3. data collection 完整链路
console.log('\n--- 3. put / list / get ---');
const testData = crypto.randomBytes(3 * MB); // 3 MiB，小文件走单步
const versionId = `SS-E2E${Date.now().toString(36).toUpperCase()}`;
const volSha = sha(testData);
const versionMeta = {
  project: 'E2E测试',
  version: '20261130T130000',
  versionId,
  total: 1,
  compression: 'zip deflate',
  encrypted: false,
  topDir: 'e2e',
  sourceFiles: 3,
  sourceBytes: 3 * MB,
  archiveBytes: testData.length,
  archiveSha256: volSha,
  created: new Date().toISOString(),
  keepPrev: false,
  volumes: [{ index: 1, bytes: testData.length, sha256: volSha }],
};

const putRes = await storage.put({
  collection: 'data',
  key: `${versionMeta.project}\u0000${versionMeta.version}`,
  meta: { version: versionMeta, volume: { index: 1, bytes: testData.length, sha256: volSha } },
  body: testData,
});
check('put 返回 accepted', putRes.accepted === true);

// list 回读
const entries = await storage.list({ collection: 'data' });
const mine = entries.filter((e) => e.meta.version.versionId === versionId);
check('list 找到刚写入的 1 卷', mine.length === 1, `共 ${entries.length} 项，匹配 ${mine.length}`);
if (mine.length) {
  const e = mine[0];
  check('list 的 volume.index = 1', e.meta.volume.index === 1, String(e.meta.volume.index));
  check('list 的 volume.bytes 正确', e.meta.volume.bytes === testData.length, String(e.meta.volume.bytes));
  check('list 的 sha256 正确', e.meta.volume.sha256 === volSha);
  check('list 的 createdAtMs > 0（服务器钟）', e.createdAtMs > 0, String(e.createdAtMs));
  check('list 的 project 从 sidecar 还原', e.meta.version.project === 'E2E测试', e.meta.version.project);
  check('list 的 total 从 sidecar 还原', e.meta.version.total === 1);

  // get 校验
  const got = await storage.get({ collection: 'data', ref: e.ref });
  check('get 返回 body 长度正确', got.body.length === testData.length, String(got.body.length));
  check('get 的 body SHA-256 一致', sha(got.body) === volSha);
  check('get 的 meta 含 archiveSha256', got.meta.version.archiveSha256 === volSha);
} else {
  check('get 校验（跳过：没找到 entry）', false);
}

// ── 4. config collection
console.log('\n--- 4. config collection ---');
const cfgBody = Buffer.from(JSON.stringify({ version: 1, projects: [{ name: 'p1', localDir: 'D:/x' }] }, null, 2));
const cfgSha = sha(cfgBody);
await storage.put({
  collection: 'config',
  key: 'MC-E2E',
  meta: {
    version: {
      project: null, version: new Date().toISOString(), versionId: 'MC-E2E', total: 1,
      archiveBytes: cfgBody.length, archiveSha256: cfgSha, sourceFiles: 0, sourceBytes: cfgBody.length,
      kind: 'config', machineId: 'MC-E2E', hostname: 'test',
    },
    volume: { index: 1, bytes: cfgBody.length, sha256: cfgSha },
  },
  body: cfgBody,
});
const cfgEntries = await storage.list({ collection: 'config' });
check('config list 有 1 项', cfgEntries.length === 1, String(cfgEntries.length));
if (cfgEntries.length) {
  const got = await storage.get({ collection: 'config', ref: cfgEntries[0].ref });
  check('config get 内容一致', got.body.equals(cfgBody));
}
// data 与 config 互不干扰
const dataAgain = await storage.list({ collection: 'data' });
check('data 目录不受 config 影响', dataAgain.filter((e) => e.meta.version.versionId === versionId).length === 1);

// ── 5. remove
console.log('\n--- 5. remove ---');
const toDelete = dataAgain.filter((e) => e.meta.version.versionId === versionId).map((e) => e.ref);
const rmRes = await storage.remove({ collection: 'data', refs: toDelete });
check('remove 返回 removed=1', rmRes.removed === 1, JSON.stringify(rmRes));

const afterRm = await storage.list({ collection: 'data' });
check('删除后 data list 为空', afterRm.filter((e) => e.meta.version.versionId === versionId).length === 0,
  String(afterRm.length));

// ── 5b. 多卷版本（验证「每版本只读一份 sidecar」的真实成立性）
//
// 这条是本次优化的核心假设：同版本各卷的 sidecar 里 `version.volumes` 是完整清单，
// 所以只读最低 index 那卷的 sidecar 就能还原全部卷的 bytes/sha256。
// 单元测试用的是造的假数据，只有真跑一遍才能确认百度确实原样存回。
console.log('\n--- 5b. 多卷版本（sidecar 优化）---');
const N_VOLS = 3;
const multiId = `SS-MULTI${Date.now().toString(36).toUpperCase()}`;
const volBodies = [];
const volDescs = [];
for (let i = 1; i <= N_VOLS; i += 1) {
  // 每卷内容不同且不可压缩，确保 sha256 各不相同
  const b = crypto.randomBytes(200 * 1024 + i);
  volBodies.push(b);
  volDescs.push({ index: i, bytes: b.length, sha256: sha(b) });
}
const multiMeta = {
  project: 'E2E多卷',
  version: '20261130T140000',
  versionId: multiId,
  total: N_VOLS,
  compression: 'zip deflate',
  encrypted: false,
  topDir: 'multi',
  sourceFiles: N_VOLS,
  sourceBytes: volDescs.reduce((s, v) => s + v.bytes, 0),
  archiveBytes: volDescs.reduce((s, v) => s + v.bytes, 0),
  archiveSha256: sha(Buffer.concat(volBodies)),
  created: new Date().toISOString(),
  keepPrev: false,
  volumes: volDescs,
};

for (let i = 0; i < N_VOLS; i += 1) {
  await storage.put({
    collection: 'data',
    key: `${multiMeta.project}\u0000${multiMeta.version}`,
    meta: { version: multiMeta, volume: volDescs[i] },
    body: volBodies[i],
  });
}

const multiEntries = (await storage.list({ collection: 'data' }))
  .filter((e) => e.meta.version.versionId === multiId);
check(`多卷 list 返回 ${N_VOLS} 卷`, multiEntries.length === N_VOLS, String(multiEntries.length));

const byIdx = new Map(multiEntries.map((e) => [e.meta.volume.index, e]));
for (const d of volDescs) {
  const e = byIdx.get(d.index);
  check(`第 ${d.index} 卷 bytes 从 sidecar 完整清单还原`, e?.meta.volume.bytes === d.bytes,
    `${e?.meta.volume.bytes} vs ${d.bytes}`);
  check(`第 ${d.index} 卷 sha256 从 sidecar 完整清单还原`, e?.meta.volume.sha256 === d.sha256,
    e?.meta.volume.sha256);
}
check('每卷都带完整版本清单（total）', multiEntries.every((e) => e.meta.version.total === N_VOLS),
  multiEntries.map((e) => e.meta.version.total).join(','));
check('每卷都带完整 volumes 数组（护栏 3）',
  multiEntries.every((e) => Array.isArray(e.meta.version.volumes) && e.meta.version.volumes.length === N_VOLS),
  multiEntries.map((e) => e.meta.version.volumes?.length).join(','));
check('多卷 meta 全部通过 validateMeta', multiEntries.every((e) => validateMeta(e.meta).ok),
  multiEntries.map((e) => validateMeta(e.meta).message).join('|'));

// 逐卷 get 校验正文
for (const d of volDescs) {
  const e = byIdx.get(d.index);
  const got = await storage.get({ collection: 'data', ref: e.ref });
  check(`第 ${d.index} 卷 get 正文 SHA-256 一致`, sha(got.body) === d.sha256, sha(got.body));
}

// 删掉一卷后，剩下 2 卷仍能报出 total=3（护栏 3 的核心价值）
const dropOne = byIdx.get(2).ref;
await storage.remove({ collection: 'data', refs: [dropOne] });
const afterDrop = (await storage.list({ collection: 'data' })).filter((e) => e.meta.version.versionId === multiId);
check('删掉第 2 卷后剩 2 卷', afterDrop.length === 2, String(afterDrop.length));
check('剩下的卷仍知道该有 3 卷（护栏 3）', afterDrop.every((e) => e.meta.version.total === N_VOLS),
  afterDrop.map((e) => e.meta.version.total).join(','));
check('剩余卷的完整清单仍列全 3 卷', afterDrop.every((e) => e.meta.version.volumes.length === N_VOLS),
  afterDrop.map((e) => e.meta.version.volumes?.length).join(','));

// 清理多卷
await storage.remove({ collection: 'data', refs: afterDrop.map((e) => e.ref) });
const multiAfter = (await storage.list({ collection: 'data' })).filter((e) => e.meta.version.versionId === multiId);
check('多卷清理后无残留', multiAfter.length === 0, String(multiAfter.length));

// 清理 config
await storage.remove({ collection: 'config', refs: cfgEntries.map((e) => e.ref) });
const cfgAfter = await storage.list({ collection: 'config' });
check('删除后 config list 为空', cfgAfter.length === 0, String(cfgAfter.length));

// ── 6. 清理后确认目录干净
console.log('\n--- 6. 收尾 ---');
await storage.close();
check('close 不抛错', true);

console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
if (fail === 0) {
  console.log('✅ 真实环境端到端全部通过');
}
process.exit(fail === 0 ? 0 : 1);
