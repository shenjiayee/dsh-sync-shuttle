// 上传流程（§4）。
//
// 关键点：
//   · 第 ⑤ 步回读校验不可跳过 —— 「写入成功」不等于「读得回来」
//   · 旧版本清理排在校验全部通过之后，且失败只记日志
//   · 单卷失败只重试该卷（先删同 versionId 同卷号的半成品）

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createArchive, testArchive } from './archive.js';
import { buildRawMessage, LIMITS } from './builder.js';
import { buildSubject, buildHeaders, buildManifestBody } from './envelope.js';
import {
  sha256File,
  versionStamp,
  randomVersionId,
  dirStats,
  humanBytes,
  humanDuration,
  formatRate,
  formatEta,
  percentOf,
} from './util.js';
import { describeImapError } from './mail.js';
import { simpleParser } from 'mailparser';

const MAX_RETRY_PER_VOLUME = 3;

/**
 * 把文件路径压短到适合进度条一行显示的长度。
 *
 * 进度条里的文件名只是「让用户知道在动哪个文件」，不需要完整路径；
 * 但也不能只剩文件名——大目录里同名文件很多，看不出位置。
 * 折中：保留末尾两段 + 省略号，超长时再截断。
 */
function shortenName(rel, maxLen = 48) {
  const parts = String(rel || '').split('/');
  const tail = parts.slice(-2).join('/');
  const prefix = parts.length > 2 ? '…/' : '';
  const s = prefix + tail;
  return s.length > maxLen ? `…${s.slice(-(maxLen - 1))}` : s;
}

/**
 * 把多个文件按顺序流式喂进同一个 SHA-256，得到「拼接后整包」的哈希。
 * 用于算分卷归档的整包哈希：不必真的把分卷拼成一个几十 GB 的文件。
 */
function sha256OfFiles(files) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let i = 0;
    const next = () => {
      if (i >= files.length) {
        resolve(hash.digest('hex'));
        return;
      }
      const stream = fs.createReadStream(files[i], { highWaterMark: 1024 * 1024 });
      i += 1;
      stream.on('error', reject);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', next);
    };
    next();
  });
}

/**
 * 算出本次上传该用哪条容量上限。
 *
 * 原则：**谁有真实数据，就以谁为准。**
 *
 *   ① adapter 声明了 `capacityGuard()` → 用它（百度网盘这类能查真实 quota 的后端）
 *      它自己知道总量和已用，比任何手填基线都准，而且口径是它自己的
 *      （网盘是整账号已用，邮箱是本插件占用）。
 *   ② adapter 没声明 → 回落 `snap.capacityBytes`
 *      （qqmail 的路径：QQ 不提供 QUOTA，只能手填 + 自算）
 *   ③ 基线与 adapter 都拿不到 → 返回 null，不做校验
 *
 * 为什么不让 adapter 一律实现 `capacity()` 就够了：
 *   `capacity()` 是**展示用**的（列表页容量条），语义是「总容量是多少」；
 *   而上传校验需要的是「还能不能再塞下这么多」。两者对 `used` 的口径要求不同
 *   （展示可以拿服务端的 used，校验必须用**本插件占用**的那部分来算增量，
 *    否则「网盘里存了 3 TB 电影」会让本插件永远传不上去）。
 *   所以这里要的是一个独立的、明确回答校验口径的钩子。
 *
 * @param opts.storage 当前 adapter
 * @param opts.snap    settings 快照
 * @param opts.used    调用方扫到的「本插件远端占用」字节
 * @returns {Promise<null | { used, total, label, hint, source }>}
 */
async function resolveCapacityGuard({ storage, snap, used, logger }) {
  const usedOwn = Number(used || 0);

  // ① adapter 自带校验口径
  if (storage && typeof storage.capacityGuard === 'function') {
    try {
      const g = await storage.capacityGuard({ usedOwnBytes: usedOwn });
      const total = Number(g?.totalBytes);
      if (Number.isFinite(total) && total > 0) {
        // adapter 给的已用字节优先；没给就用我们扫到的本插件占用
        const usedBytes = Number.isFinite(Number(g.usedBytes)) ? Number(g.usedBytes) : usedOwn;
        return {
          used: usedBytes,
          total,
          label: g.label || '',
          hint: g.hint || '请先删除旧数据或调整容量设置。',
          source: 'adapter',
        };
      }
      // 拿不到真实总量（比如 quota 接口临时失败）→ 继续往下回落，不阻断上传
      logger?.warn('adapter 未能给出容量上限，回落到配置基线', { total: g?.totalBytes });
    } catch (err) {
      logger?.warn('adapter 容量查询失败，回落到配置基线', { message: err?.message || String(err) });
    }
  }

  // ② 手填基线（qqmail 路径）
  const base = Number(snap?.capacityBytes || 0);
  if (base > 0) {
    return {
      used: usedOwn,
      total: base,
      // 邮箱文案保留原样，避免历史提示语突然变化
      label: '邮箱',
      hint: '请先删除旧项目或调整容量设置。',
      source: 'config',
    };
  }

  // ③ 没有基线也没声明 → 不校验
  return null;
}

