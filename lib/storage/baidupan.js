// 存储适配器：baidupan（百度网盘开放平台）。
//
// 与 qqmail 的根本差异：
//   · qqmail 是「长连接 + 会话」，靠 IMAP 的状态机；
//     baidupan 是「无状态 HTTP + OAuth」，每次请求自带 token。
//   · qqmail 的单对象上限是硬约束（51 MiB），所以分卷要小；
//     baidupan 的瓶颈是**请求数**与带宽，所以分卷要大（1 GiB）。
//   · qqmail 删信即释放空间；baidupan 删除进回收站、容量不立即释放。
//
// ── 实测依据（2026-11-30，真实 SVIP 账号）──────────────────────────
// 详细数据见 docs/baidu-pan-live-test-results.md，这里只列影响实现的：
//
//   · 频率配额宽松：并发 100 次零失败，4 次/秒 ≈ 1.4 万次/小时
//   · 32 MiB block 生效（SVIP）；普通用户固定 4 MiB
//   · filemetas 返回 `info` 数组（文档说 list —— 错的）
//   · filemanager 的 opera/async 必须放 **query**，filelist 放 body（放错报 errno=2）
//   · `/apps/{appname}` 只约束写；list 能列全盘
//   · 应用目录首次写入才创建，list 遇 errno=-9 要当空数组
//   · 云端 md5 连 32 位 hex 都不是（含字母 i）→ **绝不能用于校验**
//   · dlink 不含 access_token，需手动拼；Range 支持 206
//
// ── 契约三条硬性要求 ───────────────────────────────────────────────
// 1. meta 随每个对象走 → 旁挂 sidecar `<分卷>.meta.json`，内容含**完整**版本清单
// 2. lockInspect() 必须回传 serverTimeMs → 用目录的 server_mtime
// 3. ref 只在一次会话内有效 → 这里用绝对路径（天然稳定，但仍不跨会话假设）

import path from 'node:path';
import crypto from 'node:crypto';
import { COLLECTIONS } from './adapter.js';
import { createBaiduClient, BAIDU_API, BAIDU_UA } from '../http.js';

/**
 * 分卷大小：1 GiB。
 *
 * 依据（实测 + 推算，见 requirements TC-1）：
 *   · 配额实测 1.4 万次/小时，1 GiB 卷 + 4 MiB block ≈ 259 次/GiB，完全可以承受
 *   · 1 GiB 是 4 MiB 与 32 MiB 的整数倍，天然无块浪费
 *   · 传输路径还有 1× 内存放大（put 传完整 Buffer），2 GiB 会紧张
 *   · 相比 40 MiB 卷：SVIP 侧请求数从 129 降到 35（73%），sidecar 数降到 1/26
 */
export const BAIDUPAN_VOLUME_BYTES = 1024 * 1024 * 1024;

/** 单文件硬上限（SVIP 20 GB / 普通 4 GB），运行时按 vipType 取值。 */
export const BAIDUPAN_MAX_OBJECT_BYTES_SVIP = 20 * 1024 * 1024 * 1024;
export const BAIDUPAN_MAX_OBJECT_BYTES_NORMAL = 4 * 1024 * 1024 * 1024;

/** block 大小：SVIP 32 MiB、其余 4 MiB（普通用户是固定 4 MiB，不能调大）。 */
const BLOCK_BYTES_SVIP = 32 * 1024 * 1024;
const BLOCK_BYTES_NORMAL = 4 * 1024 * 1024;

/** 单次分片上传不能小于 4 MiB（31299 只约束第一块）。 */
const MIN_FIRST_BLOCK = 4 * 1024 * 1024;

/** 小于这个大小的文件走单步上传，避免分片流程。 */
const SINGLE_UPLOAD_THRESHOLD = 4 * 1024 * 1024;

/** sidecar 后缀。 */
const META_SUFFIX = '.meta.json';

/**
 * 锁文件名。**全局唯一一个**，不允许按 nonce 分文件。
 *
 * ⚠️ 这是互斥的根基：如果每个持有者写自己名字的文件（lock-<nonce>.json），
 *    不同机器永不冲突，锁就完全失效了。互斥必须落在「同一个文件名」上。
 */
const LOCK_FILE_NAME = 'lock.json';

/** 分卷文件名：<versionId>.zip.001 */
const VOLUME_RE = /^(.+)\.zip\.(\d{3,})$/;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

/** 把 JS 对象编码进 URLSearchParams（数组/对象转 JSON 字符串）。 */
function encodeFields(fields) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    p.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  return p;
}

/**
 * 创建一个 baidupan adapter。
 *
 * @param opts.credentials  { appKey, appSecret, accessToken, refreshToken, expiresAt, lastRefreshAt }
 * @param opts.saveCredentials (next) => void
 * @param opts.logger
 * @param opts.appName      应用名（/apps/{appName}），必须显式传入
 * @param opts.folderPrefix 目录前缀，测试用 'Testing-'，生产为空
 * @param opts.fetchImpl    可注入，便于测试
 */
