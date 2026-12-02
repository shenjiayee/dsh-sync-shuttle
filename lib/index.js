// 插件入口。
//
// 单例兜底：link: 方式安装时，DSH 热重载会再次调用 apply()，
// 若不清理上一次实例，会出现双 dispatcher / 双定时器。
// 沿用 ifos-monitor 的做法：globalThis[Symbol.for(...)]。

import fs from 'node:fs';
import { createSettings } from './settings.js';
import { createLogger } from './log.js';
import { createMachineIdentity, createConfigBackup } from './config-store.js';
import { createBindingsStore } from './bindings.js';
import { MailSession } from './mail.js';
import { createDispatcher, SYNC_SHUTTLE_RPC_CHANNEL } from './web-rpc.js';
import { ensureDirs, resolveMailFolders } from './paths.js';
import { createStorageAdapter } from './storage/index.js';
import { LeaseGuard } from './lease.js';

export const name = 'sync-shuttle';
export const inject = ['tools'];

const INSTANCE_KEY = Symbol.for('dsh-sync-shuttle.instance');
const WEB_RETRY_MS = 500;
const WEB_RETRY_MAX = 20;

/**
 * 拿 webServer 服务。
 * Cordis 的 ctx 是 Proxy：访问尚未就绪的服务会直接抛错，
 * 所以必须 try 包裹，并且再兜一层 ctx.get()（ifos-monitor 的写法）。
 */
