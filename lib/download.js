// 下载流程（§6）：远端版本 → 本地目录，镜像覆盖。
//
// 镜像的含义（m00942 用户确认）：下载完成后本地目录必须与上传时的源目录**完全一致**，
// 包里没有的文件要删掉。这是危险操作，所以有四道保护（§10.5）：
//   1. 执行前展示「将新增/覆盖 N 个、将删除 M 个」清单，必须人工确认
//   2. 可选先备份将被删除的文件到 <目标>\.ss-backup-<ts>\
//   3. 目录白名单：拒绝盘符根目录、拒绝空路径
//   4. 源=目标 时直接拒绝
//
// 断点续传：已下完并校验通过的卷留在 tmp\fetch\<versionId>\ 并带 .ok 标记，
// 重试时逐个比对 .ok 里的 SHA-256，一致就跳过、不一致就删掉重下。

import fs from 'node:fs';
import path from 'node:path';
import { simpleParser } from 'mailparser';
import {
  checkArchiveBackend,
  extractArchive,
  listArchive,
  mergeVolumes,
} from './archive.js';
import {
  sha256Buffer,
  sha256File,
  humanBytes,
  humanDuration,
  formatRate,
  formatEta,
  formatEtaFromRate,
  isDriveRoot,
  walkFiles,
} from './util.js';
import { describeImapError } from './mail.js';

const BACKUP_DIR_NAME = '.ss-backup';

/** 从一封卷邮件里解出附件 Buffer。 */
async function extractVolumeAttachment(raw) {
  const parsed = await simpleParser(raw);
  // 新版是 .zip.NNN；同时兼容旧版已上传的 .7z.NNN（能否解开由后面的加密判断决定）
  const attachment = (parsed.attachments || []).find((a) => /\.(zip|7z)\.\d+$/i.test(a.filename || ''));
  if (!attachment) return null;
  return Buffer.isBuffer(attachment.content)
    ? attachment.content
    : Buffer.from(attachment.content || '');
}

/** 读 .ok 标记（内含 SHA-256），与期望值一致才算有效。 */
function readOkMarker(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim().toLowerCase();
  } catch {
    return '';
  }
}

/**
 * 执行一次完整下载 + 镜像覆盖。
 * @param ctx { session, settings, logger, project, localDir, version, options, reporter, dataFolder }
 */
