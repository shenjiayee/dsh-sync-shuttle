// 离线：百度 OAuth 设备码授权流程。
//
// 用假 fetch 模拟百度端点，验证：
//   · startDeviceAuth 申请设备码并解析字段
//   · pollDeviceAuth 的三种状态：pending / success / expired
//   · 成功后把凭据写盘（含服务器时间基准的 expiresAt）
//   · 缺 AppKey/SecretKey 时明确报错
//   · deviceCode 无效 / 会话过期
//   · 轮询间隔下限 5 秒（官方要求）
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const LIB = path.resolve('lib').replace(/\\/g, '/');
const imp = (p) => import(pathToFileURL(`${LIB}/${p}`).href);

const { startDeviceAuth, pollDeviceAuth, _resetSessions, _sessionCount } = await imp('baidu-auth.js');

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

/** 极简 settings 替身：只实现百度授权用到的两个方法。 */
function mkSettings({ appKey = 'k'.repeat(32), appSecret = 's'.repeat(32) } = {}) {
  const saved = [];
  return {
    saved,
    baiduCredentials: () => ({ appKey, appSecret }),
    saveBaiduCredentials: (patch) => saved.push(patch),
  };
}

const realFetch = globalThis.fetch;
function withFetch(fn, run) {
  globalThis.fetch = fn;
  return run().finally(() => {
    globalThis.fetch = realFetch;
  });
}

function res({ status = 200, body = {}, headers = {} } = {}) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n) => headers[String(n).toLowerCase()] ?? null },
    text: async () => text,
    json: async () => body,
  };
}

// ── 1. 申请设备码
console.log('=== 1. 申请设备码 ===');
{
  const settings = mkSettings();
  let capturedUrl = '';
  await withFetch(
    async (url) => {
      capturedUrl = String(url);
      return res({
        body: {
          device_code: 'DC-ABC123',
          user_code: 'abcd1234',
          verification_url: 'https://openapi.baidu.com/device',
          qrcode_url: 'https://openapi.baidu.com/device/qrcode/x/abcd1234',
          expires_in: 300,
          interval: 5,
        },
      });
    },
    async () => {
      const r = await startDeviceAuth({ settings });
      check('返回 deviceCode', r.deviceCode === 'DC-ABC123', r.deviceCode);
      check('返回 userCode', r.userCode === 'abcd1234', r.userCode);
      check('返回 verificationUrl', r.verificationUrl.includes('openapi.baidu.com/device'));
      check('返回 qrcodeContent（含用户码）', r.qrcodeContent.includes('abcd1234'), r.qrcodeContent);
      check('返回 expiresIn', r.expiresIn === 300, String(r.expiresIn));
      check('返回 interval', r.interval === 5, String(r.interval));
      check('请求 URL 带 response_type=device_code', capturedUrl.includes('response_type=device_code'), capturedUrl);
      check('请求 URL 带 scope=basic,netdisk', capturedUrl.includes('scope=basic%2Cnetdisk') || capturedUrl.includes('scope=basic,netdisk'), capturedUrl);
      check('会话已登记', _sessionCount() === 1, String(_sessionCount()));
    },
  );
}

// ── 2. 轮询：pending → success
console.log('\n=== 2. 轮询 pending → success ===');
{
  _resetSessions();
  const settings = mkSettings();
  let pollCount = 0;

  await withFetch(
    async (url) => {
      const u = String(url);
      if (u.includes('device/code')) {
        return res({
          body: {
            device_code: 'DC-1', user_code: 'u1',
            verification_url: 'https://openapi.baidu.com/device',
            expires_in: 300, interval: 5,
          },
        });
      }
      // token 端点
      pollCount += 1;
      if (pollCount === 1) {
        return res({ body: { error: 'authorization_pending', error_description: 'waiting' } });
      }
      return res({
        status: 200,
        headers: { date: 'Mon, 30 Nov 2026 05:00:00 GMT' },
        body: {
          access_token: 'AT-NEW', refresh_token: 'RT-NEW',
          expires_in: 2592000, scope: 'basic netdisk',
        },
      });
    },
    async () => {
      const start = await startDeviceAuth({ settings });
      const p1 = await pollDeviceAuth({ settings, deviceCode: start.deviceCode });
      check('第一次轮询返回 pending', p1.state === 'pending', JSON.stringify(p1));

      const p2 = await pollDeviceAuth({ settings, deviceCode: start.deviceCode });
      check('第二次轮询返回 success', p2.state === 'success', JSON.stringify(p2));
      check('success 带 expiresInDays', p2.token?.expiresInDays === 30, String(p2.token?.expiresInDays));

      // 凭据已写盘
      check('已写入凭据（1 次）', settings.saved.length === 1, String(settings.saved.length));
      const s = settings.saved[0];
      check('写入 accessToken', s.accessToken === 'AT-NEW', s.accessToken);
      check('写入 refreshToken', s.refreshToken === 'RT-NEW', s.refreshToken);
      check('写入 appKey/appSecret', s.appKey && s.appSecret, JSON.stringify({ k: !!s.appKey, s: !!s.appSecret }));

      // 关键：expiresAt 用服务器 Date 头起算
      const srvNow = Date.parse('Mon, 30 Nov 2026 05:00:00 GMT');
      check('expiresAt 基于服务器时间', s.expiresAt === srvNow + 2592000 * 1000,
        `${new Date(s.expiresAt).toISOString()} vs ${new Date(srvNow + 2592000 * 1000).toISOString()}`);
      check('expiresSource = server', s.expiresSource === 'server', s.expiresSource);

      // 成功后会话应被清掉
      check('成功后会话已清', _sessionCount() === 0, String(_sessionCount()));
    },
  );
}

