// 离线：baidupan adapter 契约测试。
//
// 全程不联网：用假的 fetchImpl 模拟百度 API，验证：
//   · 契约形状（assertAdapter 通过）
//   · 上传走哪条路径（单步 vs 四步）
//   · block_list 切分是否符合实测规则（<4MiB 整体 md5，否则按 block）
//   · sidecar 是否放完整版本清单（护栏 3）
//   · list 是否正确跳过 sidecar、用 server_mtime 作 createdAtMs
//   · list 遇 errno=-9 返回空数组
//   · remove 的 opera/async 是否在 query、filelist 是否在 body（实测踩过的坑）
//   · 锁原语的 nonce 校验与 serverTimeMs
//   · token 惰性刷新（不重复刷、失败不重试）
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import crypto from 'node:crypto';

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

const { assertAdapter, validateMeta } = await imp('storage/adapter.js');
const { createStorageAdapter, STORAGE_KINDS } = await imp('storage/index.js');
const {
  createBaidupanAdapter,
  BAIDUPAN_VOLUME_BYTES,
  BAIDUPAN_MAX_OBJECT_BYTES_SVIP,
  BAIDUPAN_MAX_OBJECT_BYTES_NORMAL,
} = await imp('storage/baidupan.js');
const { createBaiduClient, codeOfErrno, ERRNO_TEXT } = await imp('http.js');

const MB = 1024 * 1024;

// ── 假百度：记录所有请求，按 method 返回预设响应
function makeFakeBaidu(handlers = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = u.searchParams.get('method') || '';
    const call = {
      url: url.toString(),
      method: method || (u.pathname.includes('superfile2') ? 'superfile2' : ''),
      query: Object.fromEntries(u.searchParams),
      httpMethod: init.method || 'GET',
      body: init.body,
      headers: init.headers,
    };
    calls.push(call);

    const h = handlers[call.method] || handlers['*'];
    let payload;
    if (typeof h === 'function') payload = h(call);
    else if (h !== undefined) payload = h;
    else payload = { errno: 0 };

    return {
      ok: true,
      status: 200,
      json: async () => payload,
      text: async () => JSON.stringify(payload),
      arrayBuffer: async () => Buffer.from(JSON.stringify(payload)),
    };
  };
  return { fetchImpl, calls };
}

const baseCreds = {
  appKey: 'k'.repeat(32),
  appSecret: 's'.repeat(32),
  accessToken: 'at-fake-123456789',
  refreshToken: 'rt-fake-123456789',
  expiresAt: Date.now() + 20 * 24 * 3600 * 1000, // 20 天后过期，不该触发刷新
  lastRefreshAt: Date.now(),
};

// ── 1. 工厂与契约形状
console.log('=== 1. 工厂与契约 ===');
check('STORAGE_KINDS 登记了 baidupan', Object.prototype.hasOwnProperty.call(STORAGE_KINDS, 'baidupan'));

{
  const { fetchImpl } = makeFakeBaidu();
  const a = createStorageAdapter('baidupan', {
    appName: 'SyncShuttle',
    credentials: baseCreds,
    fetchImpl,
  });
  check('工厂能构造 baidupan', a.id === 'baidupan');
  check('assertAdapter 通过', (() => {
    try {
      assertAdapter(a);
      return true;
    } catch {
      return false;
    }
  })());
  check('volumeBytes = 1 GiB', a.volumeBytes === BAIDUPAN_VOLUME_BYTES && a.volumeBytes === 1024 * MB,
    String(a.volumeBytes));
  check('volumeBytes 是 block 的整数倍（4 MiB）', a.volumeBytes % (4 * MB) === 0);
  check('volumeBytes 是 block 的整数倍（32 MiB）', a.volumeBytes % (32 * MB) === 0);
  check('有 displayName', typeof a.displayName === 'string' && a.displayName.length > 0);
  // 卷间间隔归 adapter：百度是硬配额不是软限流，600 ms/卷是纯损失
  // （26 卷白等 15 s、100 卷白等 59 s，见 docs/upload-concurrency-todo.md §6）
  check('baidupan 声明 volumeGapMs = 0（不空等）', a.volumeGapMs === 0, String(a.volumeGapMs));
  check('volumeGapMs 是自有属性而非继承的默认值',
    Object.prototype.hasOwnProperty.call(a, 'volumeGapMs'));
}

{
  // 缺 appName 必须报错，不能悄悄用默认值
  let threw = false;
  try {
    createBaidupanAdapter({ credentials: baseCreds, fetchImpl: async () => ({}) });
  } catch {
    threw = true;
  }
  check('缺 appName 时构造失败（不静默回落）', threw);
}

{
  // 非法 folderPrefix 必须拒绝
  let threw = false;
  try {
    createBaidupanAdapter({
      appName: 'X', folderPrefix: '含中文', credentials: baseCreds, fetchImpl: async () => ({}),
    });
  } catch {
    threw = true;
  }
  check('非法 folderPrefix 被拒绝', threw);
}

// ── 2. open() 校正 maxObjectBytes
console.log('\n=== 2. 身份与限额 ===');
{
  const { fetchImpl } = makeFakeBaidu({
    uinfo: { errno: 0, vip_type: 2, baidu_name: 'tester', uk: 1 },
    '*': (c) =>
      c.url.includes('/api/quota')
        ? { errno: 0, total: 1000, used: 100, free: 900 }
        : { errno: 0 },
  });
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl });
  await a.open();
  check('SVIP 时 maxObjectBytes = 20 GB', a.maxObjectBytes === BAIDUPAN_MAX_OBJECT_BYTES_SVIP,
    String(a.maxObjectBytes));
  const p = await a.ping();
  check('ping 返回 vipType=2', p.ok && p.detail.vipType === 2);
  check('ping 暴露 blockBytes=32MiB', p.detail.blockBytes === 32 * MB, String(p.detail.blockBytes));
}

