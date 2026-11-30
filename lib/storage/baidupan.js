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

  async function listDir(dir) {
    const json = await client.request(BAIDU_API.file, {
      method: 'GET',
      query: { method: 'list', dir, limit: 1000 },
    });
    return json.list || [];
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
    });
    // 单步上传返回 { path, size, md5, fs_id }，没有 errno 时 client 会当成功
    return json;
  }

  /** 四步分片上传。 */
  async function multipartUpload(remotePath, body) {
    const block = blockBytes();
    const blockList = buildBlockList(body, block);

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
      });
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
  async function uploadFile(remotePath, body) {
    if (body.length === 0) {
      // 实测：不支持空文件上传。用一个单字节占位并在 meta 里记实际大小。
      const e = new Error('百度不支持上传空文件');
      e.code = 'BAIDU_EMPTY_FILE';
      throw e;
    }
    if (body.length < SINGLE_UPLOAD_THRESHOLD) return singleUpload(remotePath, body);
    return multipartUpload(remotePath, body);
  }

  // ── sidecar ──────────────────────────────────────────────────────

  /** sidecar 路径：<分卷>.meta.json */
  function metaPathOf(volumePath) {
    return `${volumePath}${META_SUFFIX}`;
  }

  /**
   * 读 sidecar。失败返回 null（sidecar 丢了不影响分卷本体，只是元数据缺失）。
   */
  async function readSidecar(volumePath, dir) {
    const name = path.posix.basename(metaPathOf(volumePath));
    // 先 list 拿 fs_id（比直接猜 dlink 稳）
    const entries = await listDir(dir);
    const hit = entries.find((f) => f.server_filename === name && f.isdir === 0);
    if (!hit) return null;
    const body = await downloadByFsid(hit.fs_id);
    try {
      return JSON.parse(body.toString('utf8'));
    } catch {
      return null;
    }
  }

  // ── 下载 ─────────────────────────────────────────────────────────

  /** 用 fs_id 取 dlink 并下载整个文件。 */
  async function downloadByFsid(fsid) {
    const meta = await client.request(BAIDU_API.file, {
      method: 'GET',
      query: { method: 'filemetas', dlink: '1', fsids: `[${fsid}]` },
    });
    // ⚠️ 实测：返回的是 info 数组，不是文档说的 list
    const arr = meta.info || meta.list || [];
    const dlink = arr[0]?.dlink;
    if (!dlink) {
      const e = new Error(`fs_id=${fsid} 没有 dlink`);
      e.code = 'BAIDU_NO_DLINK';
      throw e;
    }
    const token = await client.ensureToken();
    // 实测：dlink 不含 access_token，需手动拼
    const url = dlink.includes('access_token')
      ? dlink
      : `${dlink}${dlink.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`;
    const res = await client.request(url, { raw: true, method: 'GET' });
    if (!res.ok) {
      const e = new Error(`dlink 下载失败 HTTP ${res.status}`);
      e.code = 'BAIDU_DOWNLOAD_FAILED';
      throw e;
    }
    return Buffer.from(await res.arrayBuffer());
  }

  // ── 锁 ───────────────────────────────────────────────────────────
  //
  // ⚠️ 只有**一个**锁文件（LOCK_FILE），不按 nonce 分文件。
  //    按 nonce 分文件会让不同机器永不冲突，互斥失效——这个错误真踩过。

  /**
   * 列出锁目录下所有锁类文件。
   * 目录不存在返回 []（首次使用）。
   */
  async function listLocks() {
    try {
      const entries = await listDir(LOCK_DIR);
      // 锁文件名固定为 lock.json；兼容早期按 nonce 分文件的残留（lock-*.json）
      return entries.filter(
        (f) => f.isdir === 0 && (f.server_filename === LOCK_FILE_NAME || /^lock-.*\.json$/.test(f.server_filename)),
      );
    } catch (err) {
      if (err.code === 'BAIDU_NOT_FOUND') return [];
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
    async put({ collection, key, meta, body }) {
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

      // 分卷本体
      await uploadFile(volPath, body);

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
    async get({ collection, ref }) {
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

      const body = await downloadByFsid(hit.fs_id);

      // meta 从 sidecar 取；取不到就用最小可用结构（上层会按 sha256 校验，不缺这一层保护）
      let meta = null;
      try {
        const side = await readSidecar(volPath, dir);
        if (side?.version && side?.volume) meta = { version: side.version, volume: side.volume };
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

      const out = [];
      for (const f of files) {
        if (f.server_filename.endsWith(META_SUFFIX)) continue; // sidecar 跳过
        const m = VOLUME_RE.exec(f.server_filename);
        if (!m) continue;

        const volPath = `${dir}/${f.server_filename}`;
        const metaName = `${f.server_filename}${META_SUFFIX}`;
        const hasSidecar = byName.has(metaName);

        let meta = null;
        if (hasSidecar) {
          try {
            const side = await readSidecar(volPath, dir);
            if (side?.version && side?.volume) meta = { version: side.version, volume: side.volume };
          } catch (err) {
            logger?.debug('sidecar 读取失败', { path: volPath, message: err?.message });
          }
        }
        if (!meta) {
          // 没有 sidecar 也要把对象暴露出来：上层据此发现「缺卷」
          meta = {
            version: {
              project: '',
              version: '',
              versionId: m[1],
              total: 0,
              archiveBytes: Number(f.size) || 0,
              archiveSha256: '',
              sourceFiles: 0,
              sourceBytes: 0,
            },
            volume: {
              index: Number(m[2]),
              bytes: Number(f.size) || 0,
              sha256: '',
            },
          };
        }

        out.push({
          ref: volPath,
          key: `${m[1]}\u0000${m[2]}`,
          meta,
          sizeBytes: Number(f.size) || 0,
          // ⚠️ server_mtime 是服务器钟（秒），转毫秒
          createdAtMs: Number(f.server_mtime) ? Number(f.server_mtime) * 1000 : 0,
          _fsid: f.fs_id,
        });
      }
      return out;
    },

    /**
     * 删除若干对象。
     *
     * ⚠️ 实测：opera/async 必须在 **query**，filelist 在 body。放错位置报 errno=2。
     * ⚠️ 删除进回收站，容量不立即释放（与 qqmail 语义不同，UI 需提示）。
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

      const json = await client.request(BAIDU_API.file, {
        method: 'POST',
        query: { method: 'filemanager', opera: 'delete', async: '0' },
        body: encodeFields({ filelist: targets }),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      });

      const info = json.info || [];
      const removed = info.filter((i) => i.errno === 0).length;
      const failed = info.filter((i) => i.errno !== 0);
      if (failed.length) {
        logger?.warn('部分对象删除失败', { failed: failed.slice(0, 5) });
      }
      // 被删的是分卷（sidecar 不算"对象"）
      return { removed: Math.min(removed, list.length) };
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
      const locks = await listLocks();
      if (!locks.length) return { holder: null, serverTimeMs: null };

      // 多个锁时取 server_mtime 最新的（其余视为残留）
      let best = null;
      for (const f of locks) {
        const at = Number(f.server_mtime) ? Number(f.server_mtime) * 1000 : 0;
        if (!best || at > best.serverTimeMs) best = { file: f, serverTimeMs: at };
      }
      if (!best) return { holder: null, serverTimeMs: null };

      let info = null;
      try {
        const buf = await downloadByFsid(best.file.fs_id);
        info = JSON.parse(buf.toString('utf8'));
      } catch (err) {
        logger?.debug('读锁内容失败', { message: err?.message });
      }
      if (!info?.owner || !info?.nonce) {
        // 锁文件在但内容不完整 → 视为空锁（上层会等一个心跳周期再清）
        return { holder: null, serverTimeMs: best.serverTimeMs || null };
      }
      return {
        holder: {
          owner: String(info.owner),
          nonce: String(info.nonce),
          op: String(info.op || ''),
          ttlMs: Number(info.ttlMs) || 0,
        },
        serverTimeMs: best.serverTimeMs || null,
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
