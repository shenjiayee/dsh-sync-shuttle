// 离线：token 有效期校准（tokeninfo）+ 服务器时间基准。
//
// 验证点：
//   · expiresAt 基于**服务器 Date 头**计算，不是本地时钟
//   · expire_in 是**剩余秒数**（不是总有效期）——用实测数据回归
//   · 本地时钟偏差不影响结果
//   · tokeninfo 报 invalid_grant 时标记为需要刷新
//   · 无 Date 头时回退本地时钟并告警
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const LIB = path.resolve('lib').replace(/\\/g, '/');
const imp = (p) => import(pathToFileURL(`${LIB}/${p}`).href);
const { createBaiduClient } = await imp('http.js');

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

const baseCreds = {
  appKey: 'k'.repeat(32),
  appSecret: 's'.repeat(32),
  accessToken: 'AT-TEST',
  refreshToken: 'RT-TEST',
  expiresAt: 0,
  lastRefreshAt: 0,
};

/** 造一个带指定 Date 头与 body 的假响应。 */
function fakeRes({ date = null, status = 200, body = {} } = {}) {
  const headers = {
    get: (n) => (String(n).toLowerCase() === 'date' && date ? date : null),
  };
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    text: async () => text,
    json: async () => body,
  };
}

// 实测原始数据（2026-11-30 抓的）：
//   create_time = 1796006889, expire_in = 2585941, Date 头 = Mon, 30 Nov 2026 04:29:08 GMT
const REAL = {
  createTime: 1796006889,
  expireIn: 2585941,
  dateHeader: 'Mon, 30 Nov 2026 04:29:08 GMT',
  serverNowMs: Date.parse('Mon, 30 Nov 2026 04:29:08 GMT'),
};

// ── 1. 用实测数据回归：expire_in 是剩余秒数
console.log('=== 1. 实测数据回归（expire_in 语义）===');
{
  let saved = null;
  const client = createBaiduClient({
    credentials: { ...baseCreds },
    saveCredentials: (c) => { saved = c; },
    fetchImpl: async () =>
      fakeRes({
        date: REAL.dateHeader,
        body: {
          client_id: 'x',
          scope: 'basic netdisk',
          create_time: REAL.createTime,
          expire_in: REAL.expireIn,
          openid: 'o',
        },
      }),
  });

  const r = await client.probeTokenExpiry();
  check('probeTokenExpiry 成功', Boolean(r && !r.expired), JSON.stringify(r));
  check('remainSec 等于 expire_in', r.remainSec === REAL.expireIn, String(r.remainSec));

  // 关键断言：expiresAt = 服务器当前 + expire_in，不是 create_time + expire_in
  const expected = REAL.serverNowMs + REAL.expireIn * 1000;
  check('expiresAt = 服务器当前 + expire_in', r.expiresAt === expected,
    `得到 ${new Date(r.expiresAt).toISOString()}，期望 ${new Date(expected).toISOString()}`);

  const wrong = (REAL.createTime + REAL.expireIn) * 1000;
  check('expiresAt ≠ create_time + expire_in（避免偏掉已过去的时间）',
    r.expiresAt !== wrong,
    `错算会是 ${new Date(wrong).toISOString()}`);

  check('基准标记为 server', saved?.expiresSource === 'server', saved?.expiresSource);
  check('已写入 expiresAt', saved?.expiresAt === expected);
  check('issuedAt 回传 create_time', r.issuedAt === REAL.createTime);
}

// ── 2. 本地时钟偏移不影响结果
console.log('\n=== 2. 本地时钟偏移不影响 ===');
{
  // 同一个服务器响应，两次调用结果应完全一致（与本地 Date.now() 无关）
  const mk = () => {
    let saved = null;
    const c = createBaiduClient({
      credentials: { ...baseCreds },
      saveCredentials: (x) => { saved = x; },
      fetchImpl: async () =>
        fakeRes({
          date: REAL.dateHeader,
          body: { create_time: REAL.createTime, expire_in: REAL.expireIn },
        }),
    });
    return { c, get saved() { return saved; } };
  };
  const a = mk();
  const ra = await a.c.probeTokenExpiry();
  const b = mk();
  const rb = await b.c.probeTokenExpiry();
  check('两次结果完全一致（不依赖本地时钟）', ra.expiresAt === rb.expiresAt,
    `${ra.expiresAt} vs ${rb.expiresAt}`);
}