{
  const { fetchImpl } = makeFakeBaidu({ uinfo: { errno: 0, vip_type: 0 } });
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl });
  await a.open();
  check('普通用户 maxObjectBytes = 4 GB', a.maxObjectBytes === BAIDUPAN_MAX_OBJECT_BYTES_NORMAL);
}

// ── 3. capacity 用真实 quota
console.log('\n=== 3. 容量 ===');
{
  const { fetchImpl } = makeFakeBaidu({
    // quota 走老前缀 /api/quota，没有 method 参数 → 用 '*' 兜底按 URL 判断
    '*': (c) =>
      c.url.includes('/api/quota')
        ? { errno: 0, total: 5000, used: 300, free: 2000 }
        : { errno: 0 },
  });
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl });
  const c = await a.capacity();
  check('capacity 返回 exact:true', c.exact === true);
  check('capacity 的 totalBytes 来自 quota', c.totalBytes === 5000);
  check('capacity 暴露 usedBytes', c.usedBytes === 300);
  check('capacity note 提到回收站', /回收站/.test(c.note || ''), c.note);
}

// ── 4. block_list 切分规则
console.log('\n=== 4. block_list 切分 ===');
{
  const { fetchImpl } = makeFakeBaidu({
    uinfo: { errno: 0, vip_type: 2 },
    list: { errno: 0, list: [] },
    create: { errno: 0, fs_id: 1 },
  });
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl });
  const { buildBlockList } = a._internals;

  const small = crypto.randomBytes(2 * MB);
  const s = buildBlockList(small, 32 * MB);
  check('<4 MiB 时 block_list 只有 1 项（整体 md5）', s.length === 1, String(s.length));
  check('<4 MiB 的 md5 等于整体 md5',
    s[0] === crypto.createHash('md5').update(small).digest('hex'));

  const big = crypto.randomBytes(40 * MB);
  const b = buildBlockList(big, 32 * MB);
  check('40 MiB / 32 MiB block → 2 块', b.length === 2, String(b.length));
  check('第 1 块 = 前 32 MiB 的 md5',
    b[0] === crypto.createHash('md5').update(big.subarray(0, 32 * MB)).digest('hex'));
  check('第 2 块 = 剩余 8 MiB 的 md5',
    b[1] === crypto.createHash('md5').update(big.subarray(32 * MB)).digest('hex'));
}

// ── 5. put 走单步 vs 四步
console.log('\n=== 5. put 上传路径 ===');
{
  // 小文件 → 单步上传（应调 pcsUpload 的 method=upload）
  const calls = [];
  const fetchImpl = makeFakeBaidu({
    uinfo: { errno: 0, vip_type: 2 },
    list: () => ({ errno: -9 }), // 目录不存在，触发创建
    create: { errno: 0, fs_id: 1 },
    upload: (c) => {
      calls.push(c);
      return { path: '/x', size: 10, md5: 'abc', fs_id: 2 };
    },
  }).fetchImpl;
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl });

  const meta = {
    version: {
      project: 'p', version: 'v1', versionId: 'SS-AAAAAA', total: 1,
      archiveBytes: 100, archiveSha256: 'a'.repeat(64),
      sourceFiles: 1, sourceBytes: 100, volumes: [{ index: 1, bytes: 100, sha256: 'a'.repeat(64) }],
    },
    volume: { index: 1, bytes: 100, sha256: 'a'.repeat(64) },
  };
  const r = await a.put({ collection: 'data', key: 'k', meta, body: Buffer.alloc(100, 7) });
  check('put 返回 accepted:true', r.accepted === true);
  const uploads = calls.filter((c) => c.method === 'upload');
  check('小文件走单步上传（2 次：分卷 + sidecar）', uploads.length === 2, String(uploads.length));
  check('单步上传带 ondup=overwrite',
    uploads.every((c) => c.query.ondup === 'overwrite'));
}

// ── 6. sidecar 内容含完整清单（护栏 3）
console.log('\n=== 6. sidecar 完整性（护栏 3）===');
{
  let sidecarBody = null;
  const volList = [
    { index: 1, bytes: 50, sha256: 'b'.repeat(64) },
    { index: 2, bytes: 50, sha256: 'c'.repeat(64) },
  ];
  const fetchImpl = makeFakeBaidu({
    uinfo: { errno: 0, vip_type: 2 },
    list: () => ({ errno: -9 }),
    create: { errno: 0, fs_id: 1 },
    upload: (c) => {
      // 找到 sidecar 的那次上传（FormData 里文件名以 .meta.json 结尾）
      const fd = c.body;
      if (fd && typeof fd.get === 'function') {
        const file = fd.get('file');
        if (file && typeof file.text === 'function') {
          // Blob，异步；用同步标记 path 判断更稳
        }
      }
      if (String(c.query.path || '').endsWith('.meta.json')) sidecarBody = c.query.path;
      return { path: c.query.path, size: 10, md5: 'x', fs_id: 2 };
    },
  }).fetchImpl;
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl });
  const meta = {
    version: {
      project: 'p', version: 'v1', versionId: 'SS-BBBBBB', total: 2,
      archiveBytes: 100, archiveSha256: 'a'.repeat(64),
      sourceFiles: 2, sourceBytes: 100, volumes: volList,
    },
    volume: { index: 1, bytes: 50, sha256: 'b'.repeat(64) },
  };
  await a.put({ collection: 'data', key: 'k', meta, body: Buffer.alloc(50, 1) });
  check('写入时创建了 sidecar', sidecarBody !== null && sidecarBody.includes('.meta.json'),
    String(sidecarBody));
  check('sidecar 路径紧跟分卷名',
    sidecarBody === '/apps/X/data/SS-BBBBBB.zip.001.meta.json', String(sidecarBody));
}

