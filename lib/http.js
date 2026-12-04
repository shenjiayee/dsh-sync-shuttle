// 百度网盘 HTTP 传输层：统一请求、错误码归一、令牌惰性刷新、限流退避。
//
// 为什么单独一层：百度把所有业务错误都塞在 response body 的 `errno` 里，
// **HTTP 200 完全不代表成功**（实测过：访问超限、token 失效都返回 200）。
// 如果每个调用点各写一遍 errno 判断，很快就会不一致。
//
// ── 令牌策略（实测依据）────────────────────────────────────────────
// 2026-11-30 实测：连续第 3 次 refresh 会触发
//   {"error":"Trigger security policy","error_description":"Please try again later"}
// 等 180 s 仍未解除。所以必须是**惰性刷新**，绝不能每次请求前都刷：
//   · 只在 expiresAt - now < 3 天时才刷新（access_token 有效期 30 天）
//   · 同一 refresh_token 24 小时内不重复刷新（硬性保险）
//   · 刷新失败**不重试**（重试只会加重风控），直接抛出，让上层提示用户重新授权
//
// ── 错误归一 ───────────────────────────────────────────────────────
// 把 errno 翻译成带 code 的 Error，上层可以按 code 分支而不用记数字。

/** 百度各接口的根。注意 quota 用老前缀 /api，不是 /rest/2.0/xpan。 */
export const BAIDU_API = Object.freeze({
  file: 'https://pan.baidu.com/rest/2.0/xpan/file',
  multimedia: 'https://pan.baidu.com/rest/2.0/xpan/multimedia',
  nas: 'https://pan.baidu.com/rest/2.0/xpan/nas',
  quota: 'https://pan.baidu.com/api/quota',
  locateupload: 'https://d.pcs.baidu.com/rest/2.0/pcs/file',
  pcsUpload: 'https://d.pcs.baidu.com/rest/2.0/pcs/file',
  oauthToken: 'https://openapi.baidu.com/oauth/2.0/token',
  /**
   * 查询 token 有效期（非文档公开，但实测可用，2026-11-30）。
   * 返回 { client_id, scope, create_time, expire_in, openid }。
   * ⚠️ expire_in 是**剩余秒数**，不是总有效期。
   */
  oauthTokenInfo: 'https://openapi.baidu.com/oauth/2.0/tokeninfo',
  oauthAuthorize: 'https://openapi.baidu.com/oauth/2.0/authorize',
  deviceCode: 'https://openapi.baidu.com/oauth/2.0/device/code',
});

/**
 * 百度要求的 User-Agent。
 *
 * 实测（2026-11-30）：dlink 下载时**不强制**（UA=node、UA=curl 都返回 200），
 * 但官方文档要求，且 31326「命中防盗链」明确指向 UA 问题。
 * 固定发送是零成本，不冒险。
 */
export const BAIDU_UA = 'pan.baidu.com';

/** 限流类 errno —— 遇到这些应当退避重试，其余不该重试。 */
export const RATE_LIMIT_ERRNOS = Object.freeze([20012, 31034, 9013]);

/**
 * 请求超时（毫秒）。
 *
 * 为什么必须分档而不是一个数：同一条链路上有三种量级完全不同的请求。
 *   · 普通 API（list / filemetas / create / quota）是几十 KB 的 JSON，
 *     网络正常时 1 秒内返回；60 秒还没回来说明已经死连接了。
 *   · 分片上传要推 4/32 MiB 的 body，按实测 5 MiB/s 上行算
 *     32 MiB 约 6.4 秒，慢链路可能几十秒；给 10 分钟。
 *   · dlink 下载整卷更慢（1 GiB 卷按 5.5 MiB/s 约 3 分钟），同样给 10 分钟。
 *
 * 取一个统一的 60 秒会让大分片上传在慢宽带上必然超时；
 * 取统一 10 分钟又会让「点了刷新、网断了」这种情况白等十分钟。
 *
 * ⚠️ 没有超时是比「超时设短了」更糟的故障模式：请求会一直挂着，
 * 上层拿不到结果也不会报错，界面上就是永远转圈，用户既不能重试也看不到原因。
 */
export const TIMEOUTS = Object.freeze({
  /** 普通 API 调用（JSON，小 body）。 */
  api: 60_000,
  /** 大 body 传输：分片上传、整包下载。 */
  transfer: 10 * 60_000,
  /** token 端点（oauth / tokeninfo），官方接口很快，给短一点。 */
  auth: 30_000,
});

