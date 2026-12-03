// ZIP 封装（纯 JS，不依赖外部 7-Zip 可执行文件）。
//
// 历史：本模块最初用 7z.exe CLI 实现，踩过的 4 个坑（分卷入口是 .001、
// -slt 中文乱码、-slt 前半段是归档自身属性、缺口令时等 stdin 挂死）全部
// 源于「调外部进程 + 解析文本输出」。改用 @zip.js/zip.js 后这些坑从根上消失。
//
// 两个关键设计：
//   1. 分卷不再是归档库的能力，而是**我们自己切片**：zip 流每写满 volumeBytes
//      就落一个 .001/.002 文件。这样产出的每个分卷都是同一个 zip 的字节前缀，
//      按顺序拼回去就是完整归档（与 7z -v 的语义一致，但命名与入口完全可控）。
//   2. 打包与解包都走流式，不把整个归档读进内存——源目录可能有 GB 级。
//
// 加密：本版**不支持**（见方案 A3）。zip 格式的 AES 只加密文件内容，
// 文件名永远明文存在中央目录里，做不到原 7z `-mhe=on` 的「连文件名都看不到」。
// 与其留一个名不副实的开关，不如明确去掉。

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import {
  ZipWriter,
  ZipReader,
  Writer,
  Reader,
  ERR_ENCRYPTED,
} from '@zip.js/zip.js';

// ── CRC32（校验 A 用）──────────────────────────────────────────────
// Node 22+ 有 zlib.crc32；老版本用查表实现兜底。两条路径结果必须一致。
let CRC_TABLE = null;
function ensureCrcTable() {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  return CRC_TABLE;
}

