// 插件加载冒烟：模拟 DSH 的 ctx 调用 apply()，验证
// ① 能真实 import ② apply 不抛错 ③ 注册了 web 路由 ④ dispose 干净。
// 不连邮箱（webServer 用假对象），所以不会产生任何网络请求。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const cred = await import('./cred.mjs');
const ROOT = cred.PLUGIN_ROOT.replace(/\\/g, '/');
const mod = await import(pathToFileURL(`${ROOT}/lib/index.js`).href);

let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${extra ? ' :: ' + extra : ''}`);
  }
};

// ⚠️ 数据目录必须是临时目录，绝不能指向真实 DSH_HOME：
// apply() 会 ensureDirs + 清空 tmp/build，指向真实目录就会动到用户的生产数据。
// （以前这里写死 C:\Users\sjy\.dsh，在别人的机器上既不存在也会误写。）
const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-load-'));
const expectedDataDir = path.join(tempHome, 'sync-shuttle');

check('导出 name = sync-shuttle', mod.name === 'sync-shuttle', String(mod.name));
check('导出 inject 数组', Array.isArray(mod.inject), JSON.stringify(mod.inject));
check('导出 apply 函数', typeof mod.apply === 'function');

// 伪造 ctx：只需要 env / webServer / tools / logger
const registered = [];
const tools = [];
const ctx = {
  env: { ...process.env, DSH_HOME: tempHome },
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  webServer: {
    register(options) {
      registered.push(options);
      return { dispose() {} };
    },
  },
  tools: {
    register(def) {
      tools.push(def);
      return () => {};
    },
  },
};

let dispose = null;
try {
  dispose = mod.apply(ctx, {});
  check('apply 未抛错', true);
} catch (err) {
  check('apply 未抛错', false, err.message);
  console.log(err.stack?.split('\n').slice(0, 8).join('\n'));
}

check('注册了 web 路由', registered.length === 1, String(registered.length));
if (registered.length) {
  const r = registered[0];
  check('路由类型是 prefix', r.kind === 'prefix', r.kind);
  check('路由路径是 /sync-shuttle', r.path === '/sync-shuttle', r.path);
  check('handler 是函数', typeof r.handler === 'function');
}

// 单例兜底：再 apply 一次应自动 dispose 前一个实例
try {
  const dispose2 = mod.apply(ctx, {});
  check('重复 apply 不抛错（单例兜底）', typeof dispose2 === 'function');
  check('重复 apply 后路由被重新注册', registered.length === 2, String(registered.length));
  if (typeof dispose2 === 'function') dispose2();
} catch (err) {
  check('重复 apply 不抛错（单例兜底）', false, err.message);
}

if (typeof dispose === 'function') {
  try {
    dispose();
    check('dispose 未抛错', true);
  } catch (err) {
    check('dispose 未抛错', false, err.message);
  }
}

// 数据目录结构
const base = expectedDataDir;
for (const p of ['tmp/build', 'tmp/fetch', 'logs']) {
  check(`目录已创建 ${p}`, fs.existsSync(path.join(base, p)));
}

// ── adapter 生命周期：rebuild() 必须 open 新的、close 旧的
//
// 背景：之前 rebuild() 只做「构造 + 换指针」，既不调 open() 也不关旧的。
//   · 百度后端的 open() 承担校准 token / 探测 vipType / 改写 maxObjectBytes，
//     不被调用就会按普通用户 4 MiB 切片，SVIP 的 32 MiB 永远用不上。
//   · QQ 邮箱后端持有 IMAP 长连接，切后端或重载时旧连接无人关闭，会持续泄漏。
// 这里用假 adapter 盯住这两步，避免以后又被「优化」掉。
{
  const { createStorageAdapter } = await import(pathToFileURL(`${ROOT}/lib/storage/index.js`).href);
  check('工厂可导出（供本段断言用）', typeof createStorageAdapter === 'function');

  // 直接对 storageRef 的语义做一次源码级断言：两件事都得在 rebuild 路径里
  const idx = fs.readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8');
  check('rebuild 路径里调用了 next.open()', /await\s+next\.open\(\)/.test(idx));
  check('rebuild 路径里关闭了旧 adapter', /await\s+old\.close\(\)/.test(idx));
  check('dispose 会释放当前 adapter', /storageRef\.current\s*=\s*null/.test(idx));
  check(
    'rebuild 同步换指针（避免激活瞬间 NO_STORAGE）',
    /this\.current\s*=\s*next/.test(idx),
  );
}

// 清理临时目录（这个测试会建目录，跑完要收干净）
try {
  fs.rmSync(tempHome, { recursive: true, force: true });
} catch {
  /* ignore */
}

console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