/** token 失效类 errno —— 遇到这些应当走一次刷新，而不是重试请求。 */
export const TOKEN_ERRNOS = Object.freeze([-6, 20016, 20017, 31045]);

/** errno → 人话。用于日志与界面提示。 */
export const ERRNO_TEXT = Object.freeze({
  '-1': '权益已过期',
  '-3': '文件不存在',
  '-6': '身份验证失败（token 无效或过期）',
  '-7': '文件或目录名错误或无权访问',
  '-8': '文件或目录已存在',
  '-9': '文件或目录不存在',
  2: '参数错误（检查必填项与参数位置）',
  6: '不允许接入用户数据',
  10: '转存文件已存在',
  111: '有其他异步任务正在执行',
  20011: '应用审核中，仅限前 10 个授权用户',
  20012: '访问超限，调用次数已达上限',
  20013: '权限不足，当前应用无此接口权限',
  20015: '该应用已失效',
  20016: 'access_token 已过期',
  20017: 'access_token 无效',
  20020: '路径不在允许的访问范围内',
  20021: '无法获取应用名称',
  20022: '路径参数格式不正确',
  20023: '缺少必需的路径参数',
  31023: '参数错误',
  31024: '没有访问权限',
  31034: '命中接口频控',
  31045: 'access_token 验证未通过',
  31061: '文件已存在',
  31062: '文件名无效',
  31064: '上传路径错误（须 /apps/应用名）',
  31066: '文件名不存在',
  31190: '文件不存在（block_list 或分片阶段有问题）',
  31299: '第一个分片小于 4MB',
  31326: '命中防盗链（检查 User-Agent）',
  31355: '参数异常（通常是 uploadid）',
  31360: 'url 过期',
  31362: '签名错误（链接不完整）',
  31363: '分片缺失',
  31364: '超出分片大小限制',
  31365: '文件总大小超限',
});

/** 构造带 code 的百度错误。 */
function baiduError(code, message, detail) {
  const err = new Error(message);
  err.code = code;
  err.detail = detail || null;
  err.isBaiduError = true;
  return err;
}

