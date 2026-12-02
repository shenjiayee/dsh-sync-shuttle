// 离线：本机绑定表（projects.json）的读写与自愈。
//
// lib/bindings.js 之前完全没有专属测试——而它管着「项目名 → 本地目录」这张
// 唯一的本机权威映射表，一旦出错就是用户要手工重建几十条绑定。
//
// 本套重点覆盖三条最危险的语义：
//   1. 本机文件合法时**绝不**用远端备份覆盖（本机权威）
//   2. 损坏文件必须先改名留档，再谈恢复（否则后续原子写会永久覆盖）
//   3. 远端恢复失败**不能**变成「本进程内永久放弃重试」（旧实现的真 bug）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { imp } = await import('./cred.mjs');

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

const { createBindingsStore } = await imp('bindings.js');

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-bind-'));
const projectsFile = path.join(root, 'projects.json');

const mkPaths = () => ({ root, projects: projectsFile });

/** 假配置备份：可控制是否抛错 / 是否有备份 */
function fakeBackup({ mode = 'none', bindings = null, failTimes = 0 } = {}) {
  const state = { calls: 0, failTimes };
  return {
    state,
    async restoreMine() {
      state.calls += 1;
      if (state.failTimes > 0) {
        state.failTimes -= 1;
        throw new Error('模拟断网');
      }
      if (mode === 'none') return null;
      return { bindings, at: '2026-12-01T00:00:00.000Z', sha256: 'x'.repeat(64) };
    },
    async backup() {
      return { ok: true };
    },
  };
}

const good = { version: 1, projects: [{ name: '照片', localDir: 'D:\\photos' }] };

// ── 1. 首次读取：文件不存在 → 空表，且会去问远端
{
  const backup = fakeBackup({ mode: 'none' });
  const store = createBindingsStore({ paths: mkPaths(), logger, configBackup: backup });
  const r = await store.ensureBindings();
  check('无本机文件时返回空表', r.bindings.project === undefined && Array.isArray(r.bindings.projects)
    && r.bindings.projects.length === 0, JSON.stringify(r.bindings));
  check('无本机文件时会尝试远端恢复', backup.state.calls === 1, String(backup.state.calls));
  check('source 标为 empty', r.source === 'empty', r.source);
}

// ── 2. 本机文件合法 → 直接用，绝不联网
{
  fs.writeFileSync(projectsFile, JSON.stringify(good), 'utf8');
  const backup = fakeBackup({ mode: 'restore', bindings: { projects: [{ name: '别的', localDir: 'X' }] } });
  const store = createBindingsStore({ paths: mkPaths(), logger, configBackup: backup });
  const r = await store.ensureBindings();
  check('本机文件合法时直接返回本机内容', r.bindings.projects[0].name === '照片', JSON.stringify(r.bindings.projects));
  check('本机文件合法时完全不联网（远端零调用）', backup.state.calls === 0, String(backup.state.calls));
  check('source 标为 local', r.source === 'local', r.source);
}

// ── 3. 同一进程内重复读取命中缓存（不重复打远端）
{
  const store = createBindingsStore({ paths: mkPaths(), logger, configBackup: fakeBackup({ mode: 'none' }) });
  await store.ensureBindings();
  const backup2 = fakeBackup({ mode: 'none' });
  const store2 = createBindingsStore({ paths: mkPaths(), logger, configBackup: backup2 });
  await store2.ensureBindings();
  const before = backup2.state.calls;
  await store2.ensureBindings();
  check('重复调用不会重复打远端（有缓存）', backup2.state.calls === before,
    `${before} -> ${backup2.state.calls}`);
}

// ── 4. 本机文件损坏 → 必须改名留档（.bak-*），不能直接覆盖
{
  const bakDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-bind2-'));
  const pf = path.join(bakDir, 'projects.json');
  fs.writeFileSync(pf, '{ 这不是 JSON', 'utf8');
  const store = createBindingsStore({
    paths: { root: bakDir, projects: pf },
    logger,
    configBackup: fakeBackup({ mode: 'none' }),
  });
  const r = await store.ensureBindings();
  const baks = fs.readdirSync(bakDir).filter((n) => n.startsWith('projects.json.bak-'));
  check('损坏文件被改名留档', baks.length === 1, JSON.stringify(fs.readdirSync(bakDir)));
  check('返回 corruptBackup 路径', typeof r.corruptBackup === 'string' && r.corruptBackup.length > 0,
    String(r.corruptBackup));
}