/**
 * 执行一次完整上传。
 *
 * @param ctx { storage, session, settings, logger, project, localDir, options, reporter }
 *   storage —— 存储 adapter（新路径，优先使用）
 *   session —— 旧的 IMAP 会话（过渡期保留，storage 缺失时回退）
 */
export async function runUpload(ctx) {
  const {
    storage,
    session,
    settings,
    logger,
    project,
    localDir,
    options = {},
    reporter = {},
    dataFolder,
  } = ctx;

  const snap = settings.snapshot();
  // 分卷大小归 adapter 所有：它才知道后端能装多大。
  // 旧路径（无 storage）回退到配置值，仅为过渡期兼容。
  const volumeBytes = Number(storage?.volumeBytes || options.volumeBytes || snap.volumeBytes);
  const keepPrev = options.keepPrev === undefined ? snap.keepPrevDefault : Boolean(options.keepPrev);
  // 卷间间隔同理归 adapter 所有：它是「服务商软限流」的应对手段，
  // 只有邮件后端需要（连发多封容易被判垃圾邮件）。百度是硬配额（按请求数计费），
  // 加间隔纯属拖慢——adapter 若声明了 volumeGapMs，以它为准。
  //   未声明（如 qqmail）→ 回落配置项，行为不变
  //   声明为数字（如 baidupan 的 0）→ 该后端专用值
  const gapMs = Number(storage?.volumeGapMs ?? snap.volumeGapMs);

  const report = (stage, detail) => {
    try {
      reporter.onProgress?.({ stage, ...detail });
    } catch {
      /* 界面回调异常绝不影响上传 */
    }
  };

  // ① 前置检查
  report('precheck', { message: '检查源目录与归档后端' });
  if (!fs.existsSync(localDir)) {
    throw new Error(`源目录不存在：${localDir}`);
  }
  const stats = dirStats(localDir);
  if (!stats.files) {
    throw new Error('源目录是空的，没有可上传的内容');
  }
  // 打包后端已改为内置的纯 JS ZIP，不再依赖外部 7-Zip 可执行文件。
  // 这一步保留只为保持流程结构，本质上恒为可用。
  const { checkArchiveBackend } = await import('./archive.js');
  const backend = await checkArchiveBackend();
  if (!backend.ok) {
    throw new Error(`归档后端不可用：${backend.message}`);
  }

  // 容量看护：容量达到上限时拒绝上传（§5）
  //
  // ⚠️ 这里不能用 `used > 0` 当条件。usedBytes 来自调用方的远端扫描，
  //    「扫不到」和「确实一个字节都没占」都会得到 0，但前者绝不能因此
  //    静默关掉容量保护——那正是最需要拦住的时候。
  //    判据改为：只要配了基线就检查；扫不到占用时按 0 算，
  //    宁可漏放一个刚好卡在边界的上传，也不能整块功能悄悄失效。
  //
  // ⚠️ 上限必须**按后端取**。原来的写法一律用 snap.capacityBytes
  //    （= 给 QQ 邮箱手填的 12 GiB 基线），于是切到百度网盘之后：
  //      · 用一个跟网盘毫无关系的手填值当上限 → 5 TB 的账号被 12 GiB 拦住；
  //      · 百度明明能给出真实的 quota（used / total），却完全没用上。
  //    现在改成：adapter 声明了 capacityGuard 就往上报，没声明才回落手填基线。
  //    「谁有真实数据谁说了算」，新增后端不必再改这里。
  const guard = await resolveCapacityGuard({ storage, snap, used: options.usedBytes, logger });
  if (guard) {
    const projected = guard.used + stats.bytes;
    if (projected > guard.total) {
      const err = new Error(
        `${guard.label}容量不足：已用 ${humanBytes(guard.used)}，本次约 ${humanBytes(stats.bytes)}，` +
          `容量上限 ${humanBytes(guard.total)}。${guard.hint}`,
      );
      err.code = 'CAPACITY_EXCEEDED';
      err.capacity = { used: guard.used, total: guard.total, source: guard.source };
      throw err;
    }
  }

  const version = versionStamp();
  const versionId = randomVersionId();
  const buildDir = path.join(settings.paths.buildDir, versionId);
  fs.mkdirSync(buildDir, { recursive: true });

  let volumeFiles = [];
  let archiveFile = '';
  /** 打包时被跳过的条目（软链接/特殊文件/读不了的目录），随结果上报。 */
  let skippedEntries = [];

  try {
    // ② 打包（纯 JS ZIP，边打包边切片落盘）
    report('packing', { message: `正在打包 ${stats.files} 个文件（${humanBytes(stats.bytes)}）` });
    const packStartedAt = Date.now();
    const packed = await createArchive({
      sourceDir: localDir,
      outDir: buildDir,
      baseName: versionId,
      volumeBytes,
      // 压缩级别来自配置 archiveLevel（默认 1）。实测 level 1 比 6 快 2.5 倍、
      // 体积只多约 4%，详见 lib/paths.js DEFAULTS.archiveLevel 的注释。
      level: snap.archiveLevel,
      // 进度按**已读取的源字节**上报（createArchive 现在的口径），
      // 不再用「写进归档的压缩后字节 / 源字节」—— 那个比例在可压缩数据上
      // 永远到不了 100%，实测 8.5% 压缩比时进度条最高只到 8%。
      onProgress: (p) =>
        report('packing', {
          percent: p.percent,
          // 本阶段进度条按源字节算（与 percent 口径一致）
          bytes: p.sourceBytes,
          totalBytes: p.sourceTotal,
          // 文件计数：web-rpc 的 jobReporter 会把它映射成 index/total，
          // 前端就能显示「1234/37739 文件」而不只是字节数
          fileDone: p.files,
          fileTotal: p.fileTotal,
          // 处理速度与剩余时间：大目录动辄几分钟，没有这两个数用户无从判断
          rate: formatRate(p.sourceBytes, Date.now() - packStartedAt),
          eta: formatEta(p.sourceBytes, p.sourceTotal, Date.now() - packStartedAt),
          currentFile: p.currentFile || '',
          message:
            `打包 ${p.files}/${p.fileTotal} 个文件` +
            `（${humanBytes(p.sourceBytes)} / ${humanBytes(p.sourceTotal)}，${p.percent}%）` +
            (p.currentFile ? ` · ${shortenName(p.currentFile)}` : ''),
        }),
    });
    volumeFiles = packed.volumeFiles;
    archiveFile = packed.archiveFile;

    // 被跳过的条目（软链接 / 特殊文件 / 读不了的子目录）。
    // 这些内容**不会**进归档，镜像后对端也就没有它们 —— 必须让用户知道，
    // 否则"同步完成"这句话是骗人的。不阻断上传：跳过是有意设计（不跟随软链接），
    // 只是不能静默。
    if (Array.isArray(packed.skipped) && packed.skipped.length) {
      skippedEntries = packed.skipped;
      const sample = skippedEntries
        .slice(0, 5)
        .map((s) => `${s.rel}（${s.kind}）`)
        .join('、');
      report('packing', {
        message:
          `注意：有 ${skippedEntries.length} 个条目无法打包，不会出现在对端：` +
          `${sample}${skippedEntries.length > 5 ? ' 等' : ''}`,
      });
      logger?.warn('打包时跳过了非普通文件条目', {
        count: skippedEntries.length,
        sample: skippedEntries.slice(0, 20),
      });
    }

    // 打包后立即做全量校验（校验 A）：逐个条目读出并让 zip.js 校验 CRC32
    //
    // ⚠️ 这一步要把归档完整读一遍再解压一遍，实测耗时约等于打包的 1/3。
    //    它夹在「打包」与「校验和」之间，早先完全不上报进度，于是用户看到
    //    打包 100% 之后界面静止好几秒 —— 正是「为什么中间有一段很长间隔」。
    //    现在给它一个独立阶段 verify-archive，让这段时间可见。
    const verifyStartedAt = Date.now();
    let lastVerifyReport = 0;
    const tested = await testArchive(archiveFile, {
      onProgress: (done, total, currentFile) => {
        const now = Date.now();
        // 节流：条目可能上万，但界面每 200ms 刷一次就够。
        // 首次（done=0）和收尾（done=total）必须报，否则会出现
        // 「阶段还没出现」和「停在 99%」两种观感问题。
        const force = done === 0 || done === total;
        if (!force && now - lastVerifyReport < 200) return;
        lastVerifyReport = now;
        const elapsed = now - verifyStartedAt;
        // total=0 表示「刚进入校验、还没数出条目数」（要先读中央目录）。
        // 这时只报阶段名，不报百分比 —— 报 0% 会让进度条先画出来再跳。
        const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
        report('verify-archive', {
          percent,
          index: done,
          total,
          message:
            total > 0
              ? `校验归档完整性 ${done}/${total} 个条目（${percent}%）` +
                (currentFile ? ` · ${shortenName(currentFile)}` : '')
              : '正在读取归档索引…',
          rate: done > 0 ? formatRate(done, elapsed) : '',
          eta: done > 0 && done < total ? formatEta(done, total, elapsed) : '',
        });
      },
    });
    if (!tested.ok) {
      throw new Error(`归档自检失败：${tested.message}`);
    }
    // 收尾报一次 100%，让阶段条明确变绿（上面的节流可能吞掉最后一次）
    report('verify-archive', {
      percent: 100,
      index: tested.files,
      total: tested.files,
      message: `归档完整性校验通过：${tested.files} 个条目`,
    });

    // ③ 逐卷算哈希 + 字节
    // 先统计全部卷的字节总和，用于本阶段进度条（按字节算，不按卷数）
    const totalVolumeBytes = volumeFiles.reduce((s, f) => s + fs.statSync(f).size, 0);
    report('hashing', {
      percent: 0,
      message: `计算 ${volumeFiles.length} 卷的 SHA-256（共 ${humanBytes(totalVolumeBytes)}）`,
      index: 0,
      total: volumeFiles.length,
      totalBytes: totalVolumeBytes,
    });
    const volumes = [];
    const hashStarted = Date.now();
    let hashedBytes = 0;
    for (let i = 0; i < volumeFiles.length; i += 1) {
      const file = volumeFiles[i];
      const bytes = fs.statSync(file).size;
      const sha256 = await sha256File(file);
      // 单卷上限由 adapter 决定（它才知道后端能装多大）。
      // maxObjectBytes 为 null 表示该后端不限制。
      const limit = storage?.maxObjectBytes ?? LIMITS.attachmentBytes;
      if (limit && bytes > limit) {
        throw new Error(
          `第 ${i + 1} 卷 ${humanBytes(bytes)} 超过单卷上限 ${humanBytes(limit)}，` +
            `请把分卷大小调小`,
        );
      }
      volumes.push({ index: i + 1, file, bytes, sha256 });
      hashedBytes += bytes;
      report('hashing', {
        percent: Math.round(((i + 1) / volumeFiles.length) * 100),
        index: i + 1,
        total: volumeFiles.length,
        bytes: hashedBytes,
        // 带上速度：本地算哈希通常极快，能立刻看出是否卡在磁盘 IO 上
        message:
          `校验和 ${i + 1}/${volumeFiles.length} 卷` +
          `（${humanBytes(hashedBytes)}，${formatRate(hashedBytes, Date.now() - hashStarted)}）`,
      });
    }

    // 整包大小 = 各卷字节之和（分卷就是同一个 zip 的连续字节，拼起来即整包）
    const archiveBytes = packed.archiveBytes ?? volumes.reduce((s, v) => s + v.bytes, 0);
    // 整包 SHA-256：单卷时就是该卷哈希；多卷时把卷按顺序流式喂进同一个 hash，
    // 避免为了算哈希再把几十 GB 拼成一个文件落盘。
    const archiveSha256 =
      volumes.length === 1 ? volumes[0].sha256 : await sha256OfFiles(volumes.map((v) => v.file));

    const meta = {
      project,
      version,
      versionId,
      total: volumes.length,
      compression: 'zip deflate',
      encrypted: false, // 本版不支持加密（方案 A3）
      topDir: path.basename(localDir),
      sourceFiles: stats.files,
      sourceBytes: stats.bytes,
      archiveBytes,
      archiveSha256,
      created: new Date().toISOString(),
      keepPrev,
      volumes: volumes.map((v) => ({ index: v.index, bytes: v.bytes, sha256: v.sha256 })),
    };

    const manifestBody = buildManifestBody(meta);

    // ④ 逐卷写入
    report('uploading', {
      percent: 0,
      index: 0,
      total: volumes.length,
      bytes: 0,
      totalBytes: archiveBytes,
      message: `开始上传 ${volumes.length} 卷（共 ${humanBytes(archiveBytes)}）`,
    });

    if (storage) {
      // ── 新路径：全部经 adapter，不碰 IMAP 细节
      const versionMeta = {
        project: meta.project,
        version: meta.version,
        versionId: meta.versionId,
        total: meta.total,
        compression: meta.compression,
        encrypted: meta.encrypted,
        topDir: meta.topDir,
        sourceFiles: meta.sourceFiles,
        sourceBytes: meta.sourceBytes,
        archiveBytes: meta.archiveBytes,
        archiveSha256: meta.archiveSha256,
        created: meta.created,
        keepPrev: meta.keepPrev,
        // adapter 写入时需要完整的分卷清单来冗余进每封邮件正文
        volumes: meta.volumes,
      };
      // 上传进度需要一个跨卷的累计状态（已传字节 + 起始时间），
      // 否则每卷只能报「第 k/N」，看不出总体进度与速率。
      const uploadState = { sentBytes: 0, startedAt: Date.now() };
      for (const vol of volumes) {
        await putVolumeViaStorage({
          storage,
          versionMeta,
          vol,
          logger,
          gapMs,
          total: volumes.length,
          archiveBytes,
          state: uploadState,
          report,
        });
      }

      // ⑤ 回读校验：全部写完后 list() 一次，逐卷读回比对
      report('verifying', {
        percent: 0,
        index: 0,
        total: volumes.length,
        bytes: 0,
        totalBytes: archiveBytes,
        message: `正在回读校验 ${volumes.length} 卷（写入成功 ≠ 能读回，不可跳过）`,
      });
      const verify = await verifyViaStorage({ storage, meta, volumes, report });
      if (!verify.ok) throw new Error(`回读校验失败：${verify.message}`);

      // ⑥ 清理旧版本
      report('cleaning', { message: '清理旧版本' });
      const cleaned = await cleanupViaStorage({
        storage,
        project,
        keepVersion: version,
        keep: keepPrev ? 2 : 1,
        logger,
      });

      return {
        ok: true,
        project,
        version,
        versionId,
        volumes: volumes.length,
        volumeCount: volumes.length,
        verified: true,
        sourceFiles: stats.files,
        sourceBytes: stats.bytes,
        archiveBytes,
        archiveSha256,
        cleaned: cleaned.deleted,
        cleanMessage: cleaned.message,
        // 被跳过、因而不会出现在对端的条目。空数组 = 打包是完整的。
        skipped: skippedEntries,
      };
    }

    // ── 旧路径（过渡期保留）
    await session.ensureFolder(dataFolder);
    for (const vol of volumes) {
      await appendVolumeWithRetry({
        session,
        dataFolder,
        vol,
        meta,
        manifestBody,
        conn: settings.connection(),
        logger,
        gapMs,
        report,
      });
    }

    // ⑤ 回读校验（关键，不可跳过）
    report('verifying', { message: '正在回读校验（不可跳过）' });
    const verify = await verifyUploaded({
      session,
      dataFolder,
      meta,
      volumes,
      report,
    });
    if (!verify.ok) {
      throw new Error(`回读校验失败：${verify.message}`);
    }

    // ⑥ 清理旧版本（只在校验全部通过之后）
    report('cleaning', { message: '清理旧版本' });
    const cleaned = await cleanupOldVersions({
      session,
      dataFolder,
      project,
      keepVersion: version,
      keep: keepPrev ? 2 : 1,
      logger,
    });

    return {
      ok: true,
      project,
      version,
      versionId,
      volumes: volumes.length,
      volumeCount: volumes.length,
      // 只有回读校验（校验 C）全部通过才会走到这里，所以恒为 true
      verified: true,
      sourceFiles: stats.files,
      sourceBytes: stats.bytes,
      archiveBytes,
      archiveSha256,
      cleaned: cleaned.deleted,
      cleanMessage: cleaned.message,
      skipped: skippedEntries,
    };
  } finally {
    // 清理打包临时目录（build 目录启动时也会被清空，这里主动清更省空间）
    try {
      fs.rmSync(buildDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/** 通过 storage adapter 写入一卷。失败只重试该卷。 */
async function putVolumeViaStorage({
  storage,
  versionMeta,
  vol,
  logger,
  gapMs,
  total,
  archiveBytes,
  state,
  report,
}) {
  const body = await fs.promises.readFile(vol.file);
  const meta = {
    version: versionMeta,
    volume: { index: vol.index, bytes: vol.bytes, sha256: vol.sha256 },
  };
  const key = `${versionMeta.project}\u0000${versionMeta.version}`;

  let lastErr = null;
  // 卷内进度的节流状态：
  //   · 一个 1 GiB 卷按 5 MiB/s 要 200 秒，期间若不动用户会以为卡死
  //   · 但百度按 32 MiB 块上报，1 GiB 卷也就 32 次回调，天然不需要节流
  //   · 真正需要节流的是 qqmail 这类「一次 APPEND」后端 —— 它们根本不报，
  //     所以这里的节流只是兜底，防止某个后端上报过密
  const VOL_PROGRESS_MIN_MS = 400;
  let lastEmitMs = 0;

  for (let attempt = 1; attempt <= MAX_RETRY_PER_VOLUME; attempt += 1) {
    try {
      const volStarted = Date.now();
      // 重试时要把上一次的卷内进度清零，否则会从半截接着走
      lastEmitMs = 0;
      await storage.put({
        collection: 'data',
        key,
        meta,
        body,
        // 卷内进度：把「本卷已发送字节」折算成整包百分比。
        // 注意 state.sentBytes 只装**已完成卷**的字节，本卷的进度单独加，
        // 否则本卷完成后会再加一次 vol.bytes，导致百分比虚高、甚至 >100%。
        onProgress: ({ sentBytes: curSent, totalBytes: curTotal }) => {
          const now = Date.now();
          if (now - lastEmitMs < VOL_PROGRESS_MIN_MS) return;
          lastEmitMs = now;

          const doneVolBytes = state.sentBytes || 0;
          const grandTotal = archiveBytes || vol.bytes * total;
          // 本卷按它自己的真实大小折算（curTotal 可能小于 vol.bytes）
          const inVol = curTotal > 0 ? Math.min(curSent, curTotal) / curTotal : 0;
          const inflated = doneVolBytes + vol.bytes * inVol;
          const pct = percentOf(inflated, grandTotal);
          const elapsed = Date.now() - (state.startedAt || volStarted);
          const rate = formatRate(inflated, elapsed);
          const eta = formatEta(inflated, grandTotal, elapsed);
          report('uploading', {
            percent: pct,
            index: vol.index,
            total,
            bytes: Math.round(inflated),
            totalBytes: grandTotal,
            rate,
            eta,
            fileDone: vol.index - 1,
            fileTotal: total,
            message:
              `写入第 ${vol.index}/${total} 卷` +
              `（${humanBytes(Math.round(inflated))} / ${humanBytes(grandTotal)}，${pct}%` +
              `${rate ? `，${rate}` : ''}${eta ? `，剩余${eta}` : ''}` +
              `，本卷 ${humanBytes(curSent)}/${humanBytes(curTotal)}）`,
          });
        },
      });
      const volMs = Date.now() - volStarted;
      // 累计整包进度：sentBytes 包含已写成功的所有卷
      state.sentBytes = (state.sentBytes || 0) + vol.bytes;
      const elapsed = Date.now() - (state.startedAt || volStarted);
      const pct = percentOf(state.sentBytes, archiveBytes || vol.bytes * total);
      const rate = formatRate(state.sentBytes, elapsed);
      const eta = formatEta(state.sentBytes, archiveBytes || vol.bytes * total, elapsed);
      report('uploading', {
        percent: pct,
        index: vol.index,
        total,
        bytes: state.sentBytes,
        totalBytes: archiveBytes || vol.bytes * total,
        message:
          `写入第 ${vol.index}/${total} 卷完成` +
          `（${humanBytes(state.sentBytes)} / ${humanBytes(archiveBytes || vol.bytes * total)}，${pct}%` +
          `，${rate}${eta ? `，剩余${eta}` : ''}，本卷 ${humanDuration(volMs)}）`,
      });
      if (gapMs > 0 && vol.index < total) {
        await new Promise((r) => setTimeout(r, gapMs));
      }
      return;
    } catch (err) {
      lastErr = err;
      logger?.warn('写卷失败', {
        versionId: versionMeta.versionId,
        index: vol.index,
        attempt,
        message: err?.message || String(err),
      });
      // 删掉可能已写进去的半成品，避免重试造成重复卷
      try {
        const entries = await storage.list({ collection: 'data' });
        const dup = entries.filter((e) => {
          const v = e.meta?.version;
          const vi = e.meta?.volume;
          return (
            v &&
            vi &&
            String(v.versionId).toLowerCase() === String(versionMeta.versionId).toLowerCase() &&
            Number(vi.index) === vol.index
          );
        });
        if (dup.length) await storage.remove({ collection: 'data', refs: dup.map((e) => e.ref) });
      } catch {
        /* ignore */
      }
      if (attempt < MAX_RETRY_PER_VOLUME) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }
  throw new Error(
    `第 ${vol.index} 卷连续 ${MAX_RETRY_PER_VOLUME} 次写入失败：${lastErr?.message || String(lastErr)}`,
  );
}

/**
 * 回读校验（校验 C）：list() 一次定位本版本全部卷，逐卷 get() 读回比对 SHA-256。
 * 这是整套设计的核心——「写入成功」绝不等于「读得回来」。
 */
async function verifyViaStorage({ storage, meta, volumes, report }) {
  const entries = await storage.list({ collection: 'data' });
  const mine = entries.filter((e) => {
    const v = e.meta?.version;
    return (
      v &&
      String(v.versionId).toLowerCase() === String(meta.versionId).toLowerCase() &&
      v.version === meta.version
    );
  });

  if (mine.length !== volumes.length) {
    return {
      ok: false,
      message: `期望 ${volumes.length} 卷，实际只找到 ${mine.length} 卷（疑似写入未生效）`,
    };
  }

  const byIndex = new Map();
  for (const e of mine) byIndex.set(Number(e.meta?.volume?.index), e);

  // 校验进度也做累计：已校验字节 / 整包字节，给百分比与读回速率
  const totalBytes = volumes.reduce((s, v) => s + v.bytes, 0);
  const verifyStarted = Date.now();
  let verifiedBytes = 0;

  for (const vol of volumes) {
    const entry = byIndex.get(vol.index);
    if (!entry) return { ok: false, message: `回读时缺少第 ${vol.index} 卷` };

    const volStarted = Date.now();
    let got;
    try {
      got = await storage.get({ collection: 'data', ref: entry.ref });
    } catch (err) {
      return { ok: false, message: `读取第 ${vol.index} 卷失败：${err?.message || String(err)}` };
    }

    const content = Buffer.isBuffer(got?.body) ? got.body : Buffer.from(got?.body || []);
    const sha = crypto.createHash('sha256').update(content).digest('hex');
    if (sha !== vol.sha256) {
      return {
        ok: false,
        message: `第 ${vol.index} 卷哈希不符（期望 ${vol.sha256.slice(0, 12)}… 实得 ${sha.slice(0, 12)}…）`,
      };
    }
    if (content.length !== vol.bytes) {
      return {
        ok: false,
        message: `第 ${vol.index} 卷字节数不符（期望 ${vol.bytes} 实得 ${content.length}）`,
      };
    }

    verifiedBytes += vol.bytes;
    const elapsed = Date.now() - verifyStarted;
    const pct = percentOf(verifiedBytes, totalBytes);
    const rate = formatRate(verifiedBytes, elapsed);
    const eta = formatEta(verifiedBytes, totalBytes, elapsed);
    report('verifying', {
      percent: pct,
      index: vol.index,
      total: volumes.length,
      bytes: verifiedBytes,
      message:
        `回读校验 ${vol.index}/${volumes.length} 卷通过` +
        `（${humanBytes(verifiedBytes)} / ${humanBytes(totalBytes)}，${pct}%` +
        `，${rate}${eta ? `，剩余${eta}` : ''}）`,
    });
  }
  return { ok: true };
}

/**
 * 清理旧版本（§4 第 ⑥ 步）。
 * 只针对本项目、只针对完整版本；失败不影响新版本有效性。
 */
async function cleanupViaStorage({ storage, project, keepVersion, keep, logger }) {
  const { aggregateVersions, groupByProject } = await import('./manifest.js');
  const entries = await storage.list({ collection: 'data' });
  const versions = aggregateVersions(entries);
  const grouped = groupByProject(versions);
  const target = grouped.find((g) => g.project === project);
  if (!target) return { deleted: 0, message: '没有找到项目历史' };

  const others = target.history.filter((v) => v.version !== keepVersion);
  const keepCount = Math.max(1, Number(keep) || 1);
  const toDelete = others.slice(keepCount - 1);
  if (!toDelete.length) return { deleted: 0, message: '无需清理' };

  const refs = [];
  for (const v of toDelete) for (const vol of v.volumes) refs.push(vol.ref);

  try {
    await storage.remove({ collection: 'data', refs });
    logger?.info('已清理旧版本', {
      project,
      deletedVersions: toDelete.length,
      deletedMessages: refs.length,
    });
    return {
      deleted: toDelete.length,
      message: `已删除 ${toDelete.length} 个旧版本（${refs.length} 封邮件）`,
    };
  } catch (err) {
    logger?.warn('清理旧版本失败（不影响新版本）', { project, message: err?.message || String(err) });
    return {
      deleted: 0,
      message: `旧版本未清理（${err?.message || String(err)}），可稍后手动清理`,
    };
  }
}

/** 写一卷，失败只重试该卷；重试前先删掉同 versionId 同卷号的半成品。 */
async function appendVolumeWithRetry({ session, dataFolder, vol, meta, manifestBody, conn, logger, gapMs, report }) {
  const subject = buildSubject({
    project: meta.project,
    version: meta.version,
    index: vol.index,
    total: meta.total,
  });
  const headers = buildHeaders({ ...meta, index: vol.index, volumeBytes: vol.bytes, volumeSha256: vol.sha256 });

  const content = await fs.promises.readFile(vol.file);
  const raw = await buildRawMessage({
    from: conn.account,
    to: conn.account,
    subject,
    headers,
    text: manifestBody,
    attachments: [{ filename: `${meta.versionId}.zip.${String(vol.index).padStart(3, '0')}`, content }],
  });
  if (raw.length > LIMITS.rawBytes) {
    throw new Error(
      `第 ${vol.index} 卷报文 ${humanBytes(raw.length)} 超过服务器上限 ${humanBytes(LIMITS.rawBytes)}`,
    );
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_RETRY_PER_VOLUME; attempt += 1) {
    try {
      await session.appendRaw(dataFolder, raw);
      report('uploading', {
        percent: Math.round((vol.index / meta.total) * 100),
        index: vol.index,
        total: meta.total,
        bytes: vol.bytes,
        totalBytes: meta.archiveBytes,
        message: `写入第 ${vol.index}/${meta.total} 卷完成（${humanBytes(vol.bytes)}）`,
      });
      if (gapMs > 0 && vol.index < meta.total) {
        await new Promise((r) => setTimeout(r, gapMs));
      }
      return;
    } catch (err) {
      lastErr = err;
      logger?.warn('写卷失败', {
        versionId: meta.versionId,
        index: vol.index,
        attempt,
        message: describeImapError(err),
      });
      // 删掉可能已写进去的半成品，避免重试造成重复卷
      try {
        await removeVolumeCopies({ session, dataFolder, versionId: meta.versionId, index: vol.index });
      } catch {
        /* ignore */
      }
      if (attempt < MAX_RETRY_PER_VOLUME) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }
  throw new Error(
    `第 ${vol.index} 卷连续 ${MAX_RETRY_PER_VOLUME} 次写入失败：${describeImapError(lastErr)}`,
  );
}

/** 删掉某版本某卷的所有副本（重试前防重复）。 */
async function removeVolumeCopies({ session, dataFolder, versionId, index }) {
  const list = await session.listMessages(dataFolder);
  const targets = [];
  for (const msg of list) {
    const h = msg.headers || {};
    const vid = h['x-sync-shuttle-version-id'] || '';
    const vol = h['x-sync-shuttle-volume'] || '';
    if (vid.toLowerCase() === versionId.toLowerCase() && vol.startsWith(`${index}/`)) {
      targets.push(msg.seq);
    }
  }
  if (targets.length) {
    await session.deleteBySeq(dataFolder, targets);
  }
  return targets.length;
}

/**
 * 回读校验（校验 C）：close + 重新 SELECT，按 Version-Id 定位本版本，
 * 逐卷 seq 读回 → mailparser 解附件 → 重算 SHA-256。
 */
async function verifyUploaded({ session, dataFolder, meta, volumes, report }) {
  const list = await session.listMessages(dataFolder);
  const mine = list.filter((m) => {
    const h = m.headers || {};
    return (
      (h['x-sync-shuttle-version-id'] || '').toLowerCase() === meta.versionId.toLowerCase() &&
      (h['x-sync-shuttle-version'] || '') === meta.version
    );
  });

  if (mine.length !== volumes.length) {
    return {
      ok: false,
      message: `期望 ${volumes.length} 卷，实际只找到 ${mine.length} 卷（疑似写入未生效）`,
    };
  }

  // 按卷号排序，逐卷比对
  const byIndex = new Map();
  for (const m of mine) {
    const vol = m.headers['x-sync-shuttle-volume'] || '';
    const idx = Number(vol.split('/')[0]);
    byIndex.set(idx, m);
  }

  for (const vol of volumes) {
    const msg = byIndex.get(vol.index);
    if (!msg) return { ok: false, message: `回读时缺少第 ${vol.index} 卷` };

    let raw;
    try {
      raw = await session.fetchRawBySeq(dataFolder, msg.seq);
    } catch (err) {
      return { ok: false, message: `读取第 ${vol.index} 卷失败：${describeImapError(err)}` };
    }

    let attachment = null;
    try {
      const parsed = await simpleParser(raw);
      attachment = (parsed.attachments || []).find((a) => /\.(zip|7z)\.\d+$/i.test(a.filename || ''));
    } catch (err) {
      return { ok: false, message: `解析第 ${vol.index} 卷失败：${err.message}` };
    }
    if (!attachment) return { ok: false, message: `第 ${vol.index} 卷邮件里找不到附件` };

    const content = Buffer.isBuffer(attachment.content)
      ? attachment.content
      : Buffer.from(attachment.content || '');
    const got = await sha256BufferAsync(content);
    if (got !== vol.sha256) {
      return {
        ok: false,
        message: `第 ${vol.index} 卷哈希不符（期望 ${vol.sha256.slice(0, 12)}… 实得 ${got.slice(0, 12)}…）`,
      };
    }
    if (content.length !== vol.bytes) {
      return {
        ok: false,
        message: `第 ${vol.index} 卷字节数不符（期望 ${vol.bytes} 实得 ${content.length}）`,
      };
    }
    report('verifying', {
      percent: Math.round((vol.index / volumes.length) * 100),
      index: vol.index,
      total: volumes.length,
      bytes: vol.bytes,
      totalBytes: volumes.reduce((s, v) => s + v.bytes, 0),
      message: `回读校验 ${vol.index}/${volumes.length} 卷通过（${humanBytes(vol.bytes)}）`,
    });
  }

  return { ok: true };
}

function sha256BufferAsync(buf) {
  return import('node:crypto').then((crypto) =>
    crypto.createHash('sha256').update(buf).digest('hex'),
  );
}

/**
 * 清理旧版本（§4 第 ⑥ 步）。
 * 只针对本项目、只针对完整版本；失败只记日志不报错（否则会造成"新版本失败"的假故障）。
 *
 * 两种调用方式：
 *   cleanupOldVersions({ storage, project, keepVersion, keep, logger })          ← 新路径
 *   cleanupOldVersions({ session, dataFolder, project, keepVersion, keep, logger }) ← 旧路径
 */
export async function cleanupOldVersions(opts) {
  const { storage, session, dataFolder, project, keepVersion, keep, logger } = opts;
  const { aggregateVersions, groupByProject } = await import('./manifest.js');

  // 新路径：走 adapter 拿 entries
  if (storage) {
    const entries = await storage.list({ collection: 'data' });
    const versions = aggregateVersions(entries);
    const grouped = groupByProject(versions);
    const target = grouped.find((g) => g.project === project);
    if (!target) return { deleted: 0, message: '没有找到项目历史' };

    const others = target.history.filter((v) => v.version !== keepVersion);
    const keepCount = Math.max(1, Number(keep) || 1);
    const toDelete = others.slice(keepCount - 1);
    if (!toDelete.length) return { deleted: 0, message: '无需清理' };

    const refs = [];
    for (const v of toDelete) for (const vol of v.volumes) refs.push(vol.ref);
    try {
      await storage.remove({ collection: 'data', refs });
      logger?.info('已清理旧版本', {
        project,
        deletedVersions: toDelete.length,
        deletedMessages: refs.length,
      });
      return {
        deleted: toDelete.length,
        message: `已删除 ${toDelete.length} 个旧版本（${refs.length} 封邮件）`,
      };
    } catch (err) {
      logger?.warn('清理旧版本失败（不影响新版本）', {
        project,
        message: err?.message || String(err),
      });
      return {
        deleted: 0,
        message: `旧版本未清理（${err?.message || String(err)}），可稍后手动清理`,
      };
    }
  }

  const list = await session.listMessages(dataFolder);
  const versions = aggregateVersions(list);
  const grouped = groupByProject(versions);
  const target = grouped.find((g) => g.project === project);
  if (!target) return { deleted: 0, message: '没有找到项目历史' };

  // 排除刚上传的这一版，其余按版本降序
  const others = target.history.filter((v) => v.version !== keepVersion);
  const keepCount = Math.max(1, Number(keep) || 1);
  // keep=1 → 保留最新 1 个（即刚上传的），删所有 others
  // keep=2 → 保留最新 2 个（刚上传的 + 最近的 1 个 others）
  const toDelete = others.slice(keepCount - 1);
  if (!toDelete.length) return { deleted: 0, message: '无需清理' };

  const seqs = [];
  for (const v of toDelete) {
    for (const vol of v.volumes) seqs.push(vol.seq);
  }
  try {
    await session.deleteBySeq(dataFolder, seqs);
    logger?.info('已清理旧版本', { project, deletedVersions: toDelete.length, deletedMessages: seqs.length });
    return {
      deleted: toDelete.length,
      message: `已删除 ${toDelete.length} 个旧版本（${seqs.length} 封邮件）`,
    };
  } catch (err) {
    logger?.warn('清理旧版本失败（不影响新版本）', { project, message: describeImapError(err) });
    return {
      deleted: 0,
      message: `旧版本未清理（${describeImapError(err)}），可稍后手动清理`,
    };
  }
}