/** errno → 语义化 code。 */
export function codeOfErrno(errno) {
  const n = Number(errno);
  if (TOKEN_ERRNOS.includes(n)) return 'BAIDU_TOKEN';
  if (RATE_LIMIT_ERRNOS.includes(n)) return 'BAIDU_RATE_LIMIT';
  if (n === -9 || n === 31066) return 'BAIDU_NOT_FOUND';
  if (n === -8 || n === 31061) return 'BAIDU_EXISTS';
  if (n === -10) return 'BAIDU_QUOTA_EXCEEDED';
  if (n === 20020 || n === 31064) return 'BAIDU_PATH_DENIED';
  if (n === 20013 || n === 31024) return 'BAIDU_NO_PERMISSION';
  if (n === 2 || n === 31023 || n === 20022 || n === 20023) return 'BAIDU_BAD_PARAM';
  return 'BAIDU_ERROR';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 给一个 fetch 调用套上超时。
 *
 * 用 AbortController 而不是 Promise.race：race 只是「不再等它」，
 * 底层连接仍然活着、socket 仍然占着，长时间积累会把连接池和内存吃干。
 * abort 才能真正把请求断掉（Node 的 undici 会在 abort 后销毁 socket）。
 *
 * @param timeoutMs 超时毫秒；<=0 或非有限值表示不设超时
 * @returns { signal, done }
 */
function withTimeout(timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { signal: undefined, done: () => {} };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    // abort 后 fetch 会抛 AbortError（name === 'AbortError'），
    // 由 isTimeoutError() 识别成「我们自己设的超时」。
    ctrl.abort();
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  return {
    signal: ctrl.signal,
    done: () => clearTimeout(timer),
  };
}

/**
 * 判断一个错误是不是「我们自己设的超时」。
 *
 * ⚠️ 必须区分超时和普通网络错误：超时重试基本没用（对端就是没响应），
 * 而 ECONNRESET 这类瞬时错误重试一下常常就好了。
 * 之前的实现把两者都当成「网络错误」退避重试，遇到真挂死的请求
 * 会白白重试 4 轮、每轮都可能再挂——总耗时被放大数倍。
 */
export function isTimeoutError(err) {
  if (!err) return false;
  return err.name === 'AbortError' || err.code === 'ABORT_ERR' || err.name === 'TimeoutError';
}

/**
 * 百度 API 客户端。
 *
 * 负责：
 *   · 附加 access_token 与 UA
 *   · 解析 body 里的 errno（HTTP 200 也要看）
 *   · token 快过期时惰性刷新
 *   · 限流时指数退避重试
 *
 * @param opts.credentials   { appKey, appSecret, accessToken, refreshToken, expiresAt, lastRefreshAt }
 * @param opts.saveCredentials (next) => void  持久化回调（原子写由调用方保证）
 * @param opts.logger
 * @param opts.fetchImpl     可注入，便于测试
 */
export function createBaiduClient(opts = {}) {
  const { saveCredentials, logger } = opts;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;

  // 有效期 30 天；提前 3 天刷新（实测依据见文件头注释）
  const REFRESH_BEFORE_MS = 3 * 24 * 3600 * 1000;
  // 同一 rt 24 小时内最多刷一次（硬性保险，防把账号刷进风控）
  const MIN_REFRESH_INTERVAL_MS = 24 * 3600 * 1000;
  const MAX_RATE_RETRY = 4;
  /**
   * 超时可被构造参数覆盖（测试与特殊链路需要）。
   * 传 0 表示禁用超时（不推荐，仅用于诊断）。
   */
  const timeoutMs = {
    api: opts.timeoutApiMs ?? TIMEOUTS.api,
    transfer: opts.timeoutTransferMs ?? TIMEOUTS.transfer,
    auth: opts.timeoutAuthMs ?? TIMEOUTS.auth,
  };

  let creds = { ...(opts.credentials || {}) };
  let refreshing = null; // 并发刷新去重

  function snapshotCreds() {
    return { ...creds };
  }

  function persist(next) {
    creds = { ...creds, ...next };
    try {
      saveCredentials?.(snapshotCreds());
    } catch (err) {
      logger?.warn('保存百度凭据失败', { message: err?.message || String(err) });
    }
  }

  /**
   * 从响应的 Date 头取**服务器当前时间**（毫秒）。
   *
   * 为什么要它：expiresAt 若基于本地 Date.now() 计算，本机时钟偏一天就偏一天。
   * 改用服务器时间后，两台机器的判断基准一致，且不受本地时钟漂移影响。
   *
   * 取不到时返回 null，由调用方回退到本地时钟（并记录告警）。
   */
  function serverNowFrom(res) {
    try {
      const h = res?.headers?.get?.('date');
      if (!h) return null;
      const ms = Date.parse(h);
      return Number.isFinite(ms) ? ms : null;
    } catch {
      return null;
    }
  }

  /**
   * 查询 token 的真实有效期并校准 expiresAt。
   *
   * 百度有非公开但可用的 tokeninfo 端点（实测 2026-11-30）：
   *   GET https://openapi.baidu.com/oauth/2.0/tokeninfo?access_token=...
   *   → { client_id, scope, create_time, expire_in, openid }
   *
   * ⚠️ `expire_in` 是**剩余秒数**，不是总有效期。已实测确认：
   *    总 30 天 = 2592000；已过去 6059 秒时 expire_in = 2585941（差值正好 6059）。
   *    所以到期时刻 = **服务器当前时间 + expire_in**，
   *    而不是 create_time + expire_in（那个会偏掉「已过去的那段时间」）。
   */
  async function probeTokenExpiry() {
    if (!creds.accessToken) return null;
    const url = `${BAIDU_API.oauthTokenInfo}?access_token=${encodeURIComponent(creds.accessToken)}`;

    let res;
    try {
      const { signal, done } = withTimeout(timeoutMs.auth);
      try {
        res = await fetchImpl(url, {
          headers: { 'User-Agent': BAIDU_UA },
          ...(signal ? { signal } : {}),
        });
      } finally {
        done();
      }
    } catch (err) {
      if (isTimeoutError(err)) {
        throw baiduError(
          'BAIDU_TIMEOUT',
          `查询 token 有效期超时（${Math.round(timeoutMs.auth / 1000)} 秒无响应）`,
          { timeoutMs: timeoutMs.auth },
        );
      }
      logger?.warn('查询 token 有效期失败（网络）', { message: err?.message });
      return null;
    }

    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      logger?.warn('tokeninfo 返回非 JSON', { raw: text.slice(0, 200) });
      return null;
    }

    // token 无效/过期：tokeninfo 返回 400 + {"error":"invalid_grant"}
    // → 这不是"查询失败"，而是明确信号：该刷新了
    if (json?.error) {
      const errCode = String(json.error);
      logger?.info('tokeninfo 判定 token 不可用，标记需要刷新', {
        error: errCode,
        description: json.error_description || '',
      });
      // 把 expiresAt 拨到过去，让 needsRefresh() 立即为 true
      persist({ expiresAt: 0 });
      return { expired: true, error: errCode, description: json.error_description || '' };
    }
    if (!res.ok) {
      logger?.warn('tokeninfo 请求失败', { httpStatus: res.status, raw: text.slice(0, 200) });
      return null;
    }

    const remainSec = Number(json.expire_in);
    if (!Number.isFinite(remainSec)) return null;

    // 基准时间：优先服务器 Date 头，取不到才用本地时钟
    const srvNow = serverNowFrom(res);
    const base = srvNow ?? Date.now();
    if (srvNow === null) {
      logger?.warn('响应无 Date 头，token 有效期只能按本地时钟推算');
    }

    const expiresAt = base + remainSec * 1000;
    persist({ expiresAt, expiresProbedAt: base, expiresSource: srvNow === null ? 'local' : 'server' });

    logger?.info('已校准 token 有效期', {
      remainDays: +(remainSec / 86400).toFixed(2),
      expiresAt: new Date(expiresAt).toISOString(),
      base: srvNow === null ? '本地时钟' : '服务器时钟',
      // create_time 只作诊断展示，不参与计算
      issuedAt: Number(json.create_time) ? new Date(Number(json.create_time) * 1000).toISOString() : null,
    });
    return { expiresAt, remainSec, base, issuedAt: Number(json.create_time) || null };
  }

  /** access_token 是否快要过期。没有 expiresAt 时按「不知道」处理，不主动刷。 */
  function needsRefresh() {
    if (!creds.accessToken) return true;
    if (!Number.isFinite(creds.expiresAt)) return false;
    return Date.now() >= creds.expiresAt - REFRESH_BEFORE_MS;
  }

  /**
   * 刷新 access_token。
   * ⚠️ 失败不重试 —— 实测重试会加重风控（Trigger security policy）。
   *
   * @param force true 时跳过「24h 不重复刷」的保护（token 失效时用）
   */
  async function refreshToken(force = false) {
    if (!creds.refreshToken) {
      throw baiduError('BAIDU_NO_REFRESH_TOKEN', '缺少 refresh_token，请在设置页重新授权');
    }
    if (!creds.appKey || !creds.appSecret) {
      throw baiduError('BAIDU_NO_APP', '缺少 AppKey / SecretKey，无法刷新令牌');
    }

    // 24h 保护：防「每次请求前都刷」把账号刷进风控。
    //
    // ⚠️ 判定必须区分两种情况：
    //    · token **健康**（离到期还远，没进刷新窗口）→ 不该刷，24h 保护生效
    //    · token **已进入刷新窗口或已过期** → 这是计划内/必要的刷新，必须放行
    //   之前实现只看「距上次 < 24h 就跳过」，把「临期必须刷新」也挡掉了，
    //   会陷入「明明需要刷新却永远刷不成」的死锁（这个 bug 真出现过）。
    if (!force && Number.isFinite(creds.lastRefreshAt)) {
      const since = Date.now() - creds.lastRefreshAt;
      const inRefreshWindow =
        !Number.isFinite(creds.expiresAt) || Date.now() >= creds.expiresAt - REFRESH_BEFORE_MS;
      if (since < MIN_REFRESH_INTERVAL_MS && !inRefreshWindow) {
        logger?.debug('token 仍健康且 24h 内刷过，跳过刷新', {
          sinceHours: Math.round(since / 3600000),
        });
        return snapshotCreds();
      }
    }
    // 并发去重：多个请求同时发现过期时只刷一次
    if (refreshing) return refreshing;

    refreshing = (async () => {
      const url =
        `${BAIDU_API.oauthToken}?grant_type=refresh_token` +
        `&refresh_token=${encodeURIComponent(creds.refreshToken)}` +
        `&client_id=${encodeURIComponent(creds.appKey)}` +
        `&client_secret=${encodeURIComponent(creds.appSecret)}`;
      const { signal, done } = withTimeout(timeoutMs.auth);
      let res;
      try {
        res = await fetchImpl(url, {
          headers: { 'User-Agent': BAIDU_UA },
          ...(signal ? { signal } : {}),
        });
      } catch (err) {
        if (isTimeoutError(err)) {
          throw baiduError(
            'BAIDU_TIMEOUT',
            `刷新 access_token 超时（${Math.round(timeoutMs.auth / 1000)} 秒无响应）`,
            { timeoutMs: timeoutMs.auth },
          );
        }
        throw baiduError('BAIDU_NETWORK', `刷新 access_token 网络失败：${err.message}`);
      } finally {
        done();
      }
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* 非 JSON */
      }

      if (!json?.access_token) {
        // 实测：连续刷新会得到 Trigger security policy；文档还说「刷新失败旧 rt 会作废」
        const why = json?.error_description || json?.error || text.slice(0, 200);
        throw baiduError(
          'BAIDU_REFRESH_FAILED',
          `刷新 access_token 失败：${why}。请在设置页重新授权`,
          { httpStatus: res.status, raw: text.slice(0, 400) },
        );
      }

      const now = serverNowFrom(res);
      const base = now ?? Date.now();
      if (now === null) {
        logger?.warn('刷新响应无 Date 头，有效期按本地时钟推算');
      }
      persist({
        accessToken: json.access_token,
        // 实测：旧 rt 刷新后返回的新 rt 与之前相同（不轮换），仍以返回值为准
        refreshToken: json.refresh_token || creds.refreshToken,
        // ⚠️ expires_in 从**服务器当前时间**起算，不是本地时钟、也不是签发时刻
        expiresAt: base + (Number(json.expires_in) || 2592000) * 1000,
        lastRefreshAt: base,
        expiresProbedAt: base,
        expiresSource: now === null ? 'local' : 'server',
      });
      logger?.info('已刷新百度 access_token', {
        expiresInDays: Math.round((Number(json.expires_in) || 2592000) / 86400),
      });
      return snapshotCreds();
    })();

    try {
      return await refreshing;
    } finally {
      refreshing = null;
    }
  }

  /** 确保有一个能用的 access_token。 */
  async function ensureToken() {
    if (needsRefresh()) await refreshToken();
    if (!creds.accessToken) {
      throw baiduError('BAIDU_NO_TOKEN', '未授权：请在设置页完成百度授权');
    }
    return creds.accessToken;
  }

  /**
   * 发一个百度 API 请求。
   *
   * @param opts.method   'GET' | 'POST'
   * @param opts.query    拼到 URL 的查询参数（不含 access_token）
   * @param opts.body     POST body（URLSearchParams 或 FormData）
   * @param opts.raw      true 时返回原始 Response（下载 dlink 用，不解析 errno）
   * @param opts.headers  额外请求头
   * @param opts.timeoutMs 覆盖本次请求的超时（不传则按 timeoutKind 取默认值）
   * @param opts.timeoutKind 'api' | 'transfer' | 'auth'，决定用哪档默认超时
   * @param opts.withMeta  true 时返回 { json, serverNowMs }，把响应 Date 头
   *                       （服务器当前时间）带给调用方。默认 false 保持原有
   *                       返回形状不变——它是**纯增量**选项，不改变既有语义。
   *                       用途：锁的持有时间判定必须两端同源时钟，
   *                       拿本地 Date.now() 去减服务器时刻会因本机时钟偏
   *                       几分钟而误判陈锁（详见 lib/lease.js 的 #isStale）。
   */
  async function request(url, options = {}) {
    const { query = {}, body, headers = {}, raw = false, expectJson = true, withMeta = false } = options;
    const timeoutKind = options.timeoutKind || 'api';
    const limitMs =
      options.timeoutMs !== undefined ? Number(options.timeoutMs) : timeoutMs[timeoutKind];

    let attempt = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const token = await ensureToken();
      const qs = new URLSearchParams({ ...query, access_token: token });
      const sep = url.includes('?') ? '&' : '?';
      const fullUrl = `${url}${sep}${qs.toString()}`;

      const { signal, done: abortDone } = withTimeout(limitMs);
      const init = {
        method: options.method || (body ? 'POST' : 'GET'),
        headers: { 'User-Agent': BAIDU_UA, ...headers },
      };
      if (body) init.body = body;
      if (signal) init.signal = signal;

      let res;
      try {
        res = await fetchImpl(fullUrl, init);
      } catch (err) {
        abortDone();
        // 超时不重试：我们设的超时意味着「对端在 timeout 内一个字节都没回」，
        // 这种请求重试大概率还是同样结果，只会把总耗时放大 4 倍
        // （4 × 60 s = 4 分钟，用户看到的就是卡死）。
        // 而 ECONNRESET / EPIPE 这类瞬时错误重试一下常常就好，照旧退避。
        if (isTimeoutError(err)) {
          throw baiduError(
            'BAIDU_TIMEOUT',
            `请求超时（${Math.round(limitMs / 1000)} 秒无响应）`,
            { timeoutMs: limitMs, url },
          );
        }
        // 网络层错误：可重试
        if (attempt < MAX_RATE_RETRY) {
          attempt += 1;
          const wait = 800 * attempt;
          logger?.warn('百度请求网络错误，退避重试', { attempt, waitMs: wait, message: err.message });
          await sleep(wait);
          continue;
        }
        throw baiduError('BAIDU_NETWORK', `网络请求失败：${err.message}`);
      }

      // 响应头已到，body 还在传：超时定时器留到 body 读完再清，
      // 否则「头到了、body 卡住」这种更难查的情况会被漏掉。
      if (raw) {
        abortDone();
        return res;
      }

      // 流式模式：调用方要自己边读 body 边上报进度（大文件下载）。
      // 这里**不能**提前 abortDone()——超时必须一直覆盖到 body 读完，
      // 把 { res, done } 一起交出去，由调用方在 finally 里 done()。
      if (options.stream) {
        return { res, done: abortDone };
      }

      let text;
      try {
        text = await res.text();
      } catch (err) {
        abortDone();
        if (isTimeoutError(err)) {
          throw baiduError(
            'BAIDU_TIMEOUT',
            `读取响应体超时（${Math.round(limitMs / 1000)} 秒）`,
            { timeoutMs: limitMs, url },
          );
        }
        throw baiduError('BAIDU_NETWORK', `读取响应体失败：${err.message}`);
      }
      abortDone();

      let json = null;
      if (expectJson) {
        try {
          json = JSON.parse(text);
        } catch {
          throw baiduError(
            'BAIDU_BAD_RESPONSE',
            `响应不是合法 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`,
          );
        }
      }

      const errno = typeof json?.errno === 'number' ? json.errno : null;
      // withMeta：把服务器当前时间一并带回（响应 Date 头由服务器填写）
      const wrap = (v) => (withMeta ? { json: v, serverNowMs: serverNowFrom(res) } : v);
      if (errno === 0) return wrap(json);

      // ⚠️ 关键：部分接口（如单步上传 pcs/file?method=upload）成功时**不返回 errno**，
      //    而是直接给 { path, size, md5, fs_id }。不能因为「没有 errno」就当失败。
      //    判据：没有 errno 字段，但 HTTP 2xx 且有业务字段 → 视为成功。
      if (errno === null) {
        if (res.ok) return wrap(json);
        throw baiduError('BAIDU_HTTP_ERROR', `HTTP ${res.status}：${text.slice(0, 200)}`, {
          httpStatus: res.status,
          raw: json,
        });
      }

      const code = codeOfErrno(errno);

      // token 失效 → 刷一次再试（只试一次，避免打风控）
      if (code === 'BAIDU_TOKEN' && attempt === 0) {
        logger?.warn('百度 token 失效，刷新后重试一次', { errno });
        await refreshToken(true);
        attempt += 1;
        continue;
      }

      // 限流 → 指数退避
      if (code === 'BAIDU_RATE_LIMIT' && attempt < MAX_RATE_RETRY) {
        attempt += 1;
        const wait = 1000 * 2 ** (attempt - 1);
        logger?.warn('百度接口限流，退避重试', { errno, attempt, waitMs: wait });
        await sleep(wait);
        continue;
      }

      const msg = ERRNO_TEXT[String(errno)] || ERRNO_TEXT[errno] || '未知错误';
      throw baiduError(code, `百度接口错误 errno=${errno}：${msg}`, {
        errno,
        httpStatus: res.status,
        raw: json || text.slice(0, 400),
      });
    }
  }

  return {
    request,
    ensureToken,
    refreshToken,
    needsRefresh,
    /**
     * 查询并校准 token 真实有效期（会写回凭据）。
     * 启动时调一次即可 —— 用于修正本地时钟漂移、以及发现「早就该刷新」的情况。
     */
    probeTokenExpiry,
    getCredentials: snapshotCreds,
    /** 仅供测试/诊断：直接改凭据 */
    _setCredentials(next) {
      creds = { ...creds, ...next };
    },
  };
}
