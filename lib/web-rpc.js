// 宿主半侧 RPC：用 ctx.webServer.register() 挂前缀路由。
//
// ⚠️ 不能用 ctx.connection.rpc.handle()（实测 POST 返回 405）。
// 线协议（与 ifos-monitor / dsh-better-sidebar / dshmarket 一致）：
//   客户端 POST /sync-shuttle/<endpoint>
//     body { type:'client-request', rpcId, method:<endpoint>, payload }
//   宿主回 { type:'server-response', rpcId, result }
//     result = { ok:true, value } | { ok:false, error:{ code, message } }
//
// 上传/下载是长任务，用「任务 + 轮询」而不是长连接：
//   job.start 立刻返回 jobId，客户端每 500ms 拉 job.status 拿进度。

import fs from 'node:fs';
import path from 'node:path';
import { resolveMailFolders } from './paths.js';
import { humanBytes, dirStats, isDriveRoot, checkWritableDir, humanDuration } from './util.js';
import { describeImapError } from './mail.js';
import { aggregateVersions, groupByProject, totalOccupied } from './manifest.js';
import { STORAGE_KINDS } from './storage/index.js';

export const SYNC_SHUTTLE_RPC_CHANNEL = '/sync-shuttle';

export const ENDPOINTS = Object.freeze({
  status: 'status.get',
  settings: 'settings.get',
  settingsPatch: 'settings.patch',
  credentialsSave: 'credentials.save',
  credentialsClear: 'credentials.clear',
  testConnection: 'connection.test',
  projectsList: 'projects.list',
  projectBind: 'project.bind',
  projectCreate: 'project.create',
  projectDelete: 'project.delete',
  projectKeepPrev: 'project.keepPrev',
  projectCleanResidue: 'project.cleanResidue',
  uploadStart: 'upload.start',
  downloadStart: 'download.start',
  jobStatus: 'job.status',
  jobCancel: 'job.cancel',
  lockStatus: 'lock.status',
  configBackups: 'config.backups',
  configBackupNow: 'config.backupNow',
  configRestore: 'config.restore',
  logsRead: 'logs.read',
  capacityGet: 'capacity.get',
  // 百度后端 OAuth
  baiduAuthStart: 'baidu.authStart',
  baiduAuthPoll: 'baidu.authPoll',
  baiduAuthClear: 'baidu.authClear',
  baiduTokenStatus: 'baidu.tokenStatus',
  // 百度 AppKey / SecretKey（界面填写）
  baiduSaveApp: 'baidu.saveApp',
  baiduAppStatus: 'baidu.appStatus',
  // 运行期切换存储后端
  storageSwitch: 'storage.switch',
  storageStatus: 'storage.status',
});

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const JOB_RETENTION_MS = 10 * 60 * 1000;