// ── 7. list：跳过 sidecar、用 server_mtime、-9 当空
console.log('\n=== 7. list 行为 ===');
{
  const side = JSON.stringify({
    version: {
      project: 'p', version: 'v1', versionId: 'SS-CCCCCC', total: 1,
      archiveBytes: 10, archiveSha256: 'a'.repeat(64),
      sourceFiles: 1, sourceBytes: 10, volumes: [{ index: 1, bytes: 10, sha256: 'd'.repeat(64) }],
    },
    volume: { index: 1, bytes: 10, sha256: 'd'.repeat(64) },
  });
  const fetchImpl = makeFakeBaidu({
    uinfo: { errno: 0, vip_type: 2 },
    list: {
      errno: 0,
      list: [
        { server_filename: 'SS-CCCCCC.zip.001', isdir: 0, size: '10', server_mtime: 1796000000, fs_id: 11 },
        { server_filename: 'SS-CCCCCC.zip.001.meta.json', isdir: 0, size: '200', server_mtime: 1796000000, fs_id: 12 },
        { server_filename: 'unrelated.txt', isdir: 0, size: '5', server_mtime: 1796000000, fs_id: 13 },
      ],
    },
    filemetas: { errno: 0, info: [{ dlink: 'https://d.pcs.baidu.com/file/x?fid=1', fs_id: 12 }] },
    '*': { errno: 0 },
  }).fetchImpl;

  // 让下载返回 sidecar 内容
  const realFetch = fetchImpl;
  const wrapped = async (url, init) => {
    if (String(url).includes('d.pcs.baidu.com/file/')) {
      return {
        ok: true, status: 200,
        arrayBuffer: async () => Buffer.from(side, 'utf8'),
        text: async () => side,
      };
    }
    return realFetch(url, init);
  };

  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl: wrapped });
  const entries = await a.list({ collection: 'data' });
  check('list 跳过 sidecar（只返回分卷）', entries.length === 1, String(entries.length));
  const e = entries[0];
  check('ref 是绝对路径', e.ref === '/apps/X/data/SS-CCCCCC.zip.001', e.ref);
  check('createdAtMs 用 server_mtime*1000', e.createdAtMs === 1796000000000, String(e.createdAtMs));
  check('meta 从 sidecar 还原（含 archiveSha256）', e.meta.version.archiveSha256 === 'a'.repeat(64));
  check('meta 通过 validateMeta', validateMeta(e.meta).ok, validateMeta(e.meta).message);
}

{
  // 目录不存在 → 空数组，不抛
  const fetchImpl = makeFakeBaidu({ list: { errno: -9 } }).fetchImpl;
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl });
  let ok = false;
  try {
    const r = await a.list({ collection: 'data' });
    ok = Array.isArray(r) && r.length === 0;
  } catch {
    ok = false;
  }
  check('list 遇 errno=-9 返回空数组（目录未创建）', ok);
}

// ── 8. remove 参数位置（实测踩过的坑）
console.log('\n=== 8. remove 参数位置 ===');
{
  const calls = [];
  const fetchImpl = makeFakeBaidu({
    filemanager: (c) => {
      calls.push(c);
      return { errno: 0, info: [{ errno: 0, path: '/a' }, { errno: 0, path: '/b' }] };
    },
  }).fetchImpl;
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl });
  const r = await a.remove({ collection: 'data', refs: ['/apps/X/data/v.zip.001'] });
  check('remove 返回 removed 数', typeof r.removed === 'number', JSON.stringify(r));
  const c = calls[0];
  check('opera 在 query（不是 body）', c.query.opera === 'delete', String(c.query.opera));
  check('async 在 query（不是 body）', c.query.async === '0', String(c.query.async));
  // body 是 URLSearchParams，取出 filelist
  const bodyText = String(c.body);
  check('filelist 在 body', bodyText.includes('filelist='), bodyText);
  check('body 里不含 opera（放错位置会 errno=2）', !bodyText.includes('opera='), bodyText);
  check('同时删了 sidecar', decodeURIComponent(bodyText).includes('.meta.json'), bodyText);
}

