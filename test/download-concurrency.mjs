// 离线：下载卷级并发的语义验证（不联网）。
//
// 用内存假 adapter 驱动 runDownload，重点证明**并发没有放松任何校验**：
//   1. adapter 声明 downloadConcurrency=3 → 真的开了 3 路（同时在途的 get 数峰值 = 3）
//   2. 不声明（qqmail）→ 严格串行，同时在途恒为 1
//   3. 并发下每卷仍各自重算 SHA-256；某卷哈希错必须中止整次下载
//   4. 并发下进度 percent 只增不减（不能因为完成顺序乱序而回退）
//   5. 续传：已存在且 .ok 匹配的卷不重新下载（并发下同样成立）
//   6. 合并顺序仍按 index 升序（并发完成顺序不确定，不能污染拼接）
//
// 这是改造「串行卷循环 → 并发池」的安全网：只要这里全绿，
// 就不能因为提速把「校验 D」跳过或串味。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const { imp } = await import('./cred.mjs');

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

const util = await imp('util.js');
const { createArchive } = await imp('archive.js');
const { runDownload } = await imp('download.js');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-volume-conc-'));

/**
 * 造一个真实的多卷归档。
 * ⚠️ 必须用**随机不可压缩**数据：文本会被 deflate 压成很小的归档，
 *    可能整包只占 1 卷，后面的并发断言就失去意义。
 */
async function buildVersion(volumeBytes, totalBytes) {
  const srcDir = fs.mkdtempSync(path.join(tmpRoot, 'src-'));
  // 拆成两个文件，让归档跨文件边界，更接近真实的多文件打包
  const half = Math.floor(totalBytes / 2);
  fs.writeFileSync(path.join(srcDir, 'a.bin'), crypto.randomBytes(half));
  fs.writeFileSync(path.join(srcDir, 'b.bin'), crypto.randomBytes(totalBytes - half));
  const outDir = fs.mkdtempSync(path.join(tmpRoot, 'out-'));

  const packed = await createArchive({
    sourceDir: srcDir,
    outDir,
    baseName: 'SS-TEST',
    volumeBytes,
    level: 1,
  });

  const volumes = packed.volumeFiles.map((file, i) => {
    const body = fs.readFileSync(file);
    return { index: i + 1, file, body, bytes: body.length, sha256: sha256(body) };
  });

  return { srcDir, volumes, archiveBytes: packed.archiveBytes };
}

/**
 * 内存假 adapter。
 * 记录同时在途的 get 数量峰值（这是「是否真并发」的硬证据）。
 */
function createMemAdapter(volumes, { concurrency, shaPatches = {} } = {}) {
  const byRef = new Map(volumes.map((v) => [`ref-${v.index}`, v]));
  let inFlight = 0;
  let peakInFlight = 0;
  const getCalls = [];

  const adapter = {
    id: 'memory',
    displayName: '内存',
    volumeBytes: 1024,
    maxObjectBytes: null,
    async open() {},
    async close() {},
    async ping() {
      return { ok: true };
    },
    async list() {
      return volumes.map((v) => ({
        ref: `ref-${v.index}`,
        key: `k${v.index}`,
        meta: {
          version: {
            project: 'P',
            version: '20260101T000000',
            versionId: 'SS-TEST',
            total: volumes.length,
            archiveBytes: volumes.reduce((s, x) => s + x.bytes, 0),
            archiveSha256: '',
            sourceFiles: 2,
            sourceBytes: 0,
            encrypted: false,
            keepPrev: false,
          },
          volume: { index: v.index, bytes: v.bytes, sha256: v.sha256 },
        },
        sizeBytes: v.bytes,
        createdAtMs: 1,
      }));
    },
    async get({ ref }) {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      getCalls.push(ref);
      try {
        // 让并发有机会真正重叠：每个 get 都让出事件循环
        await new Promise((r) => setTimeout(r, 25));
        const v = byRef.get(ref);
        if (!v) throw new Error(`没有 ${ref}`);
        const body = shaPatches[v.index] ? Buffer.from(shaPatches[v.index]) : v.body;
        return { key: `k${v.index}`, meta: {}, body };
      } finally {
        inFlight -= 1;
      }
    },
    async remove() {
      return { removed: 0 };
    },
    async lockTryCreate() {
      return { acquired: true };
    },
    async lockInspect() {
      return null;
    },
    async lockRenew() {
      return { ok: true };
    },
    async lockRelease() {
      return { released: true };
    },
    async capacity() {
      return { totalBytes: 1e12, exact: true, note: '' };
    },
  };
  if (concurrency !== undefined) adapter.downloadConcurrency = concurrency;
  return { adapter, stats: () => ({ peakInFlight, getCalls: getCalls.slice() }) };
}

