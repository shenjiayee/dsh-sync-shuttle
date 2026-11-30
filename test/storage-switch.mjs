// 离线：运行期切换存储后端 + 运行期覆盖机制。
//
// 验证：
//   · settings 的运行期覆盖优先级（覆盖 > patch > 默认）
//   · 覆盖文件落盘与重新读取（重启后仍记得）
//   · 覆盖只允许白名单键（不能让任意键被写进去）
//   · storage.switch 端点的校验（未知后端 / 缺 appName / 幂等）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const LIB = path.resolve('lib').replace(/\\/g, '/');
const imp = (p) => import(pathToFileURL(`${LIB}/${p}`).href);
const { createSettings, KNOWN_CONFIG_KEYS } = await imp('settings.js');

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

// 每个用例用独立临时 dataDir，互不干扰
const roots = [];
function mkDataDir(tag) {
  const d = path.join(os.tmpdir(), `ss-switch-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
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

// ── 1. 覆盖优先级：覆盖 > patch > 默认
console.log('=== 1. 覆盖优先级 ===');
{
  const dataDir = mkDataDir('prio');
  const s1 = createSettings({ dataDir, storageKind: 'qqmail' }, { env: { DSH_HOME: dataDir } });
  check('初始取 patch 值', s1.snapshot().storageKind === 'qqmail', s1.snapshot().storageKind);

  s1.setRuntimeOverride({ storageKind: 'baidupan', baiduAppName: 'SyncShuttle' });
  check('覆盖后立即生效', s1.snapshot().storageKind === 'baidupan', s1.snapshot().storageKind);
  check('覆盖 appName 也生效', s1.snapshot().baiduAppName === 'SyncShuttle', s1.snapshot().baiduAppName);

  // 重新构造（模拟重启）——覆盖必须还在
  const s2 = createSettings({ dataDir, storageKind: 'qqmail' }, { env: { DSH_HOME: dataDir } });
  check('重启后仍记得覆盖（覆盖盖过 patch）', s2.snapshot().storageKind === 'baidupan',
    s2.snapshot().storageKind);
  check('重启后 appName 仍在', s2.snapshot().baiduAppName === 'SyncShuttle', s2.snapshot().baiduAppName);

  // 清空覆盖 → 回落到 patch
  s2.clearRuntimeOverride();
  const s3 = createSettings({ dataDir, storageKind: 'qqmail' }, { env: { DSH_HOME: dataDir } });
  check('清空覆盖后回落 patch', s3.snapshot().storageKind === 'qqmail', s3.snapshot().storageKind);
  check('清空覆盖后 appName 也回落（空）', s3.snapshot().baiduAppName === '', s3.snapshot().baiduAppName);
}

// ── 2. 空值表示清除单项
console.log('\n=== 2. 空值清除单项 ===');
{
  const dataDir = mkDataDir('clear');
  const s = createSettings({ dataDir, storageKind: 'qqmail' }, { env: { DSH_HOME: dataDir } });
  s.setRuntimeOverride({ storageKind: 'baidupan', baiduAppName: 'A' });
  check('两项都设置', s.snapshot().storageKind === 'baidupan' && s.snapshot().baiduAppName === 'A');

  s.setRuntimeOverride({ baiduAppName: '' }); // 空字符串 = 清除该项
  check('storageKind 仍在', s.snapshot().storageKind === 'baidupan', s.snapshot().storageKind);
  check('baiduAppName 被清除', s.snapshot().baiduAppName === '', s.snapshot().baiduAppName);
}

// ── 3. 白名单：非允许键不得写入
console.log('\n=== 3. 覆盖键白名单 ===');
{
  const dataDir = mkDataDir('wl');
  const s = createSettings({ dataDir }, { env: { DSH_HOME: dataDir } });
  s.setRuntimeOverride({
    storageKind: 'baidupan',
    // 这些都不该被接受
    imapHost: 'evil.example.com',
    capacityBytes: 1,
    readOnly: true,
    dataDir: '/tmp/evil',
  });
  const ov = s.runtimeOverride();
  check('允许 storageKind', ov.storageKind === 'baidupan', JSON.stringify(ov));
  check('拒绝 imapHost', ov.imapHost === undefined, JSON.stringify(ov));
  check('拒绝 capacityBytes', ov.capacityBytes === undefined, JSON.stringify(ov));
  check('拒绝 readOnly', ov.readOnly === undefined, JSON.stringify(ov));
  check('拒绝 dataDir', ov.dataDir === undefined, JSON.stringify(ov));
  // 快照里也不该被这些入侵
  check('imapHost 未被覆盖', s.snapshot().imapHost !== 'evil.example.com', s.snapshot().imapHost);
  check('readOnly 未被覆盖', s.snapshot().readOnly === false, String(s.snapshot().readOnly));
}

// ── 4. folderPrefix 可覆盖（测试隔离用）
console.log('\n=== 4. folderPrefix 可覆盖 ===');
{
  const dataDir = mkDataDir('prefix');
  const s = createSettings({ dataDir, folderPrefix: '' }, { env: { DSH_HOME: dataDir } });
  check('初始为空', s.snapshot().folderPrefix === '');
  s.setRuntimeOverride({ folderPrefix: 'Testing-' });
  check('可覆盖为 Testing-', s.snapshot().folderPrefix === 'Testing-', s.snapshot().folderPrefix);
}

// ── 5. 覆盖文件权限与位置
console.log('\n=== 5. 覆盖文件落盘 ===');
{
  const dataDir = mkDataDir('file');
  const s = createSettings({ dataDir }, { env: { DSH_HOME: dataDir } });
  s.setRuntimeOverride({ storageKind: 'baidupan', baiduAppName: 'SyncShuttle' });
  const f = path.join(dataDir, 'runtime-override.json');
  check('覆盖文件已创建', fs.existsSync(f), f);
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  check('文件内容正确', j.storageKind === 'baidupan' && j.baiduAppName === 'SyncShuttle',
    JSON.stringify(j));
  // 不是凭据文件，但仍是本机状态 → 不该含 token 之类
  check('覆盖文件不含 token 字段',
    !JSON.stringify(j).includes('accessToken') && !JSON.stringify(j).includes('token'),
    JSON.stringify(j));
}

// ── 6. 损坏的覆盖文件不应让插件挂掉
console.log('\n=== 6. 损坏文件容错 ===');
{
  const dataDir = mkDataDir('corrupt');
  fs.writeFileSync(path.join(dataDir, 'runtime-override.json'), '{ 这不是 JSON', 'utf8');
  let threw = null;
  let s = null;
  try {
    s = createSettings({ dataDir, storageKind: 'qqmail' }, { env: { DSH_HOME: dataDir } });
  } catch (e) {
    threw = e;
  }
  check('损坏的覆盖文件不抛错', threw === null, threw?.message);
  check('损坏时回落 patch 值', s?.snapshot().storageKind === 'qqmail', s?.snapshot().storageKind);
}

// ── 7. sources()：标注每个配置项的来源（界面 tooltip 依据）
//
// sources() 与 pick() 必须自洽：一旦两边分叉，界面就会出现
// 「tooltip 说 default、实际却是 override」的错，比不标更糟。
console.log('\n=== 7. 配置来源标注 sources() ===');
{
  const dir = mkDataDir('sources');
  const s = createSettings({ dataDir: dir, storageKind: 'qqmail', imapHost: 'imap.patch.local' },
    { env: { DSH_HOME: dir } });

  check('未设置时 storageKind 来源是 patch', s.sources().storageKind === 'patch',
    s.sources().storageKind);
  check('未出现的键来源是 default', s.sources().capacityBytes === 'default',
    s.sources().capacityBytes);
  check('sources 覆盖全部已知键',
    Object.keys(s.sources()).length === KNOWN_CONFIG_KEYS.length,
    `${Object.keys(s.sources()).length} vs ${KNOWN_CONFIG_KEYS.length}`);

  s.setRuntimeOverride({ storageKind: 'baidupan' });
  check('覆盖后来源变成 override', s.sources().storageKind === 'override',
    s.sources().storageKind);
  check('未覆盖的键保持 patch', s.sources().imapHost === 'patch', s.sources().imapHost);

  // 自洽性：标为 patch 的键必须在 patchKeys() 里，标为 override 的必须在 override 里
  const src = s.sources();
  const pk = s.patchKeys();
  const ov = s.runtimeOverride();
  const patchOk = Object.entries(src).filter(([, v]) => v === 'patch').every(([k]) => pk.includes(k));
  const ovOk = Object.entries(src).filter(([, v]) => v === 'override').every(([k]) => k in ov);
  check('sources 与 patchKeys 自洽', patchOk, `${JSON.stringify(src)} vs ${JSON.stringify(pk)}`);
  check('sources 与 runtimeOverride 自洽', ovOk, `${JSON.stringify(src)} vs ${JSON.stringify(ov)}`);

  // 只查指定键
  check('sources 可只查指定键',
    JSON.stringify(Object.keys(s.sources(['readOnly']))) === '["readOnly"]',
    JSON.stringify(Object.keys(s.sources(['readOnly']))));

  s.setRuntimeOverride({ storageKind: '' });
  check('清空覆盖后来源回落 patch', s.sources().storageKind === 'patch', s.sources().storageKind);
}

cleanup();
console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