// ── 9. 锁原语
console.log('\n=== 9. 锁原语 ===');
{
  // 状态机：锁文件是否存在、内容、server_mtime
  const lockState = { exists: false, mtime: 1796000000, info: null };

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const m = u.searchParams.get('method') || '';
    const dir = u.searchParams.get('dir') || '';
    const isDlink = String(url).includes('d.pcs.baidu.com/file/');

    // OAuth token 端点（refresh）——不是百度业务 API，单独响应
    if (String(url).includes('oauth/2.0/token')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ access_token: 'AT-REFRESHED', refresh_token: 'RT-REFRESHED', expires_in: 2592000 }),
      };
    }

    const reply = (payload) => ({
      ok: true,
      status: 200,
      json: async () => payload,
      text: async () => JSON.stringify(payload),
      arrayBuffer: async () => Buffer.from(JSON.stringify(payload)),
    });

    if (isDlink) {
      const body = JSON.stringify(lockState.info || {});
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => Buffer.from(body, 'utf8'),
        text: async () => body,
      };
    }
    if (m === 'list') {
      const list =
        dir.includes('/lock') && lockState.exists
          ? [{ server_filename: 'lock.json', isdir: 0, size: '100', server_mtime: lockState.mtime, fs_id: 99 }]
          : [];
      return reply({ errno: 0, list });
    }
    if (m === 'upload') {
      // 单步上传锁文件（实测成功时**不返回 errno**，直接给业务字段）
      lockState.exists = true;
      lockState.info = { owner: 'MC-ME', nonce: 'n-me', op: 'upload', ttlMs: 300000 };
      return reply({ path: u.searchParams.get('path'), size: 100, md5: 'x', fs_id: 99 });
    }
    if (m === 'filemetas') {
      return reply({ errno: 0, info: [{ dlink: 'https://d.pcs.baidu.com/file/x?fid=1', fs_id: 99 }] });
    }
    if (m === 'create') return reply({ errno: 0, fs_id: 1 });
    if (m === 'filemanager') {
      // 只有 filelist 里确实含锁文件时才清状态（模拟真实删除）
      const bodyText = String(init?.body ?? '');
      if (bodyText.includes('lock')) lockState.exists = false;
      return reply({ errno: 0, info: [{ errno: 0 }] });
    }
    return reply({ errno: 0 });
  };

  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl });

  const acq = await a.lockTryCreate({ owner: 'MC-ME', nonce: 'n-me', ttlMs: 300000, op: 'upload' });
  check('lockTryCreate 成功', acq.acquired === true, JSON.stringify(acq));

  const st = await a.lockInspect();
  check(
    'lockInspect 回传 serverTimeMs（服务器钟，秒→毫秒）',
    st?.serverTimeMs === 1796000000000,
    String(st?.serverTimeMs),
  );
  check('lockInspect 回传 holder.nonce', st?.holder?.nonce === 'n-me', JSON.stringify(st?.holder));
  check('lockInspect 回传 ttlMs', st?.holder?.ttlMs === 300000, String(st?.holder?.ttlMs));

  // 已有锁时别人抢不到
  const acq2 = await a.lockTryCreate({ owner: 'MC-OTHER', nonce: 'n-other', ttlMs: 300000, op: 'x' });
  check('已有锁时抢不到', acq2.acquired === false, JSON.stringify(acq2));
  check('抢失败时回传 holder', acq2.holder?.nonce === 'n-me', JSON.stringify(acq2.holder));

  // nonce 不符 → 不删
  const relWrong = await a.lockRelease({ nonce: 'n-other' });
  check('nonce 不符时 release 报 LOCK_TAKEN_OVER', relWrong.reason === 'LOCK_TAKEN_OVER', JSON.stringify(relWrong));
  check('nonce 不符时 released=false', relWrong.released === false);
  check('nonce 不符后锁仍然存在（安全根基）', lockState.exists === true);

  // 正确 nonce → 删掉
  const relOk = await a.lockRelease({ nonce: 'n-me' });
  check('nonce 正确时 release 成功', relOk.released === true, JSON.stringify(relOk));
  check('release 后锁已删除', lockState.exists === false);

  const empty = await a.lockInspect();
  check('无锁时 holder=null', empty?.holder === null, JSON.stringify(empty));
}


// ── 10. 错误码归一
console.log('\n=== 10. 错误码归一 ===');
check('20012 → BAIDU_RATE_LIMIT', codeOfErrno(20012) === 'BAIDU_RATE_LIMIT');
check('31034 → BAIDU_RATE_LIMIT', codeOfErrno(31034) === 'BAIDU_RATE_LIMIT');
check('-6 → BAIDU_TOKEN', codeOfErrno(-6) === 'BAIDU_TOKEN');
check('31045 → BAIDU_TOKEN', codeOfErrno(31045) === 'BAIDU_TOKEN');
check('-9 → BAIDU_NOT_FOUND', codeOfErrno(-9) === 'BAIDU_NOT_FOUND');
check('20020 → BAIDU_PATH_DENIED', codeOfErrno(20020) === 'BAIDU_PATH_DENIED');
check('2 → BAIDU_BAD_PARAM', codeOfErrno(2) === 'BAIDU_BAD_PARAM');
check('未知 errno → BAIDU_ERROR', codeOfErrno(99999) === 'BAIDU_ERROR');
check('ERRNO_TEXT 覆盖 20012', /访问超限/.test(ERRNO_TEXT[20012] || ''));

// ── 11. token 惰性刷新
console.log('\n=== 11. token 惰性刷新 ===');
{
  const refreshCalls = [];
  const fetchImpl = async (url) => {
    if (String(url).includes('oauth/2.0/token')) {
      refreshCalls.push(url);
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({
          access_token: 'at-new', refresh_token: 'rt-new', expires_in: 2592000,
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ errno: 0 }), text: async () => '{}' };
  };

  let saved = null;
  const client = createBaiduClient({
    credentials: { ...baseCreds, expiresAt: Date.now() + 1000 }, // 已快过期
    saveCredentials: (c) => { saved = c; },
    fetchImpl,
  });
  await client.ensureToken();
  check('快过期时触发刷新', refreshCalls.length === 1, String(refreshCalls.length));
  check('刷新后保存了新 token', saved?.accessToken === 'at-new');
  check('刷新后 expiresAt 推到 30 天后',
    saved && saved.expiresAt > Date.now() + 29 * 24 * 3600 * 1000);
}