/** 造一个 runDownload 需要的 settings/paths。 */
function makeSettings() {
  const root = fs.mkdtempSync(path.join(tmpRoot, 'data-'));
  const paths = {
    root,
    projects: path.join(root, 'projects.json'),
    machine: path.join(root, 'machine.json'),
    credentials: path.join(root, 'credentials.json'),
    cacheDir: path.join(root, 'cache'),
    manifestCache: path.join(root, 'cache', 'manifest.json'),
    logsDir: path.join(root, 'logs'),
    tmpDir: path.join(root, 'tmp'),
    buildDir: path.join(root, 'tmp', 'build'),
    fetchDir: path.join(root, 'tmp', 'fetch'),
  };
  for (const d of [paths.cacheDir, paths.logsDir, paths.buildDir, paths.fetchDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  // runDownload 只调一次 snapshot()（且不读其中任何字段），给个最小实现即可
  return { paths, snapshot: () => ({}) };
}

/** 把「假 adapter 的 list() 输出」喂给 manifest 聚合，得到 version 对象。 */
async function versionOf(adapter) {
  const manifest = await imp('manifest.js');
  const entries = await adapter.list();
  const versions = manifest.aggregateVersions(entries);
  return versions[0];
}

const progress = [];
const reporter = {
  onProgress(evt) {
    if (evt?.stage === 'downloading' && typeof evt.percent === 'number') {
      progress.push(evt.percent);
    }
  },
  onConfirm: async () => true,
};

async function doDownload({ adapter, version, targetDir }) {
  const settings = makeSettings();
  return runDownload({
    storage: adapter,
    settings,
    logger: null,
    project: 'P',
    localDir: targetDir,
    version,
    options: { confirm: true },
    reporter,
  });
}

console.log('\n=== 1. 声明 downloadConcurrency=3 → 真并发 ===');
{
  const built = await buildVersion(60 * 1024, 200 * 1024);
  const { adapter, stats } = createMemAdapter(built.volumes, { concurrency: 3 });
  const version = await versionOf(adapter);
  check(`归档切出多卷（${built.volumes.length} 卷）`, built.volumes.length >= 3, built.volumes.length);

  const target = fs.mkdtempSync(path.join(tmpRoot, 'tgt-'));
  progress.length = 0;
  const result = await doDownload({ adapter, version, targetDir: target });

  check('下载成功', result?.ok === true, JSON.stringify(result)?.slice(0, 200));
  check('同时在途 get 峰值 = 3', stats().peakInFlight === 3, stats().peakInFlight);
  check('get 调用次数 = 卷数', stats().getCalls.length === built.volumes.length, stats().getCalls.length);
  check('进度 percent 只增不减', progress.every((p, i) => i === 0 || p >= progress[i - 1]), progress.join(','));
}

console.log('\n=== 2. 未声明 downloadConcurrency → 严格串行 ===');
{
  const built = await buildVersion(60 * 1024, 200 * 1024);
  const { adapter, stats } = createMemAdapter(built.volumes); // 不声明
  const version = await versionOf(adapter);
  const target = fs.mkdtempSync(path.join(tmpRoot, 'tgt-'));
  progress.length = 0;
  const result = await doDownload({ adapter, version, targetDir: target });

  check('下载成功', result?.ok === true);
  check('同时在途 get 峰值 = 1（串行）', stats().peakInFlight === 1, stats().peakInFlight);
  check('进度 percent 只增不减', progress.every((p, i) => i === 0 || p >= progress[i - 1]), progress.join(','));
}

console.log('\n=== 3. 并发下某卷哈希不符 → 中止整次下载 ===');
{
  const built = await buildVersion(60 * 1024, 200 * 1024);
  // 故意把第 1 卷内容换掉（长度相同、内容不同 → SHA-256 必须报错）
  const bad = Buffer.from(built.volumes[0].body);
  bad[bad.length - 1] = bad[bad.length - 1] ^ 0xff;

  const { adapter } = createMemAdapter(built.volumes, { concurrency: 3, shaPatches: { 1: bad } });
  const version = await versionOf(adapter);
  const target = fs.mkdtempSync(path.join(tmpRoot, 'tgt-'));

  let err = null;
  try {
    await doDownload({ adapter, version, targetDir: target });
  } catch (e) {
    err = e;
  }
  check('并发下哈希不符确实抛错', err !== null);
  check(
    '报错指出是第 1 卷',
    /第 1 卷/.test(String(err?.message || '')),
    err?.message,
  );
  check('报错提到哈希不符', /哈希不符/.test(String(err?.message || '')), err?.message);
  check(
    '未触碰目标目录（未解包）',
    fs.readdirSync(target).filter((n) => !n.startsWith('.ss-backup')).length === 0,
    fs.readdirSync(target).join(','),
  );
}

console.log('\n=== 4. 并发下续传：已下好且 .ok 匹配的卷不重下 ===');
{
  const built = await buildVersion(60 * 1024, 200 * 1024);
  const { adapter, stats } = createMemAdapter(built.volumes, { concurrency: 3 });
  const version = await versionOf(adapter);
  const settings = makeSettings();

  // 第一次：走完，把 .ok 留在 disk 上
  const target = fs.mkdtempSync(path.join(tmpRoot, 'tgt-'));
  await runDownload({
    storage: adapter,
    settings,
    logger: null,
    project: 'P',
    localDir: target,
    version,
    options: { confirm: true },
    reporter,
  });
  const firstCalls = stats().getCalls.length;

  // 第二次：同一 settings（同 fetchDir），.ok 仍在 → 应该一个 get 都不发
  const target2 = fs.mkdtempSync(path.join(tmpRoot, 'tgt2-'));
  // 重新造 adapter 以清空统计（但保留同一 fetchDir 里的 .ok）
  const { adapter: adapter2, stats: stats2 } = createMemAdapter(built.volumes, { concurrency: 3 });
  const result2 = await runDownload({
    storage: adapter2,
    settings,
    logger: null,
    project: 'P',
    localDir: target2,
    version,
    options: { confirm: true },
    reporter,
  });

  check('第一次全量下载了所有卷', firstCalls === built.volumes.length, firstCalls);
  check('第二次成功', result2?.ok === true);
  check('第二次零次 get（全部命中续传）', stats2().getCalls.length === 0, stats2().getCalls.length);
  check('第二次 skippedVolumes = 卷数', result2.skippedVolumes === built.volumes.length, result2.skippedVolumes);
}

console.log('\n=== 5. 并发完成顺序乱序，但合并仍按 index 升序 ===');
{
  // 让第 1 卷最慢、最后一卷最快：若按完成顺序拼接会得到损坏的 zip
  const built = await buildVersion(60 * 1024, 200 * 1024);
  const byRef = new Map(built.volumes.map((v) => [`ref-${v.index}`, v]));
  const adapter = createMemAdapter(built.volumes, { concurrency: 3 }).adapter;
  // 覆写 get：卷号越小延迟越大
  adapter.get = async ({ ref }) => {
    const v = byRef.get(ref);
    await new Promise((r) => setTimeout(r, (built.volumes.length - v.index + 1) * 40));
    return { key: `k${v.index}`, meta: {}, body: v.body };
  };

  const version = await versionOf(createMemAdapter(built.volumes).adapter);
  const target = fs.mkdtempSync(path.join(tmpRoot, 'tgt-'));
  const result = await doDownload({ adapter, version, targetDir: target });

  check('乱序完成仍下载成功（整包校验通过）', result?.ok === true, JSON.stringify(result)?.slice(0, 200));
  // 逐文件比对源目录，证明合并顺序正确
  const srcFiles = fs.readdirSync(built.srcDir).sort();
  const dstFiles = fs.readdirSync(target).sort();
  check('目标目录文件集合与源一致', JSON.stringify(srcFiles) === JSON.stringify(dstFiles), `${srcFiles} vs ${dstFiles}`);
  const same = srcFiles.every((n) =>
    fs.readFileSync(path.join(built.srcDir, n)).equals(fs.readFileSync(path.join(target, n))),
  );
  check('逐文件内容一致（拼接顺序正确）', same);
}

fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