function webServerOf(ctx) {
  try {
    const direct = ctx?.webServer;
    if (direct && typeof direct.register === 'function') return direct;
  } catch {
    /* 服务还没就绪，继续兜底 */
  }
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get('webServer') : null;
    if (viaGet && typeof viaGet.register === 'function') return viaGet;
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * 取环境变量表。
 *
 * 环境变量不是 Cordis 服务：`ctx.env` 未在 inject 声明时会直接抛
 * `cannot get property "env" without inject`，插件因此整个激活失败。
 * 这里按 ifos-monitor 取 webServer 的同样写法——try 包裹后回退 process.env。
 * DSH_HOME 缺失时 resolveDataDir 会退回 ~/.dsh，结果与宿主一致。
 */
function envOf(ctx) {
  try {
    const direct = ctx?.env;
    if (direct && typeof direct === 'object') return direct;
  } catch {
    /* 不是服务，正常回退 */
  }
  return process.env;
}

export function apply(ctx, rawConfig = {}) {
  const previous = globalThis[INSTANCE_KEY];
  globalThis[INSTANCE_KEY] = null;
  if (previous && typeof previous.dispose === 'function') {
    try {
      previous.dispose();
    } catch {
      /* ignore */
    }
  }

  const env = envOf(ctx);
  const settings = createSettings(rawConfig || {}, { env });
  const paths = settings.paths;
  ensureDirs(paths);
  const logger = createLogger({ logsDir: paths.logsDir, level: settings.snapshot().logLevel });

  // 启动清理（§10.4）：build 全删；fetch 保留用于续传
  try {
    fs.rmSync(paths.buildDir, { recursive: true, force: true });
    fs.mkdirSync(paths.buildDir, { recursive: true });
  } catch (err) {
    logger.warn('清理打包临时目录失败', { message: err.message });
  }

  const identity = createMachineIdentity({ paths, logger });

  /** 开一个已连接的新会话（调用方负责 close）。 */
  async function makeSession() {
    const session = new MailSession(settings.connection(), { logger });
    await session.connect();
    return session;
  }

  // ── 存储适配器（adapter pattern）─────────────────────────────────
  //
  // 核心流程只认这个 adapter，不再直接依赖 IMAP 细节。
  //
  // ⚠️ 运行期可切换：storageKind 可以在设置页改，改完**立即重建 adapter**，
  //    不需要重启 DSH。为了让「下游拿到的引用跟着换」，这里不导出变量本身，
  //    而是导出一个 getter（见下方 storageRef）。所有使用方都走
  //    storageRef.current 取值，而不是在构造时把 adapter 存进闭包。
  //
  // 远端文件夹名在这里解析：
  //   生产 → Sync-Shuttle / -Config / -Lock
  //   测试 → 由 folderPrefix 加前缀（如 Testing-），让测试与生产数据彻底隔离。
  const snap0 = settings.snapshot();
  let folders;
  try {
    folders = resolveMailFolders(snap0.folderPrefix);
  } catch (err) {
    logger.error('远端文件夹前缀非法，回落到生产文件夹', { message: err.message });
    folders = resolveMailFolders();
  }
  if (folders.prefix) {
    logger.warn('当前使用带前缀的远端文件夹（测试隔离模式）', {
      data: folders.data,
      config: folders.config,
      lock: folders.lock,
    });
  }

  /**
   * 依当前 settings 构造一个新的 adapter。
   * 切换后端、或改 baiduAppName / folderPrefix 后都调它重建。
   */
  function buildStorage() {
    const snap = settings.snapshot();
    const kind = snap.storageKind || 'qqmail';
    const isBaidu = kind === 'baidupan';

    if (isBaidu && !snap.baiduAppName) {
      const err = new Error(
        '百度后端需要 baiduAppName（你在百度开放平台创建应用时填的应用名称）',
      );
      err.code = 'BAIDU_NO_APP_NAME';
      throw err;
    }

    let fs2;
    try {
      fs2 = resolveMailFolders(snap.folderPrefix);
    } catch {
      fs2 = resolveMailFolders();
    }

    return createStorageAdapter(kind, {
      // 邮件后端用；百度后端忽略
      makeSession,
      logger,
      settings,
      folders: fs2,
      capacityBytes: snap.capacityBytes,
      // 百度后端专用
      appName: snap.baiduAppName,
      folderPrefix: snap.folderPrefix,
      credentials: isBaidu ? settings.baiduCredentials() : undefined,
      saveCredentials: isBaidu
        ? (next) => settings.saveBaiduCredentials(next)
        : undefined,
    });
  }

  /**
   * adapter 的持有者。**所有使用方都通过它取当前 adapter**，
   * 这样运行期换后端时不需要重新接线。
   *
   * ── 生命周期（open / close）为什么必须在这里管 ──────────────────
   * 之前 rebuild() 只做了「构造 + 换指针」，既不调新 adapter 的 open()，
   * 也不关旧的。后果有两个，都很隐蔽：
   *   · 百度后端的 open() 承担三件实事：用服务器时间校准 token 到期、
   *     探测 vipType、按会员身份改写 maxObjectBytes。没被调用 →
   *     block 恒按普通用户 4 MiB 切片、单文件上限恒 4 GiB，
   *     而且第一次请求就要等 ensureToken() 才顺带发现要刷新。
   *   · QQ 邮箱后端持有 IMAP 长连接。切后端或插件重载时旧连接无人关闭，
   *     连接数会一直涨，直到服务端踢掉（表现为莫名其妙的重连与超时）。
   * 所以这里改成：**同步构造 + 换指针**，然后**异步 open 新的 → close 旧的**。
   *
   * open() 失败**不丢弃**新 adapter，只降级：两个后端都是懒连接，
   * 首次真正用的时候还会再连；把「刚开机没网」当成「后端不可用」
   * 会让整个插件变 NO_STORAGE，那比慢一拍严重得多。
   */
  const storageRef = {
    current: null,
    kind: snap0.storageKind || 'qqmail',
    /** 串行化 open/close：并发调用时后来者等前一个完成，避免交叉关连接。 */
    _chain: Promise.resolve(),
    /**
     * 重建 adapter。
     *
     * ⚠️ 分两段，顺序不能反：
     *   ① **同步**构造并换指针 —— 保证 rebuild() 一返回，storage() 就有值。
     *      如果连构造都塞进异步链，apply() 返回的瞬间 current 还是 null，
     *      刚激活就点「刷新」会拿到 NO_STORAGE（启动竞态）。
     *   ② **异步** open 新的、close 旧的 —— 这两步可能要联网，不能阻塞激活。
     *
     * 返回的 Promise 在 open/close 都完成后 resolve，`storage.switch` 会等它。
     */
    rebuild() {
      const snap = settings.snapshot();
      const kind = snap.storageKind || 'qqmail';

      let next;
      try {
        next = buildStorage();
      } catch (err) {
        logger.error('存储适配器构造失败', { kind, message: err.message, code: err.code });
        // 构造失败不把旧的丢掉：旧后端还能用，比全挂好
        return Promise.resolve({ ok: false, kind, message: err.message, code: err.code });
      }

      // ① 同步换指针
      const old = this.current;
      this.current = next;
      this.kind = kind;
      logger.info('存储适配器已就绪', { kind, displayName: next.displayName });

      // ② 异步收尾：open 新的 → close 旧的
      this._chain = this._chain.then(
        () => this._settle(next, old),
        () => this._settle(next, old),
      );
      return this._chain.then(() => ({ ok: true, kind, displayName: next.displayName }));
    },
    async _settle(next, old) {
      try {
        await next.open();
      } catch (err) {
        // 不致命：两个后端都是懒连接，首次真正用的时候还会再连一次。
        // 但必须记下来 —— 「没准备就绪」和「准备就绪」在排障时完全不是一回事。
        logger.warn('存储适配器 open() 失败，降级为懒连接', {
          kind: this.kind,
          displayName: next.displayName,
          message: err.message,
          code: err.code,
        });
      }
      // close 旧的放在 open 之后：即使 close() 卡住或抛错，新 adapter 也已就位。
      if (old && old !== next) {
        try {
          await old.close();
        } catch (err) {
          logger.warn('关闭旧存储适配器失败', { message: err.message });
        }
      }
    },
  };
  // 启动时预建一次（不 await：open() 可能要联网，不能卡住插件激活）。
  storageRef.rebuild().catch((err) => {
    logger.error('启动时初始化存储适配器失败', { message: err.message });
  });

  const storage = () => storageRef.current;

  /**
   * 每次操作一个新的锁对象。
   * 锁一律走 LeaseGuard + adapter 原语。
   * ⚠️ 用 storage() 而不是缓存下来的 adapter —— 换后端后锁要跟着走新后端。
   */
  function makeLock(extra = {}) {
    const cur = storage();
    if (!cur) {
      const err = new Error('存储适配器不可用：无法建立远端锁');
      err.code = 'NO_STORAGE';
      throw err;
    }
    const snap = settings.snapshot();
    const me = identity.ensure();
    return new LeaseGuard(cur, {
      logger,
      ttlMs: snap.lockTtlMs,
      heartbeatMs: snap.lockHeartbeatMs,
      machineId: me.machineId,
      hostname: me.hostname,
      ...extra,
    });
  }

  const configBackup = createConfigBackup({
    storageRef,
    makeSession,
    identity,
    logger,
    folder: folders.config,
  });
  const bindings = createBindingsStore({ paths, logger, configBackup });

  const dispatcher = createDispatcher({
    settings,
    bindings,
    identity,
    configBackup,
    logger,
    makeSession,
    makeLock,
    // 传 getter 与重建能力，而不是固定 adapter
    storage,
    storageRef,
    rebuildStorage: () => storageRef.rebuild(),
    folders,
  });

  // 注册 HTTP 路由（webServer 可能还没就绪，重试）
  let webHandle = null;
  let webTimer = null;
  let webAttempt = 0;
  let disposed = false;

  function tryRegister() {
    if (disposed) return;
    const webServer = webServerOf(ctx);
    if (!webServer || typeof webServer.register !== 'function') {
      webAttempt += 1;
      if (webAttempt <= WEB_RETRY_MAX) {
        webTimer = setTimeout(tryRegister, WEB_RETRY_MS);
        if (typeof webTimer.unref === 'function') webTimer.unref();
      } else {
        logger.error('webServer 不可用，RPC 路由未注册', { attempts: webAttempt });
      }
      return;
    }
    try {
      webHandle = webServer.register({
        kind: 'prefix',
        path: SYNC_SHUTTLE_RPC_CHANNEL,
        handler: (req, res, url) =>
          Promise.resolve(dispatcher(req, res, url)).catch((err) => {
            logger.error('RPC 处理未捕获异常', { message: err.message });
            try {
              res.statusCode = 500;
              res.end(
                JSON.stringify({ type: 'server-response', result: { ok: false, error: { code: 'INTERNAL', message: err.message } } }),
              );
            } catch {
              /* ignore */
            }
          }),
      });
      logger.info('RPC 路由已注册', { path: SYNC_SHUTTLE_RPC_CHANNEL });
    } catch (err) {
      logger.error('注册 RPC 路由失败', { message: err.message });
    }
  }
  tryRegister();

  // 启动 3 秒后清理过期下载缓存 + 过期日志（不阻塞启动）
  const pruneTimer = setTimeout(() => {
    // 日志 14 天清理（§8）：之前从没被调用过，日志会无限增长
    try {
      const removedLogs = logger.prune?.() || [];
      if (removedLogs.length) logger.info('已清理过期日志', { count: removedLogs.length });
    } catch (err) {
      logger.warn('清理过期日志失败', { message: err.message });
    }
    import('./download.js')
      .then((m) => {
        const removed = m.pruneFetchCache(paths.fetchDir);
        if (removed.length) logger.info('已清理过期下载缓存', { count: removed.length });
      })
      .catch(() => {});
  }, 3000);
  if (typeof pruneTimer.unref === 'function') pruneTimer.unref();

  // 之后每 6 小时再清一次日志，防止长驻进程跨天不落新文件也不清旧文件
  const logPruneTimer = setInterval(() => {
    try {
      logger.prune?.();
    } catch {
      /* ignore */
    }
  }, 6 * 60 * 60 * 1000);
  if (typeof logPruneTimer.unref === 'function') logPruneTimer.unref();

  const instance = {
    dispose() {
      disposed = true;
      if (webTimer) clearTimeout(webTimer);
      if (pruneTimer) clearTimeout(pruneTimer);
      if (logPruneTimer) clearInterval(logPruneTimer);
      webTimer = null;
      // 释放 adapter：QQ 邮箱后端持有 IMAP 长连接，不关就会随每次重载泄漏。
      // 不 await（dispose 是同步契约），失败只记日志。
      try {
        const cur = storageRef.current;
        storageRef.current = null;
        cur?.close?.().catch?.(() => {});
      } catch {
        /* ignore */
      }
      try {
        if (typeof webHandle === 'function') webHandle();
        else webHandle?.dispose?.();
      } catch {
        /* ignore */
      }
      webHandle = null;
    },
    settings,
    bindings,
    identity,
    logger,
    applyAt: new Date().toISOString(),
  };
  globalThis[INSTANCE_KEY] = instance;

  return () => {
    try {
      instance.dispose();
    } finally {
      if (globalThis[INSTANCE_KEY] === instance) globalThis[INSTANCE_KEY] = null;
    }
  };
}