export async function runDownload(ctx) {
  const {
    storage,
    session,
    settings,
    logger,
    project,
    localDir,
    version,
    options = {},
    reporter = {},
    dataFolder,
  } = ctx;

  const snap = settings.snapshot();
  const report = (stage, detail) => {
    try {
      reporter.onProgress?.({ stage, ...detail });
    } catch {
      /* 界面回调异常绝不影响流程 */
    }
  };

  /**
   * 造一个按阶段节流的进度上报器。
   *
   * 为什么需要：merging / extracting / mirroring 都是「大量小的同步操作」，
   * 天然会产生极密的回调（解包 3 万个文件就是 3 万次）。前端每 800 ms
   * 才轮询一次，比这更密的回调纯属空转，还会把任务日志刷爆。
   *
   * 节流规则与打包侧一致：120 ms 一档，但「百分比变化」和「force」
   * 一定放行 —— 否则进度条会看起来一顿一顿的。
   *
   * 单调性由调用方保证（doneBytes 只增不减），这里只做节流。
   */
  const makeStageProgress = (stage, extra = {}) => {
    const { rateUnit = 'bytes', ...rest } = extra;
    let lastMs = 0;
    let lastPct = -1;
    // 速率采样。与 downloading 阶段同一个滑动平均思路，但**量纲不同**：
    // 这里的 doneBytes 是本地工作量（合并/解包写出的字节，或镜像删除的个数），
    // 不是网络传输量 —— 所以不能复用 downloadedBytes 那一套。
    let stageStartAt = 0;
    let rateAt = 0;
    let rateDone = 0;
    let rateVal = 0;
    return (payload, force = false) => {
      const now = Date.now();
      const total = Number(payload.totalBytes) || 0;
      const done = Number(payload.doneBytes) || 0;
      const pct = total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 0;

      if (stageStartAt === 0) {
        stageStartAt = now;
        rateAt = now;
        rateDone = done;
      }
      const dt = now - rateAt;
      if (dt >= 300) {
        const delta = done - rateDone;
        if (delta > 0) {
          const instant = (delta / dt) * 1000;
          rateVal = rateVal > 0 ? rateVal * 0.5 + instant * 0.5 : instant;
        }
        rateAt = now;
        rateDone = done;
      }

      // 百分比变了就放行（进度条要走），否则按 120 ms 节流
      if (!force && pct === lastPct && now - lastMs < 120) return;
      lastMs = now;
      lastPct = pct;

      // 收尾时不再报速率与剩余时间：已经做完了，报「剩 3 秒」只会误导
      const finished = pct >= 100;
      // 阶段很短（不到一个采样窗口）时没有瞬时速率，退化为全局平均，
      // 否则镜像删除这类「一秒内干完上千个文件」的阶段永远显示不出速率
      let shownRate = rateVal;
      if (shownRate <= 0 && !finished && done > 0) {
        const spanMs = now - stageStartAt;
        if (spanMs > 0) shownRate = (done / spanMs) * 1000;
      }
      let rateText = '';
      if (shownRate > 0 && !finished) {
        rateText = rateUnit === 'count' ? `${Math.round(shownRate)} 个/s` : formatRate(shownRate, 1000);
      }
      // 剩余时间只在真的还有一会儿时才报。本地阶段（合并/解包/删除）几乎总是
      // 「不到 1 秒」，把这种估算塞进提示行只会挤掉真正有用的速率。
      let etaText = '';
      if (!finished && shownRate > 0) {
        const remainMs = (Math.max(0, total - done) / shownRate) * 1000;
        if (remainMs >= 2000) etaText = formatEtaFromRate(total - done, shownRate);
      }

      report(stage, {
        percent: pct,
        bytes: done,
        totalBytes: total,
        ...rest,
        ...payload,
        ...(rateText ? { rate: rateText } : {}),
        ...(etaText ? { eta: etaText } : {}),
      });
    };
  };

  // ── 保护 3/4：目标目录合法性
  if (!localDir || !String(localDir).trim()) {
    throw new Error('没有绑定本地目录：请先为这个项目选择目标文件夹');
  }
  if (isDriveRoot(localDir)) {
    throw new Error(`拒绝把盘符根目录当作镜像目标：${localDir}（镜像会删除包里没有的文件）`);
  }
  const targetDir = path.resolve(localDir);
  if (options.sourceDir && path.resolve(options.sourceDir) === targetDir) {
    throw new Error('源目录与目标目录相同：请换一个目标文件夹（镜像会删除文件）');
  }

  // 归档后端已是内置纯 JS ZIP，不再需要外部 7-Zip
  const backend = await checkArchiveBackend();
  if (!backend.ok) throw new Error(`归档后端不可用：${backend.message}`);

  if (!version || !version.volumes?.length) {
    throw new Error('没有可下载的版本');
  }
  if (version.status === 'missing') {
    throw new Error(
      `版本不完整，缺少第 ${version.missing.join('、')} 卷，无法解包。` +
        `请在另一台电脑重新上传，或选择其他版本。`,
    );
  }

  // 加密包已被移除（方案 A3）。若远端下载到旧版 7z 加密包，明确告知不支持，
  // 而不是静默失败或让用户干等。
  if (version.encrypted) {
    const err = new Error(
      '该版本是旧版加密归档，当前版本已移除加密支持，无法解包。请在另一台电脑用新版本重新上传。',
    );
    err.code = 'ENCRYPTED_UNSUPPORTED';
    throw err;
  }

  const fetchRoot = path.join(settings.paths.fetchDir, version.versionId);
  fs.mkdirSync(fetchRoot, { recursive: true });

  const started = Date.now();

  // ── ② 逐卷下载 + 校验 D
  //
  // 并发读多卷：上限由 adapter 声明（adapter.downloadConcurrency，缺省 1 = 串行）。
  // 为什么归 adapter：安全上限由后端决定，不是用户偏好——
  //   百度 3 路并发实测 ×2.67，但 4 路起会撞 dlink 的反爬（errno=31326）；
  //   QQ 邮箱不声明（=1），因为一条 IMAP 连接同一时刻只能持一把 mailbox lock。
  //
  // ⚠️ 并发只加速「读」，不改变任何校验语义：
  //    每一卷仍然自己走「读 → 重算 SHA-256 → 比对字节数 → 落盘 → 写 .ok」，
  //    任一卷失败就整次中止（已下好的卷留在 tmp\fetch 供续传），
  //    绝不因为并发让「校验 D」被跳过或串味。
  const concurrency = Math.max(1, Math.floor(Number(storage?.downloadConcurrency) || 1));
  const totalVolumes = version.volumes.length;

  report('downloading', {
    percent: 0,
    index: 0,
    total: totalVolumes,
    bytes: 0,
    totalBytes: version.archiveBytes,
    message:
      `准备下载 ${totalVolumes} 卷（共 ${humanBytes(version.archiveBytes)}` +
      `${concurrency > 1 ? `，${concurrency} 卷并发` : ''}）`,
  });
  const localVolumes = [];
  let downloadedBytes = 0;
  let skippedVolumes = 0;

  // ── 速度与剩余时间
  //
  // ⚠️ 速率必须按「**这一轮真正传输**的字节」算，不能用 downloadedBytes。
  //    断点续传时，已存在且哈希一致的卷会被跳过但它们照样计入 downloadedBytes，
  //    拿它当分子等于把「白捡的字节」算成速度：续传 9/10 卷时，
  //    界面会显示一个天文数字的速率和一个永远走不完的剩余时间。
  //    所以单独记 transferredBytes，只有真的从远端读回来的字节才累加。
  let transferredBytes = 0;
  /** 每秒字节数；0 = 还不到能算的时候。 */
  let bytesPerSec = 0;
  /** 上一次计算速率的时刻，用于做滑动平均。 */
  let lastRateAt = started;
  let lastRateBytes = 0;

  /**
   * 更新速率。
   *
   * 每卷完成才调用一次，所以并发 3 路时一次可能推进好几 MiB —— 用「距上次
   * 采样超过 300 ms 才重算」过滤掉太密的抖动，避免数字乱跳。
   * 单卷就要 200 秒的场景（百度 1 GiB 卷）下这仍是几秒才更新一次，
   * 于是再叠加一个下限：完成第一卷之前就按「已传输字节 / 已用时」估算，
   * 这样第一卷一打开就能给出一个大致可信的速度。
   */
  function updateRate() {
    const now = Date.now();
    const dt = now - lastRateAt;
    if (dt < 300) return;
    const delta = transferredBytes - lastRateBytes;
    if (delta <= 0) return;
    const instant = (delta / dt) * 1000;
    // 指数滑动平均，系数 0.5：两三次采样就收敛，又不会被单次抖动带偏
    bytesPerSec = bytesPerSec > 0 ? bytesPerSec * 0.5 + instant * 0.5 : instant;
    lastRateAt = now;
    lastRateBytes = transferredBytes;
  }

  /** 当前这一阶段的速率文案与剩余时间。 */
  function transferStats() {
    const elapsed = Date.now() - started;
    const total = Number(version.archiveBytes) || 0;
    // 全部卷都到齐了就不再报速率与剩余时间 —— 已经结束了，报「剩 0 秒」只会误导
    if (total > 0 && downloadedBytes >= total) return { rate: '-', eta: '' };
    // 还没有瞬时速率时退化为全局平均，总比显示 '-' 好
    const rate = bytesPerSec > 0 || transferredBytes <= 0
      ? bytesPerSec
      : (transferredBytes / Math.max(1, elapsed)) * 1000;
    if (!(rate > 0)) return { rate: '-', eta: '' };
    const remainBytes = Math.max(0, total - downloadedBytes);
    return {
      // formatRate 的口径是「字节 + 耗时」，这里传 1000 ms 即「每秒的字节数」
      rate: formatRate(rate, 1000),
      eta: formatEtaFromRate(remainBytes, rate),
    };
  }

  // 进度聚合：并发下多卷可能同时完成，downloadedBytes 必须原子累加，
  // 且 percent 只增不减（否则进度条会来回跳）。
  let lastPercent = 0;

  // 卷内进度：并发时可能有多卷同时在传，所以按卷分别记在途字节，
  // 汇总时「已完成 + 所有在途」才是当前真实进度。
  //
  // ⚠️ 用 Map 而不是单个数字：并发 3 路时若只记一个变量，
  //    第二卷开始读会直接覆盖第一卷的读数，进度就会倒退。
  //    上层要求 percent 单调，倒退会被 clamp 掉，表现成「卡住不动」。
  const inflight = new Map();
  let lastInflightEmit = 0;

  /** 已完成字节 + 所有在途字节；用于算真实百分比。 */
  function doneWithInflight() {
    let sum = downloadedBytes;
    for (const v of inflight.values()) sum += v;
    return sum;
  }

  function percentOfDone(done) {
    const total = Number(version.archiveBytes) || 0;
    if (total <= 0) return lastPercent;
    return Math.max(lastPercent, Math.min(100, Math.round((done / total) * 100)));
  }

  function addProgress(bytes) {
    downloadedBytes += bytes;
    // 本卷已经落盘完成，从在途表里摘掉，否则会被重复计入
    lastPercent = percentOfDone(doneWithInflight());
    return lastPercent;
  }

  /**
   * 卷内进度回调。adapter 每搬完一块调一次，这里折算成整体百分比并上报。
   *
   * 节流靠 adapter（它自己按 200 ms 报），这里只在百分比真的变了才发，
   * 避免「每块都刷一次日志」把任务日志冲掉。
   */
  function onVolumeBytes(index, readBytes, volTotalBytes) {
    // 单卷贡献不能超过它自己的大小（异常/重试时也不会越界）
    const cap = volTotalBytes > 0 ? Math.min(readBytes, volTotalBytes) : readBytes;
    const prev = inflight.get(index) || 0;
    if (cap <= prev) return; // 不倒退
    inflight.set(index, cap);

    const now = Date.now();
    const pct = percentOfDone(doneWithInflight());
    if (pct === lastPercent && now - lastInflightEmit < 300) return;
    lastInflightEmit = now;
    lastPercent = pct;

    // 卷内进度不写 message：这一层每几百毫秒一次，写进日志会把里程碑全冲掉。
    // 界面靠 percent/index/total/rate 已经足够看出「在动」。
    const stats = transferStats();
    report('downloading', {
      index,
      total: totalVolumes,
      bytes: doneWithInflight(),
      totalBytes: version.archiveBytes,
      percent: pct,
      ...(stats.rate !== '-' ? { rate: stats.rate } : {}),
      ...(stats.eta ? { eta: stats.eta } : {}),
    });
  }

  /** 下载并校验单卷；返回 { index, file, bytes }，失败抛错。 */
  async function fetchVolume(vol) {
    const name = `${version.versionId}.zip.${String(vol.index).padStart(3, '0')}`;
    const file = path.join(fetchRoot, name);
    const okFile = `${file}.ok`;

    // 续传：已下完且哈希一致就跳过
    if (fs.existsSync(file) && fs.existsSync(okFile)) {
      const marked = readOkMarker(okFile);
      if (marked === vol.sha256) {
        skippedVolumes += 1;
        const percent = addProgress(vol.bytes);
        report('downloading', {
          message: `第 ${vol.index}/${totalVolumes} 卷已存在且校验通过，跳过`,
          index: vol.index,
          total: totalVolumes,
          bytes: downloadedBytes,
          totalBytes: version.archiveBytes,
          percent,
        });
        return { index: vol.index, file, bytes: vol.bytes };
      }
      // .ok 与实际期望不符 → 不可信，删掉重下
      try {
        fs.rmSync(file, { force: true });
        fs.rmSync(okFile, { force: true });
      } catch {
        /* ignore */
      }
    }

    let content = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      // 每次重试都从零开始计数：上一轮可能报到一半就失败了，
      // 留着它会让本卷的「在途」虚高，重试时又不增反降（被 clamp 掉，看着像卡住）。
      inflight.delete(vol.index);
      try {
        if (storage) {
          // 新路径：ref 是 adapter 给的不透明句柄（QQ 上是 seq，SMB 上是路径）
          const got = await storage.get({
            collection: 'data',
            ref: vol.ref,
            // 卷内进度：adapter 有能力就边搬边报（百度按 HTTP 分块流报；
            // QQ 邮箱只在「开始」和「取完」各报一次 —— IMAP FETCH 没有中间态）。
            onProgress: ({ sentBytes }) => onVolumeBytes(vol.index, sentBytes, vol.bytes),
          });
          content = Buffer.isBuffer(got?.body) ? got.body : Buffer.from(got?.body || []);
          if (!content.length) throw new Error('读回的分卷内容为空');
        } else {
          const raw = await session.fetchRawBySeq(dataFolder, vol.seq);
          content = await extractVolumeAttachment(raw);
          if (!content) throw new Error('邮件里找不到分卷附件');
        }
        break;
      } catch (err) {
        lastErr = err;
        logger?.warn('下载卷失败', {
          index: vol.index,
          attempt,
          message: describeImapError(err),
        });
        if (attempt < 3) await new Promise((r) => setTimeout(r, 800 * attempt));
      }
    }
    if (!content) {
      throw new Error(`第 ${vol.index} 卷下载失败：${describeImapError(lastErr)}`);
    }

    // 校验 D：立刻比对 SHA-256 与字节数
    const got = sha256Buffer(content);
    if (got !== vol.sha256) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* ignore */
      }
      throw new Error(
        `第 ${vol.index} 卷哈希不符（期望 ${vol.sha256.slice(0, 12)}… 实得 ${got.slice(0, 12)}…），` +
          `数据在服务器上可能已损坏，已拒绝继续`,
      );
    }
    if (content.length !== vol.bytes) {
      throw new Error(`第 ${vol.index} 卷字节数不符（期望 ${vol.bytes} 实得 ${content.length}）`);
    }

    fs.writeFileSync(file, content);
    fs.writeFileSync(okFile, got);
    // 本卷已经完整落盘，从在途表摘掉：否则 addProgress 之后它还会被重复计入，
    // 并发下进度会虚高甚至超过 100%。
    inflight.delete(vol.index);
    // 只有真的从远端读回来的字节才算「传输」；上面的续传分支不走这里
    transferredBytes += content.length;
    updateRate();
    const percent = addProgress(content.length);
    const stats = transferStats();
    report('downloading', {
      message:
        `第 ${vol.index}/${totalVolumes} 卷完成（${humanBytes(content.length)}）` +
        (concurrency > 1 ? `，共 ${concurrency} 路并发` : '') +
        (stats.rate !== '-' ? ` · ${stats.rate}` : '') +
        (stats.eta ? ` · 剩 ${stats.eta}` : ''),
      index: vol.index,
      total: totalVolumes,
      bytes: downloadedBytes,
      totalBytes: version.archiveBytes,
      percent,
      rate: stats.rate,
      eta: stats.eta,
    });
    return { index: vol.index, file, bytes: content.length };
  }

  if (concurrency <= 1) {
    // 串行：保持与改造前完全一致的执行顺序与报错时机
    for (const vol of version.volumes) {
      localVolumes.push(await fetchVolume(vol));
    }
  } else {
    // 并发池：固定 concurrency 个 worker 抢任务；任一失败即停发新任务，
    // 但**已在途的请求不会被强杀**（Node 没有取消语义），
    // 所以失败后等所有在途 worker 落地再抛第一个错误。
    const queue = version.volumes.slice();
    let firstError = null;
    const results = [];

    const worker = async () => {
      for (;;) {
        if (firstError) return; // 已经失败：不再领新任务
        const vol = queue.shift();
        if (!vol) return;
        try {
          results.push(await fetchVolume(vol));
        } catch (err) {
          if (!firstError) firstError = err;
          return;
        }
      }
    };

    const n = Math.min(concurrency, version.volumes.length);
    await Promise.all(Array.from({ length: n }, () => worker()));

    if (firstError) throw firstError;
    // 并发完成顺序不确定，但下游按 index 排序，所以这里不必排
    localVolumes.push(...results);
  }

  // ── ③ 合并 + 整包校验（校验 E）
  //
  // 这个阶段实际做两件重活：拼包（读一遍写一遍）和整包 SHA-256（再读一遍）。
  // GB 级归档光是这两步就要几十秒，所以进度必须覆盖全段，
  // 不能只报合并 —— 否则哈希阶段会看起来卡在 50%。
  const mergedFile = path.join(fetchRoot, `${version.versionId}.merged.zip`);
  const volumeFiles = localVolumes.sort((a, b) => a.index - b.index).map((v) => v.file);

  // 预估总工作量：合并 = 归档字节；哈希 = 归档字节。各占一半。
  const mergeWork = Number(version.archiveBytes) || 0;
  const totalWork = mergeWork * 2;
  const emitMerging = makeStageProgress('merging');

  report('merging', {
    percent: 0,
    message:
      `合并 ${volumeFiles.length} 卷（${humanBytes(mergeWork)}）` +
      (version.archiveSha256 ? '并校验整包' : ''),
  });

  await mergeVolumes(volumeFiles, mergedFile, {
    onProgress: ({ doneBytes, totalBytes }) => {
      // 前一半工作量
      emitMerging({
        doneBytes,
        totalBytes: totalWork || totalBytes * 2,
        message:
          `合并分卷 ${humanBytes(doneBytes)} / ${humanBytes(totalBytes)}` +
          `（${totalBytes > 0 ? Math.floor((doneBytes / totalBytes) * 100) : 0}%）`,
      });
    },
  });

  const mergedBytes = fs.statSync(mergedFile).size;
  if (version.archiveBytes && mergedBytes !== version.archiveBytes) {
    throw new Error(
      `合并后整包大小不符（清单 ${version.archiveBytes} 实得 ${mergedBytes}），已拒绝解包`,
    );
  }
  if (version.archiveSha256) {
    // 后一半工作量：整包哈希。它内部是流式读，同样要报进度。
    const mergedSha = await sha256File(mergedFile, {
      onProgress: ({ doneBytes, totalBytes }) => {
        emitMerging({
          doneBytes: mergeWork + doneBytes,
          totalBytes: totalWork,
          message:
            `校验整包 SHA-256 ${humanBytes(doneBytes)} / ${humanBytes(totalBytes)}` +
            `（${totalBytes > 0 ? Math.floor((doneBytes / totalBytes) * 100) : 0}%）`,
        });
      },
    });
    if (mergedSha !== version.archiveSha256) {
      throw new Error(
        `合并后整包 SHA-256 不符（清单 ${version.archiveSha256.slice(0, 12)}… 实得 ${mergedSha.slice(0, 12)}…），` +
          `已拒绝解包`,
      );
    }
    // 收尾一定放行，确保界面收敛到 100%
    emitMerging({ doneBytes: totalWork, totalBytes: totalWork, message: '合并与整包校验完成' }, true);
  } else {
    emitMerging({ doneBytes: totalWork, totalBytes: totalWork, message: '合并完成' }, true);
  }

  // ── ④ 读到归档内文件清单
  report('planning', { message: '计算将写入与将删除的文件' });
  const listed = await listArchive(mergedFile);
  if (!listed.ok) {
    throw new Error(`读取归档索引失败：${listed.message}`);
  }

  const archiveFiles = new Set(listed.files.map((f) => normalizeRel(f.rel)));
  const incomingBytes = new Map(listed.files.map((f) => [normalizeRel(f.rel), Number(f.bytes) || 0]));
  const existing = walkFiles(targetDir)
    .filter((f) => !isInsideBackup(f.rel))
    .map((f) => ({ rel: normalizeRel(f.rel), bytes: f.bytes }));
  const existingMap = new Map(existing.map((f) => [f.rel, f.bytes]));

  // 「覆盖」只统计内容确实不同的文件（§6 步骤④：界面要报「覆盖 N / 删除 M」）。
  // 之前按「同名」统计，导致内容完全一致的文件也被算成覆盖，
  // 用户看到「覆盖 800 个」而实际一个字节都没变，很容易劝退。
  // 这里用大小做代理判断：大小相同视为未变（不算覆盖），大小不同必须覆盖。
  const sameFiles = [];
  const overwriteFiles = [];
  for (const [rel, bytes] of incomingBytes) {
    if (!existingMap.has(rel)) continue;
    if (existingMap.get(rel) === bytes) sameFiles.push(rel);
    else overwriteFiles.push(rel);
  }

  const toDelete = existing.filter((f) => !archiveFiles.has(f.rel));
  const toCreate = archiveFiles.size - sameFiles.length - overwriteFiles.length;
  const toOverwrite = overwriteFiles.length;

  const plan = {
    targetDir,
    toCreate,
    toOverwrite,
    toUnchanged: sameFiles.length,
    toDeleteCount: toDelete.length,
    toDeleteBytes: toDelete.reduce((s, f) => s + f.bytes, 0),
    toDelete: toDelete.slice(0, 200).map((f) => f.rel),
    overwriteSample: overwriteFiles.slice(0, 50),
    incomingFiles: archiveFiles.size,
  };

  // ── 保护 1：必须确认
  if (typeof reporter.onConfirm === 'function') {
    const yes = await reporter.onConfirm(plan);
    if (!yes) {
      const err = new Error('已取消：未确认镜像覆盖（本地文件未改动）');
      err.code = 'CANCELLED';
      throw err;
    }
  } else if (options.confirm !== true) {
    const err = new Error(
      `镜像覆盖需要确认：将新建 ${toCreate} 个、覆盖 ${toOverwrite} 个、` +
        `删除 ${toDelete.length} 个文件（未变 ${sameFiles.length} 个）`,
    );
    err.code = 'NEED_CONFIRM';
    err.plan = plan;
    // 保留已下载的卷，下次确认后直接复用
    throw err;
  }

  // ── 保护 2：可选备份将被删除的文件
  let backupDir = null;
  if (options.backupBeforeDelete && toDelete.length) {
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 15);
    backupDir = path.join(targetDir, `${BACKUP_DIR_NAME}-${stamp}`);
    for (const f of toDelete) {
      const src = path.join(targetDir, f.rel);
      const dst = path.join(backupDir, f.rel);
      try {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      } catch (err) {
        logger?.warn('备份待删文件失败', { rel: f.rel, message: err.message });
      }
    }
    report('planning', { message: `已备份 ${toDelete.length} 个待删文件到 ${backupDir}` });
  }

  // ── ⑥ 解包（覆盖同名）
  //
  // 解包是下载链路里最慢的一步：几万个文件、逐个开句柄写入。
  // 没有进度时界面会长时间停在一句话上，这是用户最容易误判「卡死」的地方。
  const emitExtracting = makeStageProgress('extracting');
  report('extracting', { percent: 0, message: `解包到 ${targetDir}` });
  fs.mkdirSync(targetDir, { recursive: true });
  await extractArchive(mergedFile, targetDir, {
    onProgress: ({ doneBytes, totalBytes, doneFiles, totalFiles, currentFile }) => {
      emitExtracting({
        doneBytes,
        totalBytes,
        fileDone: doneFiles,
        fileTotal: totalFiles,
        currentFile: currentFile || '',
        message:
          `解包 ${doneFiles}/${totalFiles} 个文件` +
          `（${humanBytes(doneBytes)} / ${humanBytes(totalBytes)}，` +
          `${totalBytes > 0 ? Math.floor((doneBytes / totalBytes) * 100) : 0}%）` +
          (currentFile ? ` · ${currentFile}` : ''),
      });
    },
  });
  emitExtracting(
    { doneBytes: 1, totalBytes: 1, doneFiles: archiveFiles.size, fileTotal: archiveFiles.size, message: '解包完成' },
    true,
  );

  // ── ⑦ 镜像删除：删掉包里没有的文件
  //
  // 这个阶段按**文件个数**算进度而不是字节：删除是元数据操作，
  // 逐个 rmSync，耗时与文件数成正比、与大小无关。
  const deleted = [];
  if (toDelete.length) {
    // 删除是元数据操作，耗时与个数成正比：速率的单位也应该是「个/s」而不是「B/s」
    const emitMirroring = makeStageProgress('mirroring', { rateUnit: 'count' });
    report('mirroring', { percent: 0, totalBytes: toDelete.length, message: `删除 ${toDelete.length} 个包内不存在的文件` });
    for (let i = 0; i < toDelete.length; i += 1) {
      const f = toDelete[i];
      const abs = path.join(targetDir, f.rel);
      try {
        fs.rmSync(abs, { force: true });
        deleted.push(f.rel);
      } catch (err) {
        logger?.warn('删除多余文件失败', { rel: f.rel, message: err.message });
      }
      // 用「个数」当 doneBytes/totalBytes，百分比就是完成比例
      emitMirroring({
        doneBytes: i + 1,
        totalBytes: toDelete.length,
        fileDone: i + 1,
        fileTotal: toDelete.length,
        currentFile: f.rel,
        message: `删除 ${i + 1}/${toDelete.length} 个多余文件 · ${f.rel}`,
      });
    }
    emitMirroring(
      { doneBytes: toDelete.length, totalBytes: toDelete.length, doneFiles: toDelete.length, message: `已删除 ${deleted.length} 个多余文件` },
      true,
    );
    pruneEmptyDirs(targetDir);
  }

  // ── ⑧ 抽查报告（校验 F）
  const after = walkFiles(targetDir).filter((f) => !isInsideBackup(f.rel));
  const afterSet = new Set(after.map((f) => normalizeRel(f.rel)));
  const missingAfter = [...archiveFiles].filter((r) => !afterSet.has(r));
  const extraAfter = [...afterSet].filter((r) => !archiveFiles.has(r));
  const afterBytes = after.reduce((s, f) => s + f.bytes, 0);

  report('done', { message: '下载完成' });

  return {
    ok: true,
    project,
    version: version.version,
    versionId: version.versionId,
    targetDir,
    filesWritten: archiveFiles.size,
    created: toCreate,
    overwritten: toOverwrite,
    unchanged: sameFiles.length,
    deleted: deleted.length,
    bytes: afterBytes,
    volumeCount: localVolumes.length,
    skippedVolumes,
    backupDir,
    missingAfter,
    extraAfter,
    elapsedMs: Date.now() - started,
    elapsedText: humanDuration(Date.now() - started),
  };
}