// ── 3. 轮询：expired
console.log('\n=== 3. 轮询 expired ===');
{
  _resetSessions();
  const settings = mkSettings();
  await withFetch(
    async (url) => {
      if (String(url).includes('device/code')) {
        return res({ body: { device_code: 'DC-2', user_code: 'u2', expires_in: 300, interval: 5 } });
      }
      return res({ body: { error: 'expired_token', error_description: 'expired' } });
    },
    async () => {
      const start = await startDeviceAuth({ settings });
      const p = await pollDeviceAuth({ settings, deviceCode: start.deviceCode });
      check('过期返回 state=expired', p.state === 'expired', JSON.stringify(p));
      check('过期不写凭据', settings.saved.length === 0, String(settings.saved.length));
      check('过期后会话已清', _sessionCount() === 0, String(_sessionCount()));
    },
  );
}

// ── 4. 缺 AppKey 明确报错
console.log('\n=== 4. 缺 AppKey 时 ===');
{
  const settings = mkSettings({ appKey: '', appSecret: '' });
  // 确保环境变量也不提供
  const bakK = process.env.BAIDU_APP_KEY;
  const bakS = process.env.BAIDU_APP_SECRET;
  delete process.env.BAIDU_APP_KEY;
  delete process.env.BAIDU_APP_SECRET;
  try {
    await withFetch(
      async () => res({ body: {} }),
      async () => {
        let threw = null;
        try {
          await startDeviceAuth({ settings });
        } catch (e) {
          threw = e;
        }
        check('缺 AppKey 抛 BAIDU_NO_APP', threw?.code === 'BAIDU_NO_APP', threw?.code);
        check('错误信息说明去哪拿凭据', /控制台|凭证/.test(threw?.message || ''), threw?.message);
      },
    );
  } finally {
    if (bakK !== undefined) process.env.BAIDU_APP_KEY = bakK;
    if (bakS !== undefined) process.env.BAIDU_APP_SECRET = bakS;
  }
}

// ── 5. 未知 deviceCode / 会话丢失
console.log('\n=== 5. 无效 deviceCode ===');
{
  _resetSessions();
  const settings = mkSettings();
  const r = await pollDeviceAuth({ settings, deviceCode: 'NOT-EXIST' });
  check('未知 deviceCode 返回 expired', r.state === 'expired', JSON.stringify(r));
  check('提示重新发起授权', /重新发起/.test(r.message || ''), r.message);

  let threw = null;
  try {
    await pollDeviceAuth({ settings, deviceCode: '' });
  } catch (e) {
    threw = e;
  }
  check('空 deviceCode 抛错', threw?.code === 'BAIDU_MISSING_DEVICE_CODE', threw?.code);
}

// ── 6. 其它错误按失败抛出
console.log('\n=== 6. 其它错误 ===');
{
  _resetSessions();
  const settings = mkSettings();
  await withFetch(
    async (url) => {
      if (String(url).includes('device/code')) {
        return res({ body: { device_code: 'DC-3', user_code: 'u3', expires_in: 300, interval: 5 } });
      }
      return res({
        status: 400,
        body: { error: 'invalid_client', error_description: 'unknown client id' },
      });
    },
    async () => {
      const start = await startDeviceAuth({ settings });
      let threw = null;
      try {
        await pollDeviceAuth({ settings, deviceCode: start.deviceCode });
      } catch (e) {
        threw = e;
      }
      check('invalid_client 抛出', threw?.code === 'BAIDU_AUTH_POLL_FAILED', threw?.code);
      check('错误信息含原因', /unknown client id/.test(threw?.message || ''), threw?.message);
    },
  );
}

// ── 7. interval 下限保护
console.log('\n=== 7. interval 下限 ===');
{
  _resetSessions();
  const settings = mkSettings();
  await withFetch(
    async () => res({
      body: { device_code: 'DC-4', user_code: 'u4', expires_in: 300, interval: 1 }, // 服务端给 1 秒
    }),
    async () => {
      const r = await startDeviceAuth({ settings });
      check('interval 被抬到 >=5 秒（官方要求）', r.interval >= 5, String(r.interval));
    },
  );
}

// ── 8. 无 Date 头时回退本地时钟
console.log('\n=== 8. 无 Date 头回退 ===');
{
  _resetSessions();
  const settings = mkSettings();
  await withFetch(
    async (url) => {
      if (String(url).includes('device/code')) {
        return res({ body: { device_code: 'DC-5', user_code: 'u5', expires_in: 300, interval: 5 } });
      }
      return res({
        body: { access_token: 'AT', refresh_token: 'RT', expires_in: 3600 }, // 无 date 头
      });
    },
    async () => {
      const start = await startDeviceAuth({ settings });
      const before = Date.now();
      await pollDeviceAuth({ settings, deviceCode: start.deviceCode });
      const after = Date.now();
      const s = settings.saved[0];
      check('无 Date 头时 expiresAt 落在本地时钟附近',
        s.expiresAt >= before + 3600_000 && s.expiresAt <= after + 3600_000 + 1000,
        String(s.expiresAt));
      check('expiresSource = local', s.expiresSource === 'local', s.expiresSource);
    },
  );
}

console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
