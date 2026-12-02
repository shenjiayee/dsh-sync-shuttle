// 离线：压缩级别配置（archiveLevel）。
//
// 验证：
//   1. 默认值是 1，且与 cordis.patch.yml 声明一致
//   2. 配置里的非法值被收敛到 0–9，而不是抛错或原样透传
//   3. createArchive 真的按传入级别工作（用中央目录的 method 与体积变化验证）
//   4. 未传 level 时回落到 1（不能悄悄变回 zip.js 的 6）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const { imp } = await import('./cred.mjs');
const { DEFAULTS } = await imp('paths.js');
const { createSettings } = await imp('settings.js');
const arch = await imp('archive.js');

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

// ── 1. 默认值
check('DEFAULTS.archiveLevel = 1', DEFAULTS.archiveLevel === 1, String(DEFAULTS.archiveLevel));

// ── 2. cordis.patch.yml 一致
{
  const yml = fs.readFileSync(path.join(process.env.SS_PLUGIN_ROOT || '.', 'cordis.patch.yml'), 'utf8');
  const m = /archiveLevel:\s*(\d+)/.exec(yml);
  check('cordis.patch.yml 声明了 archiveLevel', Boolean(m), yml.match(/archiveLevel.*/)?.[0]);
  check('yml 的值 = 1（与代码默认一致）', m && Number(m[1]) === 1, m ? m[1] : '');
}

// ── 3. settings 的 clamp 行为
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-lvl-'));
  const mk = (cfg) => createSettings({ dataDir: tmp, ...cfg }, { env: {} }).snapshot().archiveLevel;

  check('未配置 → 1', mk({}) === 1, String(mk({})));
  check('显式 0 → 0（允许完全不压缩）', mk({ archiveLevel: 0 }) === 0, String(mk({ archiveLevel: 0 })));
  check('显式 6 → 6', mk({ archiveLevel: 6 }) === 6, String(mk({ archiveLevel: 6 })));
  check('显式 9 → 9', mk({ archiveLevel: 9 }) === 9, String(mk({ archiveLevel: 9 })));
  check('超上界 99 → 收敛到 9', mk({ archiveLevel: 99 }) === 9, String(mk({ archiveLevel: 99 })));
  check('负数 -3 → 收敛到 0', mk({ archiveLevel: -3 }) === 0, String(mk({ archiveLevel: -3 })));
  check('小数 4.6 → 四舍五入 5', mk({ archiveLevel: 4.6 }) === 5, String(mk({ archiveLevel: 4.6 })));
  check('字符串 "1" → 1', mk({ archiveLevel: '1' }) === 1, String(mk({ archiveLevel: '1' })));
  check('非数字 "abc" → 回落默认 1', mk({ archiveLevel: 'abc' }) === 1, String(mk({ archiveLevel: 'abc' })));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── 4. createArchive 真的按级别工作
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-lvlpack-'));
  const src = path.join(root, 'src');
  fs.mkdirSync(src, { recursive: true });
  // 可压缩内容（可重复文本），确保 deflate 有明显差异
  fs.writeFileSync(path.join(src, 'text.txt'), Buffer.from('hello world '.repeat(120000)));

  const readMethods = (file) => {
    const buf = fs.readFileSync(file);
    const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    let off = buf.readUInt32LE(eocd + 16);
    const count = buf.readUInt16LE(eocd + 10);
    const out = [];
    for (let i = 0; i < count; i += 1) {
      const method = buf.readUInt16LE(off + 10);
      const nameLen = buf.readUInt16LE(off + 28);
      const extraLen = buf.readUInt16LE(off + 30);
      const commentLen = buf.readUInt16LE(off + 32);
      const name = buf.subarray(off + 46, off + 46 + nameLen).toString();
      out.push({ name, method });
      off += 46 + nameLen + extraLen + commentLen;
    }
    return out;
  };

  const sizes = {};
  for (const lv of [0, 1, 9]) {
    const p = await arch.createArchive({
      sourceDir: src,
      outDir: path.join(root, `out${lv}`),
      baseName: `L${lv}`,
      volumeBytes: 64 * 1024 * 1024,
      level: lv,
    });
    sizes[lv] = p.archiveBytes;
    const entries = readMethods(p.archiveFile);
    const e = entries.find((x) => x.name === 'text.txt');
    if (lv === 0) {
      check('level 0 → method=0（真 store，不压缩）', e?.method === 0, `method=${e?.method}`);
    } else {
      check(`level ${lv} → method=8（deflate）`, e?.method === 8, `method=${e?.method}`);
    }
    // 无论哪个级别，归档都必须能通过 CRC 自检
    check(`level ${lv} 的归档能通过 CRC 自检`, (await arch.testArchive(p.archiveFile)).ok === true);
  }
  check('level 0 明显大于 level 9（证明级别真的生效）',
    sizes[0] > sizes[9] * 5, `L0=${sizes[0]} L9=${sizes[9]}`);
  check('level 1 的归档不小于 level 9', sizes[1] >= sizes[9], `L1=${sizes[1]} L9=${sizes[9]}`);

  // ── 5. 未传 level / 传非法 level → 必须回落 1，不能悄悄变回 6
  {
    const pDefault = await arch.createArchive({
      sourceDir: src, outDir: path.join(root, 'outD'), baseName: 'D', volumeBytes: 64 * 1024 * 1024,
    });
    const pOne = await arch.createArchive({
      sourceDir: src, outDir: path.join(root, 'out1b'), baseName: 'O', volumeBytes: 64 * 1024 * 1024, level: 1,
    });
    check('不传 level 时与 level:1 产出一致（默认是 1 不是 6）',
      pDefault.archiveBytes === pOne.archiveBytes,
      `default=${pDefault.archiveBytes} L1=${pOne.archiveBytes}`);

    const pBad = await arch.createArchive({
      sourceDir: src, outDir: path.join(root, 'outB'), baseName: 'B', volumeBytes: 64 * 1024 * 1024,
      level: 'not-a-number',
    });
    check('非法 level 回落 1（不抛错）', pBad.archiveBytes === pOne.archiveBytes,
      `bad=${pBad.archiveBytes} L1=${pOne.archiveBytes}`);

    const pBig = await arch.createArchive({
      sourceDir: src, outDir: path.join(root, 'outBig'), baseName: 'G', volumeBytes: 64 * 1024 * 1024,
      level: 999,
    });
    check('level 999 被收敛到 9（不抛错）', pBig.archiveBytes === sizes[9],
      `big=${pBig.archiveBytes} L9=${sizes[9]}`);
  }

  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