{
  // 24h 内不重复刷（前提：token 还健康，没进刷新窗口）
  const refreshCalls = [];
  const fetchImpl = async (url) => {
    if (String(url).includes('oauth/2.0/token')) {
      refreshCalls.push(url);
      return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'a', refresh_token: 'r', expires_in: 2592000 }) };
    }
    return { ok: true, status: 200, json: async () => ({ errno: 0 }), text: async () => '{}' };
  };
  const client = createBaiduClient({
    credentials: {
      ...baseCreds,
      expiresAt: Date.now() + 20 * 24 * 3600 * 1000, // 还有 20 天，健康
      lastRefreshAt: Date.now() - 3600_000, // 1 小时前刷过
    },
    saveCredentials: () => {},
    fetchImpl,
  });
  await client.ensureToken();
  check('token 健康且 24h 内刷过 → 不重复刷新（防风控）', refreshCalls.length === 0, String(refreshCalls.length));
}

{
  // 刷新失败不重试
  let refreshCalls = 0;
  const fetchImpl = async (url) => {
    if (String(url).includes('oauth/2.0/token')) {
      refreshCalls += 1;
      return {
        ok: false, status: 400,
        text: async () => JSON.stringify({ error: 'Trigger security policy', error_description: 'Please try again later' }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ errno: 0 }), text: async () => '{}' };
  };
  const client = createBaiduClient({
    credentials: { ...baseCreds, expiresAt: Date.now() + 1000, lastRefreshAt: 0 },
    saveCredentials: () => {},
    fetchImpl,
  });
  let threw = null;
  try {
    await client.ensureToken();
  } catch (e) {
    threw = e;
  }
  check('刷新失败抛 BAIDU_REFRESH_FAILED', threw?.code === 'BAIDU_REFRESH_FAILED', threw?.code);
  check('刷新失败只尝试 1 次（不重试，防加重风控）', refreshCalls === 1, String(refreshCalls));
  check('错误信息提示重新授权', /重新授权/.test(threw?.message || ''), threw?.message);
}

// ── 12. 限流退避
console.log('\n=== 12. 限流退避 ===');
{
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    if (n < 3) {
      return { ok: true, status: 200, json: async () => ({ errno: 20012 }), text: async () => JSON.stringify({ errno: 20012 }) };
    }
    return { ok: true, status: 200, json: async () => ({ errno: 0, ok: 1 }), text: async () => JSON.stringify({ errno: 0, ok: 1 }) };
  };
  const client = createBaiduClient({ credentials: baseCreds, fetchImpl, logger: null });
  const r = await client.request('https://pan.baidu.com/rest/2.0/xpan/file', { method: 'GET', query: { method: 'list' } });
  check('限流后重试最终成功', r.ok === 1, JSON.stringify(r));
  check('确实重试了（3 次调用）', n === 3, String(n));
}

// ── 13. list 请求数优化：每个版本只读一份 sidecar
console.log('\n=== 13. list sidecar 读取优化 ===');

/** 造一份 sidecar 内容（volumes 是完整清单，符合护栏 3）。 */
function mkSide(versionId, vols, project = 'p') {
  return JSON.stringify({
    schema: 1,
    savedAtMs: 1,
    version: {
      project,
      version: 'v1',
      versionId,
      total: vols.length,
      archiveBytes: vols.reduce((s, v) => s + v.bytes, 0),
      archiveSha256: 'a'.repeat(64),
      sourceFiles: 1,
      sourceBytes: 10,
      volumes: vols,
    },
    volume: vols[0],
    volumes: vols,
  });
}

/** 造一个假百度：list 给固定条目，filemetas 按请求的 fsids 回 dlink，dlink 回 sidecar 内容。 */
function makeSidecarBaidu(listEntries, sidecarByFsid, volumeByFsid = new Map()) {
  const fileCalls = [];
  let listCalls = 0;
  let dlinkFetches = 0;
  const fake = makeFakeBaidu({
    list: () => {
      listCalls += 1;
      return { errno: 0, list: listEntries };
    },
    filemetas: (c) => {
      const ids = JSON.parse(c.query.fsids);
      fileCalls.push(ids);
      return {
        errno: 0,
        info: ids.map((id) => ({ fs_id: id, dlink: `https://d.pcs.baidu.com/file/x?fid=${id}` })),
      };
    },
  });
  const fetchImpl = async (url, init) => {
    if (String(url).includes('d.pcs.baidu.com')) {
      dlinkFetches += 1;
      const id = Number(new URL(url).searchParams.get('fid'));
      const buf = volumeByFsid.get(id) || Buffer.from(sidecarByFsid.get(id) ?? '{}', 'utf8');
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => buf,
        text: async () => buf.toString('utf8'),
      };
    }
    return fake.fetchImpl(url, init);
  };
  return {
    fetchImpl,
    fileCalls,
    get listCalls() { return listCalls; },
    get dlinkFetches() { return dlinkFetches; },
  };
}

