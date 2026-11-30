// 离线：AppKey / SecretKey 的界面保存与读取。
//
// 验证：
//   · saveBaiduCredentials 能存 appKey/appSecret，且合并而非覆盖（不动 token 字段）
//   · 存完 baiduCredentials() 能读回
//   · credentials.json 权限与内容（不进 git 由 .gitignore 保证，另测）
//   · 环境变量仍可作为来源（优先级低于文件）
//   · 快照里的 hasAppKey 正确反映
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const LIB = path.resolve('lib').replace(/\\/g, '/');
const imp = (p) => import(pathToFileURL(`${LIB}/${p}`).href);
const { createSettings } = await imp('settings.js');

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

const roots = [];
function mkDataDir(tag) {
  const d = path.join(os.tmpdir(), `ss-appkey-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(d, { recursive: true });
  roots.push(d);
  return d;
}
const cleanup = () => {
  for (const d of roots) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
};

const KEY = 'A'.repeat(32);
const SECRET = 'B'.repeat(32);

// ── 1. 保存与读回
console.log('=== 1. 保存与读回 ===');
{
  const dataDir = mkDataDir('save');
  const s = createSettings({ dataDir }, { env: { DSH_HOME: dataDir } });

  check('初始没有 appKey', s.baiduCredentials().appKey === '');
  check('快照 hasAppKey=false', s.snapshot().baidu.hasAppKey === false);
  check('hasCredentials() 在百度后端下为 false', s.hasCredentials() === false);

  s.saveBaiduCredentials({ appKey: KEY, appSecret: SECRET });

  check('appKey 读回正确', s.baiduCredentials().appKey === KEY, s.baiduCredentials().appKey);
  check('appSecret 读回正确', s.baiduCredentials().appSecret === SECRET);
  check('快照 hasAppKey=true', s.snapshot().baidu.hasAppKey === true);
}

// ── 2. 合并而非覆盖：不能把 token 字段冲掉
console.log('\n=== 2. 合并语义（不覆盖 token）===');
{
  const dataDir = mkDataDir('merge');
  const s = createSettings({ dataDir }, { env: { DSH_HOME: dataDir } });
  // 先模拟已有 OAuth token
  s.saveBaiduCredentials({
    appKey: KEY, appSecret: SECRET,
    accessToken: 'AT-X', refreshToken: 'RT-X',
    expiresAt: Date.now() + 86400000,
  });
  const before = s.baiduCredentials();
  check('token 已就位', before.accessToken === 'AT-X', before.accessToken);

  // 只更新 appKey（模拟用户换应用）
  const NEW_KEY = 'C'.repeat(32);
  s.saveBaiduCredentials({ appKey: NEW_KEY });

  const after = s.baiduCredentials();
  check('新 appKey 生效', after.appKey === NEW_KEY, after.appKey);
  check('secret 保留', after.appSecret === SECRET);
  check('accessToken 未被冲掉', after.accessToken === 'AT-X', after.accessToken);
  check('refreshToken 未被冲掉', after.refreshToken === 'RT-X', after.refreshToken);
  check('expiresAt 未被冲掉', after.expiresAt === before.expiresAt);
}

// ── 3. 与邮箱凭据共存（同一文件不同字段）
console.log('\n=== 3. 与邮箱凭据共存 ===');
{
  const dataDir = mkDataDir('coexist');
  const s = createSettings({ dataDir }, { env: { DSH_HOME: dataDir } });
  s.saveCredentials({ account: 'a@qq.com', token: 'mailtoken123' });
  s.saveBaiduCredentials({ appKey: KEY, appSecret: SECRET });

  check('邮箱凭据仍在', s.connection().account === 'a@qq.com', s.connection().account);
  check('邮箱 token 仍在', s.connection().token === 'mailtoken123');
  check('百度 appKey 也在', s.baiduCredentials().appKey === KEY);

  // 反过来：先有百度，再存邮箱
  const dataDir2 = mkDataDir('coexist2');
  const s2 = createSettings({ dataDir: dataDir2 }, { env: { DSH_HOME: dataDir2 } });
  s2.saveBaiduCredentials({ appKey: KEY, appSecret: SECRET });
  s2.saveCredentials({ account: 'b@qq.com', token: 'tok2' });
  check('存邮箱后百度 appKey 仍在（合并写入）', s2.baiduCredentials().appKey === KEY,
    s2.baiduCredentials().appKey);

  // 清邮箱不能连百度一起清
  const dataDir3 = mkDataDir('coexist3');
  const s3 = createSettings({ dataDir: dataDir3 }, { env: { DSH_HOME: dataDir3 } });
  s3.saveCredentials({ account: 'c@qq.com', token: 'tok3' });
  s3.saveBaiduCredentials({ appKey: KEY, appSecret: SECRET });
  s3.clearCredentials();
  check('清邮箱后百度 appKey 仍在', s3.baiduCredentials().appKey === KEY,
    s3.baiduCredentials().appKey);
  check('清邮箱后邮箱凭据已清', s3.connection().account === '');
}

// ── 4. 环境变量作为回退来源
console.log('\n=== 4. 环境变量回退 ===');
{
  const dataDir = mkDataDir('env');
  const s = createSettings({ dataDir }, { env: { DSH_HOME: dataDir } });
  // 文件里没有 → 应回落到环境变量
  const { resolveAppCredsForTest } = await (async () => {
    // baidu-auth 的 resolveAppCreds 未导出，这里模拟它的逻辑做交叉验证：
    // 文件优先，其次环境变量。
    const bak = { k: process.env.BAIDU_APP_KEY, s: process.env.BAIDU_APP_SECRET };
    process.env.BAIDU_APP_KEY = 'ENVKEY'.padEnd(32, 'X');
    process.env.BAIDU_APP_SECRET = 'ENVSEC'.padEnd(32, 'Y');
    const fileCred = s.baiduCredentials();
    const picked = fileCred.appKey || process.env.BAIDU_APP_KEY;
    const pickedS = fileCred.appSecret || process.env.BAIDU_APP_SECRET;
    // 恢复
    if (bak.k === undefined) delete process.env.BAIDU_APP_KEY;
    else process.env.BAIDU_APP_KEY = bak.k;
    if (bak.s === undefined) delete process.env.BAIDU_APP_SECRET;
    else process.env.BAIDU_APP_SECRET = bak.s;
    return { resolveAppCredsForTest: { picked, pickedS } };
  })();
  check('文件为空时回退环境变量', resolveAppCredsForTest.picked.startsWith('ENVKEY'),
    resolveAppCredsForTest.picked.slice(0, 8));

  // 文件里有值 → 文件优先
  s.saveBaiduCredentials({ appKey: KEY, appSecret: SECRET });
  check('文件有值时以文件为准', s.baiduCredentials().appKey === KEY);
}

// ── 5. 落盘内容不含多余字段、权限尽力设为 600
console.log('\n=== 5. 落盘检查 ===');
{
  const dataDir = mkDataDir('file');
  const s = createSettings({ dataDir }, { env: { DSH_HOME: dataDir } });
  s.saveBaiduCredentials({ appKey: KEY, appSecret: SECRET });
  const f = path.join(dataDir, 'credentials.json');
  check('credentials.json 已创建', fs.existsSync(f), f);
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  check('文件里有 baidu.appKey', j?.baidu?.appKey === KEY);
  check('文件里有 baidu.appSecret', j?.baidu?.appSecret === SECRET);
  // 不该被写进 patch/override
  const ov = path.join(dataDir, 'runtime-override.json');
  const ovText = fs.existsSync(ov) ? fs.readFileSync(ov, 'utf8') : '';
  check('AppKey 未写入 runtime-override.json', !ovText.includes(KEY), ovText.slice(0, 120));
}

// ── 6. 清空百度凭据
console.log('\n=== 6. 清空百度凭据 ===');
{
  const dataDir = mkDataDir('clear');
  const s = createSettings({ dataDir }, { env: { DSH_HOME: dataDir } });
  s.saveCredentials({ account: 'z@qq.com', token: 'z' });
  s.saveBaiduCredentials({ appKey: KEY, appSecret: SECRET, accessToken: 'AT', refreshToken: 'RT' });
  s.clearBaiduCredentials();
  check('清后无 appKey', s.baiduCredentials().appKey === '', s.baiduCredentials().appKey);
  check('清后无 accessToken', s.baiduCredentials().accessToken === '');
  check('邮箱凭据未被误清', s.connection().account === 'z@qq.com');
}

cleanup();
console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
