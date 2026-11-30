// 离线：容量口径随后端变化（避免在网盘后端下显示「邮箱占用」）。
//
// 验证 capacity.get / projects.list 返回的字段能支撑界面正确区分：
//   · storageKind 标识当前后端
//   · qqmail → exact=false，文案提「仅统计本插件占用」
//   · baidupan → exact=true，带 usedByAccount，文案不提邮箱
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const LIB = path.resolve('lib').replace(/\\/g, '/');
const imp = (p) => import(pathToFileURL(`${LIB}/${p}`).href);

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

// ── 用假 adapter 驱动 createDispatcher，只测 capacity 相关端点
const { createDispatcher } = await imp('web-rpc.js');

function mkSettings(over) {
  const base = {
    storageKind: 'qqmail',
    account: 'a@qq.com',
    accountMasked: 'a***@qq.com',
    hasToken: true,
    baiduAppName: '',
    baidu: { hasCredentials: false, hasAppKey: false, expiresAt: 0 },
    capacityBytes: 12 * 1024 ** 3,
    readOnly: false,
    dataDir: '/tmp/x',
    lockTtlMs: 300000,
    lockHeartbeatMs: 60000,
    keepPrevDefault: false,
    ...over,
  };
  return {
    snapshot: () => ({ ...base, ...over }),
    connection: () => ({ account: 'a@qq.com', token: 't' }),
    paths: { root: '/tmp/x' },
    hasCredentials: () => true,
  };
}

function mkAdapter({ id, capacity }) {
  return {
    id,
    displayName: id === 'baidupan' ? '百度网盘（官方 API）' : 'QQ 邮箱（IMAP）',
    volumeBytes: id === 'baidupan' ? 1024 ** 3 : 40 * 1024 ** 2,
    maxObjectBytes: null,
    async capacity() {
      return capacity;
    },
    async list() {
      return [];
    },
    async ping() {
      return { ok: true, detail: {} };
    },
    async open() {},
    async close() {},
  };
}

function mkDeps({ kind, capacity }) {
  const adapter = mkAdapter({ id: kind, capacity });
  return {
    settings: mkSettings({ storageKind: kind }),
    bindings: {
      ensureBindings: async () => ({ bindings: { projects: [] }, source: 'local', recovered: null }),
      mutateBindings: async () => {},
    },
    identity: { ensure: () => ({ machineId: 'MC-T', hostname: 'h' }) },
    configBackup: null,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    makeSession: async () => null,
    makeLock: () => ({
      status: async () => ({ free: true, holder: null }),
    }),
    storage: () => adapter,
    storageRef: { current: adapter },
    rebuildStorage: () => ({ ok: true }),
    folders: { data: 'D', config: 'C', lock: 'L' },
  };
}

// 直接调 handler：createDispatcher 返回的是 http handler，这里改为解析出 endpoints 的方式——
// 简化做法：用假 req/res 走完整 RPC，和 rpc-smoke 同构。
import { Readable } from 'node:stream';

async function call(handler, endpoint, payload = {}) {
  const body = JSON.stringify({ type: 'client-request', rpcId: 'r1', method: endpoint, payload });
  const req = Readable.from([Buffer.from(body)]);
  req.method = 'POST';
  req.url = `/sync-shuttle/${endpoint}`;
  req.headers = { 'content-type': 'application/json' };
  let out = '';
  const res = {
    statusCode: 200,
    setHeader() {},
    end(t) {
      out = t;
    },
  };
  await handler(req, res, req.url);
  try {
    return JSON.parse(out);
  } catch {
    return { raw: out };
  }
}

// ── 1. qqmail 后端
console.log('=== 1. qqmail：分母是手填基线 ===');
{
  const h = createDispatcher(
    mkDeps({ kind: 'qqmail', capacity: { totalBytes: 12 * 1024 ** 3, exact: false, note: '仅统计本插件占用（QQ 不提供 QUOTA）' } }),
  );
  const r = await call(h, 'capacity.get');
  const v = r?.result?.value || {};
  check('storageKind = qqmail', v.storageKind === 'qqmail', String(v.storageKind));
  check('exact = false', v.exact === false, String(v.exact));
  check('文案提「仅统计本插件占用」', /仅统计本插件占用/.test(v.note || ''), v.note);
  check('没有 usedByAccount', v.usedByAccount === null, String(v.usedByAccount));
}