export function createBaidupanAdapter(opts = {}) {
  const { logger, appName } = opts;
  if (!appName || typeof appName !== 'string') {
    throw new Error('baidupan adapter 需要 appName（/apps/{appName} 里的应用名）');
  }

  const prefix = String(opts.folderPrefix || '').trim();
  if (prefix && !/^[A-Za-z0-9-]+$/.test(prefix)) {
    throw new Error(`非法 folderPrefix：${prefix}（只允许字母、数字、连字符）`);
  }

  /** 应用根目录。平台规定第三方应用只能有这一个目录。 */
  const APP_ROOT = `/apps/${appName}`;

  /** collection → 子目录（嵌套，不是平级——百度只给一个 /apps/{app}）。 */
  const DIR_OF = Object.freeze({
    data: `${APP_ROOT}/${prefix}data`,
    config: `${APP_ROOT}/${prefix}config`,
  });
  const LOCK_DIR = `${APP_ROOT}/${prefix}lock`;
  /** 锁文件的绝对路径（唯一一个）。 */
  const LOCK_FILE = `${LOCK_DIR}/${LOCK_FILE_NAME}`;

  const client = createBaiduClient({
    credentials: opts.credentials,
    saveCredentials: opts.saveCredentials,
    logger,
    fetchImpl: opts.fetchImpl,
  });

  /** vipType 缓存（决定 block 大小与单文件上限）。 */
  let vip = null;

  /** token 有效期探测结果（open() 时填充，供 ping/诊断展示）。 */
  let tokenStatus = null;

  /** 已确认存在的目录，避免重复 create。 */
  const knownDirs = new Set();

  // ── 目录 ─────────────────────────────────────────────────────────

  /**
   * 每页期望条数。
   *
   * ⚠️ 实测：服务端**忽略** `limit` 参数（目录有 283 条时，limit=1 也返回 283 条），
   *    所以这个值只能当「探测阈值」用：返回条数达到它就再翻一页，否则认为已取完。
   */
  const LIST_PAGE_HINT = 1000;

  /**
   * 列目录（自动翻页）。
   *
   * ⚠️ 实测：`list` **不返回** `has_more`/`cursor`（那是 listall 的字段），
   *    只能用 `start` 偏移翻页；`start` 有效，超过末尾返回空数组。
   *
   * 正常情况（目录里对象数 < LIST_PAGE_HINT）只发 1 次请求。
   */
  async function listDir(dir, opts = {}) {
    const all = [];
    let start = 0;
    let serverNowMs = null;
    // 防御性上限：即使服务端行为异常也不会无限翻页
    for (let guard = 0; guard < 200; guard += 1) {
      const res = await client.request(BAIDU_API.file, {
        method: 'GET',
        query: { method: 'list', dir, start: String(start), limit: String(LIST_PAGE_HINT) },
        withMeta: Boolean(opts.withMeta),
      });
      // withMeta 时 client.request 返回 { json, serverNowMs }
      const json = opts.withMeta ? res.json : res;
      if (opts.withMeta && Number.isFinite(res?.serverNowMs)) serverNowMs = res.serverNowMs;
      const page = json.list || [];
      all.push(...page);
      if (page.length < LIST_PAGE_HINT) break;
      start += page.length;
    }
    if (opts.withMeta) return { entries: all, serverNowMs };
    return all;
  }

  /**
   * 确保目录存在。
   * 实测：应用目录要第一次写入才创建，所以在创建前 list 会返回 -9。
   */
  async function ensureDir(dir) {
    if (knownDirs.has(dir)) return true;
    // 先 list 探测
    try {
      const json = await client.request(BAIDU_API.file, {
        method: 'GET',
        query: { method: 'list', dir, limit: 1 },
      });
      void json;
      knownDirs.add(dir);
      return true;
    } catch (err) {
      if (err.code !== 'BAIDU_NOT_FOUND') throw err;
    }
    // 不存在 → 逐级创建（/apps/App/prefix-data 可能连 prefix 中间层都没有）
    const segs = dir.split('/').filter(Boolean); // ['apps','App','data']
    for (let i = 2; i <= segs.length; i += 1) {
      const sub = `/${segs.slice(0, i).join('/')}`;
      try {
        await client.request(BAIDU_API.file, {
          method: 'POST',
          query: { method: 'create' },
          body: encodeFields({ path: sub, isdir: '1', rtype: '0' }),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        });
      } catch (err) {
        // -8 = 已存在，正常
        if (err.code !== 'BAIDU_EXISTS') {
          logger?.debug('创建目录失败（可能已存在）', { dir: sub, code: err.code });
        }
      }
    }
    knownDirs.add(dir);
    return true;
  }

  // ── 身份 ─────────────────────────────────────────────────────────

  /**
   * 取用户身份（缓存）。
   * 顺带得到 vipType，决定 block 大小。
   */
  async function ensureVip() {
    if (vip) return vip;
    const json = await client.request(BAIDU_API.nas, {
      method: 'GET',
      query: { method: 'uinfo' },
    });
    vip = {
      vipType: Number(json.vip_type) || 0,
      baiduName: json.baidu_name || '',
      uk: json.uk,
    };
    logger?.info('百度账号身份', { vipType: vip.vipType, baiduName: vip.baiduName });
    return vip;
  }

  function blockBytes() {
    return vip && vip.vipType === 2 ? BLOCK_BYTES_SVIP : BLOCK_BYTES_NORMAL;
  }

  // ── 上传 ─────────────────────────────────────────────────────────

  /**
   * 计算 block_list（每个 block 的 MD5）。
   * 实测：<4 MiB 时只放整体 md5；>4 MiB 时按 block 切分。
   */
  function buildBlockList(body, block) {
    if (body.length < MIN_FIRST_BLOCK) return [md5(body)];
    const list = [];
    for (let off = 0; off < body.length; off += block) {
      list.push(md5(body.subarray(off, Math.min(off + block, body.length))));
    }
    return list;
  }

  /** 单步上传（<4 MiB 或 sidecar）。实测上限 2 GB。 */
  async function singleUpload(remotePath, body) {
    const fd = new FormData();
    fd.append('file', new Blob([body]), 'blob');
    const json = await client.request(`${BAIDU_API.pcsUpload}?method=upload`, {
      method: 'POST',
      query: { method: 'upload', path: remotePath, ondup: 'overwrite' },
      body: fd,
      // 这条路径传的是真数据（sidecar 几 KB、尾片最多 4 MiB），
      // 用传输档而不是普通 API 档，避免慢上行被判成死连接。
      timeoutKind: 'transfer',
    });
    // 单步上传返回 { path, size, md5, fs_id }，没有 errno 时 client 会当成功
    return json;
  }

  /** 四步分片上传。 */
  async function multipartUpload(remotePath, body, onProgress) {
    const block = blockBytes();
    const blockList = buildBlockList(body, block);

    // 进度基准：整个对象的字节数。块按需上传（秒传时 need 可能为空），
    // 所以「已完成」只能靠累加实际传上去的块，不能算 seq 的进度百分比——
    // 否则秒传场景会一上来就 100%，而实际一个字节都没发。
    let sentBytes = 0;
    const reportSent = (bytes) => {
      sentBytes += bytes;
      if (!onProgress) return;
      try {
        onProgress({ sentBytes, totalBytes: body.length });
      } catch {
        // 上层回调的问题不能影响上传（契约要求 adapter 自己吞掉）
      }
    };

    // ① locateupload 拿上传域名（实测返回 expire:60，不能长期缓存写死）
    let upHost = BAIDU_API.pcsUpload;
    try {
      const loc = await client.request(BAIDU_API.locateupload, {
        method: 'GET',
        query: {
          method: 'locateupload',
          appid: '250528',
          path: remotePath,
          upload_version: '2.0',
        },
      });
      if (loc?.host) {
        upHost = loc.host.startsWith('http') ? loc.host : `https://${loc.host}`;
      }
    } catch (err) {
      logger?.debug('locateupload 失败，回落默认域名', { message: err?.message });
    }

    // ② precreate
    const pre = await client.request(BAIDU_API.file, {
      method: 'POST',
      query: { method: 'precreate' },
      body: encodeFields({
        path: remotePath,
        size: body.length,
        isdir: '0',
        block_list: blockList,
        autoinit: '1',
        rtype: '3', // 3 = 覆盖
        'content-md5': md5(body),
      }),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });

    const uploadid = pre.uploadid;
    const need = Array.isArray(pre.block_list) ? pre.block_list : [0];
    if (!uploadid) {
      const e = new Error('precreate 未返回 uploadid');
      e.code = 'BAIDU_NO_UPLOADID';
      throw e;
    }

    // ③ superfile2 逐块上传（只传 need 里的序号——秒传时为空）
    for (const seq of need) {
      const start = seq * block;
      const end = Math.min(start + block, body.length);
      const seg = body.subarray(start, end);
      const fd = new FormData();
      fd.append('file', new Blob([seg]), 'blob');

      await client.request(`${upHost}/rest/2.0/pcs/superfile2`, {
        method: 'POST',
        query: {
          method: 'upload',
          type: 'tmpfile',
          path: remotePath,
          uploadid,
          partseq: seq,
        },
        body: fd,
        // 每个 part 是 4 MiB（普通）或 32 MiB（SVIP），必须走传输档超时：
        // 普通 API 档 60 秒对慢上行（<0.6 MiB/s）的 32 MiB 块是不够的。
        timeoutKind: 'transfer',
      });
      // 块成功落库后才计进度：失败重试时不会把同一块算两次
      reportSent(seg.length);
    }

    // ④ create 落库
    const created = await client.request(BAIDU_API.file, {
      method: 'POST',
      query: { method: 'create' },
      body: encodeFields({
        path: remotePath,
        size: body.length,
        isdir: '0',
        block_list: blockList,
        uploadid,
        rtype: '3',
      }),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    return created;
  }

  /** 统一上传入口：按大小选单步或分片。 */
  async function uploadFile(remotePath, body, onProgress) {
    if (body.length === 0) {
      // 实测：不支持空文件上传。用一个单字节占位并在 meta 里记实际大小。
      const e = new Error('百度不支持上传空文件');
      e.code = 'BAIDU_EMPTY_FILE';
      throw e;
    }
    // 单步上传是一次请求，adapter 内部拿不到中间进度；
    // 但它只用于小块（< SINGLE_UPLOAD_THRESHOLD），速度快到不需要。
    if (body.length < SINGLE_UPLOAD_THRESHOLD) {
      const r = await singleUpload(remotePath, body);
      try {
        onProgress?.({ sentBytes: body.length, totalBytes: body.length });
      } catch {
        /* 上层回调的问题不影响上传 */
      }
      return r;
    }
    return multipartUpload(remotePath, body, onProgress);
  }

  // ── sidecar ──────────────────────────────────────────────────────

  /** sidecar 路径：<分卷>.meta.json */
  function metaPathOf(volumePath) {
    return `${volumePath}${META_SUFFIX}`;
  }

  /**
   * 读 sidecar。失败返回 null（sidecar 丢了不影响分卷本体，只是元数据缺失）。
   *
   * @param volumePath 分卷绝对路径
   * @param dir        collection 目录
   * @param fsidHint   已知的 sidecar fs_id。给了就不再 list 一次——调用方通常
   *                   刚 list 过同一目录，fs_id 已经在手，重复 list 是纯浪费请求
   *                   （实测每卷多 3 次请求：list + filemetas + dlink）。
   */
  async function readSidecar(volumePath, dir, fsidHint) {
    let fsid = fsidHint;
    if (fsid === undefined || fsid === null) {
      const name = path.posix.basename(metaPathOf(volumePath));
      const entries = await listDir(dir);
      const hit = entries.find((f) => f.server_filename === name && f.isdir === 0);
      if (!hit) return null;
      fsid = hit.fs_id;
    }
    const body = await downloadByFsid(fsid);
    try {
      return JSON.parse(body.toString('utf8'));
    } catch {
      return null;
    }
  }

  // ── 下载 ─────────────────────────────────────────────────────────

  /**
   * `filemetas` 单次最多接受的 fs_id 个数。
   *
   * ⚠️ 实测硬上限 = 100：100 个成功，**101 个直接 `errno=3`**（参数错误，HTTP 仍 200）。
   *    阈值是 id 个数而不是 URL 长度（450 个时才变成 414 Request-URI Too Large）。
   */
  const FILEMETAS_BATCH = 100;

  /**
   * `filemanager?opera=delete` 单次提交的路径个数。
   *
   * 实测 40 / 72 个路径都成功、52 个也成功过，所以不是硬上限；
   * 但真实遇到过一次 52 个路径的 HTTP 500（重试即成功）。
   * 取 20 让单批足够小，配合 remove() 的重试降低「整次清理失败」的概率。
   */
  const DELETE_BATCH = 20;

  /** 取一个文件的可下载 URL（dlink 不含 access_token，需手动拼）。 */
  async function dlinkOf(entryFsid, dlink) {
    if (!dlink) {
      const e = new Error(`fs_id=${entryFsid} 没有 dlink`);
      e.code = 'BAIDU_NO_DLINK';
      throw e;
    }
    const token = await client.ensureToken();
    return dlink.includes('access_token')
      ? dlink
      : `${dlink}${dlink.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`;
  }

  /**
   * 下载一个 dlink 到 Buffer。
   *
   * `onProgress` 可选：按块上报 `{ sentBytes, totalBytes }`，命名与 put() 保持一致
   * （两边都是「已搬完的字节」），上层据此画卷内进度。
   */
  async function fetchByUrl(url, fsid, onProgress) {
    // 走传输档超时：dlink 可能是 1 GiB 整卷（实测下行 5.50 MiB/s ≈ 3 分钟），
    // 普通 API 档的 60 秒会让大卷下载必然超时。
    //
    // 用 stream 模式而不是 raw：raw 会在拿到响应头时就清掉超时定时器，
    // 于是「头到了、body 卡死」这种情况会永远挂着。stream 把 { res, done }
    // 一起交出来，超时覆盖到 body 读完，由这里在 finally 里 done()。
    const { res, done } = await client.request(url, {
      stream: true,
      method: 'GET',
      timeoutKind: 'transfer',
    });
    try {
      if (!res.ok) {
        const e = new Error(`dlink 下载失败 HTTP ${res.status}`);
        e.code = 'BAIDU_DOWNLOAD_FAILED';
        e.fsId = fsid;
        throw e;
      }

      // content-length 只用于「剩余时间」的估算，拿不到就不报——
      // 不要因为它把下载弄挂：测试桩与部分代理不返回这个头。
      const headerLen = Number(res.headers?.get?.('content-length'));
      const totalBytes = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : 0;

      // 没有回调、或响应体不是可迭代流（测试桩常见），走一次性读取
      const streamable = res.body && typeof res.body[Symbol.asyncIterator] === 'function';
      if (!onProgress || !streamable) return Buffer.from(await res.arrayBuffer());

      // 按块读并累加。用数组收集再一次性拼接，避免反复 concat 的 O(n²)。
      const chunks = [];
      let readBytes = 0;
      let lastEmit = 0;
      for await (const chunk of res.body) {
        chunks.push(chunk);
        readBytes += chunk.length;
        const now = Date.now();
        if (now - lastEmit >= 200) {
          lastEmit = now;
          try {
            onProgress({ sentBytes: readBytes, totalBytes: totalBytes || readBytes });
          } catch {
            /* 上层回调的问题不能影响下载 */
          }
        }
      }
      const body = chunks.length === 1 ? Buffer.from(chunks[0]) : Buffer.concat(chunks, readBytes);
      // 收尾补一发，保证最终值一定落在「完整大小」上
      try {
        onProgress({ sentBytes: body.length, totalBytes: totalBytes || body.length });
      } catch {
        /* 同上 */
      }
      return body;
    } finally {
      done();
    }
  }

  /**
   * 批量取 dlink（一次最多 100 个 fs_id）。
   * 返回 Map<fs_id, dlink>。不存在的 id 直接不出现在结果里。
   */
  async function fetchDlinks(fsids) {
    const ids = (fsids || []).filter((x) => x !== undefined && x !== null).map(Number);
    const out = new Map();
    // ⚠️ 实测：空 fsids 返回 errno=2，必须先短路
    if (!ids.length) return out;

    for (let i = 0; i < ids.length; i += FILEMETAS_BATCH) {
      const chunk = ids.slice(i, i + FILEMETAS_BATCH);
      const meta = await client.request(BAIDU_API.file, {
        method: 'GET',
        query: { method: 'filemetas', dlink: '1', fsids: JSON.stringify(chunk) },
      });
      // ⚠️ 实测：返回的是 info 数组，不是文档说的 list
      const arr = meta.info || meta.list || [];
      for (const it of arr) {
        if (it && it.fs_id !== undefined && it.dlink) out.set(Number(it.fs_id), it.dlink);
      }
    }
    return out;
  }

  /** 用 fs_id 取 dlink 并下载整个文件。 */
  async function downloadByFsid(fsid, onProgress) {
    const map = await fetchDlinks([fsid]);
    const dlink = map.get(Number(fsid));
    return fetchByUrl(await dlinkOf(fsid, dlink), fsid, onProgress);
  }

  /**
   * 批量下载若干 sidecar（护栏 3 元数据）。
   *
   * sidecar 很小（通常 < 1 KB），批量取 dlink 后并行下载。
   * 返回 Map<fs_id, 解析后的对象|null>；单个失败不影响其它。
   */
  async function downloadSidecars(fsids) {
    const out = new Map();
    const ids = (fsids || []).filter((x) => x !== undefined && x !== null).map(Number);
    if (!ids.length) return out;

    let dl;
    try {
      dl = await fetchDlinks(ids);
    } catch (err) {
      logger?.warn('批量取 sidecar dlink 失败', { count: ids.length, message: err?.message });
      return out;
    }

    const tasks = ids.map(async (fsid) => {
      const dlink = dl.get(fsid);
      if (!dlink) {
        out.set(fsid, null);
        return;
      }
      try {
        const body = await fetchByUrl(await dlinkOf(fsid, dlink), fsid);
        out.set(fsid, JSON.parse(body.toString('utf8')));
      } catch (err) {
        logger?.debug('sidecar 下载失败', { fsid, message: err?.message });
        out.set(fsid, null);
      }
    });
    await Promise.all(tasks);
    return out;
  }

  // ── 锁 ───────────────────────────────────────────────────────────
  //
  // ⚠️ 只有**一个**锁文件（LOCK_FILE），不按 nonce 分文件。
  //    按 nonce 分文件会让不同机器永不冲突，互斥失效——这个错误真踩过。

  /**
   * 列出锁目录下所有锁类文件。
   * 目录不存在返回 []（首次使用）。
   *
   * 顺带带回**服务器当前时间**（响应 Date 头）。锁的持有时间必须两端同源时钟：
   * 拿本机 Date.now() 去减 server_mtime 会被本机时钟偏差直接污染——
   * 本机快几分钟就会把别人的活锁判成陈锁并强删。
   */
  async function listLocks(withServerNow = false) {
    try {
      const got = await listDir(LOCK_DIR, { withMeta: withServerNow });
      // listDir(withMeta) 返回 { entries, serverNowMs }；不带 meta 时是数组
      const list = Array.isArray(got) ? got : got?.entries || [];
      const serverNowMs = Array.isArray(got) ? null : Number.isFinite(got?.serverNowMs) ? got.serverNowMs : null;
      const locks = list.filter(
        (f) => f.isdir === 0 && (f.server_filename === LOCK_FILE_NAME || /^lock-.*\.json$/.test(f.server_filename)),
      );
      return withServerNow ? { locks, serverNowMs } : locks;
    } catch (err) {
      if (err.code === 'BAIDU_NOT_FOUND') return withServerNow ? { locks: [], serverNowMs: null } : [];
      throw err;
    }
  }

  // ── 适配器对象 ───────────────────────────────────────────────────

  const adapter = {
    id: 'baidupan',
    displayName: '百度网盘（官方 API）',
    volumeBytes: BAIDUPAN_VOLUME_BYTES,
    // 运行时按 vipType 决定，先给普通用户的保守值
    maxObjectBytes: BAIDUPAN_MAX_OBJECT_BYTES_NORMAL,
    // 卷间间隔：百度是硬配额（按请求数计费），不是「连续发信被判垃圾」那种软限流，
    // 所以配置里的 volumeGapMs（600 ms，为邮件后端设计）在这里是纯损失。
    // 26 卷白等 15 秒、100 卷白等 59 秒——见 docs/upload-concurrency-todo.md §6。
    volumeGapMs: 0,
    // 读并发：3 卷并行是实测峰值。
    //   3 卷 × 1 GiB：串行 264.6 s（11.6 MiB/s）→ 并发 3 的 99.1 s（31.0 MiB/s），×2.67。
    //   并发 4 反而降到 119.6 s（25.7 MiB/s）——不是带宽不够，是 dlink 侧的
    //   反爬在起作用：单文件 Range 并发 ≥4 会稳定触发
    //   errno=31326「user is not authorized, hitcode:102」（防盗链，不是限流错误码）。
    //   所以 3 是这个后端的安全上限，不开放给用户调。
    //   见 docs/upload-concurrency-todo.md §11。
    downloadConcurrency: 3,

    /**
     * 启动时做三件事，任何一件失败都不阻断启动（只降级 + 记日志）：
     *   1. 校准 token 真实有效期（tokeninfo，服务器时间基准）
     *   2. 探测会员身份（决定 block 大小与单文件上限）
     *   3. 若 token 已进入刷新窗口，顺手刷新一次
     *
     * 为什么启动时就要校准：本地时钟可能漂移，且用户可能几个月没开机——
     * 此时本地存的 expiresAt 早已不可信。用服务器时间重算一次最稳。
     */
    async open() {
      // ① 校准有效期（失败不阻断：退化为「按本地时钟 + 失效时靠 errno 兜底」）
      try {
        const probed = await client.probeTokenExpiry();
        if (probed?.expired) {
          // tokeninfo 明确说 token 不可用 → 标记为需要刷新，交给 ② 处理
          tokenStatus = { ok: false, expired: true, reason: probed.description || probed.error };
          logger?.info('启动时发现 token 已失效，将尝试刷新');
        } else if (probed) {
          tokenStatus = {
            ok: true,
            remainSec: probed.remainSec,
            expiresAt: probed.expiresAt,
            base: probed.base,
            issuedAt: probed.issuedAt,
          };
        } else {
          tokenStatus = { ok: false, reason: '查询失败，按本地记录判断' };
        }
      } catch (err) {
        tokenStatus = { ok: false, reason: err?.message || String(err) };
        logger?.warn('校准 token 有效期失败', { message: err?.message });
      }

      // ② 进入刷新窗口就刷（probeTokenExpiry 已经把 expiresAt 校准到服务器时间基准）
      try {
        if (client.needsRefresh()) {
          await client.refreshToken();
          // 刷新后再校准一次，拿到最新剩余时间
          const again = await client.probeTokenExpiry().catch(() => null);
          if (again) {
            tokenStatus = {
              ok: true,
              remainSec: again.remainSec,
              expiresAt: again.expiresAt,
              base: again.base,
              issuedAt: again.issuedAt,
              refreshed: true,
            };
          }
        }
      } catch (err) {
        logger?.warn('启动时刷新 token 失败（继续用现有 token）', { message: err?.message });
      }

      // ③ 身份探测（决定 block 大小/单文件上限）
      const v = await ensureVip();
      adapter.maxObjectBytes =
        v.vipType === 2 ? BAIDUPAN_MAX_OBJECT_BYTES_SVIP : BAIDUPAN_MAX_OBJECT_BYTES_NORMAL;
      return adapter;
    },

    async close() {
      // 无状态，什么也不做
    },

    async ping() {
      try {
        const v = await ensureVip();
        const quota = await adapter.capacity();
        return {
          ok: true,
          detail: {
            appName,
            appRoot: APP_ROOT,
            vipType: v.vipType,
            baiduName: v.baiduName,
            blockBytes: blockBytes(),
            capacity: quota,
            // token 剩余有效期（启动时用服务器时间校准过）
            token: tokenStatus,
          },
        };
      } catch (err) {
        return { ok: false, detail: { message: err?.message || String(err), code: err?.code } };
      }
    },

    /**
     * 写入一个对象（一卷）。
     *
     * ⚠️ 契约：不返回 ref，不承诺写完立刻可读。
     * 所以这里只负责写分卷 + sidecar，定位交给上层随后 list()。
     */
    async put({ collection, key, meta, body, onProgress }) {
      void key;
      const dir = DIR_OF[collection];
      if (!dir) throw new Error(`未知 collection：${collection}`);

      await ensureDir(dir);

      // 分卷文件名：<versionId>.zip.<index>
      const idx = String(meta.volume?.index ?? 1).padStart(3, '0');
      const versionId = meta.version?.versionId;
      if (!versionId) {
        const e = new Error('put 需要 meta.version.versionId');
        e.code = 'BAD_META';
        throw e;
      }
      const volName = `${versionId}.zip.${idx}`;
      const volPath = `${dir}/${volName}`;

      // 分卷本体：唯一需要进度的部分（1 GiB 卷按 5 MiB/s 要 200 秒）
      await uploadFile(volPath, body, onProgress);

      // sidecar：放**完整**版本清单（护栏 3），不是只放这一卷
      const side = {
        schema: 1,
        savedAtMs: Date.now(),
        version: meta.version,
        volume: meta.volume,
        // 冗余一份完整清单：删到只剩 1 卷也知道该有几卷
        volumes: Array.isArray(meta.version?.volumes) ? meta.version.volumes : [],
      };
      const sideBody = Buffer.from(JSON.stringify(side), 'utf8');
      await uploadFile(metaPathOf(volPath), sideBody);

      return { accepted: true };
    },

    /**
     * 读一个对象。ref = 分卷的绝对路径（百度路径天然稳定）。
     */
    async get({ collection, ref, onProgress }) {
      const dir = DIR_OF[collection];
      if (!dir) throw new Error(`未知 collection：${collection}`);
      const volPath = String(ref);
      const name = path.posix.basename(volPath);

      const entries = await listDir(dir);
      const hit = entries.find((f) => f.server_filename === name && f.isdir === 0);
      if (!hit) {
        const e = new Error(`远端找不到对象：${volPath}`);
        e.code = 'BAIDU_NOT_FOUND';
        throw e;
      }

      // 进度只对分卷本体有意义（sidecar 只有几百字节）
      const body = await downloadByFsid(hit.fs_id, onProgress);

      // meta 从 sidecar 取；取不到就用最小可用结构（上层会按 sha256 校验，不缺这一层保护）
      // 复用上面 entries 里已经拿到的 sidecar fs_id，避免再 list 一次目录
      let meta = null;
      try {
        const sideHit = entries.find(
          (f) => f.server_filename === `${name}${META_SUFFIX}` && f.isdir === 0,
        );
        if (sideHit) {
          const side = await readSidecar(volPath, dir, sideHit.fs_id);
          if (side?.version && side?.volume) meta = { version: side.version, volume: side.volume };
        }
      } catch (err) {
        logger?.warn('读 sidecar 失败，退化为最小 meta', { path: volPath, message: err?.message });
      }
      if (!meta) {
        meta = {
          version: { project: '', version: '', versionId: '', total: 1, archiveBytes: body.length,
            archiveSha256: '', sourceFiles: 0, sourceBytes: 0 },
          volume: { index: 0, bytes: body.length, sha256: sha256(body) },
        };
      }
      return { key: volPath, meta, body };
    },

    /**
     * 列出 collection 里所有对象。
     *
     * ⚠️ 契约要求 createdAtMs —— 用 server_mtime（服务器钟，秒精度）。
     * 只列分卷本体，sidecar 不作为一个对象返回（它随分卷走）。
     *
     * sidecar 读取策略：**每个版本只读一份**（最低 index 的那卷）。
     * 依据：put() 往每份 sidecar 里写的 `version.volumes` 是**完整**卷清单，
     *   同一版本的所有 sidecar 除 savedAtMs / volume 外完全相同。所以读最低 index
     *   那卷就能重建整版本所有卷的 bytes/sha256，不必逐卷读。
     * 护栏 3 不受影响：remove() 是「分卷 + 自己的 sidecar」同删，剩下任一卷都带
     *   自己的 sidecar，按最低 index 读不会落空；真的一份都读不到时退化为最小 meta。
     *
     * 请求数（N 卷 / V 版本）：1 次 list + 1 次批量 filemetas + V 次 dlink 下载。
     *   改造前是 1 + 3N（每卷单独 list + filemetas + dlink）。
     */
    async list({ collection }) {
      const dir = DIR_OF[collection];
      if (!dir) throw new Error(`未知 collection：${collection}`);

      let entries;
      try {
        entries = await listDir(dir);
      } catch (err) {
        // 实测：目录首次写入前 list 返回 -9。当作空集合。
        if (err.code === 'BAIDU_NOT_FOUND') return [];
        throw err;
      }

      const files = entries.filter((f) => f.isdir === 0);
      const byName = new Map(files.map((f) => [f.server_filename, f]));

      // 先按 versionId 归组，顺便记下每卷「自己的」sidecar fs_id（list 里已经有，别再查）
      const groups = new Map(); // versionId -> { vols: [], sidecarOf: Map<index, fsid> }
      for (const f of files) {
        if (f.server_filename.endsWith(META_SUFFIX)) continue;
        const m = VOLUME_RE.exec(f.server_filename);
        if (!m) continue;
        const versionId = m[1];
        const index = Number(m[2]);
        let g = groups.get(versionId);
        if (!g) {
          g = { vols: [], sidecarOf: new Map() };
          groups.set(versionId, g);
        }
        g.vols.push({ file: f, index });
        const side = byName.get(`${f.server_filename}${META_SUFFIX}`);
        if (side) g.sidecarOf.set(index, side.fs_id);
      }

      // 每个版本先读「最低 index 那卷」的 sidecar，一次批量取 dlink
      const primary = [];
      for (const g of groups.values()) {
        if (!g.sidecarOf.size) continue;
        const lowest = Math.min(...g.sidecarOf.keys());
        primary.push(g.sidecarOf.get(lowest));
      }
      const sidecars = await downloadSidecars(primary);

      // 最低 index 那卷读失败时（极少见），退回该版本其它卷再试一次
      const retry = [];
      for (const g of groups.values()) {
        if (!g.sidecarOf.size) continue;
        const lowest = Math.min(...g.sidecarOf.keys());
        const ok = sidecars.get(Number(g.sidecarOf.get(lowest)));
        if (ok?.version) continue;
        for (const [idx, fsid] of g.sidecarOf) {
          if (idx === lowest) continue;
          retry.push(fsid);
        }
      }
      if (retry.length) {
        const more = await downloadSidecars(retry);
        for (const [k, v] of more) if (!sidecars.has(k)) sidecars.set(k, v);
      }

      // 版本级汇总：任一有效 sidecar 就能给出整版本的完整清单
      const versionOf = new Map(); // versionId -> { version, volumesByIndex: Map }
      for (const [versionId, g] of groups) {
        for (const fsid of g.sidecarOf.values()) {
          const side = sidecars.get(Number(fsid));
          if (!side?.version) continue;
          const volumesByIndex = new Map();
          const vols = Array.isArray(side.volumes) ? side.volumes : (side.version.volumes || []);
          if (Array.isArray(vols)) for (const v of vols) volumesByIndex.set(Number(v.index), v);
          versionOf.set(versionId, { version: side.version, volumesByIndex });
          break;
        }
      }

      const out = [];
      for (const [versionId, g] of groups) {
        const known = versionOf.get(versionId);
        for (const { file: f, index } of g.vols) {
          const volPath = `${dir}/${f.server_filename}`;
          let meta;
          if (known) {
            // 优先用完整清单里这一卷的条目（sha256/bytes 才准），拿不到再回落
            const v = known.volumesByIndex.get(index);
            meta = {
              version: known.version,
              volume: v
                ? { index, bytes: Number(v.bytes) || 0, sha256: v.sha256 }
                : { index, bytes: Number(f.size) || 0, sha256: '' },
            };
          } else {
            // 没有可用 sidecar 也要把对象暴露出来：上层据此发现「缺卷」
            meta = {
              version: {
                project: '',
                version: '',
                versionId,
                total: 0,
                archiveBytes: Number(f.size) || 0,
                archiveSha256: '',
                sourceFiles: 0,
                sourceBytes: 0,
              },
              volume: {
                index,
                bytes: Number(f.size) || 0,
                sha256: '',
              },
            };
          }

          out.push({
            ref: volPath,
            key: `${versionId}\u0000${index}`,
            meta,
            sizeBytes: Number(f.size) || 0,
            // ⚠️ server_mtime 是服务器钟（秒），转毫秒
            createdAtMs: Number(f.server_mtime) ? Number(f.server_mtime) * 1000 : 0,
            _fsid: f.fs_id,
          });
        }
      }
      return out;
    },

    /**
     * 删除若干对象。
     *
     * ⚠️ 实测：opera/async 必须在 **query**，filelist 在 body。放错位置报 errno=2。
     * ⚠️ 删除进回收站，容量不立即释放（与 qqmail 语义不同，UI 需提示）。
     *
     * 分批发送：52 个路径实测可用，但真实观察到过服务端偶发 HTTP 500（重试即成功）。
     * 一次提交全部路径时，任一偶发错误会让整个清理失败、旧版本永远删不掉；
     * 分批后局部失败只影响该批，且单批失败会重试一轮再放弃。
     */
    async remove({ collection, refs }) {
      const dir = DIR_OF[collection];
      if (!dir) throw new Error(`未知 collection：${collection}`);
      const list = (refs || []).map(String).filter(Boolean);
      if (!list.length) return { removed: 0 };

      // 连 sidecar 一起删，避免残留孤儿元数据
      const targets = [];
      for (const r of list) {
        targets.push(r);
        targets.push(metaPathOf(r));
      }

      const removedPaths = new Set();
      for (let i = 0; i < targets.length; i += DELETE_BATCH) {
        const chunk = targets.slice(i, i + DELETE_BATCH);
        let json = null;
        // 单批最多试 2 次：偶发 5xx 重试能救回来，持续失败才放弃
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          try {
            json = await client.request(BAIDU_API.file, {
              method: 'POST',
              query: { method: 'filemanager', opera: 'delete', async: '0' },
              body: encodeFields({ filelist: chunk }),
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            });
            break;
          } catch (err) {
            if (attempt === 2) {
              // 这一批放弃，但不要连累其它批（清理是尽力而为）
              logger?.warn('删除批次失败，跳过', {
                count: chunk.length, message: err?.message, code: err?.code,
              });
              json = null;
            } else {
              await new Promise((r) => setTimeout(r, 500));
            }
          }
        }
        if (!json) continue;
        const info = json.info || [];
        for (const it of info) if (it?.errno === 0 && it.path) removedPaths.add(it.path);
        const failed = info.filter((it) => it?.errno !== 0);
        if (failed.length) logger?.warn('部分对象删除失败', { failed: failed.slice(0, 5) });
      }

      // 被删的是分卷（sidecar 不算"对象"）；只数确实删掉的分卷路径
      let removed = 0;
      for (const r of list) if (removedPaths.has(r)) removed += 1;
      return { removed };
    },

    // ── 锁原语 ────────────────────────────────────────────────────
    //
    // ⚠️ 互斥的关键：**锁目录里只能有一个锁文件**。
    //
    // 曾经的设计错误（务必不要退回）：每个持有者写 `lock-<nonce>.json`，
    // 于是不同机器写不同文件名、永远不冲突，mu独占完全失效。
    // 实测发现该问题后改为：统一写**同一个**固定文件名 `LOCK_FILE`，
    // 靠「文件已存在则创建失败」实现原子互斥。
    //
    // 原子性来源：create/precreate 在目标已存在时会冲突（errno=-8 / 有 block_list 差异）。
    // 但单步上传带 ondup=overwrite 会覆盖，所以这里**先 list 探测再写**，
    // 探测与写入之间靠 lease 层的 nonce 回读兜底——与 qqmail 的做法一致：
    //   · 写之前先看有没有锁文件 → 有就不抢
    //   · 写完回读确认 nonce 是自己的 → 不是就放弃（可能被别人抢先）
    //
    // serverTimeMs 用锁文件的 server_mtime（服务器钟，秒精度）。

    async lockTryCreate({ owner, nonce, ttlMs, op }) {
      await ensureDir(LOCK_DIR);

      const fpath = LOCK_FILE;
      const info = {
        owner: String(owner),
        nonce: String(nonce),
        op: String(op || '').slice(0, 80),
        ttlMs: Number(ttlMs) || 0,
        at: new Date().toISOString(),
      };
      const body = Buffer.from(JSON.stringify(info), 'utf8');

      // ① 写之前先看有没有锁（有活的就不抢，陈锁由上层 LeaseGuard 清理后再来）
      const existing = await listDir(LOCK_DIR).catch((err) => {
        if (err.code === 'BAIDU_NOT_FOUND') return [];
        throw err;
      });
      const lockExists = existing.some((f) => f.server_filename === LOCK_FILE_NAME);
      if (lockExists) {
        const state = await adapter.lockInspect();
        return { acquired: false, holder: state?.holder || null };
      }

      // ② 写锁
      try {
        await uploadFile(fpath, body);
      } catch (err) {
        logger?.debug('写锁文件失败', { message: err?.message, code: err?.code });
        return { acquired: false };
      }

      // ③ 唯一可信判据：回读确认 nonce 是自己的
      //    （写完到回读之间可能被别人覆盖，这就是竞态窗口，靠这一步兜底）
      const state = await adapter.lockInspect();
      if (state?.holder?.nonce !== String(nonce)) {
        // 被别人抢先了 → 什么都不删（删可能删掉别人的锁）
        logger?.warn('抢锁后回读发现 nonce 不符，判定抢锁失败', {
          expected: String(nonce).slice(0, 12),
          actual: String(state?.holder?.nonce || '').slice(0, 12),
        });
        return { acquired: false, holder: state?.holder || null };
      }
      return { acquired: true };
    },

    /**
     * 读锁状态。
     * ⚠️ serverTimeMs 用锁文件的 server_mtime（服务器钟，秒精度），不是本地钟。
     */
    async lockInspect() {
      const got = await listLocks(true);
      const locks = Array.isArray(got?.locks) ? got.locks : [];
      // 服务器当前时间（响应 Date 头）。拿不到就是 null，上层不据此判陈锁。
      const serverNowMs = Number.isFinite(got?.serverNowMs) ? got.serverNowMs : null;
      if (!locks.length) return { holder: null, serverTimeMs: null, serverNowMs };

      // 多个锁时取 server_mtime 最新的（其余视为残留）
      let best = null;
      for (const f of locks) {
        const at = Number(f.server_mtime) ? Number(f.server_mtime) * 1000 : 0;
        if (!best || at > best.serverTimeMs) best = { file: f, serverTimeMs: at };
      }
      if (!best) return { holder: null, serverTimeMs: null, serverNowMs };

      let info = null;
      try {
        const buf = await downloadByFsid(best.file.fs_id);
        info = JSON.parse(buf.toString('utf8'));
      } catch (err) {
        logger?.debug('读锁内容失败', { message: err?.message });
      }
      if (!info?.owner || !info?.nonce) {
        // 锁文件在但内容不完整 → 视为空锁（上层会等一个心跳周期再清）
        return { holder: null, serverTimeMs: best.serverTimeMs || null, serverNowMs };
      }
      return {
        holder: {
          owner: String(info.owner),
          nonce: String(info.nonce),
          op: String(info.op || ''),
          ttlMs: Number(info.ttlMs) || 0,
        },
        serverTimeMs: best.serverTimeMs || null,
        serverNowMs,
      };
    },

    /**
     * 续期：**直接覆盖写锁文件**，刷新 server_mtime。
     *
     * ⚠️ 不要「先删再写」：
     *   删和写之间有窗口，list 可能仍返回已删条目（服务器最终一致），
     *    导致 lockInspect 读到旧 fs_id / 旧内容 → 误判「锁被抢走」。
     *    实测踩过：renew 成功后 release 报 LOCK_TAKEN_OVER，owner 却是自己。
     *    单步上传本身带 ondup=overwrite，覆盖写即可，不需要先删。
     *
     * ⚠️ 写之前必须确认 nonce 还是自己的，否则会覆盖掉别人的锁。
     */
    async lockRenew({ nonce }) {
      const state = await adapter.lockInspect();
      if (!state?.holder) return { ok: false, reason: '锁已不存在' };
      if (state.holder.nonce !== String(nonce)) {
        return { ok: false, reason: `锁已被 ${state.holder.owner} 抢走` };
      }

      const info = {
        owner: state.holder.owner,
        nonce: String(nonce),
        // 保留原 op（不要改成 'renew'——上层诊断要靠它看出对方在做什么）
        op: state.holder.op || 'renew',
        ttlMs: state.holder.ttlMs,
        at: new Date().toISOString(),
        renewedAt: new Date().toISOString(),
      };

      try {
        await uploadFile(LOCK_FILE, Buffer.from(JSON.stringify(info), 'utf8'));
      } catch (err) {
        logger?.warn('续期写锁文件失败', { message: err?.message });
        return { ok: false, reason: `写锁失败：${err?.message || String(err)}` };
      }

      const after = await adapter.lockInspect();
      if (after?.holder?.nonce !== String(nonce)) {
        return { ok: false, reason: '续期后回读不到自己的锁' };
      }
      return { ok: true };
    },

    /**
     * 释放锁。
     * ⚠️ 安全根基：nonce 不是自己的绝不删。
     */
    async lockRelease({ nonce, force = false }) {
      const locks = await listLocks();
      if (!locks.length) return { released: false, reason: 'NO_LOCK' };

      const state = await adapter.lockInspect();
      if (state?.holder && !force && state.holder.nonce !== String(nonce)) {
        return {
          released: false,
          reason: 'LOCK_TAKEN_OVER',
          owner: state.holder.owner,
        };
      }

      // 锁只有一个固定文件名。force 时清掉目录里所有锁类文件（残留清理）。
      const targets = force
        ? locks.map((f) => `${LOCK_DIR}/${f.server_filename}`)
        : [LOCK_FILE];

      try {
        await client.request(BAIDU_API.file, {
          method: 'POST',
          query: { method: 'filemanager', opera: 'delete', async: '0' },
          body: encodeFields({ filelist: targets }),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        });
      } catch (err) {
        logger?.warn('删除锁文件失败', { message: err?.message, code: err?.code });
        return { released: false, reason: 'DELETE_FAILED' };
      }
      return { released: true, reason: 'OK' };
    },

    /**
     * 容量。
     *
     * 实测：/api/quota 对第三方应用**可用**，返回整账号的真实数据。
     * → exact: true（不像 qqmail 只能手填基线）
     *
     * ⚠️ free 不等于 total - used（实测 2055 vs 4796 GiB），
     *    说明可能含会员权益的独立额度；容量看护应使用 used。
     *
     * ⚠️ 这是**展示用**的整账号口径（含网盘里与本插件无关的文件），
     *    不要拿它直接当上传校验的依据 —— 见下面的 capacityGuard()。
     */
    async capacity() {
      const q = await client.request(BAIDU_API.quota, {
        method: 'GET',
        query: { checkfree: '1' },
      });
      return {
        totalBytes: Number(q.total) || 0,
        usedBytes: Number(q.used) || 0,
        freeBytes: Number(q.free) || 0,
        exact: true,
        note: '百度网盘整账号容量（含本插件之外的文件）；删除的文件进回收站仍占空间，需手动清空',
      };
    },

    /**
     * 上传前的容量校验口径（供 lib/upload.js 的 resolveCapacityGuard 调用）。
     *
     * 为什么不能直接用 capacity()：
     *   capacity() 的 used 是**整账号**已用（实测 330 GiB 里绝大多数是网盘里
     *   与本插件无关的文件）。若拿它算「还能不能再塞下这次的数据」，
     *   用户网盘里存了 4.9 TB 电影、本插件只想传 100 MB 时会被直接拒绝 ——
     *   而实际上这次上传可能只占 100 MB。
     *
     * 所以口径必须**自洽**：total 与 used 得是同一件事的分子分母。
     * 这里两者都取「本插件自己的」：
     *     total = 整账号真实总量（因为本插件能用的上限就是它）
     *     used  = 本插件自己已占用的字节（不是整账号已用）
     *
     * 于是「本插件占用 + 本次数据 > 账号总量」才拒绝，
     * 网盘里别人的文件不影响判定。
     *
     * 那整账号真的被别的文件占满怎么办？
     *   这时本插件算出的 used 仍然很小，校验不会拦；写入会由百度接口自己
     *   报错（errno -10 空间不足），adapter 的 codeOfErrno 把它翻成
     *   BAIDU_QUOTA_EXCEEDED 抛给用户。相比用一个不准确的本地估算提前拦截，
     *   让服务端给出权威答案更可靠 —— 也避免「本插件才用了 1 MB 却被说满了」
     *   这种让人无从下手的提示。
     */
    async capacityGuard({ usedOwnBytes } = {}) {
      const q = await client.request(BAIDU_API.quota, {
        method: 'GET',
        query: { checkfree: '1' },
      });
      const total = Number(q.total) || 0;
      const own = Number(usedOwnBytes);
      return {
        totalBytes: total,
        // 只用本插件占用；拿不到就按 0 算（调用方上层已有「扫不到不等于没占」的处理）
        usedBytes: Number.isFinite(own) && own > 0 ? own : 0,
        label: '百度网盘',
        hint: '请先删除旧项目后再试（删除的文件进回收站仍占空间，需手动清空回收站）。',
      };
    },

    // 供上层/测试使用
    _internals: {
      client,
      blockBytes,
      buildBlockList,
      ensureDir,
      listDir,
      listLocks,
      APP_ROOT,
      DIR_OF,
      LOCK_DIR,
      ensureVip,
    },
  };

  return adapter;
}

export { COLLECTIONS };
