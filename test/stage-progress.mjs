// 离线：分阶段进度（多进度条）的正确性。
//
// 需求：上传依次经历 打包 → 校验和 → 写入 → 回读校验，
// 每个阶段要有**各自**的进度，且用不同颜色区分。
// 之前只有一个全局 percent，阶段切换时会来回跳（打包 100% → 写入 0%）。
//
// 本测试验证：
//   1. 后端按 stage 分开累计，互不覆盖
//   2. 每个阶段的 percent 是「本阶段」的完成度，不是全局的
//   3. 阶段元数据（图标/颜色/中文名）齐全且颜色各不相同
//   4. 上传/下载各自的阶段顺序正确
import fs from 'node:fs';
import path from 'node:path';

let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${extra ? ' :: ' + String(extra).slice(0, 240) : ''}`);
  }
};

// 从工作区根反推，不写死本机绝对路径（以前写死 D:/dsh-project/…，换机器即崩）
const { WORKSPACE_ROOT } = await import('./cred.mjs');
const RPC = fs.readFileSync(path.join(WORKSPACE_ROOT, 'lib', 'web-rpc.js'), 'utf8');
const CLIENT = fs.readFileSync(path.join(WORKSPACE_ROOT, 'client', 'client.js'), 'utf8');

// ── 1. 复刻后端的 stages 累计逻辑（与 web-rpc.js 保持一致）
function makeJob() {
  return { stage: 'starting', percent: 0, message: '', log: [], stages: {} };
}
function makeReporter(job) {
  return {
    onProgress: (evt) => {
      job.stage = evt.stage || job.stage;
      if (typeof evt.percent === 'number') job.percent = evt.percent;
      const st = evt.stage || job.stage;
      if (st) {
        const cur = job.stages[st] || { percent: 0 };
        if (typeof evt.percent === 'number') cur.percent = evt.percent;
        if (typeof evt.index === 'number') cur.index = evt.index;
        if (typeof evt.total === 'number') cur.total = evt.total;
        if (typeof evt.bytes === 'number') cur.doneBytes = evt.bytes;
        if (typeof evt.totalBytes === 'number') cur.totalBytes = evt.totalBytes;
        cur.updatedAt = Date.now();
        job.stages[st] = cur;
      }
      if (evt.message) job.message = evt.message;
    },
  };
}

const job = makeJob();
const r = makeReporter(job);

// 模拟真实上传序列
r.onProgress({ stage: 'packing', percent: 0, bytes: 0, totalBytes: 1000 });
r.onProgress({ stage: 'packing', percent: 50, bytes: 500, totalBytes: 1000 });
r.onProgress({ stage: 'packing', percent: 100, bytes: 1000, totalBytes: 1000 });

r.onProgress({ stage: 'hashing', percent: 0, index: 0, total: 10, totalBytes: 1000 });
r.onProgress({ stage: 'hashing', percent: 100, index: 10, total: 10, bytes: 1000, totalBytes: 1000 });

r.onProgress({ stage: 'uploading', percent: 0, index: 0, total: 10, bytes: 0, totalBytes: 1000 });
r.onProgress({ stage: 'uploading', percent: 30, index: 3, total: 10, bytes: 300, totalBytes: 1000 });
r.onProgress({ stage: 'uploading', percent: 100, index: 10, total: 10, bytes: 1000, totalBytes: 1000 });

r.onProgress({ stage: 'verifying', percent: 0, index: 0, total: 10, bytes: 0, totalBytes: 1000 });
r.onProgress({ stage: 'verifying', percent: 100, index: 10, total: 10, bytes: 1000, totalBytes: 1000 });

// ── 2. 各阶段独立保留
console.log('=== 各阶段独立进度 ===');
check('打包阶段有独立记录', Boolean(job.stages.packing));
check('校验和阶段有独立记录', Boolean(job.stages.hashing));
check('写入阶段有独立记录', Boolean(job.stages.uploading));
check('回读校验阶段有独立记录', Boolean(job.stages.verifying));

check(
  '打包 100% 不被后续阶段覆盖',
  job.stages.packing?.percent === 100,
  String(job.stages.packing?.percent),
);
check(
  '校验和 100% 保留',
  job.stages.hashing?.percent === 100,
  String(job.stages.hashing?.percent),
);
check(
  '写入 100% 保留',
  job.stages.uploading?.percent === 100,
  String(job.stages.uploading?.percent),
);
check(
  '回读校验 100% 保留',
  job.stages.verifying?.percent === 100,
  String(job.stages.verifying?.percent),
);

// ── 3. 阶段各自的量化字段
check('写入阶段记录了卷进度', job.stages.uploading.index === 10 && job.stages.uploading.total === 10);
check('写入阶段记录了字节进度', job.stages.uploading.doneBytes === 1000 && job.stages.uploading.totalBytes === 1000);
check('打包阶段记录了字节进度', job.stages.packing.doneBytes === 1000);

// ── 4. 阶段切换时全局 percent 的行为（会跳，但前端不再依赖它画条）
check('全局 percent 最终是 100', job.percent === 100);

// ── 5. 客户端阶段元数据
console.log('\n=== 客户端阶段元数据 ===');
for (const st of ['packing', 'hashing', 'uploading', 'verifying']) {
  check(`${st} 有图标/label/颜色`, new RegExp(`${st}:\\s*\\{\\s*icon:[^}]*label:[^}]*color:`).test(CLIENT));
}
for (const st of ['downloading', 'merging', 'extracting', 'mirroring']) {
  check(`下载阶段 ${st} 有元数据`, new RegExp(`${st}:\\s*\\{\\s*icon:`).test(CLIENT));
}

// ── 6. 关键阶段颜色必须互不相同
console.log('\n=== 颜色区分 ===');
{
  const extract = (key) => {
    const m = new RegExp(`${key}:\\s*\\{([^}]*)\\}`).exec(CLIENT);
    if (!m) return null;
    const c = /color:\s*['"]([^'"]+)['"]/.exec(m[1]);
    return c ? c[1] : null;
  };
  const colors = {
    packing: extract('packing'),
    hashing: extract('hashing'),
    uploading: extract('uploading'),
    verifying: extract('verifying'),
  };
  console.log('  颜色:', JSON.stringify(colors, null, 0));
  const vals = Object.values(colors).filter(Boolean);
  check('四个阶段都有颜色定义', vals.length === 4, JSON.stringify(colors));
  check('四个阶段颜色互不相同', new Set(vals).size === 4, JSON.stringify(colors));
}

// ── 7. 阶段顺序
console.log('\n=== 阶段顺序 ===');
check(
  '上传顺序 packing→verify-archive→hashing→uploading→verifying',
  // verify-archive 是打包之后「把归档完整读一遍 + 逐条目重算 CRC32」那一步，
  // 实测约等于打包耗时的 1/3。它必须在本列表里，否则那段耗时不会画进度条，
  // 用户看到的就是「打包 100% 之后静止好几秒」（这是真实反馈过的缺陷）。
  /UPLOAD_STAGE_ORDER\s*=\s*\[\s*'packing'\s*,\s*'verify-archive'\s*,\s*'hashing'\s*,\s*'uploading'\s*,\s*'verifying'\s*\]/.test(
    CLIENT,
  ),
);
check(
  '下载顺序 downloading→merging→planning→extracting→mirroring→verifying',
  // 必须列全：漏掉的阶段即使上报了 percent 也不会被画进度条
  /DOWNLOAD_STAGE_ORDER\s*=\s*\[\s*'downloading'\s*,\s*'merging'\s*,\s*'planning'\s*,\s*'extracting'\s*,\s*'mirroring'\s*,\s*'verifying'\s*,\s*'done'\s*,?\s*\]/.test(
    CLIENT,
  ),
);

// ── 8. 前端渲染逻辑
check('前端遍历阶段画多条进度条', /for \(const key of order\)/.test(CLIENT));
check('每条进度条允许独立颜色', /background: barBg/.test(CLIENT));
check('已完成阶段标 ✓', /chipOk.*'✓'/.test(CLIENT));

// ── 9. 后端确实把 stages 带给前端
check('jobStatus 返回 stages', /stages:\s*job\.stages/.test(RPC));
check('newJob 初始化 stages', /stages:\s*\{\s*\}/.test(RPC));

console.log(`\n== ${pass} 通过 / ${fail} 失败 ==`);
process.exit(fail === 0 ? 0 : 1);