// ── 2. baidupan 后端
console.log('\n=== 2. baidupan：分母是真实总容量 ===');
{
  const h = createDispatcher(
    mkDeps({
      kind: 'baidupan',
      capacity: {
        totalBytes: 5127 * 1024 ** 3,
        usedBytes: 331 * 1024 ** 3,
        freeBytes: 2055 * 1024 ** 3,
        exact: true,
        note: '百度网盘整账号容量（含本插件之外的文件）；删除的文件进回收站仍占空间',
      },
    }),
  );
  const r = await call(h, 'capacity.get');
  const v = r?.result?.value || {};
  check('storageKind = baidupan', v.storageKind === 'baidupan', String(v.storageKind));
  check('exact = true', v.exact === true, String(v.exact));
  check('totalBytes 用 quota 真实值', v.capacityBytes === 5127 * 1024 ** 3, String(v.capacityBytes));
  check('带 usedByAccount', v.usedByAccount === 331 * 1024 ** 3, String(v.usedByAccount));
  check('带 usedByAccountText', typeof v.usedByAccountText === 'string' && v.usedByAccountText.length > 0, v.usedByAccountText);
  // 最关键：文案里不能出现「邮箱」
  check('文案不含「邮箱」字样', !/邮箱/.test(v.note || ''), v.note);
  check('文案提到整账号/回收站', /整账号|回收站/.test(v.note || ''), v.note);
}

// ── 3. projects.list 也带后端标识
console.log('\n=== 3. projects.list 的字段 ===');
{
  const h = createDispatcher(
    mkDeps({
      kind: 'baidupan',
      capacity: { totalBytes: 5127 * 1024 ** 3, usedBytes: 331 * 1024 ** 3, exact: true, note: '网盘容量' },
    }),
  );
  const r = await call(h, 'projects.list');
  const v = r?.result?.value || {};
  check('projects.list 带 storageKind', v.storageKind === 'baidupan', String(v.storageKind));
  check('projects.list 带 capacityExact=true', v.capacityExact === true, String(v.capacityExact));
  check('projects.list 的 capacityBytes 用真实值', v.capacityBytes === 5127 * 1024 ** 3, String(v.capacityBytes));
  check('projects.list 带 capacityUsedByAccount', v.capacityUsedByAccount === 331 * 1024 ** 3,
    String(v.capacityUsedByAccount));
}

// ── 4. status.configured 按后端判断
console.log('\n=== 4. status.configured ===');
{
  // 百度后端：没配邮箱，但已授权百度 → configured 应为 true
  const deps = mkDeps({ kind: 'baidupan', capacity: { totalBytes: 1, exact: true } });
  deps.settings = mkSettings({
    storageKind: 'baidupan',
    account: '',
    accountMasked: '',
    hasToken: false,
    baidu: { hasCredentials: true, hasAppKey: true, expiresAt: Date.now() + 86400000 },
  });
  const h = createDispatcher(deps);
  const r = await call(h, 'status.get');
  const v = r?.result?.value || {};
  check('百度后端 + 已授权 → configured=true（不因没邮箱而 false）',
    v.configured === true, String(v.configured));
  check('status 带 storageKind', v.storageKind === 'baidupan');
}
{
  // qqmail 后端：没配邮箱 → configured=false
  const deps = mkDeps({ kind: 'qqmail', capacity: { totalBytes: 1, exact: false } });
  deps.settings = mkSettings({
    storageKind: 'qqmail',
    account: '',
    accountMasked: '',
    hasToken: false,
    baidu: { hasCredentials: true, hasAppKey: true, expiresAt: 0 },
  });
  const h = createDispatcher(deps);
  const r = await call(h, 'status.get');
  const v = r?.result?.value || {};
  check('qqmail 后端 + 没邮箱 → configured=false', v.configured === false, String(v.configured));
}

// ── 5. adapter 容量取不到时回落基线（不能白屏）
console.log('\n=== 5. capacity 失败回落 ===');
{
  const deps = mkDeps({ kind: 'baidupan', capacity: null });
  // 让 capacity() 抛错
  deps.storageRef.current.capacity = async () => {
    throw new Error('quota 接口挂了');
  };
  const h = createDispatcher(deps);
  const r = await call(h, 'capacity.get');
  const v = r?.result?.value || {};
  check('capacity 抛错时不返回失败', r?.result?.ok === true, JSON.stringify(r?.result?.error));
  check('回落到手填基线', v.capacityBytes === 12 * 1024 ** 3, String(v.capacityBytes));
  check('回落时 exact=false', v.exact === false, String(v.exact));
}

console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