// ── 5. 本机缺失 + 远端有备份 → 自动恢复并落盘
{
  const recDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-bind3-'));
  const pf = path.join(recDir, 'projects.json');
  const backup = fakeBackup({ mode: 'restore', bindings: good });
  const store = createBindingsStore({
    paths: { root: recDir, projects: pf },
    logger,
    configBackup: backup,
  });
  const r = await store.ensureBindings();
  check('从远端恢复出项目', r.bindings.projects.length === 1 && r.bindings.projects[0].name === '照片',
    JSON.stringify(r.bindings.projects));
  check('恢复后写回本机文件', fs.existsSync(pf), String(fs.existsSync(pf)));
  check('source 标为 restored', r.source === 'restored', r.source);
  check('recovered 记录了恢复时刻与条数', r.recovered?.count === 1, JSON.stringify(r.recovered));
}

// ── 6. 【本轮修的 bug】远端恢复失败后，不能永久放弃重试
// 旧实现把 cache.mtimeMs 记成 0，而文件不存在时 localMtime() 也是 0
// → 第二次进来命中缓存 → 本进程内再也不会重试，恢复网络也自愈不了。
{
  const failDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-bind4-'));
  const pf = path.join(failDir, 'projects.json');
  const backup = fakeBackup({ mode: 'restore', bindings: good, failTimes: 1 });
  const store = createBindingsStore({
    paths: { root: failDir, projects: pf },
    logger,
    configBackup: backup,
  });

  const r1 = await store.ensureBindings(); // 第一次：远端抛错 → 空表
  check('恢复失败时返回空表而不是抛错', Array.isArray(r1.bindings.projects) && r1.bindings.projects.length === 0,
    JSON.stringify(r1.bindings.projects));
  check('第一次确实调用了远端', backup.state.calls === 1, String(backup.state.calls));

  // 立刻再调一次：限流窗口内不该重复打远端
  const r2 = await store.ensureBindings();
  check('限流窗口内不重复打远端（避免每次刷新都卡）', backup.state.calls === 1, String(backup.state.calls));
  check('窗口内仍返回空表', r2.bindings.projects.length === 0, JSON.stringify(r2.bindings.projects));
}

// ── 7. 【本轮修的 bug 关键断言】同一个 store 实例内，恢复失败后必须能重试成功
// 这一条才是真正在测 bug：旧实现把 cache.mtimeMs 记成 0，而文件不存在时
// localMtime() 也返回 0 → 第二次 ensureBindings() 直接命中缓存返回空表，
// **同一个 store 实例**内再也不会重试，恢复网络也自愈不了。
// 所以必须用同一个 store、只推进时间，不能换实例（换实例会掩盖 bug）。
{
  const retryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-bind5-'));
  const pf = path.join(retryDir, 'projects.json');
  const backup = fakeBackup({ mode: 'restore', bindings: good, failTimes: 1 });
  const store = createBindingsStore({
    paths: { root: retryDir, projects: pf },
    logger,
    configBackup: backup,
  });

  const r1 = await store.ensureBindings(); // 第一次：远端抛错
  check('首次恢复失败仍返回空表', r1.bindings.projects.length === 0, JSON.stringify(r1.bindings.projects));
  const callsAfterFail = backup.state.calls;

  // 不能真等 30 秒：把 Date.now 往前拨到限流窗口之外，
  // 模拟「用户过一会儿又刷新了一次页面」。
  const realNow = Date.now;
  const skew = 60_000; // 超过 RECOVERY_RETRY_MS(30s)
  Date.now = () => realNow() + skew;
  let r2;
  try {
    r2 = await store.ensureBindings(); // 同一个 store 实例
  } finally {
    Date.now = realNow;
  }
  check('【同一实例】过了限流窗口后会重新尝试远端',
    backup.state.calls > callsAfterFail, `${callsAfterFail} -> ${backup.state.calls}`);
  check('【同一实例】网络恢复后能恢复出配置（不会永久放弃）',
    r2.source === 'restored' && r2.bindings.projects.length === 1,
    `${r2.source} / ${JSON.stringify(r2.bindings.projects)}`);
  const r2calls = backup.state.calls;

  // 恢复成功后，上一轮失败留下的「别信缓存」标记必须消失。
  // 否则后续调用仍会走上重试分支，把已经恢复好的结果反复推翻。
  const r3 = await store.ensureBindings();
  check('恢复成功后不再重复打远端（失败标记已清）',
    backup.state.calls === r2calls, `${r2calls} -> ${backup.state.calls}`);
  check('恢复成功后走的是本地缓存', r3.source === 'local', r3.source);
}