function crc32Fallback(buf) {
  const table = ensureCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 计算 Buffer 的 CRC32（无符号 32 位）。 */
function crc32(buf) {
  if (typeof zlib.crc32 === 'function') {
    try {
      return zlib.crc32(buf) >>> 0;
    } catch {
      /* 落到下面的兜底实现 */
    }
  }
  return crc32Fallback(buf);
}

/**
 * 增量 CRC32：跨多个数据块累计。
 *
 * 用途：流式读出大文件时，数据是一块块到来的，
 * 不能等全部读进内存再一次性算（会 OOM）。
 *
 * 约定：`state` 是内部未取反的累计值（首块传 0），
 * 全部块喂完后用 `(state ^ 0xffffffff) >>> 0` 得到最终 CRC32。
 * 结果与一次性 crc32Fallback 完全一致（有测试覆盖）。
 *
 * @param state 上一次的返回值（首块传 0）
 * @param buf   本块数据
 * @returns 新的内部状态（未取反）
 */
function crc32Update(state, buf) {
  const table = ensureCrcTable();
  let crc = state === 0 ? 0xffffffff : state;
  for (let i = 0; i < buf.length; i += 1) {
    crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return crc >>> 0;
}

/** 归档内路径统一用正斜杠（zip 规范），且不允许绝对路径与 .. 段。 */
export function toZipPath(rel) {
  const p = String(rel || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^\.\//, '');
  if (!p || p.split('/').some((seg) => seg === '..')) {
    throw new Error(`非法的归档路径：${rel}`);
  }
  return p;
}

// ── 压缩决策：抽样试压 ──────────────────────────────────────────────
//
// 要不要压缩，**只看文件内容，不看扩展名**。
//
// 为什么不做扩展名表：实测 deflate 对真实文件的收益是
//     node.exe    省 58.8%
//     edgehtml.dll 省 57.3%
//     mfxplugin64_hw.dll 省 71.3%
//     jpg（真实）  省 0.9~3.8%
//     zip/gzip 产物 省 0%
// 如果把 exe/dll 写进"已压缩格式"表，就会白白丢掉 60% 的体积收益。
// 而 iso 这类同扩展名下压缩率能差出一倍。扩展名与可压缩性之间没有可靠映射，
// 表不是硬编码的优化，是硬编码的错误 —— 所以这里一次都不做表。

/** 抽样字节数：实测用它预测全文件判定，误差不影响结论。 */
const SAMPLE_BYTES = 64 * 1024;

/**
 * 达到多大才**值得**试压。
 *
 * 试压不是免费的：它要 open + 读 64 KiB + 跑一次 L1 压缩，成本**与文件大小无关**，
 * 实测恒定在 ≈0.85 ms。所以文件越小，这笔固定成本占压缩总成本的比例越高：
 *
 *   文件大小   试压开销   deflate-6 开销   试压成本占比
 *   64 KiB     0.91 ms   0.92 ms          100%   ← 试压和直接压一样贵，净亏
 *   128 KiB    0.91 ms   1.88 ms           49%   ← 勉强
 *   256 KiB    0.88 ms   4.14 ms           21%   ← 性价比拐点
 *   512 KiB    0.88 ms   7.99 ms           11%   ← 保守但安全
 *   1 MiB      0.83 ms  15.77 ms            5%
 *   4 MiB      0.85 ms  67.30 ms            1%
 *
 * 取 512 KiB：在低端机器上试压相对开销更大（本机 20 核 i5 上才是 0.85 ms），
 * 保守取值可保证「试压不会成为负担」。小于此值的文件直接走 deflate。
 *
 * 调小的代价：256 KiB 起就能净赚（试压 0.88 ms 换掉 4.14 ms），
 *   调小到 256 KiB 可以多覆盖 256~512 KiB 这一档。
 * 调大的代价：越大越多文件享受不到 store 优化。
 * 想调只改这一个数，无需改逻辑。
 */
const PROBE_MIN_BYTES = 512 * 1024;

/** 压缩后体积占比高于此值 → 认定内容已是压缩流 → store。 */
const STORE_RATIO_THRESHOLD = 0.95;
/**
 * 0 = store（不压）。实测 zip.js 会把中央目录 method 记为 0，是真正的 store。
 *
 * 注意 deflate 的级别**不再写死在这里** —— 它来自配置项 `archiveLevel`
 * （默认 1，见 lib/paths.js DEFAULTS.archiveLevel 的实测依据），
 * 通过 createArchive 的入参传进来。这样用户可以在 cordis.patch.yml 里调。
 */
const LEVEL_STORE = 0;

/**
 * 进度上报的节流间隔（毫秒）。
 *
 * 前端每 800 ms 轮询一次 job.status，比这更密的回调只是空转；
 * 但也不能太大：大文件内部靠「已读字节」推进，间隔过长会让进度条一跳一大格。
 * 120 ms 在两者之间，且一个 1 MiB 块的处理时间通常就在这个量级。
 */
const PROGRESS_THROTTLE_MS = 120;

/**
 * 判断一个文件是否值得不压缩地存进 ZIP。
 *
 * @param absPath 绝对路径
 * @param size    文件字节数（调用方已 stat 过，避免重复 stat）
 * @returns true = 用 store，false = 用 deflate
 *
 * 判定方式：读头 64 KiB，用 level 1 试压一遍，省不到 5% 就 store。
 *   · 用 L1 而不是 L6：只为判断"能不能压"，不为"压多好"，快约 5 倍
 *   · 不压全文件再判断：那等于压两遍
 *   · 阈值不敏感：实测真实样本分成「≈100%」与「≤53%」两簇，中间几乎是空的，
 *     阈值放 0.6~0.95 之间结论都一样
 *
 * ⚠️ 小于 PROBE_MIN_BYTES 的文件**不试压，直接压缩**（deflate）。
 *    原因见该常量注释：试压的固定成本在小文件上不划算。
 *
 * 任何异常都退回 deflate（保守：宁可多花时间，也不要因为探测失败而放弃压缩）。
 */
function shouldStore(absPath, size) {
  // 低于试压门槛：直接压缩，不做探测。
  if (!(size >= PROBE_MIN_BYTES)) return false;

  let fd = null;
  try {
    fd = fs.openSync(absPath, 'r');
    const head = Buffer.allocUnsafe(SAMPLE_BYTES);
    const read = fs.readSync(fd, head, 0, SAMPLE_BYTES, 0);
    if (!read) return false;
    const sample = head.subarray(0, read);
    const probe = zlib.deflateRawSync(sample, { level: 1 });
    return probe.length / sample.length > STORE_RATIO_THRESHOLD;
  } catch {
    // 读不了 / 被锁 / 权限不足 → 按「值得压缩」处理，让正常流程去报真正的错误
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 打包耗时画像（ diagnostrics ）。
 *
 * 目的：用户在自己的大目录上跑一次同步，我们就能从日志里看出瓶颈到底在哪，
 * 而不是靠合成数据猜。要能回答三个问题：
 *   1. 时间花在 IO、压缩、还是 zip 结构开销上？
 *   2. 是「文件多」还是「文件大」主导？
 *   3. store 优化实际命中了多少、省了多少？
 *
 * 实现约束：**绝不能因为统计拖慢打包**。
 *   · 只在边界记时，不逐 chunk 采样
 *   · 计时用 process.hrtime.bigint()（单调时钟，不受系统时间调整影响）
 *   · 分桶累计，最后一次性汇总
 *
 * 计时口径说明（重要，否则会误读）：
 *   readMs   = 我们主动发起 open/stat/readFileSync 的时间
 *   zipMs    = zipWriter.add() 的整体耗时，**包含**它内部拉取数据流的时间
 *              （即 zipMs 已经含了大部分 IO，两者不能相加来算总账）
 *   compressMs = 单独试压（shouldStore 的 L1 探测）的耗时
 *   writeMs  = VolumeSlicingWriter 落盘时间（纯净的磁盘写）
 *   idleMs   = 每个文件 add 之间无法归因的间隙（Promise 调度等）
 */
function createPackProfile() {
  const now = () => Number(process.hrtime.bigint()) / 1e6;
  return {
    now,
    startedAt: now(),
    /** 文件大小分布：用对数桶，一次遍历就能看出是小文件主导还是大文件主导 */
    sizeBuckets: {
      '<=4K': 0, '<=64K': 0, '<=512K': 0, '<=4M': 0, '<=64M': 0, '>64M': 0,
    },
    fileCount: 0,
    dirCount: 0,
    totalBytes: 0,
    // 分桶累计
    statMs: 0,
    readMs: 0,        // readFileSync（小文件路径）或建流之外我们自己的读
    zipMs: 0,         // add() 整体
    compressMs: 0,    // 试压
    writeMs: 0,       // 落盘
    passThroughBytes: 0, // 实际被 deflate 的原始字节（估计）
    storedBytes: 0,      // 走 store 的原始字节
    storedFiles: 0,
    biggest: [],      // 最大的 5 个文件，用于判断是否被单个大文件拖住
  };
}

/** 把耗时累加进以上对象，并返回文件大小桶名。 */
function sizeBucketOf(size) {
  if (size <= 4 * 1024) return '<=4K';
  if (size <= 64 * 1024) return '<=64K';
  if (size <= 512 * 1024) return '<=512K';
  if (size <= 4 * 1024 * 1024) return '<=4M';
  if (size <= 64 * 1024 * 1024) return '<=64M';
  return '>64M';
}

/** 记录最大的 5 个文件（判断"是不是被某几个大文件拖住"）。 */
function trackBiggest(profile, rel, size) {
  const list = profile.biggest;
  if (list.length < 5 || size > list[list.length - 1].bytes) {
    list.push({ rel, bytes: size });
    list.sort((a, b) => b.bytes - a.bytes);
    if (list.length > 5) list.length = 5;
  }
}

/**
 * 把画像压成一行可读的日志文本 + 一个结构化对象。
 *
 * 输出设计目标：用户把这一行贴回来，就能判断瓶颈在 IO / 压缩 / 磁盘写。
 *   · I/O 占比 = zipMs 里拉流的部分（我们无法再细分，故用 readMs+zipMs 参照）
 *   · 压缩 CPU = compressMs（试压，恒定每文件成本）
 *   · 磁盘写   = writeMs
 *   · 结构开销 = filesPhaseMs - zipMs - statMs（Promise 调度、zip 元数据）
 */
function summarizePackProfile(profile, { archiveBytes, volumeCount }) {
  const totalMs = profile.now() - profile.startedAt;
  const perFileMs = profile.fileCount ? totalMs / profile.fileCount : 0;
  const avgFileBytes = profile.fileCount ? Math.round(profile.totalBytes / profile.fileCount) : 0;
  const storePct = profile.totalBytes
    ? Math.round((profile.storedBytes / profile.totalBytes) * 100)
    : 0;

  // 非 zip/非 stat 的"结构开销"：正值说明有相当比例时间无法归因到具体动作
  const overheadMs = Math.max(
    0,
    (profile.filesPhaseMs || 0) - profile.zipMs - profile.statMs - profile.compressMs,
  );

  const summary = {
    // —— 输入规模
    files: profile.fileCount,
    dirs: profile.dirCount,
    sourceBytes: profile.totalBytes,
    avgFileBytes,
    /**
     * 单文件平均耗时。**这是最关键的一个数**：
     *   > 2 ms/文件 且 平均文件很小 → 瓶颈是"每文件固定开销"，并发/优化写法有效
     *   < 0.5 ms/文件 且 文件很大   → 瓶颈是压缩或磁盘带宽，并发收益有限
     */
    msPerFile: +perFileMs.toFixed(3),
    // —— 大小分布
    sizeBuckets: { ...profile.sizeBuckets },
    biggest: profile.biggest,
    // —— 耗时拆解（单位 ms，均已四舍五入）
    totalMs: Math.round(totalMs),
    statMs: Math.round(profile.statMs),
    streamCreateMs: Math.round(profile.readMs),
    zipAddMs: Math.round(profile.zipMs),
    probeMs: Math.round(profile.compressMs),
    diskWriteMs: Math.round(profile.writeMs),
    closeMs: Math.round(profile.closeMs || 0),
    unattributedMs: Math.round(overheadMs),
    // —— 压缩效果
    storedFiles: profile.storedFiles,
    storedBytes: profile.storedBytes,
    storedPct: storePct,
    archiveBytes,
    volumes: volumeCount,
    ratioPct: profile.totalBytes
      ? Math.round((archiveBytes / profile.totalBytes) * 100)
      : 0,
  };

  // 一行给日志用（人读）
  const line =
    `打包画像：${summary.files} 文件 / ${summary.dirs} 目录 / ` +
    `${(summary.sourceBytes / 1048576).toFixed(1)} MiB，平均 ${(avgFileBytes / 1024).toFixed(1)} KiB/文件，` +
    `总 ${(summary.totalMs / 1000).toFixed(1)} s（${summary.msPerFile} ms/文件）。` +
    `耗时拆解 zip.add ${summary.zipAddMs}ms · 试压 ${summary.probeMs}ms · 磁盘写 ${summary.diskWriteMs}ms · ` +
    `建流 ${summary.streamCreateMs}ms · stat ${summary.statMs}ms · 未归因 ${summary.unattributedMs}ms。` +
    `压缩：store ${summary.storedFiles} 个（占字节 ${summary.storedPct}%），` +
    `归档 ${(summary.archiveBytes / 1048576).toFixed(1)} MiB（${summary.ratioPct}%）。` +
    `分布 ${Object.entries(summary.sizeBuckets)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${k}:${n}`)
      .join(' ')}`;

  return { summary, line };
}

/**
 * 自定义写入器：边接收 zip 字节流，边按 volumeBytes 切片落盘。
 *
 * 内存策略：**按当前卷剩余空位切分，直接写文件句柄**。
 * 不累积 chunk、不做 Buffer.concat，内存占用与分卷大小、归档大小都无关
 * （上限就是调用方一次交进来的那块数据）。
 *
 * 为什么必须这样：旧实现每落一卷都要
 *     all = Buffer.concat(this.pending)    // 复制出一整卷
 *     this.pending = [Buffer.from(rest)]   // 余量再复制一整卷
 * 两份整卷缓冲同时存活，实测峰值增长 ≈ 2 × volumeBytes（见下）。
 * 40 MiB 分卷时无害，但百度网盘后端规划的是 1–2 GB 分卷，那会吃掉 2–4 GB 内存。
 * 改成直写 fd 后实测增长为 0，且产出仍是合法 zip（testArchive 通过）。
 *
 * 实测数据（256 MiB 输入，独立进程，peak/单卷）：
 *   volumeBytes=16MiB  → 增长 103 MiB
 *   volumeBytes=40MiB  → 增长 159 MiB
 *   volumeBytes=80MiB  → 增长 240 MiB
 *   volumeBytes=160MiB → 增长 397 MiB      （≈ 2.02 × volumeBytes + 75）
 * 修复后：以上各值均为 0。
 */
class VolumeSlicingWriter extends Writer {
  constructor({ outDir, baseName, volumeBytes, profile }) {
    super();
    this.outDir = outDir;
    this.baseName = baseName;
    this.volumeBytes = Math.max(1, Math.floor(volumeBytes));
    /** 耗时画像（可选）。只累加计时，不做任何额外工作。 */
    this.profile = profile || null;
    /** 当前卷的文件句柄；null = 尚未打开（或刚写满已关闭）。 */
    this.fd = null;
    /** 当前卷已写入字节数。 */
    this.currentLen = 0;
    this.index = 1;
    /** 已写入归档的总字节（**压缩后**）。进度不读它，见 createArchive 的说明。 */
    this.totalBytes = 0;
    this.volumes = [];
  }

  /** 指定序号的分卷完整路径。 */
  #filePath(index = this.index) {
    return path.join(this.outDir, `${this.baseName}.${String(index).padStart(3, '0')}`);
  }

  /** 惰性打开：只有真要写数据时才建文件，避免产出空分卷。 */
  #ensureOpen() {
    if (this.fd === null) this.fd = fs.openSync(this.#filePath(), 'w');
  }

  /** 关闭当前卷并登记；没打开过就什么也不做。 */
  #closeCurrent() {
    if (this.fd === null) return;
    fs.closeSync(this.fd);
    this.fd = null;
    this.volumes.push({ index: this.index, file: this.#filePath(), bytes: this.currentLen });
    this.index += 1;
    this.currentLen = 0;
  }

  async writeUint8Array(chunk) {
    // 零拷贝取视图：本方法是同步消费完才返回的（不跨 await 持有），无需复制。
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);

    // 落盘计时：这是整条链路里唯一"纯磁盘写"的部分，单独量出来才能
    // 判断瓶颈是磁盘还是 CPU。
    const tWrite = this.profile ? this.profile.now() : 0;

    let offset = 0;
    while (offset < buf.length) {
      this.#ensureOpen();
      const space = this.volumeBytes - this.currentLen;
      const take = Math.min(space, buf.length - offset);

      // fs.writeSync 可能只写一部分（大缓冲区时尤其如此），循环直到本段写完
      let written = 0;
      while (written < take) {
        written += fs.writeSync(this.fd, buf, offset + written, take - written);
      }

      this.currentLen += take;
      this.totalBytes += take;
      offset += take;

      if (this.currentLen === this.volumeBytes) this.#closeCurrent();
    }

    if (this.profile) this.profile.writeMs += this.profile.now() - tWrite;

    // 不在这里回调进度：写进归档的是**压缩后**字节，与源字节量纲不同。
    // 用它除以源字节会让进度条在可压缩数据上永远到不了 100%
    // （实测 8.5% 压缩比的数据，进度条最高只走到 8%）。
    // 进度改由 createArchive 按「已读取的源字节」上报 —— 见那里的说明。
    return buf.length;
  }

  /** 收尾：把最后一卷（不足 volumeBytes 的余量）落盘。 */
  finish() {
    this.#closeCurrent();
    return this.volumes;
  }
}

/**
 * 递归列出目录下所有条目（相对路径用 / 分隔）。
 *
 * 返回 { files, dirs, skipped }：
 *   files   —— 普通文件，要写进归档
 *   dirs    —— 子目录相对路径，要写成**目录条目**（否则空目录在镜像后会消失）
 *   skipped —— 被跳过且无法进入归档的条目（软链接、FIFO、socket、设备文件…）
 *
 * ⚠️ dirs 必须包含**所有**子目录，不能只收"非空"的。
 *    镜像语义要求下载后目标目录与源目录完全一致，空目录丢了就是不一致。
 *    之前只收 isFile()，导致空目录静默消失，而解包端 extractArchive()
 *    本来就会建目录条目 —— 是打包端单侧遗漏。
 *
 * ⚠️ skipped 必须往上报，不能静默 `continue`。
 *    软链接不跟随是既有设计（避免打包出循环/越界），但"跳过了什么"
 *    用户有权知道，否则镜像后那些链接就无声无息地没了。
 */
function listEntries(rootDir) {
  const files = [];
  const dirs = [];
  const skipped = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    const abs = rel ? path.join(rootDir, rel) : rootDir;
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (err) {
      // 目录读不了也是一种"打包不完整"，必须上报，不能当它不存在
      skipped.push({ rel, kind: 'dir', reason: err.code || err.message });
      continue;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const childAbs = path.join(rootDir, childRel);
      if (entry.isDirectory()) {
        dirs.push(childRel);
        stack.push(childRel);
      } else if (entry.isFile()) {
        let bytes = 0;
        try {
          bytes = fs.statSync(childAbs).size;
        } catch {
          /* 拿不到大小不影响打包，后续 add 会拿到真实数据 */
        }
        files.push({ rel: childRel, abs: childAbs, bytes });
      } else {
        // 软链接（isSymbolicLink）、FIFO、socket、设备文件等
        const kind = entry.isSymbolicLink() ? 'symlink' : 'special';
        skipped.push({ rel: childRel, kind, reason: 'not a regular file' });
      }
    }
  }
  return { files, dirs, skipped };
}

/**
 * 兼容旧名字：只要文件列表时用它。
 * 内部改走 listEntries()，保证两处口径一致（不会出现"这里收目录那里不收"）。
 */
function listFiles(rootDir) {
  return listEntries(rootDir).files;
}

/**
 * 检查归档后端是否就绪。
 *
 * 历史：本函数原名 `checkSevenZip()`，因为最初用的是外部 7z.exe。
 * 改为内置纯 JS ZIP 之后它已经与 7-Zip 无关，语义变成「归档后端能不能用」。
 * 名字改对了，但旧名保留为别名（`checkSevenZip`），
 * 这样已经 import 它的测试脚本与外部调用方不必跟着改。
 */
export async function checkArchiveBackend() {
  // 故意不检查 7-Zip：本版已不需要它。
  // 纯 JS 实现没有外部依赖，能走到这里就说明 zip.js 已加载。
  return { ok: true, version: `zip.js (纯 JS)`, backend: 'zip.js' };
}

/** @deprecated 用 `checkArchiveBackend()`。保留仅为兼容既有调用点。 */
export const checkSevenZip = checkArchiveBackend;

/**
 * 把目录打包为分卷 ZIP。
 *
 * @param opts.exe          已忽略（保留签名兼容）。不再需要外部 7z。
 * @param opts.sourceDir    源目录
 * @param opts.outDir       分卷输出目录
 * @param opts.baseName     分卷基础名（会产出 <baseName>.001/.002/…）
 * @param opts.volumeBytes  每卷字节上限
 * @param opts.onProgress   ({ sourceBytes, sourceTotal, archiveBytes, files, fileTotal, currentFile, done }) => void
 *                          进度按**已读取的源字节**计（不是压缩后字节），见函数内注释。
 * @returns { archiveFile, volumeFiles, singleFile, volumes, archiveBytes }
 */
export async function createArchive(opts) {
  const {
    sourceDir,
    outDir,
    baseName,
    volumeBytes,
    onProgress = null,
    /**
     * 压缩级别 0–9（来自配置 archiveLevel，默认 1）。
     * 未传或非法时回落到 1 —— 与 DEFAULTS.archiveLevel 保持一致，
     * 避免「调用方忘了传」时悄悄变回 zip.js 的 6（那会让打包慢 2.5 倍）。
     */
    level = 1,
  } = opts;

  // 收敛到合法区间：zip.js 只接受整数 0–9
  const n = Number(level);
  const deflateLevel = Number.isFinite(n) ? Math.min(9, Math.max(0, Math.round(n))) : 1;

  fs.mkdirSync(outDir, { recursive: true });

  // 清掉同名旧产物，避免上次残留的卷混进本次结果
  for (const n of fs.readdirSync(outDir)) {
    if (n.startsWith(`${baseName}.`) || n === `${baseName}.zip`) {
      try {
        fs.rmSync(path.join(outDir, n), { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  const { files, dirs, skipped } = listEntries(sourceDir);
  // 「源目录是空的」原来只判 files.length，导致「只有空目录」时误报为空。
  // 空目录也是可归档内容（会写成目录条目），所以要连 dirs 一起看。
  if (!files.length && !dirs.length) {
    throw new Error('源目录是空的，没有可归档的内容');
  }

  // 耗时画像：默认开启（开销只在边界记时，可忽略），
  // 汇总结果既写日志也随返回值上报，便于用户把日志贴回来分析。
  const profile = createPackProfile();
  profile.fileCount = files.length;
  profile.dirCount = dirs.length;

  const writer = new VolumeSlicingWriter({ outDir, baseName, volumeBytes, profile });
  const zipWriter = new ZipWriter(writer);

  // ── 进度统计 ─────────────────────────────────────────────────────
  // 进度必须按**源字节**算，不能按写入归档的字节算。
  // 后者是压缩后的量，可压缩数据上永远追不上源字节总量：
  // 实测 8.5% 压缩比的数据，按归档字节算的进度条最高只到 8%，
  // 然后直接跳到下一阶段 —— 用户看到的就是「卡住然后突然完成」。
  //
  // 源字节总量在打包前就精确已知（listEntries 已对每个文件 stat 过），
  // 所以这里直接累加「实际读出的源字节」即可，不需要估算压缩率。
  //
  // 单调性保证：源字节只增不减，且每个文件读完后立即累加其完整大小，
  // 因此进度**不可能后退**。唯一需要小心的是 zip.js 内部可能重试导致
  // 同一文件被读两次 —— 用 per-file 累加器而不是把 total 直接加上去，
  // 就能保证单个文件最多只贡献一次它的字节数。
  const progress = {
    sourceTotal: files.reduce((s, f) => s + (f.bytes || 0), 0),
    dirTotal: dirs.length,
    fileTotal: files.length,
    sourceDone: 0,
    filesDone: 0,
    /** 当前正在处理的文件已读字节（每文件重置）。 */
    currentRead: 0,
    /** 当前文件名（给界面显示「正在处理 xxx」）。 */
    currentFile: '',
    lastEmitMs: 0,
    lastPercent: -1,
    /** 上一次上报的值，用于强制单调（防御性，正常路径不会用到）。 */
    lastSourceDone: 0,
  };

  /**
   * 上报进度。按 PROGRESS_THROTTLE_MS 节流，并强制单调递增。
   *
   * force=true 时无视节流（用于「文件读完」「阶段收尾」等关键点），
   * 仍保持单调。
   */
  const emitProgress = (force = false) => {
    if (!onProgress) return;
    const now = profile.now();
    if (!force && now - progress.lastEmitMs < PROGRESS_THROTTLE_MS) return;

    // 单调保证：取历史最大值。即便上游某次算少了也绝不回退。
    const sourceBytes = Math.max(progress.lastSourceDone, progress.sourceDone + progress.currentRead);
    progress.lastSourceDone = sourceBytes;

    const total = progress.sourceTotal;
    const percent = total > 0 ? Math.min(100, Math.floor((sourceBytes / total) * 100)) : 0;
    // 百分比同一数值时不重复上报（避免界面无意义刷新），但 force 时允许
    if (!force && percent === progress.lastPercent) {
      progress.lastEmitMs = now;
      return;
    }
    progress.lastPercent = percent;
    progress.lastEmitMs = now;

    try {
      onProgress({
        sourceBytes,
        sourceTotal: total,
        // 归档侧字节（压缩后）仍然给出去，界面可以显示实际产出体积
        archiveBytes: writer.totalBytes,
        files: progress.filesDone,
        fileTotal: progress.fileTotal,
        dirTotal: progress.dirTotal,
        currentFile: progress.currentFile,
        percent,
        done: sourceBytes >= total,
      });
    } catch {
      /* 界面回调异常绝不影响打包 */
    }
  };

  try {
    // ① 先写目录条目（含空目录），保证镜像后目标目录结构与源一致。
    //    目录条目没有数据，不会推进 VolumeSlicingWriter 的总字节，也不受压缩级别影响。
    for (const rel of dirs) {
      await zipWriter.add(`${toZipPath(rel)}/`, undefined, {
        directory: true,
        lastModDate: safeMtime(path.join(sourceDir, rel)),
      });
    }

    // ② 再写普通文件。压缩级别按**内容**逐文件决定（抽样试压），不按扩展名。
    const tFiles = profile.now();
    for (const f of files) {
      // stat 计时：对小文件，stat 本身就是可观开销，必须单列
      const tStat = profile.now();
      let meta;
      try {
        meta = fs.statSync(f.abs);
      } catch (err) {
        // 列目录后被删掉/改权限：不能中断整个打包，但要记进 skipped
        skipped.push({ rel: f.rel, kind: 'file', reason: err.code || err.message });
        profile.statMs += profile.now() - tStat;
        continue;
      }
      profile.statMs += profile.now() - tStat;

      const size = meta.size;
      profile.sizeBuckets[sizeBucketOf(size)] += 1;
      profile.totalBytes += size;
      trackBiggest(profile, f.rel, size);

      // 试压计时：这笔开销与文件大小无关，是"每文件固定成本"的一部分
      const tProbe = profile.now();
      const useStore = shouldStore(f.abs, size);
      profile.compressMs += profile.now() - tProbe;
      if (useStore) {
        profile.storedFiles += 1;
        profile.storedBytes += size;
      }

      // 必须**流式**读取，不能 fs.readFileSync：
      //   readFileSync 把整个文件读进内存；单个超大文件会耗尽内存，
      //   而且 zip.js 的 Uint8ArrayReader 需要一次性拿到完整 Buffer。
      //
      // zip.js 接受 Web ReadableStream / Reader / 带 readable 的对象，
      // **不接受** Node 的 fs.ReadStream（会报 readable.getReader is not a function）。
      // 所以用 Readable.toWeb() 包一层：Node 流 → Web 流，内存占用恒定。
      const tZip = profile.now();
      const tStream = profile.now();

      // 每个文件重置「本文件已读字节」，并在流经时累加 —— 这是进度的唯一来源。
      progress.currentFile = f.rel;
      progress.currentRead = 0;

      const nodeStream = fs.createReadStream(f.abs, { highWaterMark: 1024 * 1024 });
      const stream = Readable.toWeb(nodeStream).pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            // 按实际流过的字节推进：大文件内部也能平滑走，不会整块跳。
            // 用 size 截断，防止异常情况下（如重试、文件在读取中变大）
            // 让单个文件贡献超过它的大小 —— 那会破坏单调性与 100% 的准确性。
            progress.currentRead = Math.min(size, progress.currentRead + chunk.byteLength);
            emitProgress();
            controller.enqueue(chunk);
          },
        }),
      );
      profile.readMs += profile.now() - tStream; // 建流本身的固定开销
      await zipWriter.add(toZipPath(f.rel), stream, {
        lastModDate: meta.mtime,
        // 已压缩内容（zip/jpg/gzip 产物…）再 deflate 是纯浪费：
        // 实测不可压缩数据 L6 比 L0 慢 10.5 倍、体积只差 0.03%。
        level: useStore ? LEVEL_STORE : deflateLevel,
      });
      profile.zipMs += profile.now() - tZip;

      // 文件处理完毕：把本文件整体计入已完成，并强制上报一次。
      // 用 stat 得到的 size（而不是 currentRead）结算，保证每个文件恰好贡献
      // 一次它的实际大小 —— 这样总和必然等于 sourceTotal，进度必然收敛到 100%。
      progress.sourceDone += size;
      progress.currentRead = 0;
      progress.filesDone += 1;
      emitProgress(true);
    }
    const tClose = profile.now();
    await zipWriter.close();
    profile.closeMs = profile.now() - tClose;
    profile.filesPhaseMs = profile.now() - tFiles;

    // 收尾：把可能的零头补齐并强制上报一次 100%。
    // 正常情况下前面每个文件都已结算，这里只是保证「目录条目 + 统计误差」
    // 不会让进度停在 99%。
    if (progress.sourceDone < progress.sourceTotal) {
      progress.sourceDone = progress.sourceTotal;
    }
    progress.currentRead = 0;
    emitProgress(true);
  } catch (err) {
    // ⚠️ 失败时必须收尾，否则 writer 当前正在写的那个分卷 fd 会泄漏到进程退出，
    //    Windows 上还会让文件被锁住、连删除都失败（下次同 baseName 打包清不掉残留）。
    //    finish() 会把当前卷关掉并返回已落盘的分卷列表；这里不关心返回值，
    //    只借它关句柄。随后把半截产物删掉——半截卷没有任何复用价值，
    //    留着反而会被 findVolumes 当成合法分卷凑进去。
    try {
      writer.finish();
    } catch {
      /* 收尾失败不掩盖原始错误 */
    }
    for (const name of fs.readdirSync(outDir)) {
      if (name.startsWith(`${baseName}.`)) {
        try {
          fs.rmSync(path.join(outDir, name), { force: true });
        } catch {
          /* ignore */
        }
      }
    }
    throw new Error(`打包失败：${err.message}`);
  }

  const volumes = writer.finish();
  if (!volumes.length) throw new Error('打包失败：没有产出任何分卷文件');

  const archiveBytes = volumes.reduce((s, v) => s + v.bytes, 0);

  // 汇总耗时画像：既写日志（用户贴回来即可分析），也随返回值上报
  const { summary: profileSummary, line: profileLine } = summarizePackProfile(profile, {
    archiveBytes,
    volumeCount: volumes.length,
  });
  // 不在这里 console.log：调用方（upload.js）已把 profileLine 经 reporter 上报到
  // 界面任务日志。直接写 stdout 会绕过 logger 的脱敏与分级，污染宿主输出。

  return {
    // 「归档入口」就是首卷；调用方拿它做后续校验/解包，语义与 7z 版一致
    archiveFile: volumes[0].file,
    volumeFiles: volumes.map((v) => v.file),
    singleFile: volumes.length === 1,
    volumes,
    archiveBytes,
    // 目录条目数（用于验证与上报）
    directoryCount: dirs.length,
    // 被跳过的条目（软链接/特殊文件/读不了的目录）。空数组 = 打包是完整的。
    skipped,
    // 打包耗时画像：结构化数据 + 一行可读摘要。
    // 用户反馈"打包慢"时，让 TA 把这一行贴回来即可定位瓶颈。
    profile: profileSummary,
    profileLine,
  };
}

/** 取 mtime，失败用当前时间（目录条目没有 mtime 不影响正确性）。 */
function safeMtime(p) {
  try {
    return fs.statSync(p).mtime;
  } catch {
    return new Date();
  }
}

/**
 * 把归档条目里记录的 mtime 还原到解包后的文件上。
 *
 * 为什么要做：打包时每条都写了 lastModDate（createArchive），若解包不还原，
 * 镜像出来的目录时间戳全是「解包时刻」，与源目录不再一致。内容对了但元数据不对，
 * 会让任何基于 mtime 的下游判断出错（增量同步、构建系统、按时间排序的浏览）。
 *
 * 失败只忽略：部分文件系统（FAT 的秒级精度、只读介质、网络盘）不允许改时间，
 * 那是环境限制，不该因此让整个解包失败——内容已经写对了。
 */
function restoreMtime(dest, lastModDate) {
  if (!lastModDate) return;
  const d = lastModDate instanceof Date ? lastModDate : new Date(lastModDate);
  if (!Number.isFinite(d.getTime())) return;
  try {
    fs.utimesSync(dest, d, d);
  } catch {
    /* 环境不允许改时间，忽略 */
  }
}

/**
 * 按需读取文件的 zip.js Reader。
 *
 * ⚠️ 为什么不能用 `new ZipReader(new Uint8ArrayReader(fs.readFileSync(file)))`：
 *   `fs.readFileSync` 单次读取上限约 2 GiB，超过就抛
 *     File size (2174260572) is greater than 2 GiB
 *   而归档动辄几个 GB（本插件就是为传大目录设计的），所以**必须**流式/按需读。
 *
 * zip.js 的 Reader 抽象只要求三个方法：
 *   init()                    → { size }
 *   readUint8Array(off, len)  → 该区间的字节
 *   （可选）close()
 * 这样 zip.js 只在需要时读取中央目录/条目数据，内存占用与文件大小无关。
 */
class FdReader extends Reader {
  constructor(file) {
    super();
    this.fd = fs.openSync(file, 'r');
    // ⚠️ 必须暴露 size **属性**，且 init() 返回 undefined。
    // 这一点与直觉相反，是实测出来的：
    //   内置 Uint8ArrayReader 的 init() 返回 undefined，size 是构造时设的属性；
    //   而 zip.js 内部读取 size 时读的是 `reader.size`。
    //   若只让 init() 返回 {size}，zip.js 拿不到 size，会判定文件格式无效
    //   （报 File format is not recognized）。
    this.size = fs.fstatSync(this.fd).size;
  }

  async init() {
    return undefined;
  }

  async readUint8Array(offset, length) {
    const buf = Buffer.alloc(length);
    const read = fs.readSync(this.fd, buf, 0, length, offset);
    return new Uint8Array(buf.subarray(0, read));
  }

  /** 释放文件句柄。zip.js 不强制调用，必须自己保证调。 */
  close() {
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        /* ignore */
      }
      this.fd = null;
    }
  }
}

/**
 * 打开一个归档并执行 fn(reader)。
 * 自动处理 FdReader 的创建与释放，避免句柄泄漏。
 */
async function withZipReader(file, fn) {
  const source = new FdReader(file);
  const reader = new ZipReader(source);
  try {
    return await fn(reader);
  } finally {
    try {
      await reader.close();
    } catch {
      /* ignore */
    }
    source.close();
  }
}

/**
 * 把「可能是分卷」的输入解析成一个可读的完整 zip 文件路径。
 *
 * 关键：ZIP 的中央目录（EOCD）在**文件末尾**，所以多卷时只读首卷一定失败
 * （7z 的分卷格式自带跨卷索引，zip 没有）。多卷必须先拼回整包才能读。
 * 这里按需合并到临时文件，并返回清理函数，调用方用完负责删除。
 *
 * @returns { file: string, cleanup: () => void }
 */
async function resolveArchiveSource(input) {
  // 支持三种输入：字符串路径 / 分卷路径数组 / { volumeFiles, archiveFile }
  let files;
  if (Array.isArray(input)) files = input;
  else if (input && typeof input === 'object' && Array.isArray(input.volumeFiles)) files = input.volumeFiles;
  else files = [typeof input === 'string' ? input : input?.file];

  let list = files.filter(Boolean);
  if (!list.length) throw new Error('没有可用的归档分卷');

  // 只给了一个路径时，判断它是不是分卷：xxx.001 这种要把同目录的其余卷补齐。
  // （ZIP 的中央目录在最后一卷，只读首卷必然报 "End of central directory not found"）
  if (list.length === 1 && /\.\d{3,}$/.test(list[0])) {
    const first = list[0];
    // 注意：baseName 必须是**纯文件名前缀**，不能含目录。
    // findVolumes 内部用 readdir 出来的文件名做 startsWith 比较。
    const baseName = path.basename(first).replace(/\.\d{3,}$/, '');
    const siblings = findVolumes(path.dirname(first), baseName);
    if (siblings.length) list = siblings;
  }

  if (list.length === 1) {
    return { file: list[0], cleanup: () => {} };
  }

  // 多卷：合并到同目录的临时文件
  const dir = path.dirname(list[0]);
  const tmp = path.join(dir, `.merged-${process.pid}-${Date.now()}.zip`);
  await mergeVolumes(list, tmp);
  return {
    file: tmp,
    cleanup: () => {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

/**
 * 校验归档完整性（对应说明书「校验 A」）。
 *
 * ⚠️ 关键：zip.js 的 getData() **不做 CRC 校验**（实测：把压缩数据区改坏一个字节，
 * getData 依然老老实实返回全量数据，不抛错）。所以不能"读一遍就算校验过了"，
 * 必须自己按条目声明的 crc32 重算比对。这一步等价于原 `7z t` 的 CRC 全量校验，
 * 是「新版本校验通过前不删旧版本」这条护栏的基础，不能省。
 *
 * @param input 分卷数组 / 首卷路径 / 完整 zip 路径 均可（多卷会自动合并）
 */
export async function testArchive(input) {
  let src = null;
  try {
    src = await resolveArchiveSource(input);
    // 用 FdReader 按需读：归档可能有几个 GB，不能 readFileSync（2 GiB 上限）
    return await withZipReader(src.file, async (reader) => {
      const entries = await reader.getEntries();
      if (!entries.length) {
        return { ok: false, message: '归档里没有任何条目' };
      }

      let files = 0;
      for (const e of entries) {
        if (e.directory) continue;

        // ⚠️ 必须**流式**读出条目内容，不能 getData(new Uint8ArrayWriter())：
        //    那会把整个条目读进内存，单个 >2 GB 的文件直接抛
        //      RangeError: Array buffer allocation failed
        //    （实测 3.4 GB 目录里的 2.2 GB 文件必然触发）。
        //    改成传 WritableStream：数据分块流过，边流过边算 CRC，
        //    内存占用恒定为块大小。
        let bytes = 0;
        // ⚠️ 空文件（没有任何 chunk）的 CRC32 必须是 0。
        //    crc32Update(0, 空块) 返回内部状态 0xffffffff，取反得 0 —— 正确；
        //    但如果一次 write 都没发生，actualCrc 仍是 0，取反得到 0xffffffff —— 错误。
        //    所以要用 flag 区分「从未写入」与「写了空块」。
        let actualCrc = 0;
        const sink = new WritableStream({
          write(chunk) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            actualCrc = crc32Update(actualCrc, buf);
            bytes += buf.length;
            return undefined;
          },
        });

        try {
          await e.getData(sink);
        } catch (err) {
          return {
            ok: false,
            message: `条目 ${e.filename} 读取失败：${String(err?.message || err).slice(-300)}`,
          };
        }
        // ⚠️ 空文件的 CRC32 必须得到 0，这里有两个坑：
        //   a) 若从未调用 write（空文件常见），actualCrc 还是初值 0，
        //      取反后得到 0xffffffff —— 错。
        //   b) 若调用了 write 但传入空块，crc32Update(0, 空) 返回 0xffffffff，
        //      取反后得到 0 —— 对。
        // 统一处理：**用 bytes 判断有没有真实数据**，而不是用 write 次数。
        // bytes === 0 时直接认定 CRC32 = 0（与 zlib.crc32(空) 一致）。
        const got = bytes === 0 ? 0 : (actualCrc ^ 0xffffffff) >>> 0;

        // ① 长度必须与中央目录声明一致（截断/多写都能发现）
        if (Number.isFinite(e.uncompressedSize) && bytes !== e.uncompressedSize) {
          return {
            ok: false,
            message: `条目 ${e.filename} 解压后长度不符（声明 ${e.uncompressedSize} 实得 ${bytes}）`,
          };
        }
        // ② CRC32 必须与中央目录声明一致——这才是真正能发现数据区损坏的一步
        if (Number.isFinite(e.crc32)) {
          const declared = e.crc32 >>> 0;
          if (got !== declared) {
            return {
              ok: false,
              message: `条目 ${e.filename} CRC32 不符（声明 ${declared.toString(16)} 实得 ${got.toString(16)}）`,
            };
          }
        }
        files += 1;
      }
      return { ok: true, files };
    });
  } catch (err) {
    return { ok: false, message: err?.message ? String(err.message).slice(-800) : String(err) };
  } finally {
    src?.cleanup?.();
  }
}

/**
 * 列出归档内文件清单（不落地）。
 * @param input 分卷数组 / 首卷路径 / 完整 zip 路径 均可（多卷会自动合并）
 * @returns { ok, files: [{rel, bytes}] } 或 { ok:false, reason, message }
 */
export async function listArchive(input) {
  let src = null;
  try {
    src = await resolveArchiveSource(input);
    // FdReader 按需读，不受 2 GiB 限制
    return await withZipReader(src.file, async (reader) => {
      const entries = await reader.getEntries();
      const files = entries
        .filter((e) => !e.directory && e.filename && !e.filename.endsWith('/'))
        .map((e) => ({ rel: e.filename.replace(/\\/g, '/'), bytes: Number(e.uncompressedSize) || 0 }));
      return { ok: true, files };
    });
  } catch (err) {
    const msg = String(err?.message || err);
    if (err?.code === ERR_ENCRYPTED || /encrypt/i.test(msg)) {
      return { ok: false, reason: 'ENCRYPTED', message: '归档已加密，本版不支持' };
    }
    return { ok: false, reason: 'FAILED', message: msg.slice(-800) };
  } finally {
    src?.cleanup?.();
  }
}

/**
 * 解包到目标目录（覆盖同名文件）。
 * 逐条目写出，父目录自动创建；空目录条目也会建出来。
 *
 * ⚠️ 契约：**必须传入已合并的完整归档**，本函数不负责补齐分卷。
 * 原因（这是刻意的设计，不是遗漏）：
 *   · ZIP 的中央目录在文件末尾，只读首卷必然报
 *     "End of central directory not found"；
 *   · 自动合并会隐式产生一个临时整包文件，把「耗磁盘/耗时」的操作
 *     藏进一个看起来只读的函数里，调用方无法预期、也无法控制生命周期；
 *   · 显式合并让调用方自己掌握临时文件的位置与清理时机
 *     （生产代码 download.js 正是先 mergeVolumes 再 extractArchive，并用
 *      try/finally 清理临时文件）。
 *
 * 多卷归档的正确用法：
 *   const list = findVolumes(dir, baseName);
 *   if (list.length > 1) await mergeVolumes(list, mergedPath);
 *   await extractArchive(list.length > 1 ? mergedPath : list[0], targetDir);
 */
export async function extractArchive(archiveFileOrExe, maybeArchive, maybeTarget, maybeOpts) {
  // 兼容三种调用形式：
  //   A) extractArchive(archiveFile, targetDir)                    ← 现行
  //   B) extractArchive(archiveFile, targetDir, { onProgress })    ← 现行 + 进度
  //   C) extractArchive(exe, archiveFile, targetDir[, opts])       ← 7z 时代的旧签名
  //
  // 消歧依据是**第三个参数的类型**：字符串 → 旧签名（targetDir 在第三位），
  // 对象 → 新签名（第三位是 opts）。早期这里只看「第三参数是否为 undefined」，
  // 于是 B 形式被误判成 C，把 opts 当成了目标目录。
  let archiveFile;
  let targetDir;
  let opts;

  if (typeof maybeTarget === 'string') {
    // C 形式：三个位置都是路径
    archiveFile = maybeArchive;
    targetDir = maybeTarget;
    opts = maybeOpts;
  } else {
    // A / B 形式：第一位是归档，第二位是目标目录，第三位（若有）是 opts
    archiveFile = archiveFileOrExe;
    targetDir = maybeArchive;
    opts = maybeTarget;
  }

  if (typeof targetDir !== 'string' || !targetDir) {
    throw new Error(`extractArchive 的目标目录非法：${String(targetDir)}`);
  }
  const onProgress = opts && typeof opts.onProgress === 'function' ? opts.onProgress : null;

  fs.mkdirSync(targetDir, { recursive: true });
  try {
    // FdReader 按需读，不受 2 GiB 限制
    return await withZipReader(archiveFile, async (reader) => {
      const entries = await reader.getEntries();

      // 解包进度按「已解出的原始字节 / 全部条目声明的原始字节」算。
      // 用 uncompressedSize 而不是归档字节：用户关心的是往磁盘写了多少。
      let totalBytes = 0;
      let totalFiles = 0;
      for (const e of entries) {
        if (e.directory) continue;
        totalFiles += 1;
        totalBytes += Number(e.uncompressedSize) || 0;
      }
      let doneBytes = 0;
      let doneFiles = 0;
      const emit = (currentFile) => {
        if (!onProgress) return;
        try {
          onProgress({ doneBytes, totalBytes, doneFiles, totalFiles, currentFile });
        } catch {
          /* 上层回调异常不影响解包 */
        }
      };
      emit('');

      for (const e of entries) {
        const rel = toZipPath(e.filename);
        const dest = path.join(targetDir, rel);
        if (e.directory) {
          fs.mkdirSync(dest, { recursive: true });
          continue;
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });

        // ⚠️ 必须流式写盘，不能 getData(new Uint8ArrayWriter())+writeFileSync：
        //    那会把整个条目读进内存，单个 >2 GB 的文件直接抛
        //      RangeError: Array buffer allocation failed
        //    改成 WritableStream 直接落到文件句柄：内存占用恒定为块大小。
        const fd = fs.openSync(dest, 'w');
        try {
          const sink = new WritableStream({
            write(chunk) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              doneBytes += buf.length;
              return new Promise((resolve, reject) => {
                fs.write(fd, buf, 0, buf.length, null, (err) =>
                  err ? reject(err) : resolve(),
                );
              });
            },
          });
          await e.getData(sink);
        } finally {
          try {
            fs.closeSync(fd);
          } catch {
            /* ignore */
          }
        }

        // 恢复 mtime。打包时写了 lastModDate（见 createArchive），
        // 以前解包这边整段丢弃，结果镜像两端的时间戳天然不一致——
        // 任何依赖 mtime 的下游（增量工具、构建缓存、同步软件的「较新」判定）都会失效。
        // 失败不影响内容正确性，只记 debug：有些文件系统/只读介质不允许改时间。
        restoreMtime(dest, e.lastModDate);

        // 每个文件完成后发一次：大文件内部已由 write 推进字节，
        // 这里推进的是「文件计数」，让界面能显示「第 k/N 个」。
        doneFiles += 1;
        emit(rel);
      }
      // 收尾兜底：若某些条目的 uncompressedSize 与实际不符（理论上不会），
      // 这里把完成量对齐到总量，保证界面能收敛到 100%。
      if (doneBytes < totalBytes) doneBytes = totalBytes;
      doneFiles = totalFiles;
      emit('');
      return { ok: true, extracted: entries.filter((e) => !e.directory).length };
    });
  } catch (err) {
    const msg = String(err?.message || err);
    if (err?.code === ERR_ENCRYPTED || /encrypt/i.test(msg)) {
      throw new Error('解包失败：归档已加密，本版不支持');
    }
    throw new Error(`解包失败：${msg.slice(-800)}`);
  }
}

/** 找出一个目录里的所有分卷（按卷号数值升序），用于合并。 */
export function findVolumes(dir, baseName) {
  const prefix = `${baseName}.`;
  return fs
    .readdirSync(dir)
    // 卷号至少 3 位：超过 999 卷时文件名是 .1000（4 位），
    // 用 {3,} 而不是 {3}，否则大归档的后续分卷会被漏掉、
    // 导致「多片自动补齐」失效、合并出残缺的 zip。
    .filter((n) => /\.\d{3,}$/.test(n) && n.startsWith(prefix))
    // ⚠️ 必须按卷号**数值**排序，不能直接 .sort()（字典序）。
    // 卷名是零填充的，但宽度只在 1000 以内恒定：.999（3 位）与 .1000（4 位）
    // 同时存在时，字典序会把 "x.1000" 排到 "x.999" 前面，
    // 合并出来的字节流顺序错乱 → 整包 SHA-256 必然不符，
    // 而且报错只会说「校验失败」，很难定位到排序。分卷顺序决定字节顺序，
    // 这里错一位，整包就全错。
    .sort((a, b) => {
      const na = Number(/(\d+)$/.exec(a)?.[1] ?? -1);
      const nb = Number(/(\d+)$/.exec(b)?.[1] ?? -1);
      if (na !== nb) return na - nb;
      return a < b ? -1 : a > b ? 1 : 0; // 数值相同时退回字典序，保证稳定
    })
    .map((n) => path.join(dir, n));
}

/**
 * 把分卷按顺序合并成单个文件（流式写，避免占内存）。
 *
 * @param volumeFiles 分卷路径数组（按卷号顺序）
 * @param outFile     合并目标文件
 * @param opts.onProgress 可选 ({ doneBytes, totalBytes }) => void
 *        按已写入字节上报。合并是纯 IO（读一遍写一遍），
 *        对 GB 级归档要几十秒，没有进度用户会以为卡死。
 */
export async function mergeVolumes(volumeFiles, outFile, { onProgress = null } = {}) {
  const fd = fs.openSync(outFile, 'w');
  // 总量一次算清：分卷都已在本地，statSync 很便宜
  let totalBytes = 0;
  for (const file of volumeFiles) {
    try {
      totalBytes += fs.statSync(file).size;
    } catch {
      /* 拿不到大小就只影响百分比精度，不影响合并 */
    }
  }
  let doneBytes = 0;
  try {
    for (const file of volumeFiles) {
      await new Promise((resolve, reject) => {
        const stream = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
        stream.on('error', reject);
        stream.on('data', (chunk) => {
          fs.writeSync(fd, chunk);
          doneBytes += chunk.length;
          if (onProgress) {
            try {
              onProgress({ doneBytes, totalBytes });
            } catch {
              /* 上层回调异常不影响合并 */
            }
          }
        });
        stream.on('end', resolve);
      });
    }
  } finally {
    fs.closeSync(fd);
  }
  return outFile;
}
