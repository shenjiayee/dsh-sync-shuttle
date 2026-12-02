// 离线端到端测试：打包 → 分卷 → 自检 → 列表 → 合并 → 解包 → 逐文件比对。
//
// 本套测试原本针对 7z CLI（-slt / -sccUTF-8 / .001 入口等坑）。
// 改用内置纯 JS ZIP 后，那些坑不复存在，因此断言也换成验证新实现的正确性：
//   · 分卷是我们自己切的，必须字节接续、拼回去等于整包
//   · 中文路径必须往返正确（zip 用 UTF-8 文件名，不再依赖控制台代码页）
//   · 空文件、深层目录、不可压缩二进制都要保留
//   · 归档损坏必须被 testArchive 发现
// 不联网、不碰邮箱。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const { imp } = await import('./cred.mjs');
const arch = await imp('archive.js');
const util = await imp('util.js');

let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${extra ? ' :: ' + String(extra).slice(0, 250) : ''}`);
  }
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-e2e-'));
const sourceDir = path.join(root, 'source');
const outDir = path.join(root, 'arch');
const fetchDir = path.join(root, 'fetch');
const targetDir = path.join(root, 'target');
fs.mkdirSync(path.join(sourceDir, '照片', '2026', '子目录'), { recursive: true });
fs.mkdirSync(path.join(sourceDir, '空目录'), { recursive: true });
fs.mkdirSync(fetchDir, { recursive: true });
fs.mkdirSync(targetDir, { recursive: true });

// ---- 造源数据：多层目录、中文名、空文件、小文件、大二进制（不可压缩，确保多卷）
fs.writeFileSync(path.join(sourceDir, '说明.txt'), '同步中转 ZIP 端到端测试\n'.repeat(120));
fs.writeFileSync(path.join(sourceDir, '照片', '2026', '照片一.bin'), crypto.randomBytes(180_000));
fs.writeFileSync(path.join(sourceDir, '照片', '2026', '子目录', '深层.txt'), 'deep\n'.repeat(300));
fs.writeFileSync(path.join(sourceDir, '空文件.txt'), '');
fs.writeFileSync(path.join(sourceDir, '小文件.dat'), Buffer.from([1, 2, 3, 4, 5]));
fs.writeFileSync(path.join(sourceDir, '大文件.bin'), crypto.randomBytes(1_200_000));

const sourceFiles = util.walkFiles(sourceDir);
const sourceHash = new Map();
for (const f of sourceFiles) sourceHash.set(f.rel.replace(/\\/g, '/'), await util.sha256File(f.abs));
console.log(`源 ${sourceFiles.length} 个文件 ${util.humanBytes(sourceFiles.reduce((s, f) => s + f.bytes, 0))}`);

// ---- 1. 归档后端可用（纯 JS，不需要外部 7-Zip）
const backend = await arch.checkSevenZip();
check('归档后端可用（内置 ZIP，无需 7-zip.exe）', backend.ok === true, JSON.stringify(backend));
check('后端标识为纯 JS', String(backend.backend || '').includes('zip'), backend.backend);

// ---- 2. 打包（1 MiB 分卷，必然多卷）
const packed = await arch.createArchive({
  sourceDir,
  outDir,
  baseName: 'SS-TEST01',
  volumeBytes: 1024 * 1024,
});
check('打包产出多个分卷', packed.volumeFiles.length > 1, `${packed.volumeFiles.length} 卷`);
check('首卷就是归档入口', packed.archiveFile === packed.volumeFiles[0]);
check(
  '分卷命名是 .001 起（纯数字扩展）',
  /\.001$/.test(packed.archiveFile),
  path.basename(packed.archiveFile),
);
check(
  'archiveBytes 等于各卷字节和',
  packed.archiveBytes === packed.volumes.reduce((s, v) => s + v.bytes, 0),
  `${packed.archiveBytes}`,
);
check(
  '除末卷外每卷都恰好等于分卷大小',
  packed.volumes.slice(0, -1).every((v) => v.bytes === 1024 * 1024),
  packed.volumes.map((v) => v.bytes).join(','),
);

// ---- 3. 自检（校验 A：逐条目读出让 zip.js 验 CRC32）
const tested = await arch.testArchive(packed.archiveFile);
check('归档自检通过', tested.ok === true, tested.message);
check('自检报出正确文件数', tested.files === sourceFiles.length, `${tested.files} vs ${sourceFiles.length}`);

// ---- 4. 列出归档内容
const listed = await arch.listArchive(packed.archiveFile);
check('列目录成功', listed.ok === true, listed.message);
const listedRels = new Set(listed.files.map((f) => f.rel));
check('列出的文件数等于源文件数', listed.files.length === sourceFiles.length, `${listed.files.length} vs ${sourceFiles.length}`);
check('中文路径在列目录里正确', [...listedRels].some((r) => r.includes('照片/2026/照片一.bin')), [...listedRels].join(' | '));
check(
  '列目录的字节与源一致',
  sourceFiles.every((f) => {
    const hit = listed.files.find((x) => x.rel === f.rel.replace(/\\/g, '/'));
    return hit && hit.bytes === f.bytes;
  }),
);

// ---- 5. 合并（模拟下载后拼回）
const merged = path.join(fetchDir, 'merged.zip');
const volumeFiles = packed.volumeFiles.slice();
await arch.mergeVolumes(volumeFiles, merged);
const mergedBytes = fs.statSync(merged).size;
check('合并后字节等于 archiveBytes', mergedBytes === packed.archiveBytes, `${mergedBytes} vs ${packed.archiveBytes}`);

// 二次合并且结果一致（幂等）
const merged2 = path.join(fetchDir, 'merged2.zip');
await arch.mergeVolumes(volumeFiles, merged2);
check('重复合并结果一致（幂等）', (await util.sha256File(merged2)) === (await util.sha256File(merged)));

const mergedSha = await util.sha256File(merged);
check('合并产物是合法 ZIP（PK 魔数）', (() => {
  const fd = fs.openSync(merged, 'r');
  const b = Buffer.alloc(2);
  fs.readSync(fd, b, 0, 2, 0);
  fs.closeSync(fd);
  return b[0] === 0x50 && b[1] === 0x4b;
})());

// ---- 6. 解包 + 逐文件比对
await arch.extractArchive(merged, targetDir);
const targetFiles = util.walkFiles(targetDir);
check('解包后文件数一致', targetFiles.length === sourceFiles.length, `${targetFiles.length} vs ${sourceFiles.length}`);

const mismatched = [];
for (const tf of targetFiles) {
  const rel = tf.rel.replace(/\\/g, '/');
  const want = sourceHash.get(rel);
  if (!want) {
    mismatched.push(`多余:${rel}`);
    continue;
  }
  const got = await util.sha256File(tf.abs);
  if (got !== want) mismatched.push(`不符:${rel}`);
}
check('解包后逐文件 SHA-256 全部一致', mismatched.length === 0, mismatched.slice(0, 6).join(', '));

// 空文件与深层路径
check(
  '空文件被保留且长度 0',
  fs.existsSync(path.join(targetDir, '空文件.txt')) && fs.statSync(path.join(targetDir, '空文件.txt')).size === 0,
);
check('深层嵌套路径正确还原', fs.existsSync(path.join(targetDir, '照片', '2026', '子目录', '深层.txt')));

// ---- 6b. mtime 必须还原（打包时写了 lastModDate，解包不能丢）
// 内容对了但时间戳不对，会让所有基于 mtime 的下游判断失效（增量同步、构建缓存）。
// 用一个明确的过去时刻，避免与「刚好解包时刻」混淆。
{
  const knownMtime = new Date('2024-03-05T06:07:08Z');
  const probeSrc = path.join(sourceDir, 'mtime-probe.txt');
  fs.writeFileSync(probeSrc, 'mtime probe\n');
  fs.utimesSync(probeSrc, knownMtime, knownMtime);

  const mRoot = path.join(root, 'mtime');
  const mOut = path.join(mRoot, 'out');
  fs.mkdirSync(mOut, { recursive: true });
  const mp = await arch.createArchive({
    sourceDir,
    outDir: mOut,
    baseName: 'MT',
    volumeBytes: 1024 * 1024,
  });
  await arch.testArchive(mp.archiveFile);

  // ⚠️ 多卷必须先合并：ZIP 中央目录在文件末尾，直接解包首卷必报
  //    End of central directory not found（archive.js 的契约，README 也列了这条铁律）
  const mMerged = path.join(mOut, 'MT-merged.zip');
  await arch.mergeVolumes(mp.volumeFiles, mMerged);

  const mTarget = path.join(mRoot, 'target');
  await arch.extractArchive(mMerged, mTarget);

  const got = fs.statSync(path.join(mTarget, 'mtime-probe.txt')).mtime;
  // ZIP 的 DOS 时间精度是 2 秒，允许 < 2s 误差
  const deltaMs = Math.abs(got.getTime() - knownMtime.getTime());
  check('解包后 mtime 被还原（误差 < 2 秒）', deltaMs < 2000, `差 ${deltaMs} ms`);
  check('mtime 不是解包时刻（说明真的还原了而非新建）', Math.abs(got.getTime() - Date.now()) > 60_000,
    `got=${got.toISOString()}`);
}

// ---- 7. 损坏检测：改坏一个字节，自检必须失败
const corruptDir = path.join(root, 'corrupt');
fs.mkdirSync(corruptDir, { recursive: true });
const corruptZip = path.join(corruptDir, 'bad.zip');
const good = fs.readFileSync(merged);
const bad = Buffer.from(good);
// 改中间一个字节（避开末尾中央目录，确保能测到数据区损坏）
bad[Math.floor(bad.length / 2)] ^= 0xff;
fs.writeFileSync(corruptZip, bad);
const corruptTest = await arch.testArchive(corruptZip);
check('数据区被改坏时自检失败', corruptTest.ok === false, JSON.stringify(corruptTest).slice(0, 150));

// 截断也必须被发现
const truncZip = path.join(corruptDir, 'trunc.zip');
fs.writeFileSync(truncZip, good.subarray(0, Math.floor(good.length * 0.6)));
const truncTest = await arch.testArchive(truncZip);
check('归档被截断时自检失败', truncTest.ok === false, JSON.stringify(truncTest).slice(0, 150));

// ---- 8. findVolumes 能从目录里认出分卷
const found = arch.findVolumes(outDir, 'SS-TEST01');
check('findVolumes 找到全部分卷', found.length === packed.volumeFiles.length, `${found.length} vs ${packed.volumeFiles.length}`);
check('findVolumes 结果按卷号升序', /\.001$/.test(found[0]), path.basename(found[0] || ''));

// ---- 8b. 打包失败时必须收尾：不泄漏 fd、不留半截分卷
// 旧实现 catch 里只 throw，VolumeSlicingWriter 正在写的那个 fd 会泄漏到进程退出；
// Windows 上还会锁住文件，导致同 baseName 的残留清不掉。
//
// 判定手法：打包产出后，逐个分卷尝试「改名再改回」。
// 句柄没关时 Windows 会拒绝 rename（EBUSY/EPERM），Linux 虽允许但不影响本断言。
{
  const failRoot = path.join(root, 'fdleak');
  const fdSrc = path.join(failRoot, 'src');
  const fdOut = path.join(failRoot, 'out');
  fs.mkdirSync(fdSrc, { recursive: true });
  fs.mkdirSync(fdOut, { recursive: true });
  for (let i = 0; i < 4; i += 1) {
    fs.writeFileSync(path.join(fdSrc, `f${i}.bin`), crypto.randomBytes(20_000));
  }

  const fdPacked = await arch.createArchive({
    sourceDir: fdSrc,
    outDir: fdOut,
    baseName: 'FDCHK',
    volumeBytes: 16 * 1024, // 强制多卷
  });

  check('多卷打包产出 >1 卷（本用例前提）', fdPacked.volumeFiles.length > 1,
    String(fdPacked.volumeFiles.length));

  // 收尾后所有分卷都必须可被改名（= 没有残留写句柄）
  let locked = [];
  for (const f of fdPacked.volumeFiles) {
    const tmp = `${f}.ren`;
    try {
      fs.renameSync(f, tmp);
      fs.renameSync(tmp, f);
    } catch (err) {
      locked.push(`${path.basename(f)}:${err.code}`);
    }
  }
  check('打包结束后没有残留写句柄（分卷可改名）', locked.length === 0, locked.join(', '));
}

// ---- 8c. 打包**失败**时必须清理半截产物
// 旧实现 catch 里只 throw：已经落盘的前几卷留在目录里，且当前卷 fd 不关。
// 这些半截卷会被 findVolumes 当成合法分卷凑进来，后续合并出残缺 zip。
//
// 稳定触发手法：把「第 2 卷」的文件名预先建成一个**目录**，
// writer 写满第 1 卷后去 open 第 2 卷时必然 EISDIR → 进入 catch。
{
  const cleanRoot = path.join(root, 'failclean');
  const cleanSrc = path.join(cleanRoot, 'src');
  const cleanOut = path.join(cleanRoot, 'out');
  fs.mkdirSync(cleanSrc, { recursive: true });
  fs.mkdirSync(cleanOut, { recursive: true });
  // 数据明显超过 volumeBytes，保证一定会尝试写第 2 卷
  fs.writeFileSync(path.join(cleanSrc, 'a.bin'), crypto.randomBytes(12_000));
  fs.writeFileSync(path.join(cleanSrc, 'b.bin'), crypto.randomBytes(12_000));
  // 挡住第 2 卷
  fs.mkdirSync(path.join(cleanOut, 'FAILCLEAN.002'), { recursive: true });

  let threw = false;
  try {
    await arch.createArchive({
      sourceDir: cleanSrc,
      outDir: cleanOut,
      baseName: 'FAILCLEAN',
      volumeBytes: 8 * 1024, // 小卷，强制多卷
    });
  } catch (err) {
    threw = /打包失败/.test(err.message);
  }

  check('打包失败时抛出明确错误', threw, String(threw));
  const afterFail = fs.readdirSync(cleanOut).filter((n) => n.startsWith('FAILCLEAN.') && n !== 'FAILCLEAN.002');
  check('打包失败后不留下半截分卷（否则会被当成合法卷合并）',
    afterFail.length === 0, JSON.stringify(afterFail));
}

// ---- 9. 非法路径必须被拒绝（防止归档穿越写到目标目录之外）
check('拒绝 .. 路径', (() => {
  try {
    arch.toZipPath('../../etc/passwd');
    return false;
  } catch {
    return true;
  }
})());
check('拒绝绝对路径前缀', arch.toZipPath('/a/b.txt') === 'a/b.txt');
check('反斜杠归一为正斜杠', arch.toZipPath('a\\b\\c.txt') === 'a/b/c.txt');

// ---- 10. 完全空的目录（连子目录都没有）打包必须报错（不能静默产出空归档）
const emptyDir = path.join(root, 'empty');
fs.mkdirSync(emptyDir, { recursive: true });
let emptyThrew = false;
try {
  await arch.createArchive({ sourceDir: emptyDir, outDir: path.join(root, 'empty-out'), baseName: 'E', volumeBytes: 1024 });
} catch {
  emptyThrew = true;
}
check('完全空目录打包被拒绝', emptyThrew);

// ---- 11. 只有空子目录 → 必须能打包（目录本身是可归档内容）
//      旧行为：报「源目录是空的」并拒绝，用户明明看到目录里有东西。
const onlyDirs = path.join(root, 'only-dirs');
fs.mkdirSync(path.join(onlyDirs, 'sub-a', 'sub-b'), { recursive: true });
let onlyDirsPacked = null;
let onlyDirsErr = null;
try {
  onlyDirsPacked = await arch.createArchive({
    sourceDir: onlyDirs,
    outDir: path.join(root, 'only-dirs-out'),
    baseName: 'OD',
    volumeBytes: 1024,
  });
} catch (err) {
  onlyDirsErr = err.message;
}
check('只有空子目录时不报「源目录是空的」', onlyDirsPacked !== null, onlyDirsErr || '');
check('只有空子目录时产出目录条目', (onlyDirsPacked?.directoryCount || 0) === 2,
  String(onlyDirsPacked?.directoryCount));
check('只有空子目录时归档非空', (onlyDirsPacked?.archiveBytes || 0) > 0,
  String(onlyDirsPacked?.archiveBytes));

// ---- 12. 空目录必须在镜像后存活（这是修复的核心）
//      旧行为：空目录不进归档，解包后目标目录少一层，「完全一致」不成立。
{
  const src2 = path.join(root, 'mirror-src');
  const tgt2 = path.join(root, 'mirror-tgt');
  fs.mkdirSync(path.join(src2, 'empty-leaf'), { recursive: true });
  fs.mkdirSync(path.join(src2, 'nested', 'empty-inner'), { recursive: true });
  fs.writeFileSync(path.join(src2, 'file.txt'), 'x');

  const p2 = await arch.createArchive({
    sourceDir: src2,
    outDir: path.join(root, 'mirror-out'),
    baseName: 'MR',
    volumeBytes: 1024 * 1024,
  });
  await arch.extractArchive(p2.archiveFile, tgt2);

  check('解包后 empty-leaf 目录存在', fs.existsSync(path.join(tgt2, 'empty-leaf'))
    && fs.statSync(path.join(tgt2, 'empty-leaf')).isDirectory());
  check('解包后 nested/empty-inner 目录存在',
    fs.existsSync(path.join(tgt2, 'nested', 'empty-inner'))
    && fs.statSync(path.join(tgt2, 'nested', 'empty-inner')).isDirectory());
  check('目录条目不污染 listArchive 的文件清单',
    (await arch.listArchive(p2.archiveFile)).files.every((f) => !f.rel.endsWith('/')));
}

// ---- 13. 压缩策略必须按内容判断，不按扩展名
//      用相同扩展名、不同可压缩性的数据，断言 method 不同。
//      ⚠️ 样本必须大于 PROBE_MIN_BYTES（512 KiB），否则走不到试压分支。
{
  const src3 = path.join(root, 'compress-src');
  fs.mkdirSync(src3, { recursive: true });
  const BIG = 1024 * 1024; // 1 MiB，稳定高于试压门槛
  // 同一个 .bin 扩展名：随机（不可压 → store）、全零（可压 → deflate）、小文件
  fs.writeFileSync(path.join(src3, 'noisy.bin'), crypto.randomBytes(BIG));
  fs.writeFileSync(path.join(src3, 'zeroes.bin'), Buffer.alloc(BIG, 0));
  fs.writeFileSync(path.join(src3, 'small.bin'), Buffer.alloc(1024, 0));
  // 边界：刚低于门槛（512 KiB - 1）与正好等于门槛
  fs.writeFileSync(path.join(src3, 'under-probe.bin'), crypto.randomBytes(512 * 1024 - 1));
  fs.writeFileSync(path.join(src3, 'at-probe.bin'), crypto.randomBytes(512 * 1024));

  const p3 = await arch.createArchive({
    sourceDir: src3,
    outDir: path.join(root, 'compress-out'),
    baseName: 'CP',
    volumeBytes: 4 * 1024 * 1024,
  });

  // 从中央目录读压缩方法：0 = store，8 = deflate
  const buf = fs.readFileSync(p3.archiveFile);
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let off = buf.readUInt32LE(eocd + 16);
  const count = buf.readUInt16LE(eocd + 10);
  const methodOf = new Map();
  for (let i = 0; i < count; i += 1) {
    const method = buf.readUInt16LE(off + 10);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString();
    methodOf.set(name, method);
    off += 46 + nameLen + extraLen + commentLen;
  }

  check('随机内容按 store 存（method=0）', methodOf.get('noisy.bin') === 0,
    `method=${methodOf.get('noisy.bin')}`);
  check('全零内容按 deflate 存（method=8）', methodOf.get('zeroes.bin') === 8,
    `method=${methodOf.get('zeroes.bin')}`);
  check('小文件仍按 deflate 存（不做抽样）', methodOf.get('small.bin') === 8,
    `method=${methodOf.get('small.bin')}`);
  check('同一扩展名得出不同 method（证明没按扩展名判定）',
    methodOf.get('noisy.bin') !== methodOf.get('zeroes.bin'));
  // 门槛边界：低于 512 KiB 不试压 → 随机数据也走 deflate；
  // 正好 512 KiB 进入试压 → 随机数据判定为 store。
  check('低于试压门槛（512K-1）的随机数据不试压，走 deflate',
    methodOf.get('under-probe.bin') === 8, `method=${methodOf.get('under-probe.bin')}`);
  check('达到试压门槛（正好 512K）的随机数据试压后走 store',
    methodOf.get('at-probe.bin') === 0, `method=${methodOf.get('at-probe.bin')}`);
  check('混合压缩方法的归档仍能通过 CRC 自检',
    (await arch.testArchive(p3.archiveFile)).ok === true);

  // 混合 method 的归档必须能正确解出内容
  const tgt3 = path.join(root, 'compress-tgt');
  await arch.extractArchive(p3.archiveFile, tgt3);
  check('混合 method 归档解包后随机内容一致',
    Buffer.compare(fs.readFileSync(path.join(tgt3, 'noisy.bin')),
      fs.readFileSync(path.join(src3, 'noisy.bin'))) === 0);
}

// ---- 14. 分卷切片不变量不因压缩策略改变
{
  const src4 = path.join(root, 'slice-src');
  fs.mkdirSync(src4, { recursive: true });
  for (let i = 0; i < 6; i += 1) {
    fs.writeFileSync(path.join(src4, `blob${i}.bin`), crypto.randomBytes(512 * 1024));
  }
  const vb = 1024 * 1024;
  const p4 = await arch.createArchive({
    sourceDir: src4, outDir: path.join(root, 'slice-out'), baseName: 'SL', volumeBytes: vb,
  });
  check('多卷时非末卷均为满卷', p4.volumes.slice(0, -1).every((v) => v.bytes === vb),
    p4.volumes.map((v) => v.bytes).join(','));
  check('store 之后仍然多卷', p4.volumeFiles.length > 1, String(p4.volumeFiles.length));
}

// ---- 15. 打包耗时画像必须存在且自洽
//      用户反馈"打包慢"时要靠它定位瓶颈，所以字段齐全与数值合理是硬要求。
{
  const src5 = path.join(root, 'prof-src');
  fs.mkdirSync(path.join(src5, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(src5, 'a.txt'), 'hello '.repeat(2000));
  fs.writeFileSync(path.join(src5, 'b.bin'), crypto.randomBytes(200 * 1024));
  fs.writeFileSync(path.join(src5, 'sub', 'c.txt'), 'x'.repeat(500));

  const p5 = await arch.createArchive({
    sourceDir: src5, outDir: path.join(root, 'prof-out'), baseName: 'PF', volumeBytes: 1024 * 1024,
  });

  const pr = p5.profile;
  check('画像存在', Boolean(pr), String(pr));
  check('画像 line 非空', typeof p5.profileLine === 'string' && p5.profileLine.length > 20,
    String(p5.profileLine).slice(0, 60));
  check('文件数与目录数正确', pr?.files === 3 && pr?.dirs === 1,
    `files=${pr?.files} dirs=${pr?.dirs}`);
  check('源字节数正确', pr?.sourceBytes === 2000 * 6 + 200 * 1024 + 500,
    String(pr?.sourceBytes));
  check('msPerFile 是正数', pr?.msPerFile > 0, String(pr?.msPerFile));
  check('大小分布桶齐全且计数正确',
    pr?.sizeBuckets?.['<=4K'] === 1
      && pr?.sizeBuckets?.['<=64K'] === 1
      && pr?.sizeBuckets?.['<=512K'] === 1,
    JSON.stringify(pr?.sizeBuckets));
  check('biggest 记录最大文件', pr?.biggest?.[0]?.rel === 'b.bin', JSON.stringify(pr?.biggest?.[0]));
  check('biggest 最多 5 条', (pr?.biggest?.length || 0) <= 5, String(pr?.biggest?.length));
  // 各分项耗时必须非负，且量级不超过总耗时（防止把嵌套区间重复累加）
  const parts = ['statMs', 'streamCreateMs', 'zipAddMs', 'probeMs', 'diskWriteMs', 'closeMs'];
  check('各项耗时均非负', parts.every((k) => Number.isFinite(pr?.[k]) && pr[k] >= 0),
    parts.map((k) => `${k}=${pr?.[k]}`).join(' '));
  check('zipAddMs 不超过总耗时', pr?.zipAddMs <= pr?.totalMs + 50,
    `zipAdd=${pr?.zipAddMs} total=${pr?.totalMs}`);
  check('未归因耗时不出现负数', pr?.unattributedMs >= 0, String(pr?.unattributedMs));
  check('store 统计自洽（storedFiles<=files）', pr?.storedFiles <= pr?.files,
    `${pr?.storedFiles}/${pr?.files}`);
  check('归档字节与画像一致', pr?.archiveBytes === p5.archiveBytes,
    `${pr?.archiveBytes} vs ${p5.archiveBytes}`);
}

// ---- 16. 画像不能因为缺省参数就抛错（小目录、单文件都要能跑）
{
  const src6 = path.join(root, 'prof-one');
  fs.mkdirSync(src6, { recursive: true });
  fs.writeFileSync(path.join(src6, 'only.txt'), 'single');
  const p6 = await arch.createArchive({
    sourceDir: src6, outDir: path.join(root, 'prof-one-out'), baseName: 'P1', volumeBytes: 1024 * 1024,
  });
  check('单文件目录也有完整画像', p6.profile?.files === 1 && p6.profile?.totalMs >= 0,
    JSON.stringify({ files: p6.profile?.files, total: p6.profile?.totalMs }));
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