// ── 7b. 对照：换了新 store 实例当然也能恢复（确认上一版测试不是在同义反复）
{
  const retryDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-bind5b-'));
  const pf = path.join(retryDir2, 'projects.json');
  const backup = fakeBackup({ mode: 'restore', bindings: good, failTimes: 1 });
  const storeA = createBindingsStore({
    paths: { root: retryDir2, projects: pf },
    logger,
    configBackup: backup,
  });
  await storeA.ensureBindings(); // 失败一次
  const callsAfterFail = backup.state.calls;

  const store2 = createBindingsStore({
    paths: { root: retryDir2, projects: pf },
    logger,
    configBackup: backup, // failTimes 已耗尽，这次会成功
  });
  const r = await store2.ensureBindings();
  check('换新实例也能恢复（网络恢复后自愈）',
    r.source === 'restored' && r.bindings.projects.length === 1, `${r.source}`);
  check('换实例时重试确实又打了一次远端', backup.state.calls > callsAfterFail,
    `${callsAfterFail} -> ${backup.state.calls}`);
}

// ── 8. mutateBindings：写盘 + 触发备份；备份失败不回滚本地
{
  const mutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-bind6-'));
  const pf = path.join(mutDir, 'projects.json');
  fs.writeFileSync(pf, JSON.stringify({ version: 1, projects: [] }), 'utf8');
  let backupCalled = 0;
  const backup = {
    state: { calls: 0 },
    async restoreMine() {
      return null;
    },
    async backup() {
      backupCalled += 1;
      throw new Error('模拟备份失败');
    },
  };
  const store = createBindingsStore({
    paths: { root: mutDir, projects: pf },
    logger,
    configBackup: backup,
  });
  const r = await store.mutateBindings((draft) => {
    draft.projects.push({ name: '新项目', localDir: 'E:\\new' });
    return draft;
  });
  check('mutateBindings 写入了新项目', r.bindings.projects.length === 1, JSON.stringify(r.bindings.projects));
  check('本地已落盘', JSON.parse(fs.readFileSync(pf, 'utf8')).projects.length === 1);
  check('备份被调用过', backupCalled === 1, String(backupCalled));
  check('备份失败不回滚本地（宁可远端旧、本地对）', r.bindings.projects[0].name === '新项目');
}

// ── 9. 项目名严格相等：不做大小写/全半角归一化
{
  const eqDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-bind7-'));
  const pf = path.join(eqDir, 'projects.json');
  fs.writeFileSync(pf, JSON.stringify({
    version: 1,
    projects: [{ name: 'Abc', localDir: 'D:\\a' }],
  }), 'utf8');
  const store = createBindingsStore({
    paths: { root: eqDir, projects: pf },
    logger,
    configBackup: { async restoreMine() { return null; }, async backup() { return { ok: true }; } },
  });
  const r = await store.mutateBindings((draft) => {
    draft.projects.push({ name: 'Ａbc', localDir: 'D:\\b' }); // 全角 A
    return draft;
  });
  check('全角 A 与半角 A 视为两个不同项目（不归一化）', r.bindings.projects.length === 2,
    JSON.stringify(r.bindings.projects.map((p) => p.name)));
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