// ── 3. 无 Date 头 → 回退本地时钟
console.log('\n=== 3. 无 Date 头时回退 ===');
{
  let saved = null;
  const warns = [];
  const client = createBaiduClient({
    credentials: { ...baseCreds },
    saveCredentials: (c) => { saved = c; },
    logger: { warn: (m) => warns.push(m), info() {}, debug() {} },
    fetchImpl: async () =>
      fakeRes({ date: null, body: { create_time: REAL.createTime, expire_in: 3600 } }),
  });
  const before = Date.now();
  const r = await client.probeTokenExpiry();
  const after = Date.now();
  check('无 Date 头时仍能算出 expiresAt', Number.isFinite(r?.expiresAt));
  check('回退到本地时钟（值落在调用时刻附近）',
    r.expiresAt >= before + 3600 * 1000 && r.expiresAt <= after + 3600 * 1000 + 1000,
    String(r.expiresAt));
  check('标记 expiresSource = local', saved?.expiresSource === 'local', saved?.expiresSource);
  check('有告警提示按本地时钟推算', warns.some((w) => /本地时钟/.test(w)), warns.join('|'));
}

// ── 4. tokeninfo 报 invalid_grant → 标记需要刷新
console.log('\n=== 4. token 已失效时的处理 ===');
{
  let saved = null;
  const client = createBaiduClient({
    credentials: { ...baseCreds, expiresAt: Date.now() + 20 * 24 * 3600 * 1000 },
    saveCredentials: (c) => { saved = c; },
    logger: { info() {}, warn() {}, debug() {} },
    fetchImpl: async () =>
      fakeRes({
        status: 400,
        date: REAL.dateHeader,
        body: { error: 'invalid_grant', error_description: 'Invalid or expired access token' },
      }),
  });
  check('探针前 needsRefresh()=false', client.needsRefresh() === false);
  const r = await client.probeTokenExpiry();
  check('返回 expired=true', r?.expired === true, JSON.stringify(r));
  check('返回错误码 invalid_grant', r?.error === 'invalid_grant', r?.error);
  check('把 expiresAt 拨到过去 → needsRefresh() 变 true', client.needsRefresh() === true);
  check('已持久化 expiresAt=0', saved?.expiresAt === 0, String(saved?.expiresAt));
}

// ── 5. 网络失败 / 非 JSON 时不抛错
console.log('\n=== 5. 异常响应容错 ===');
{
  const c1 = createBaiduClient({
    credentials: { ...baseCreds },
    saveCredentials: () => {},
    logger: { warn() {}, info() {}, debug() {} },
    fetchImpl: async () => {
      throw new Error('ECONNRESET');
    },
  });
  const r1 = await c1.probeTokenExpiry();
  check('网络异常返回 null（不抛）', r1 === null, String(r1));

  const c2 = createBaiduClient({
    credentials: { ...baseCreds },
    saveCredentials: () => {},
    logger: { warn() {}, info() {}, debug() {} },
    fetchImpl: async () => ({
      ok: true, status: 200,
      headers: { get: () => null },
      text: async () => '<html>oops</html>',
    }),
  });
  const r2 = await c2.probeTokenExpiry();
  check('非 JSON 返回 null（不抛）', r2 === null, String(r2));

  const c3 = createBaiduClient({
    credentials: { ...baseCreds },
    saveCredentials: () => {},
    logger: { warn() {}, info() {}, debug() {} },
    fetchImpl: async () => fakeRes({ body: { create_time: 1 } }), // 缺 expire_in
  });
  const r3 = await c3.probeTokenExpiry();
  check('缺 expire_in 返回 null（不抛）', r3 === null, String(r3));
}

// ── 6. 刷新时也用服务器时间
console.log('\n=== 6. 刷新时的服务器时间基准 ===');
{
  let saved = null;
  const dateHeader = 'Mon, 30 Nov 2026 04:00:00 GMT';
  const srvNow = Date.parse(dateHeader);
  const client = createBaiduClient({
    credentials: { ...baseCreds, expiresAt: 0 },
    saveCredentials: (c) => { saved = c; },
    logger: { info() {}, warn() {}, debug() {} },
    fetchImpl: async (url) => {
      if (String(url).includes('oauth/2.0/token')) {
        return fakeRes({
          date: dateHeader,
          body: { access_token: 'AT-NEW', refresh_token: 'RT-NEW', expires_in: 2592000 },
        });
      }
      return fakeRes({ body: { errno: 0 } });
    },
  });
  await client.refreshToken(true);
  const expected = srvNow + 2592000 * 1000;
  check('刷新后 expiresAt 用服务器时间起算', saved?.expiresAt === expected,
    `${new Date(saved?.expiresAt).toISOString()} vs ${new Date(expected).toISOString()}`);
  check('lastRefreshAt 也用服务器时间', saved?.lastRefreshAt === srvNow, String(saved?.lastRefreshAt));
  check('expiresSource = server', saved?.expiresSource === 'server', saved?.expiresSource);
}

console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