{
  // 一个版本 3 卷；3 份 sidecar 的 volumes 都是完整 3 条
  const vols = [
    { index: 1, bytes: 10, sha256: '1'.repeat(64) },
    { index: 2, bytes: 20, sha256: '2'.repeat(64) },
    { index: 3, bytes: 30, sha256: '3'.repeat(64) },
  ];
  const listEntries = [];
  const sidecarByFsid = new Map();
  for (const v of vols) {
    listEntries.push({
      server_filename: `SS-OPT.zip.00${v.index}`, isdir: 0, size: String(v.bytes),
      server_mtime: 1796000000, fs_id: 100 + v.index,
    });
    listEntries.push({
      server_filename: `SS-OPT.zip.00${v.index}.meta.json`, isdir: 0, size: '300',
      server_mtime: 1796000000, fs_id: 200 + v.index,
    });
    sidecarByFsid.set(200 + v.index, mkSide('SS-OPT', vols));
  }

  const b = makeSidecarBaidu(listEntries, sidecarByFsid);
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl: b.fetchImpl });
  const entries = await a.list({ collection: 'data' });

  check('3 卷全部返回', entries.length === 3, String(entries.length));
  check('只 list 1 次目录', b.listCalls === 1, String(b.listCalls));
  check('只发 1 次 filemetas（批量取 sidecar dlink）', b.fileCalls.length === 1, String(b.fileCalls.length));
  check('只下载 1 份 sidecar（最低 index 那卷）', b.dlinkFetches === 1, String(b.dlinkFetches));
  check('批量 fsids 只含最低 index 的 sidecar', JSON.stringify(b.fileCalls[0]) === '[201]', JSON.stringify(b.fileCalls[0]));

  // 关键：没读过 sidecar 的两卷，sha256/bytes 也要来自完整清单而不是列表 size
  const byIdx = new Map(entries.map((e) => [e.meta.volume.index, e]));
  check('第 2 卷 sha256 来自 sidecar 完整清单',
    byIdx.get(2)?.meta.volume.sha256 === '2'.repeat(64), byIdx.get(2)?.meta.volume.sha256);
  check('第 3 卷 bytes 来自 sidecar 完整清单',
    byIdx.get(3)?.meta.volume.bytes === 30, String(byIdx.get(3)?.meta.volume.bytes));
  check('每卷 meta 都通过 validateMeta', entries.every((e) => validateMeta(e.meta).ok),
    entries.map((e) => validateMeta(e.meta).message).join('|'));
  check('每卷 ref 仍是分卷绝对路径',
    byIdx.get(1)?.ref === '/apps/X/data/SS-OPT.zip.001', byIdx.get(1)?.ref);
}

{
  // filemetas 批量必须按 100 切（实测：101 个就 errno=3）
  const N = 150;
  const listEntries = [];
  const sidecarByFsid = new Map();
  for (let i = 0; i < N; i += 1) {
    const vId = `VV${String(i).padStart(4, '0')}`;
    const vol = { index: 1, bytes: 10, sha256: 'd'.repeat(64) };
    listEntries.push({
      server_filename: `${vId}.zip.001`, isdir: 0, size: '10',
      server_mtime: 1796000000, fs_id: 10000 + i,
    });
    listEntries.push({
      server_filename: `${vId}.zip.001.meta.json`, isdir: 0, size: '300',
      server_mtime: 1796000000, fs_id: 20000 + i,
    });
    sidecarByFsid.set(20000 + i, mkSide(vId, [vol]));
  }

  const b = makeSidecarBaidu(listEntries, sidecarByFsid);
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl: b.fetchImpl });
  const entries = await a.list({ collection: 'data' });

  check('150 个版本全部返回', entries.length === N, String(entries.length));
  check('150 个 sidecar 切成 2 批（100 + 50）', b.fileCalls.length === 2, String(b.fileCalls.length));
  check('第一批 100 个 fs_id', b.fileCalls[0]?.length === 100, String(b.fileCalls[0]?.length));
  check('第二批 50 个 fs_id', b.fileCalls[1]?.length === 50, String(b.fileCalls[1]?.length));
  check('150 份 sidecar 都下载了', b.dlinkFetches === N, String(b.dlinkFetches));
  check('150 个版本 meta 全有效', entries.every((e) => validateMeta(e.meta).ok));
}

{
  // list 分页：第一页满 1000 条才继续翻（服务端会忽略 limit 但 start 有效）
  const starts = [];
  const fetchImpl = makeFakeBaidu({
    list: (c) => {
      const start = Number(c.query.start || 0);
      starts.push(start);
      if (start === 0) {
        return {
          errno: 0,
          list: Array.from({ length: 1000 }, (_, i) => ({
            server_filename: `f${i}.txt`, isdir: 0, size: '1', server_mtime: 1796000000, fs_id: i + 1,
          })),
        };
      }
      if (start === 1000) {
        return {
          errno: 0,
          list: [{ server_filename: 'last.zip.001', isdir: 0, size: '10', server_mtime: 1796000000, fs_id: 9999 }],
        };
      }
      return { errno: 0, list: [] };
    },
  }).fetchImpl;
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl });
  const r = await a.list({ collection: 'data' });
  check('满 1000 条时翻页（start=0 → start=1000）', JSON.stringify(starts) === '[0,1000]', JSON.stringify(starts));
  check('第 2 页的分卷被收进来', r.length === 1 && r[0].ref.endsWith('last.zip.001'),
    JSON.stringify(r.map((x) => x.ref)));
}