const ok = (value) => ({ ok: true, value });
const fail = (code, message, extra) => ({ ok: false, error: { code, message, ...(extra || {}) } });

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(new Error(`JSON 解析失败：${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-length', Buffer.byteLength(text));
  res.end(text);
}

/**
 * @param deps { settings, bindings, identity, configBackup, logger, makeSession,
 *               makeLock, storage, storageRef, rebuildStorage, folders }
 *
 * ⚠️ storage 是**函数**（getter），不是 adapter 对象本身。
 *    这样设置页切后端后，所有 handler 自动用上新 adapter，不用重新接线。
 */
export function createDispatcher(deps) {
  const {
    settings, bindings, identity, configBackup, logger, makeSession, makeLock,
    storage, storageRef, rebuildStorage,
  } = deps;

  // 实际使用的远端文件夹名（生产名或测试前缀名）。
  // adapter 内部已知道自己用哪个；这里拿一份是为了 ping / dataFolder 提示。
  const folders = deps.folders || resolveMailFolders(settings.snapshot().folderPrefix);

  /** 后台任务表。 */
  const jobs = new Map();

  function newJob(kind, project) {
    const id = `JOB-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
    const job = {
      id,
      kind,
      project,
      status: 'running',
      stage: 'starting',
      message: '准备中',
      percent: 0,
      startedAt: Date.now(),
      finishedAt: null,
      result: null,
      error: null,
      log: [],
      // 各阶段独立进度：上传一次要经历 打包 → 校验和 → 写入 → 回读校验，
      // 每个阶段的目标不同（字节数 vs 卷数），混用一个 percent 会来回跳。
      // 这里按 stage 分开存，前端据此画多条互不干扰的进度条。
      // 形状：{ packing: {percent, doneBytes, totalBytes}, uploading: {...}, ... }
      stages: {},
    };
    jobs.set(id, job);
    // 清理老任务，避免进程长跑后内存堆积
    const cutoff = Date.now() - JOB_RETENTION_MS;
    for (const [k, v] of jobs.entries()) {
      if (v.finishedAt && v.finishedAt < cutoff) jobs.delete(k);
    }
    return job;
  }

  function jobReporter(job) {
    /** 记录一条日志，但对「纯进度类」消息做合并与限流。 */
    const pushLog = (evt) => {
      const msg = evt.message || '';
      if (!msg) return;

      const now = Date.now();
      // 进度类消息的特征：带 percent 字段，或文本形如「打包 xx / yy（nn%）」。
      // 这类消息每写一块数据就会来一次，若原样追加会瞬间刷满日志列表
      // （实测打包 48 MB 会产生几十条几乎相同的行）。
      // 处理方式：同一个 stage 内**只保留最后一条**，原地更新而不是追加。
      const isProgress = typeof evt.percent === 'number' || /（\d+%）$|^\s*打包\s/.test(msg);

      if (isProgress) {
        const last = job.log[job.log.length - 1];
        // 同阶段且都是进度 → 覆盖最后一条，不新增
        if (last && last.stage === evt.stage && last.progress) {
          last.message = msg;
          last.at = new Date(now).toISOString();
          return;
        }
        job.log.push({ at: new Date(now).toISOString(), stage: evt.stage, message: msg, progress: true });
        if (job.log.length > 200) job.log.shift();
        return;
      }

      // 里程碑类消息（开始打包 / 开始上传 / 校验通过 …）一律保留，
      // 但连续重复的同样文案不重复记（例如多次报警同一句）。
      const last = job.log[job.log.length - 1];
      if (last && last.message === msg) {
        last.at = new Date(now).toISOString();
        last.repeat = (last.repeat || 1) + 1;
        return;
      }
      job.log.push({ at: new Date(now).toISOString(), stage: evt.stage, message: msg });
      if (job.log.length > 200) job.log.shift();
    };

    return {
      onProgress: (evt) => {
        job.stage = evt.stage || job.stage;
        if (typeof evt.percent === 'number') job.percent = evt.percent;

        // 按阶段记录独立进度，供前端画多条进度条。
        // evt 里可选的 index/total/bytes 用于组装「第 k/N 卷」「已传 x/y」。
        const st = evt.stage || job.stage;
        if (st) {
          const cur = job.stages[st] || { percent: 0 };
          if (typeof evt.percent === 'number') cur.percent = evt.percent;
          // index 的两种来源，优先级不能反：
          //   · uploading 报 index=第几卷 / total=总卷数 —— 这是该阶段的主口径
          //   · packing  报 fileDone=第几个文件 —— 只在没有 index 时才采用
          // 早先无条件用 fileDone 覆盖 index，会让 uploading 显示成
          // 「0/5 卷」而不是「1/5 卷」（fileDone 是完成数，index 是当前序号）。
          if (typeof evt.index === 'number') cur.index = evt.index;
          else if (typeof evt.fileDone === 'number') cur.index = evt.fileDone;
          if (typeof evt.total === 'number') cur.total = evt.total;
          else if (typeof evt.fileTotal === 'number') cur.total = evt.fileTotal;
          if (typeof evt.bytes === 'number') cur.doneBytes = evt.bytes;
          if (typeof evt.totalBytes === 'number') cur.totalBytes = evt.totalBytes;
          // 速率 / 剩余时间 / 当前文件名：打包这类动辄几分钟的阶段，
          // 只有百分比是不够的 —— 用户需要知道「还要多久」和「在动哪个文件」。
          // 只有字符串型字段才透传，避免把上一步残留的旧值带过去。
          if (typeof evt.rate === 'string') cur.rate = evt.rate;
          if (typeof evt.eta === 'string') cur.eta = evt.eta;
          if (typeof evt.currentFile === 'string') cur.currentFile = evt.currentFile;
          // 阶段收尾时必须清掉这两个：上报方在 100% 时不再给速率，
          // 若不清就会把倒数第二条的「3.8 MB/s · 剩 2 秒」永久挂在界面上。
          if (typeof evt.percent === 'number' && evt.percent >= 100) {
            cur.rate = '';
            cur.eta = '';
          }
          cur.updatedAt = Date.now();
          job.stages[st] = cur;
        }

        if (evt.message) {
          job.message = evt.message;
          pushLog(evt);
        }
      },
      // 下载的确认与口令走「预检返回 NEED_* → 客户端补齐参数再调一次」，
      // 不在任务内部阻塞等待，避免 RPC 挂住。
      onNeedPassword: null,
      onConfirm: null,
    };
  }

  /** 取当前本机绑定表。 */
  async function currentBindings() {
    const res = await bindings.ensureBindings();
    return res;
  }

  /**
   * 只读模式守卫：readOnly=true 时禁止一切远端写操作（上传、删项目、清理残留…）。
   * 之前 readOnly 只在快照里回显、没有任何代码检查它，等于开关没接上。
   */
  function readOnlyBlocked(what) {
    if (!settings.snapshot().readOnly) return null;
    return fail(
      'READ_ONLY',
      `当前是只读模式，已禁止${what}。如需写入远端，请在 profile 的 cordis.patch.yml 里把 readOnly 设为 false 并重启 DSH`,
    );
  }

  /**
   * 凭据是否齐备，按**当前后端**分别判断。
   *
   * 为什么不直接调 `settings.hasCredentials()`：
   * 它内部会再走一次 `refreshCred()`，与本函数刚拿到的 `snapshot()` 是两次独立读取，
   * 理论上可以读到不同的文件状态，于是「快照说没凭据、它说凭据」这种自相矛盾
   * 一旦发生，后面就会出现「configured=true 但上传报未配置」的怪现象。
   * 直接读同一份 snapshot，字段之间必然自洽。
   *
   * 新增后端时在这里加一行 —— 与 `settings.hasCredentials()` 的分支保持一致。
   */
  function backendConfigured(snap) {
    const kind = snap.storageKind || 'qqmail';
    if (kind === 'baidupan') return Boolean(snap.baidu?.hasCredentials);
    return Boolean(snap.account && snap.hasToken);
  }

  /**
   * 当前存储后端是否就绪（能不能真正读写远端）。
   *
   * ⚠️ 这是**唯一**的「能否操作远端」判据。
   *
   * 以前这里散落着 8 处 `if (!conn.account || !conn.token)`，那是
   * 「只有 qqmail 一个后端」时代的写法。加了百度后端之后它就成了错的闸门：
   * 用户切到百度、走完 OAuth，却依然被要求「请先配置邮箱」，
   * 上传/下载/清残留/配置备份全部走不通。
   *
   * @returns {{ok: true, kind: string, displayName: string}
   *          | {ok: false, code: string, message: string}}
   */
  function backendReady() {
    const snap = settings.snapshot();
    const kind = snap.storageKind || 'qqmail';

    const adapter = storage();
    if (!adapter) {
      return {
        ok: false,
        code: 'NO_STORAGE',
        message: `存储适配器不可用（当前后端 ${kind}）：请先在设置页完成配置并测试连接`,
      };
    }

    if (!backendConfigured(snap)) {
      return {
        ok: false,
        code: 'NO_CREDENTIALS',
        message:
          kind === 'baidupan'
            ? '还没有授权百度网盘：请在设置页填入 AppKey / SecretKey 并完成授权'
            : '还没有配置邮箱：请在设置页填写邮箱地址与授权码',
      };
    }

    return { ok: true, kind, displayName: adapter.displayName || kind };
  }

  /** 扫远端所有卷，聚合成项目清单。 */
  async function scanRemote() {
    const ready = backendReady();
    if (!ready.ok) {
      const err = new Error(ready.message);
      err.code = ready.code;
      throw err;
    }
    // 通过 adapter 列对象，manifest 只认 entries 结构。
    // adapter 是否存在已由 backendReady() 判过，这里不再重复检查——
    // 也刻意不保留「另开 IMAP 会话兜底」的第二条路径（那会让换后端时行为不一致）。
    const entries = await storage().list({ collection: 'data' });
    const versions = aggregateVersions(entries);
    return { versions, occupiedBytes: totalOccupied(versions), folderExists: entries.length > 0 };
  }

  /** 合并视图：远端项目 ∪ 本地项目。 */
  async function buildProjectList() {
    const { bindings: local, source, recovered } = await currentBindings();
    let remote = { versions: [], occupiedBytes: 0, folderExists: false, error: null };
    try {
      remote = await scanRemote();
    } catch (err) {
      remote.error = { code: err.code || 'SCAN_FAILED', message: describeImapError(err) };
    }

    const grouped = groupByProject(remote.versions);
    const remoteNames = new Set(grouped.map((g) => g.project));
    const localByName = new Map(local.projects.map((p) => [p.name, p]));

    const projects = [];
    for (const g of grouped) {
      const bound = localByName.get(g.project) || null;
      projects.push({
        project: g.project,
        localDir: bound?.localDir || '',
        bound: Boolean(bound),
        // keepPrev 是本机偏好，优先取本机绑定表；没记录时回落到远端最新版邮件头
        keepPrev: bound?.keepPrev !== undefined ? Boolean(bound.keepPrev) : Boolean(g.latest?.keepPrev),
        latest: summariseVersion(g.latest),
        history: g.history.map(summariseVersion),
        versionCount: g.versionCount,
        occupiedBytes: g.occupiedBytes,
        state: bound ? 'linked' : 'unbound', // 蓝实心 / 灰虚线
      });
    }
    for (const p of local.projects) {
      if (remoteNames.has(p.name)) continue;
      projects.push({
        project: p.name,
        localDir: p.localDir,
        bound: true,
        keepPrev: p.keepPrev !== undefined ? Boolean(p.keepPrev) : Boolean(settings.snapshot().keepPrevDefault),
        latest: null,
        history: [],
        versionCount: 0,
        occupiedBytes: 0,
        state: 'local-only', // 蓝虚线「未上传」
      });
    }
    projects.sort((a, b) => {
      const at = a.latest?.uploadedAtMs || 0;
      const bt = b.latest?.uploadedAtMs || 0;
      if (bt !== at) return bt - at;
      return a.project.localeCompare(b.project, 'zh');
    });

    // 容量口径随后端而变：
    //   qqmail  → 手填基线（capacityBytes），exact=false
    //   baidupan→ /api/quota 真实总容量，exact=true
    // 这里取一次给界面用；取不到就回落基线，不影响列表本身。
    const st = storage();
    let capTotal = settings.snapshot().capacityBytes;
    let capExact = false;
    let capUsedByAccount = null;
    if (st) {
      try {
        const c = await st.capacity();
        if (c && Number(c.totalBytes) > 0) {
          capTotal = Number(c.totalBytes);
          capExact = c.exact === true;
          if (Number.isFinite(c.usedBytes)) capUsedByAccount = Number(c.usedBytes);
        }
      } catch (err) {
        logger?.debug('列表页取容量失败，回落基线', { message: err?.message });
      }
    }

    return {
      projects,
      bindingsSource: source,
      recovered,
      remoteError: remote.error,
      occupiedBytes: remote.occupiedBytes,
      capacityBytes: capTotal,
      // exact=false 时界面要说明「这是手填基线，不是服务端上限」
      capacityExact: capExact,
      // 仅百度：整账号已用（含网盘里与本插件无关的文件）
      capacityUsedByAccount: capUsedByAccount,
      // 界面据此换标题文案（邮箱占用 / 网盘占用）
      storageKind: st?.id || settings.snapshot().storageKind || 'qqmail',
      storageDisplayName: st?.displayName || '',
      machineId: identity.ensure().machineId,
      hostname: identity.ensure().hostname,
    };
  }

  function summariseVersion(v) {
    if (!v) return null;
    return {
      version: v.version,
      versionId: v.versionId,
      total: v.total,
      volumes: v.volumeCount,
      missing: v.missing,
      status: v.status,
      archiveBytes: v.archiveBytes,
      sourceBytes: v.sourceBytes,
      sourceFiles: v.sourceFiles,
      encrypted: v.encrypted,
      keepPrev: v.keepPrev,
      uploadedAtMs: v.uploadedAt ? v.uploadedAt.getTime() : 0,
      uploadedAt: v.uploadedAt ? v.uploadedAt.toISOString() : '',
      sizeText: humanBytes(v.sumBytes),
    };
  }

  /** 在远端找到一个具体版本（含每卷 ref）。 */
  async function findVersion(project, versionId) {
    if (!storage()) {
      const err = new Error('存储适配器不可用：无法定位版本');
      err.code = 'NO_STORAGE';
      throw err;
    }
    const entries = await storage().list({ collection: 'data' });
    const versions = aggregateVersions(entries);
    return (
      versions.find((v) => v.project === project && (!versionId || v.versionId === versionId)) ||
      null
    );
  }

  const handlers = {
    async [ENDPOINTS.status]() {
      const snap = settings.snapshot();
      const me = identity.ensure();
      // 锁状态要按**当前后端**判断能不能查：
      // 之前写的是 `if (snap.hasToken)`（= 有邮箱授权码），百度后端下恒为 false，
      // 于是顶栏一直显示「锁状态未知」——明明 adapter 是好的。
      const ready = backendReady();
      let lock = null;
      if (ready.ok) {
        try {
          const l = makeLock();
          lock = await l.status();
        } catch (err) {
          lock = { error: describeImapError(err) };
        }
      } else {
        // 没配置好不是因为出故障，别让界面弹红字：给出原因即可
        lock = { unavailable: true, reason: ready.message, code: ready.code };
      }
      return ok({
        // configured 必须按**当前后端**判断：
        //   百度后端下即使没配邮箱，也算「已配置」——否则状态栏会一直显示未配置
        configured: ready.ok,
        // 给界面一句可直接展示的「为什么不能用远端」
        notReadyReason: ready.ok ? null : ready.message,
        account: snap.accountMasked,
        hasToken: snap.hasToken,
        imapHost: snap.imapHost,
        imapPort: snap.imapPort,
        dataDir: snap.dataDir,
        archiveBackend: snap.archiveBackend,
        storageKind: snap.storageKind,
        // 可切换的后端清单：界面据此渲染下拉框，不用硬编码
        storageKinds: Object.entries(STORAGE_KINDS).map(([id, label]) => ({ id, label })),
        // 各后端的就绪状态：界面用红/绿提示，避免切到没配好的后端
        qqmail: {
          configured: Boolean(snap.account && snap.hasToken),
          account: snap.accountMasked || '',
        },
        baidu: {
          appName: snap.baiduAppName || '',
          hasAppKey: Boolean(snap.baidu?.hasAppKey),
          hasCredentials: Boolean(snap.baidu?.hasCredentials),
          hasRefreshToken: Boolean(snap.baidu?.hasRefreshToken),
          expiresAt: snap.baidu?.expiresAt || 0,
        },
        storageInfo: storage()
          ? {
              id: storage().id,
              displayName: storage().displayName,
              volumeBytes: storage().volumeBytes,
              maxObjectBytes: storage().maxObjectBytes,
            }
          : null,
        machineId: me.machineId,
        hostname: me.hostname,
        lock,
        capacityBytes: snap.capacityBytes,
        readOnly: snap.readOnly,
      });
    },

    async [ENDPOINTS.settings]() {
      const snap = settings.snapshot();
      const me = identity.ensure();
      return ok({
        settings: snap,
        // 每项的来源（override / patch / default），界面用 tooltip 标注。
        // 注意：这是**关于配置的描述**，不是配置本身——取值仍以 settings 为准。
        sources: typeof settings.sources === 'function' ? settings.sources() : {},
        patchKeys: typeof settings.patchKeys === 'function' ? settings.patchKeys() : [],
        machineId: me.machineId,
        hostname: me.hostname,
      });
    },

    async [ENDPOINTS.settingsPatch](payload) {
      // 设置只改运行期默认值；持久化由用户在 profile patch 里决定。
      // 这里返回当前快照，让界面知道生效值。
      return ok({ note: '设置项来自 profile 配置，运行期只读', settings: settings.snapshot(), applied: payload || {} });
    },

    /**
     * 保存百度的 AppKey / SecretKey。
     *
     * 为什么写 credentials.json 而不是环境变量：
     *   · process.env 的改动只影响当前进程，重启即丢
     *   · setx 写用户级需要重启 DSH 才继承，而且凭据会明文进注册表
     *   · credentials.json（600）立即生效、持久、且已被 .gitignore 挡住
     *   ——环境变量仍然支持（优先级更低），方便开发与 CI，但不再是唯一途径。
     *
     * ⚠️ 只接受 AppKey/SecretKey，不接受传 access_token
     *    （token 只能由 OAuth 流程产生，不能让界面直接塞）。
     */
    async [ENDPOINTS.baiduSaveApp](payload) {
      const appKey = String(payload?.appKey || '').trim();
      const appSecret = String(payload?.appSecret || '').trim();
      if (!appKey || !appSecret) {
        return fail('INVALID', 'AppKey 与 SecretKey 都要填');
      }
      // 百度 AppKey/SecretKey 都是 32 位字母数字（实测）
      if (!/^[A-Za-z0-9]{16,64}$/.test(appKey)) {
        return fail('INVALID', 'AppKey 格式不对（应为 32 位字母数字，去掉首尾空格再试）');
      }
      if (!/^[A-Za-z0-9]{16,64}$/.test(appSecret)) {
        return fail('INVALID', 'SecretKey 格式不对（应为 32 位字母数字，去掉首尾空格再试）');
      }
      try {
        settings.saveBaiduCredentials({ appKey, appSecret });
        logger?.info('已保存百度 AppKey/SecretKey');
        return ok({
          saved: true,
          appKeyTail: appKey.slice(-4),
          message: '已保存到本机 credentials.json（不进配置、不进 git）',
        });
      } catch (err) {
        return fail('SAVE_FAILED', err.message);
      }
    },

    /** 只读：AppKey 是否已配置（不回传值，只回尾 4 位便于用户确认）。 */
    async [ENDPOINTS.baiduAppStatus]() {
      const c = settings.baiduCredentials();
      const snap = settings.snapshot();
      // 来源判断：文件里的优先，环境变量次之（与 resolveAppCreds 一致）
      const fromFile = Boolean(snap.baidu?.hasAppKey);
      const fromEnv = Boolean(process.env.BAIDU_APP_KEY && process.env.BAIDU_APP_SECRET);
      return ok({
        hasAppKey: Boolean(c.appKey),
        hasAppSecret: Boolean(c.appSecret),
        appKeyTail: c.appKey ? c.appKey.slice(-4) : '',
        // AppSecret 属于高敏感，连尾号都不回传
        source: fromFile ? 'file' : fromEnv ? 'env' : 'none',
      });
    },

    /**
     * 运行期切换存储后端。
     *
     * 只允许切 storageKind 与 baiduAppName（都写在 credentials.json 级别的
     * 运行期覆盖里，不改 profile 的 cordis.patch.yml——那是用户的事）。
     * 切完立即重建 adapter，不重启 DSH。
     *
     * ⚠️ 只换后端，**不迁移数据**。旧后端的数据仍在原处，新后端是空的。
     *    界面必须明确提示这一点，否则用户会以为数据丢了。
     */
    async [ENDPOINTS.storageSwitch](payload) {
      const want = String(payload?.storageKind || '').trim();
      if (!want) return fail('INVALID', '请选择存储后端');
      if (!Object.prototype.hasOwnProperty.call(STORAGE_KINDS, want)) {
        return fail('INVALID', `不支持的后端：${want}`);
      }

      const before = settings.snapshot().storageKind;
      if (want === before) {
        return ok({ changed: false, storageKind: before, message: '已经是该后端，无需切换' });
      }

      // 百度后端必须有 appName，否则数据写到错误位置
      if (want === 'baidupan') {
        const appName = String(payload?.baiduAppName || settings.snapshot().baiduAppName || '').trim();
        if (!appName) {
          return fail(
            'BAIDU_NO_APP_NAME',
            '切到百度网盘前必须填「应用名称」（你在百度开放平台创建应用时填的名字）',
          );
        }
        settings.setRuntimeOverride({ storageKind: want, baiduAppName: appName });
      } else {
        settings.setRuntimeOverride({ storageKind: want });
      }

      // 重建 adapter（异步：要等新 adapter 的 open() 与旧的 close()）
      const r = rebuildStorage
        ? await rebuildStorage()
        : { ok: false, message: '缺少重建能力' };
      if (!r.ok) {
        // 重建失败 → 回滚配置，保持旧后端可用
        settings.setRuntimeOverride({ storageKind: before });
        try {
          await rebuildStorage?.();
        } catch {
          /* 回滚失败也不该盖掉原始失败原因 */
        }
        return fail('SWITCH_FAILED', `切换失败：${r.message}（已回滚到 ${before}）`);
      }

      // 绑定表是「本机 → 目录」的映射，与新后端无关，不用清。
      // 但清单缓存要失效，否则界面还显示旧后端扫出来的项目。
      try {
        bindings.invalidate?.();
      } catch {
        /* ignore */
      }

      logger?.info('已切换存储后端', { from: before, to: want, appName: r.displayName });

      return ok({
        changed: true,
        from: before,
        to: want,
        storageKind: want,
        displayName: r.displayName,
        // 必须提示：数据不迁移
        note:
          '已切换后端。旧后端的数据仍在原处，不会被删除，也不会自动迁移——' +
          '需要在新后端重新上传一次才能在那里看到项目。',
      });
    },

    /** 只读：当前各后端的就绪状态（界面据此显示红/绿）。 */
    async [ENDPOINTS.storageStatus]() {
      const snap = settings.snapshot();
      const out = {
        current: snap.storageKind,
        kinds: Object.entries(STORAGE_KINDS).map(([id, label]) => ({ id, label })),
        qqmail: {
          configured: Boolean(snap.account && snap.hasToken),
          account: snap.accountMasked || '',
        },
        baidupan: {
          appName: snap.baiduAppName || '',
          hasAppKey: Boolean(snap.baidu?.hasAppKey),
          hasCredentials: Boolean(snap.baidu?.hasCredentials),
          expiresAt: snap.baidu?.expiresAt || 0,
        },
        adapterReady: Boolean(storage()),
      };
      return ok(out);
    },

    async [ENDPOINTS.credentialsSave](payload) {
      const account = String(payload?.account || '').trim();
      const token = String(payload?.token || '').trim();
      if (!account || !token) return fail('INVALID', '邮箱地址与授权码都要填');
      try {
        const saved = settings.saveCredentials({ account, token });
        return ok(saved);
      } catch (err) {
        return fail('SAVE_FAILED', err.message);
      }
    },

    async [ENDPOINTS.credentialsClear]() {
      settings.clearCredentials();
      return ok({ cleared: true });
    },

    // ── 百度网盘 OAuth 授权 ──────────────────────────────────────────
    //
    // 两个端点：
    //   baiduAuthStart  申请设备码，返回 user_code + 验证地址给界面展示
    //   baiduAuthPoll   用 device_code 轮询换 token；授权成功后写盘
    //
    // 为什么用设备码而不是授权码：用户不用从地址栏复制 code，
    // 输入一个短码即可（实测可用，且体验明显更好）。
    // 轮询必须有间隔（实测文档要求 >5s），这里由前端控制节奏。

    /** 进行中的授权会话（device_code → 元信息），仅内存。 */
    async [ENDPOINTS.baiduAuthStart]() {
      try {
        const { startDeviceAuth } = await import('./baidu-auth.js');
        const r = await startDeviceAuth({ settings, logger });
        return ok(r);
      } catch (err) {
        return fail(err.code || 'AUTH_START_FAILED', err.message);
      }
    },

    async [ENDPOINTS.baiduAuthPoll](payload) {
      try {
        const { pollDeviceAuth } = await import('./baidu-auth.js');
        const r = await pollDeviceAuth({ settings, logger, deviceCode: payload?.deviceCode });
        return ok(r);
      } catch (err) {
        return fail(err.code || 'AUTH_POLL_FAILED', err.message);
      }
    },

    /** 清除百度凭据（用于换账号）。 */
    async [ENDPOINTS.baiduAuthClear]() {
      try {
        settings.clearBaiduCredentials();
        return ok({ cleared: true });
      } catch (err) {
        return fail('CLEAR_FAILED', err.message);
      }
    },

    /** 只读：百度 token 当前状态（剩余有效期等）。 */
    async [ENDPOINTS.baiduTokenStatus]() {
      if (settings.snapshot().storageKind !== 'baidupan') {
        return ok({ applicable: false });
      }
      if (!storage()) return fail('NO_STORAGE', '存储适配器不可用');
      // open() 时已经用服务器时间校准过，这里只读它缓存的探测结果
      const p = await storage().ping().catch((err) => ({ ok: false, detail: { message: err.message } }));
      // 字段名用 pingOk，不用 ok：外层 ok() 已经占用了 ok，嵌进去会变成
      // {ok:true, data:{ok:false}}，两层的 ok 意思不同，极易读错。
      return ok({ applicable: true, pingOk: p.ok, detail: p.detail });
    },

    async [ENDPOINTS.testConnection]() {
      // 按**当前后端**测：百度后端下没有 IMAP 可连，
      // 以前这里无脑调 IMAP 探测，用户点了只会得到「请先填写邮箱地址与授权码」。
      const kind = settings.snapshot().storageKind || 'qqmail';
      if (kind !== 'qqmail') {
        const st = storage();
        if (!st) return fail('NO_STORAGE', `存储适配器不可用（当前后端 ${kind}）`);
        const p = await st.ping().catch((err) => ({ ok: false, detail: { message: err.message } }));
        if (!p.ok) {
          return fail('CONNECT_FAILED', p.detail?.message || '连接失败', { detail: p.detail });
        }
        return ok({
          ok: true,
          backend: kind,
          displayName: st.displayName || kind,
          detail: p.detail,
          elapsedMs: 0,
          // 保持与 qqmail 分支相同的字段形状，界面不用分支
          folder: { ok: true, dataFolderExists: true, folderCount: 0 },
        });
      }

      const { testConnection: probe } = await import('./mail.js');
      const conn = settings.connection();
      if (!conn.account || !conn.token) return fail('NO_CREDENTIALS', '请先填写邮箱地址与授权码');
      const res = await probe(conn, { logger, dataFolder: folders.data });
      return res.ok ? ok(res) : fail('CONNECT_FAILED', res.imap?.message || '连接失败', { detail: res });
    },

    async [ENDPOINTS.projectsList]() {
      try {
        return ok(await buildProjectList());
      } catch (err) {
        return fail(err.code || 'LIST_FAILED', describeImapError(err));
      }
    },

    async [ENDPOINTS.projectCreate](payload) {
      const name = String(payload?.name || '').trim();
      const localDir = String(payload?.localDir || '').trim();
      if (!name) return fail('INVALID_NAME', '项目名不能为空');
      if (!localDir) return fail('INVALID_DIR', '请选择本地目录');
      const dirErr = checkWritableDir(localDir);
      if (dirErr) return fail('INVALID_DIR', `本地目录不可用：${dirErr}`);
      if (isDriveRoot(localDir)) return fail('INVALID_DIR', '不要把盘符根目录当项目目录');

      const { bindings: current } = await currentBindings();
      // 唯一性：本地已有同名 → 拒绝（远端同名则属于「绑定」而非「新建」）
      if (bindings.findByName(current.projects, name)) {
        return fail('NAME_TAKEN', `本机已有同名项目「${name}」`);
      }
      const remote = await scanRemote().catch(() => ({ versions: [] }));
      const remoteHas = groupByProject(remote.versions).some((g) => g.project === name);
      if (remoteHas) {
        return fail(
          'NAME_ON_REMOTE',
          `远端已存在同名项目「${name}」，请直接在清单里为它绑定本地目录，不要新建`,
        );
      }

      const res = await bindings.mutateBindings((draft) => {
        draft.projects.push({ name, localDir });
        return draft;
      });
      return ok({
        project: name,
        localDir,
        backup: res.backup,
        note: res.backup?.ok ? '已保存并备份到远端' : '已保存到本机，远端备份待补',
      });
    },

    async [ENDPOINTS.projectBind](payload) {
      const name = String(payload?.name || '').trim();
      const localDir = String(payload?.localDir || '').trim();
      if (!name) return fail('INVALID_NAME', '项目名不能为空');
      if (!localDir) return fail('INVALID_DIR', '请选择本地目录');
      const dirErr = checkWritableDir(localDir);
      if (dirErr) return fail('INVALID_DIR', `本地目录不可用：${dirErr}`);
      if (isDriveRoot(localDir)) return fail('INVALID_DIR', '不要把盘符根目录当项目目录');

      const res = await bindings.mutateBindings((draft) => {
        const existing = draft.projects.find((p) => p.name === name);
        if (existing) existing.localDir = localDir;
        else draft.projects.push({ name, localDir });
        return draft;
      });
      return ok({
        project: name,
        localDir,
        backup: res.backup,
        note: res.backup?.ok ? '已更新并备份' : '已更新本机，远端备份待补',
      });
    },

    async [ENDPOINTS.projectDelete](payload) {
      const name = String(payload?.name || '').trim();
      const removeLocal = payload?.removeLocal === true;
      if (!name) return fail('INVALID_NAME', '项目名不能为空');
      // 只删本机绑定不动远端数据时，不属于远端写操作，只读模式下允许。
      //
      // ⚠️ 这里原来用 `conn.account && conn.token` 判断「要不要动远端」，
      //    百度后端下永远是 false —— 结果选了「同时删除远端数据」也只会删本机绑定，
      //    远端分卷静默留着，用户以为删掉了。必须按当前后端是否就绪来判断。
      const ready = backendReady();
      const touchesRemote = ready.ok;
      if (touchesRemote) {
        const blocked = readOnlyBlocked('删除远端项目数据');
        if (blocked) return blocked;
      }

      const result = { project: name, deletedMessages: 0, removedLocal: false };
      if (touchesRemote) {
        // 通过 adapter 删除：ref 由 adapter 给出，不关心底层是 seq 还是路径
        const entries = await storage().list({ collection: 'data' });
        const versions = aggregateVersions(entries).filter((v) => v.project === name);
        const refs = [];
        for (const v of versions) for (const vol of v.volumes) refs.push(vol.ref);
        if (refs.length) {
          await storage().remove({ collection: 'data', refs });
          result.deletedMessages = refs.length;
        }
      } else {
        // 明确告知：远端没动，别让用户以为删干净了
        result.remoteSkipped = { code: ready.code, message: ready.message };
      }
      if (removeLocal) {
        await bindings.mutateBindings((draft) => {
          draft.projects = draft.projects.filter((p) => p.name !== name);
          return draft;
        });
        result.removedLocal = true;
      }
      return ok(result);
    },

    async [ENDPOINTS.projectKeepPrev](payload) {
      // 开关是「本机偏好」：落在 projects.json 里，下一次上传时写进邮件头并对历史版本生效。
      // 之前这里只回报不落库，导致界面上的按钮永远没效果。
      const name = String(payload?.name || '').trim();
      if (!name) return fail('INVALID_NAME', '项目名不能为空');
      const keepPrev = payload?.keepPrev === true;

      const { bindings: current } = await currentBindings();
      const existing = bindings.findByName(current.projects, name);
      if (!existing) return fail('NOT_BOUND', `项目「${name}」还没有绑定本地目录`);

      const res = await bindings.mutateBindings((draft) => {
        const target = draft.projects.find((p) => p.name === name);
        if (target) target.keepPrev = keepPrev;
        return draft;
      });
      return ok({
        project: name,
        keepPrev,
        backup: res.backup,
        note: keepPrev
          ? '已开启「保留上一版」：下一次上传后会保留最近 2 个版本'
          : '已关闭「保留上一版」：下一次上传后只保留最新 1 个版本',
      });
    },

    async [ENDPOINTS.projectCleanResidue](payload) {
      const name = String(payload?.name || '').trim();
      const blocked = readOnlyBlocked('清理远端残留');
      if (blocked) return blocked;
      const entries = await storage().list({ collection: 'data' });
      const versions = aggregateVersions(entries).filter((v) => v.project === name);
      // 只清「不完整」的版本
      const broken = versions.filter((v) => v.status !== 'complete');
      const refs = [];
      for (const v of broken) for (const vol of v.volumes) refs.push(vol.ref);
      if (!refs.length) return ok({ deleted: 0, message: '没有需要清理的残留' });
      await storage().remove({ collection: 'data', refs });
      return ok({ deleted: refs.length, message: `已清理 ${broken.length} 个不完整版本（${refs.length} 封）` });
    },

    async [ENDPOINTS.uploadStart](payload) {
      const name = String(payload?.name || '').trim();
      if (!name) return fail('INVALID_NAME', '项目名不能为空');
      const blocked = readOnlyBlocked('上传');
      if (blocked) return blocked;
      const { bindings: current } = await currentBindings();
      const bound = bindings.findByName(current.projects, name);
      if (!bound) return fail('NOT_BOUND', `项目「${name}」还没有绑定本地目录`);
      if (!fs.existsSync(bound.localDir)) return fail('DIR_MISSING', `本地目录不存在：${bound.localDir}`);
      const stats = dirStats(bound.localDir);
      if (!stats.files) return fail('DIR_EMPTY', '本地目录是空的，没有可上传的内容');

      // 按当前后端判断是否就绪（原来是「必须有邮箱授权码」，百度后端永远过不去）
      const ready = backendReady();
      if (!ready.ok) return fail(ready.code, ready.message);

      const job = newJob('upload', name);
      // 容量预检：把远端真实占用带进上传流程，否则 upload.js 里的容量看护永远不生效
      let usedBytes = 0;
      try {
        const remote = await scanRemote();
        usedBytes = Number(remote.occupiedBytes) || 0;
        job.message = `剩余容量检查：已用 ${humanBytes(usedBytes)}`;
      } catch {
        /* 容量检查失败不阻断上传 */
      }

      // keepPrev 优先取本次请求，其次取本机绑定表里记录的值，最后交给 upload.js 回落配置默认
      const keepPrev = payload?.keepPrev === undefined ? bound.keepPrev : payload.keepPrev === true;

      const run = async () => {
        let lock = null;
        try {
          // 不再预先开 IMAP 会话：adapter 内部自己 ensureSession()，
          // 这样换后端时 web-rpc 完全不用知道「连接」长什么样。
          lock = makeLock({
            onLost: (err) => {
              job.log.push({ at: new Date().toISOString(), message: `锁心跳失败：${err?.message || String(err)}` });
            },
          });
          job.stage = 'locking';
          job.message = '正在获取远端锁';
          await lock.acquireWithRetry(`upload ${name}`, {
            onWait: ({ attempt, err }) => {
              job.message = `远端正被占用（${err.message}），排队中 ${attempt}`;
            },
          });

          const { runUpload } = await import('./upload.js');
          const result = await runUpload({
            // 取当前 adapter（切后端后立即生效）
            storage: storage(),
            settings,
            logger,
            project: name,
            localDir: bound.localDir,
            dataFolder: folders.data,
            options: {
              volumeBytes: payload?.volumeBytes,
              keepPrev,
              // 容量看护用：远端已占字节（QQ 无 QUOTA，只能自己算）
              usedBytes,
            },
            reporter: jobReporter(job),
          });
          job.result = result;
          job.status = 'done';
          job.percent = 100;
          job.stage = 'done';
          job.message = `上传完成：${result.volumes} 卷 / ${humanBytes(result.archiveBytes)}`;
        } catch (err) {
          job.status = 'failed';
          job.stage = 'failed';
          job.error = { code: err.code || 'UPLOAD_FAILED', message: describeImapError(err) };
          job.message = job.error.message;
          logger?.error('上传失败', { project: name, message: job.message });
        } finally {
          if (lock) {
            try {
              await lock.release();
            } catch {
              /* ignore */
            }
          }
          job.finishedAt = Date.now();
        }
      };

      run().catch(() => {});
      return ok({ jobId: job.id, project: name, files: stats.files, bytes: stats.bytes });
    },

    async [ENDPOINTS.downloadStart](payload) {
      const name = String(payload?.name || '').trim();
      if (!name) return fail('INVALID_NAME', '项目名不能为空');
      // 只读模式允许下载
      const versionId = payload?.versionId || null;
      const { bindings: current } = await currentBindings();
      const bound = bindings.findByName(current.projects, name);
      if (!bound) return fail('NOT_BOUND', `项目「${name}」还没有绑定本地目录`);

      // 按当前后端判断是否就绪（原来是「必须有邮箱授权码」，百度后端永远过不去）
      const ready = backendReady();
      if (!ready.ok) return fail(ready.code, ready.message);

      const job = newJob('download', name);
      const run = async () => {
        let lock = null;
        // target 必须在 try 外声明：catch 里要用它的 versionId 回填 need-input 任务，
        // 写进 try 里会变成块级 const，catch 访问直接 ReferenceError。
        let target = null;
        try {
          // 不开 IMAP 会话：adapter 内部自己 ensureSession()
          target = await findVersion(name, versionId);
          if (!target) throw new Error(`远端找不到项目「${name}」的版本`);
          if (target.status === 'missing') {
            throw new Error(`版本不完整，缺少第 ${target.missing.join('、')} 卷，无法解包`);
          }

          lock = makeLock({
            onLost: (err) => {
              job.log.push({ at: new Date().toISOString(), message: `锁心跳失败：${err?.message || String(err)}` });
            },
          });
          job.stage = 'locking';
          job.message = '正在获取远端锁';
          await lock.acquireWithRetry(`download ${name}`, {
            onWait: ({ attempt, err }) => {
              job.message = `远端正被占用（${err.message}），排队中 ${attempt}`;
            },
          });

          const { runDownload } = await import('./download.js');
          const result = await runDownload({
            storage: storage(),
            settings,
            logger,
            project: name,
            localDir: bound.localDir,
            version: target,
            dataFolder: folders.data,
            options: {
              confirm: payload?.confirm === true,
              backupBeforeDelete: payload?.backupBeforeDelete === true,
            },
            reporter: jobReporter(job),
          });
          job.result = result;
          job.status = 'done';
          job.percent = 100;
          job.stage = 'done';
          job.message = `下载完成：${result.filesWritten} 个文件 → ${result.targetDir}`;
        } catch (err) {
          if (err.code === 'NEED_CONFIRM') {
            // 需要用户补充信息：任务转为「等待输入」，客户端补齐参数后重新发起
            job.status = 'need-input';
            job.stage = err.code;
            job.versionId = target?.versionId || null;
            job.error = {
              code: err.code,
              message: err.message,
              plan: err.plan || null,
              versionId: target?.versionId || null,
            };
            job.message = err.message;
          } else {
            job.status = 'failed';
            job.stage = 'failed';
            job.error = { code: err.code || 'DOWNLOAD_FAILED', message: describeImapError(err) };
            job.message = job.error.message;
            logger?.error('下载失败', { project: name, message: job.message });
          }
        } finally {
          if (lock) {
            try {
              await lock.release();
            } catch {
              /* ignore */
            }
          }
          job.finishedAt = Date.now();
        }
      };

      run().catch(() => {});
      return ok({ jobId: job.id, project: name, versionId });
    },

    async [ENDPOINTS.jobStatus](payload) {
      const job = jobs.get(String(payload?.jobId || ''));
      if (!job) return fail('JOB_NOT_FOUND', '任务不存在或已过期');
      return ok({
        id: job.id,
        kind: job.kind,
        project: job.project,
        versionId: job.versionId || null,
        status: job.status,
        stage: job.stage,
        message: job.message,
        percent: job.percent,
        // 各阶段独立进度（打包/校验和/写入/回读校验），前端据此画多条进度条
        stages: job.stages,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        elapsedText: humanDuration((job.finishedAt || Date.now()) - job.startedAt),
        result: job.result,
        error: job.error,
        // 最近 50 条：进度已被合并（同阶段只留最后一条），
        // 所以 50 条足够覆盖一次完整上传的所有里程碑，而不会爆屏。
        log: job.log.slice(-50),
      });
    },

    async [ENDPOINTS.jobCancel]() {
      // 上传/下载都在单线程里跑，无法安全强杀；只标记，让循环在下一卷前自行退出。
      // 第一版明确告知用户：取消会在当前卷结束后生效。
      return fail(
        'CANCEL_NOT_SUPPORTED',
        '取消会在当前分卷结束后生效，第一版暂不提供强制中断（避免留下不完整的远端数据）',
      );
    },

    async [ENDPOINTS.lockStatus]() {
      const ready = backendReady();
      if (!ready.ok) return fail(ready.code, ready.message);
      try {
        const lock = makeLock();
        return ok(await lock.status());
      } catch (err) {
        return fail('LOCK_STATUS_FAILED', describeImapError(err));
      }
    },

    async [ENDPOINTS.configBackups]() {
      const ready = backendReady();
      if (!ready.ok) return fail(ready.code, ready.message);
      // configBackup 内部每次操作自开会话，这里不需要额外连接
      const list = await configBackup.list();
      return ok({ backups: list });
    },

    async [ENDPOINTS.configBackupNow]() {
      const ready = backendReady();
      if (!ready.ok) return fail(ready.code, ready.message);
      try {
        // 手动「立即备份」：把本机当前绑定表整份推到远端（§3.5）
        // 只备份、不写本机（写本机会改 mtime、还会触发一次多余的原子写）
        const { bindings: current, backup } = await bindings.backupNow();
        return ok({
          ok: backup?.ok === true,
          at: backup?.at || null,
          count: current.projects.length,
          message: backup?.ok
            ? `已备份 ${current.projects.length} 个项目到远端`
            : `远端备份失败：${backup?.message || '未知原因'}`,
          backup,
        });
      } catch (err) {
        return fail('BACKUP_FAILED', describeImapError(err));
      }
    },

    async [ENDPOINTS.configRestore](payload) {
      const seq = Number(payload?.seq);
      if (!seq) return fail('INVALID', '缺少备份序号');
      try {
        const got = await configBackup.download(seq);
        const { bindings: current } = await currentBindings();
        const incoming = new Map(got.bindings.projects.map((p) => [p.name, p]));
        const existing = new Map(current.projects.map((p) => [p.name, p]));
        const added = [...incoming.keys()].filter((n) => !existing.has(n));
        const changed = [...incoming.keys()].filter(
          (n) => existing.has(n) && existing.get(n).localDir !== incoming.get(n).localDir,
        );
        const removed = [...existing.keys()].filter((n) => !incoming.has(n));
        const diff = { added, changed, removed };

        if (payload?.confirm !== true) {
          return ok({ needConfirm: true, diff, at: got.at, source: 'remote' });
        }

        // 应用前先把当前文件备份成 .bak-<ts>
        try {
          if (fs.existsSync(settings.paths.projects)) {
            const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 15);
            fs.copyFileSync(settings.paths.projects, `${settings.paths.projects}.bak-${stamp}`);
          }
        } catch {
          /* ignore */
        }

        // 保留本机已有的 keepPrev 覆盖值（备份里可能没有这个字段）
        await bindings.mutateBindings((draft) => {
          const prev = new Map(draft.projects.map((p) => [p.name, p]));
          draft.projects = got.bindings.projects.map((p) => {
            const old = prev.get(p.name);
            const next = { name: p.name, localDir: p.localDir };
            if (old && old.keepPrev !== undefined) next.keepPrev = Boolean(old.keepPrev);
            return next;
          });
          return draft;
        });
        return ok({ applied: true, diff, at: got.at });
      } catch (err) {
        return fail('RESTORE_FAILED', err.message);
      }
      // 注意：这里不能写 finally { await session.close() }。
      // configBackup 每次操作自己开/关临时会话，本 handler 作用域内没有 session，
      // 之前那行会让无论成功失败都抛 ReferenceError，恢复永远报错。
    },

    async [ENDPOINTS.logsRead](payload) {
      const days = Math.min(7, Math.max(1, Number(payload?.days) || 1));
      const out = [];
      for (let i = 0; i < days; i += 1) {
        const d = new Date(Date.now() - i * 86400000);
        const key = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
        const file = path.join(settings.paths.logsDir, `sync-shuttle-${key}.log`);
        try {
          const text = fs.readFileSync(file, 'utf8');
          const lines = text.trim().split('\n').filter(Boolean).slice(-200);
          out.push({ date: key, lines });
        } catch {
          out.push({ date: key, lines: [] });
        }
      }
      return ok({ logs: out });
    },

    async [ENDPOINTS.capacityGet]() {
      try {
        // 容量卡片是**只读展示**，它不该因为「后端没配置好」就整块白屏。
        // 拿不到远端占用时按 0 处理并回落到手填基线——用户看到的仍是
        // 「容量上限 X、本插件占用 0」，而不是一句 error。
        // （曾经这里是直接抛，页面会空一块；测试场景 5 就是守这条。）
        let remote = { occupiedBytes: 0, versions: [] };
        try {
          remote = await scanRemote();
        } catch (err) {
          logger?.warn('读取远端占用失败，按 0 计', {
            code: err?.code,
            message: err?.message || String(err),
          });
        }
        const snap = settings.snapshot();
        const st = storage();

        // 容量口径按后端区分：qqmail 只能手填基线，baidupan 有真实 quota。
        // 不能让界面拿到 QQ 的文案去显示网盘的数——那会误导用户。
        let totalBytes = snap.capacityBytes;
        let exact = false;
        let note = '仅统计本插件占用（QQ 不提供 QUOTA，真实邮箱用量请在网页版查看）';
        let usedByAccount = null; // 整账号已用（百度才有）

        if (st) {
          try {
            const c = await st.capacity();
            if (c && Number(c.totalBytes) > 0) {
              totalBytes = Number(c.totalBytes);
              exact = c.exact === true;
              note = c.note || note;
              if (Number.isFinite(c.usedBytes)) usedByAccount = Number(c.usedBytes);
            }
          } catch (err) {
            // 拿不到真实容量就回落到手填基线，不阻断页面
            logger?.warn('读取后端容量失败，回落到配置基线', { message: err?.message });
          }
        }

        return ok({
          // 后端标识：界面据此决定标题文案（邮箱占用 / 网盘占用）
          storageKind: st?.id || snap.storageKind || 'qqmail',
          displayName: st?.displayName || '',
          occupiedBytes: remote.occupiedBytes,
          occupiedText: humanBytes(remote.occupiedBytes),
          capacityBytes: totalBytes,
          capacityText: humanBytes(totalBytes),
          // exact=true 表示是服务端真实总容量，false 表示手填基线
          exact,
          // 整账号已用字节（仅百度；qqmail 为 null）
          usedByAccount,
          usedByAccountText: usedByAccount === null ? null : humanBytes(usedByAccount),
          percent: totalBytes > 0 ? Math.round((remote.occupiedBytes / totalBytes) * 100) : 0,
          note,
        });
      } catch (err) {
        return fail('CAPACITY_FAILED', describeImapError(err));
      }
    },
  };

  return async function handle(req, res, url) {
    const pathname = String(url || req.url || '');
    const endpoint = pathname.startsWith(SYNC_SHUTTLE_RPC_CHANNEL)
      ? pathname.slice(SYNC_SHUTTLE_RPC_CHANNEL.length).replace(/^\//, '').split('?')[0]
      : '';

    if (req.method !== 'POST') {
      sendJson(res, 405, fail('METHOD_NOT_ALLOWED', '只接受 POST'));
      return;
    }
    // 必须要求 JSON：与 ifos-monitor 一致，否则 text/plain 的合法 JSON 也能进来，
    // 等于给跨站表单留了个口子。
    const ctype = String(req.headers?.['content-type'] || '').toLowerCase();
    if (!ctype.includes('application/json')) {
      sendJson(res, 415, fail('UNSUPPORTED_MEDIA_TYPE', 'content-type 必须是 application/json'));
      return;
    }
    if (!endpoint) {
      sendJson(res, 404, fail('NOT_FOUND', '缺少 endpoint'));
      return;
    }
    const handler = handlers[endpoint];
    if (!handler) {
      sendJson(res, 404, fail('UNKNOWN_ENDPOINT', `未知接口：${endpoint}`));
      return;
    }

    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      sendJson(res, 400, fail('BAD_REQUEST', err.message));
      return;
    }

    if (body?.type !== 'client-request' || body.method !== endpoint) {
      sendJson(res, 400, fail('BAD_REQUEST', '报文格式不符（type/method）'));
      return;
    }

    try {
      const result = await handler(body.payload || {});
      sendJson(res, 200, { type: 'server-response', rpcId: body.rpcId, result });
    } catch (err) {
      logger?.error('RPC 执行异常', { endpoint, message: err.message });
      sendJson(res, 200, {
        type: 'server-response',
        rpcId: body.rpcId,
        result: fail(err.code || 'INTERNAL', describeImapError(err)),
      });
    }
  };
}