/** 统一成目录内的相对路径（正斜杠、无前导 ./）。 */
function normalizeRel(rel) {
  return String(rel || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

/** 备份目录本身不算进镜像比对。 */
function isInsideBackup(rel) {
  return normalizeRel(rel).startsWith(`${BACKUP_DIR_NAME}-`);
}

/** 删掉空目录（镜像后可能留下一堆空壳）。 */
function pruneEmptyDirs(rootDir) {
  const dirs = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    const abs = rel ? path.join(rootDir, rel) : rootDir;
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        const childRel = rel ? path.join(rel, e.name) : e.name;
        dirs.push(childRel);
        stack.push(childRel);
      }
    }
  }
  // 从最深的开始删，这样父目录才有机会变空
  dirs.sort((a, b) => b.split(path.sep).length - a.split(path.sep).length);
  for (const rel of dirs) {
    if (String(rel).startsWith(BACKUP_DIR_NAME)) continue;
    try {
      const abs = path.join(rootDir, rel);
      if (fs.readdirSync(abs).length === 0) fs.rmdirSync(abs);
    } catch {
      /* ignore */
    }
  }
}

/**
 * 清理过期的下载缓存（§10.4：mtime > 7 天的整个版本目录删掉）。
 * 每次启动调一次。
 */
export function pruneFetchCache(fetchDir, { maxAgeMs = 7 * 24 * 3600 * 1000 } = {}) {
  const removed = [];
  let entries = [];
  try {
    entries = fs.readdirSync(fetchDir, { withFileTypes: true });
  } catch {
    return removed;
  }
  const now = Date.now();
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const abs = path.join(fetchDir, e.name);
    let latest = 0;
    try {
      for (const f of fs.readdirSync(abs)) {
        const st = fs.statSync(path.join(abs, f));
        if (st.mtimeMs > latest) latest = st.mtimeMs;
      }
    } catch {
      continue;
    }
    if (latest && now - latest > maxAgeMs) {
      try {
        fs.rmSync(abs, { recursive: true, force: true });
        removed.push(e.name);
      } catch {
        /* ignore */
      }
    }
  }
  return removed;
}