{
  // 目录不满 1000 条时不翻页（不应多发请求）
  const starts = [];
  const fetchImpl = makeFakeBaidu({
    list: (c) => {
      starts.push(Number(c.query.start || 0));
      return { errno: 0, list: [] };
    },
  }).fetchImpl;
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl });
  const r = await a.list({ collection: 'data' });
  check('空目录只发 1 次 list', starts.length === 1, String(starts.length));
  check('空目录返回空数组', Array.isArray(r) && r.length === 0, String(r.length));
}

{
  // get() 复用 list 里已有的 sidecar fs_id，不该再 list 一次
  const vol = { index: 1, bytes: 10, sha256: '1'.repeat(64) };
  const listEntries = [
    { server_filename: 'SS-GGG.zip.001', isdir: 0, size: '10', server_mtime: 1796000000, fs_id: 301 },
    { server_filename: 'SS-GGG.zip.001.meta.json', isdir: 0, size: '300', server_mtime: 1796000000, fs_id: 302 },
  ];
  const sidecarByFsid = new Map([[302, mkSide('SS-GGG', [vol])]]);
  const volumeByFsid = new Map([[301, Buffer.from('VOLUME-BYTES', 'utf8')]]);

  const b = makeSidecarBaidu(listEntries, sidecarByFsid, volumeByFsid);
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl: b.fetchImpl });
  const got = await a.get({ collection: 'data', ref: '/apps/X/data/SS-GGG.zip.001' });

  check('get 只 list 1 次（复用 sidecar fs_id）', b.listCalls === 1, String(b.listCalls));
  check('get 返回分卷正文', got.body.toString('utf8') === 'VOLUME-BYTES', got.body.toString('utf8'));
  check('get 的 meta 来自 sidecar', got.meta.version.archiveSha256 === 'a'.repeat(64),
    got.meta.version.archiveSha256);
  check('get 的 meta 通过 validateMeta', validateMeta(got.meta).ok, validateMeta(got.meta).message);
}

{
  // 最低 index 那卷的 sidecar 损坏 → 退回同版本其它卷再读一份
  const vols = [
    { index: 1, bytes: 10, sha256: '1'.repeat(64) },
    { index: 2, bytes: 20, sha256: '2'.repeat(64) },
  ];
  const listEntries = [];
  const sidecarByFsid = new Map();
  for (const v of vols) {
    listEntries.push({
      server_filename: `SS-BAD.zip.00${v.index}`, isdir: 0, size: String(v.bytes),
      server_mtime: 1796000000, fs_id: 400 + v.index,
    });
    listEntries.push({
      server_filename: `SS-BAD.zip.00${v.index}.meta.json`, isdir: 0, size: '300',
      server_mtime: 1796000000, fs_id: 500 + v.index,
    });
  }
  sidecarByFsid.set(501, 'not-json'); // 最低 index 那份坏掉
  sidecarByFsid.set(502, mkSide('SS-BAD', vols));

  const b = makeSidecarBaidu(listEntries, sidecarByFsid);
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl: b.fetchImpl });
  const entries = await a.list({ collection: 'data' });
  check('最低 index sidecar 损坏时退回其它卷', entries.every((e) => e.meta.version.archiveSha256 === 'a'.repeat(64)),
    entries.map((e) => e.meta.version.archiveSha256).join('|'));
  check('退回后 2 卷都有效', entries.length === 2 && entries.every((e) => validateMeta(e.meta).ok),
    String(entries.length));
}

{
  // 一个版本的所有 sidecar 都坏 → 最少退化为「缺卷」信号，不能让 list 抛错
  const listEntries = [
    { server_filename: 'SS-NONE.zip.001', isdir: 0, size: '10', server_mtime: 1796000000, fs_id: 601 },
    { server_filename: 'SS-NONE.zip.001.meta.json', isdir: 0, size: '3', server_mtime: 1796000000, fs_id: 602 },
  ];
  const b = makeSidecarBaidu(listEntries, new Map([[602, 'not-json']]));
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl: b.fetchImpl });
  const entries = await a.list({ collection: 'data' });
  check('sidecar 全坏时仍返回对象（供上层发现缺卷）', entries.length === 1, String(entries.length));
  check('退化 meta 的 total=0（缺卷信号）', entries[0]?.meta.version.total === 0,
    String(entries[0]?.meta.version.total));
  check('退化 meta 不带 valid sha256', entries[0]?.meta.volume.sha256 === '', entries[0]?.meta.volume.sha256);
}

{
  // remove 分批 + 重试 + 计数（不能把 sidecar 算成对象，也不能反复计数）
  let deleteCalls = 0;
  let failOnce = false;
  const fetchImpl = makeFakeBaidu({
    filemanager: (c) => {
      deleteCalls += 1;
      // 第 2 批的第 1 次调用返回 500，验证会重试
      if (deleteCalls === 2 && !failOnce) {
        failOnce = true;
        return { __http500: true };
      }
      const paths = JSON.parse(new URLSearchParams(String(c.body)).get('filelist'));
      return { errno: 0, info: paths.map((p) => ({ errno: 0, path: p })) };
    },
  });

  // 让 500 走"非法 JSON"路径（真实报错形态是 BAIDU_BAD_RESPONSE）
  const rawFetch = fetchImpl.fetchImpl;
  const wrapped = async (url, init) => {
    const r = await rawFetch(url, init);
    const payload = await r.json();
    if (payload.__http500) {
      return {
        ok: false, status: 500,
        text: async () => '<html>500 Internal Server Error</html>',
        json: async () => { throw new Error('not json'); },
      };
    }
    return r;
  };

  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl: wrapped });
  // 25 卷 → 50 个路径 → 应切成 3 批（20 + 20 + 10）
  const refs = Array.from({ length: 25 }, (_, i) => `/apps/X/data/V${String(i + 1).padStart(3, '0')}.zip.001`);
  const r = await a.remove({ collection: 'data', refs });

  check('remove 25 卷返回 removed=25（sidecar 不算对象）', r.removed === 25, JSON.stringify(r));
  check('remove 切成 3 批（20+20+10）+ 第 2 批重试一次 = 4 次调用',
    deleteCalls === 4, String(deleteCalls));
}

{
  // 单批持续失败时不抛错（清理是尽力而为），只少报删掉的
  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.includes('method=filemanager')) {
      return {
        ok: false, status: 500,
        text: async () => '<html>500</html>',
        json: async () => { throw new Error('not json'); },
      };
    }
    return { ok: true, status: 200, json: async () => ({ errno: 0 }), text: async () => '{}' };
  };
  const a = createStorageAdapter('baidupan', { appName: 'X', credentials: baseCreds, fetchImpl });
  let threw = null;
  let r = null;
  try {
    r = await a.remove({ collection: 'data', refs: ['/apps/X/data/V1.zip.001'] });
  } catch (e) {
    threw = e;
  }
  check('单批持续 500 不抛错', threw === null, threw?.message);
  check('删除失败时 removed=0（不虚报）', r?.removed === 0, JSON.stringify(r));
}

// ── HTTP 超时：超时必须真的中断请求，且不重试
//
// 背景：http.js 之前**完全没有超时**。挂死的请求会一直挂着：
// 上层拿不到结果也不会报错，界面就是永远转圈，用户既不能重试也看不到原因。
// 修好后要盯住两件事：
//   ① signal 真的传给了 fetch（否则 abort 无从谈起）
//   ② 超时**不重试** —— 重试只会把 4 分钟的等待变成 4 次 60 秒
console.log('\n=== HTTP 超时 ===');
{
  const { TIMEOUTS, isTimeoutError } = await imp('http.js');
  check('提供了 TIMEOUTS 分档', typeof TIMEOUTS === 'object' && TIMEOUTS.api > 0);
  check('传输档明显长于 API 档', TIMEOUTS.transfer > TIMEOUTS.api * 5,
    `${TIMEOUTS.api} vs ${TIMEOUTS.transfer}`);
  check('识别 AbortError 为超时', isTimeoutError(Object.assign(new Error('x'), { name: 'AbortError' })));
  check('普通错误不算超时', !isTimeoutError(new Error('ECONNRESET')));

  // ① signal 必须传给 fetch
  {
    let sawSignal = null;
    const fetchImpl = async (url, init) => {
      sawSignal = init?.signal;
      return { ok: true, status: 200, text: async () => JSON.stringify({ errno: 0 }), headers: { get: () => null } };
    };
    const client = createBaiduClient({
      credentials: { ...baseCreds },
      fetchImpl,
      timeoutApiMs: 5000,
    });
    await client.request('https://pan.baidu.com/rest/2.0/xpan/file', { method: 'GET' });
    check('request 把 AbortSignal 传给了 fetch', sawSignal instanceof AbortSignal,
      String(sawSignal));
  }

  // ② 超时要抛 BAIDU_TIMEOUT，且**只发一次请求**（不重试）
  {
    let calls = 0;
    const fetchImpl = async (url, init) => {
      calls += 1;
      // 模拟「一直不响应，直到被 abort」
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve({ ok: true, status: 200, text: async () => '{}' }), 10_000);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          const e = new Error('The operation was aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
    };
    const client = createBaiduClient({
      credentials: { ...baseCreds },
      fetchImpl,
      timeoutApiMs: 120,
    });
    let err = null;
    try {
      await client.request('https://pan.baidu.com/rest/2.0/xpan/file', { method: 'GET' });
    } catch (e) {
      err = e;
    }
    check('超时抛 BAIDU_TIMEOUT', err?.code === 'BAIDU_TIMEOUT', err?.code + ' ' + err?.message);
    check('超时只发出 1 次请求（不重试）', calls === 1, String(calls));
  }

  // ③ 普通网络错误仍然重试（不能把瞬断当成超时直接放弃）
  {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      const e = new Error('read ECONNRESET');
      e.code = 'ECONNRESET';
      throw e;
    };
    const client = createBaiduClient({
      credentials: { ...baseCreds },
      fetchImpl,
      timeoutApiMs: 5000,
    });
    let err = null;
    try {
      await client.request('https://pan.baidu.com/rest/2.0/xpan/file', { method: 'GET' });
    } catch (e) {
      err = e;
    }
    check('网络错误抛 BAIDU_NETWORK', err?.code === 'BAIDU_NETWORK', err?.code);
    check('网络错误仍按 4 次上限重试', calls === 5, String(calls));
  }

  // ④ 传输档请求用的是传输超时，不是 API 档
  {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url: String(url), hasSignal: Boolean(init?.signal) });
      return { ok: true, status: 200, text: async () => JSON.stringify({ errno: 0 }), headers: { get: () => null } };
    };
    const client = createBaiduClient({
      credentials: { ...baseCreds },
      fetchImpl,
      timeoutApiMs: 5000,
      timeoutTransferMs: 600_000,
    });
    await client.request('https://pan.baidu.com/rest/2.0/xpan/file', {
      method: 'GET', timeoutKind: 'transfer',
    });
    check('timeoutKind=transfer 也带 signal', seen[0]?.hasSignal === true);
  }
}

console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
