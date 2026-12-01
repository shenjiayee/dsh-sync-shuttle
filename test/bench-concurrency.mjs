// 百度网盘上传并发基准
//
// 目的：回答两个问题
//   ① superfile2 的 block 并行上传有没有收益？开到几？
//   ② gapMs（目前 600ms，每卷之间 sleep）对百度是否纯损失？
//
// 做法：造一份固定大小的随机数据，按「分块上传」链路（locateupload →
// precreate → superfile2 × N → create）把它写进 Testing-bench 目录，
// 只改「块间并发数」这一个变量，其余全固定。
//
// 这是诊断脚本，不是单元测试，不在 `test/*.mjs` 的常规回归里跑（会真的上传数据）。
// 只在需要重新评估并发收益时手动执行。
//
// 注意：每个组合用不同文件名，避免 rtype=3 覆盖导致秒传命中
//       （秒传会让所有组合都退化成 1 个请求，测出的耗时没有意义）。
//
// 用法：
//   node test/bench-concurrency.mjs            # 默认 128 MiB，跑 1/2/4/8 并发
//   node test/bench-concurrency.mjs --clean    # 清理测试目录后退出
//   node test/bench-concurrency.mjs --size 256 # 自定义大小（MiB）
//   node test/bench-concurrency.mjs --only 4   # 只跑某个并发数
//   node test/bench-concurrency.mjs --only 2,4,8
//
// 前置条件：tmp-baidu-gate/token.json 里有 at 字段（access_token）。
//          该目录被 .gitignore 挡住，需自行准备，见 docs/upload-concurrency-todo.md。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const API_FILE = 'https://pan.baidu.com/rest/2.0/xpan/file';
const API_PCS = 'https://d.pcs.baidu.com/rest/2.0/pcs/file';
const UA = 'pan.baidu.com';

// ── 参数 ──────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};

const SIZE_MIB = Number(opt('--size', '128'));
// --only 支持单值（--only 4）与逗号分隔（--only 2,4,8）
const ONLY_RAW = opt('--only', null);
const CONCURRENCY_LIST = ONLY_RAW
  ? ONLY_RAW.split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n >= 1)
  : [1, 2, 4, 8];
if (!CONCURRENCY_LIST.length) throw new Error('--only 参数解析后为空，例：--only 2,4,8');
const DO_CLEAN = flag('--clean');

// ── token ────────────────────────────────────────────────────────
function loadToken() {
  const p = path.join(ROOT, 'tmp-baidu-gate', 'token.json');
  if (!fs.existsSync(p)) throw new Error(`找不到 token：${p}（先跑 test/_baidu-gate.mjs auth）`);
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  const at = j.at || j.accessToken;
  if (!at) throw new Error('token.json 里没有 at 字段');
  return at;
}

const AT = loadToken();

// ── HTTP 基础 ────────────────────────────────────────────────────
async function req(url, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(url, { method, headers: { 'User-Agent': UA, ...headers }, body });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`响应不是 JSON (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  if (json.errno !== undefined && json.errno !== 0) {
    const e = new Error(`百度错误 errno=${json.errno}`);
    e.errno = json.errno;
    throw e;
  }
  return json;
}

const form = (fields) =>
  Object.entries(fields)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

// ── 目录 ─────────────────────────────────────────────────────────
const APP_NAME = 'SyncShuttle';
const BENCH_DIR = `/apps/${APP_NAME}/Testing-bench`;

async function ensureDir(dir) {
  // 与 lib/storage/baidupan.js:177-211 一致：
  //   1) 先 list 探测，能列出就说明存在（实测目录首次写入前 list 返回 -9）
  //   2) 否则按路径逐级 create，但**从第 2 段开始**——`/apps` 是系统目录，
  //      对它调 create 会返回 errno=102，不能自己建。
  try {
    await req(`${API_FILE}?method=list&access_token=${AT}&dir=${encodeURIComponent(dir)}&limit=1`);
    return;
  } catch (err) {
    if (err.errno !== -9) throw err;
  }
  const segs = dir.split('/').filter(Boolean);
  for (let i = 2; i <= segs.length; i += 1) {
    const sub = `/${segs.slice(0, i).join('/')}`;
    try {
      await req(`${API_FILE}?method=create&access_token=${AT}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form({ path: sub, isdir: '1', rtype: '0' }),
      });
    } catch (err) {
      if (err.errno !== -8) throw err; // -8 = 已存在
    }
  }
}

async function listDir(dir) {
  // list 忽略 limit 且不返回 has_more/cursor，只能靠 start 递增翻页，
  // 直到返回空页（见 docs/baidu-pan-live-test-results.md §8.2）。
  const out = [];
  let start = 0;
  for (let guard = 0; guard < 50; guard += 1) {
    let json;
    try {
      json = await req(
        `${API_FILE}?method=list&access_token=${AT}&dir=${encodeURIComponent(dir)}&start=${start}&limit=1000`,
      );
    } catch (err) {
      if (err.errno === -9) return [];
      throw err;
    }
    const page = json.list || [];
    out.push(...page);
    if (page.length < 1000) break;
    start += page.length;
  }
  return out;
}

async function removeAll(paths) {
  // 分批 + 重试：一次提交全部路径时，偶发的服务端 500 会让整个清理失败。
  const BATCH = 20;
  let removed = 0;
  for (let i = 0; i < paths.length; i += BATCH) {
    const chunk = paths.slice(i, i + BATCH);
    try {
      const json = await req(
        `${API_FILE}?method=filemanager&access_token=${AT}&opera=delete&async=0`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form({ filelist: JSON.stringify(chunk) }),
        },
      );
      for (const it of json.info || []) if (it?.errno === 0) removed += 1;
    } catch (err) {
      console.warn(`  清理批次失败（跳过）：${err.message}`);
    }
  }
  return removed;
}

// ── 上传链路 ─────────────────────────────────────────────────────
function md5(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

async function locateUpload(remotePath) {
  // 与 lib/storage/baidupan.js:274-285 保持一致：appid=250528、upload_version=2.0，
  // 读的是 host 字段（不是 servers）。
  const json = await req(
    `${API_PCS}?method=locateupload&access_token=${AT}` +
      `&appid=250528&upload_version=2.0&path=${encodeURIComponent(remotePath)}`,
  );
  const host = json.host || 'c.pcs.baidu.com';
  return host.startsWith('http') ? host : `https://${host}`;
}

async function precreate(remotePath, body, block, upHost) {
  const blockList = [];
  for (let off = 0; off < body.length; off += block) {
    blockList.push(md5(body.subarray(off, Math.min(off + block, body.length))));
  }
  const json = await req(`${API_FILE}?method=precreate&access_token=${AT}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({
      path: remotePath,
      size: String(body.length),
      isdir: '0',
      autoinit: '1',
      block_list: JSON.stringify(blockList),
      rtype: '3',
      'content-md5': md5(body),
    }),
  });
  if (!json.uploadid) throw new Error('precreate 未返回 uploadid');
  return { uploadid: json.uploadid, need: json.block_list || [0], blockList, upHost };
}

/** 上传一个 block。返回耗时 ms。 */
async function uploadBlock({ upHost, remotePath, uploadid, seq, block, body }) {
  const start = seq * block;
  const end = Math.min(start + block, body.length);
  const seg = body.subarray(start, end);

  const fd = new FormData();
  fd.append('file', new Blob([seg]), 'blob');

  const t0 = Date.now();
  await req(
    `${upHost}/rest/2.0/pcs/superfile2?method=upload&access_token=${AT}` +
      `&type=tmpfile&path=${encodeURIComponent(remotePath)}` +
      `&uploadid=${encodeURIComponent(uploadid)}&partseq=${seq}`,
    { method: 'POST', body: fd },
  );
  return Date.now() - t0;
}

async function create(remotePath, body, blockList, uploadid) {
  await req(`${API_FILE}?method=create&access_token=${AT}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({
      path: remotePath,
      size: String(body.length),
      isdir: '0',
      block_list: JSON.stringify(blockList),
      uploadid,
      rtype: '3',
    }),
  });
}

/** 按指定并发度传完所有 block。 */
async function uploadWithConcurrency({ upHost, remotePath, uploadid, need, block, body, concurrency }) {
  const durations = [];
  let cursor = 0;

  const worker = async () => {
    while (true) {
      const i = cursor;
      cursor += 1;
      if (i >= need.length) return;
      const seq = need[i];
      const ms = await uploadBlock({ upHost, remotePath, uploadid, seq, block, body });
      durations.push({ seq, ms });
    }
  };

  const n = Math.min(concurrency, need.length);
  await Promise.all(Array.from({ length: n }, () => worker()));
  return durations;
}

// ── 主流程 ───────────────────────────────────────────────────────
function humanBytes(n) {
  const u = ['B', 'KiB', 'MiB', 'GiB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(1)} ${u[i]}`;
}

async function clean() {
  console.log(`清理 ${BENCH_DIR} …`);
  const entries = await listDir(BENCH_DIR);
  if (!entries.length) {
    console.log('  目录为空');
    return;
  }
  const paths = entries.map((e) => e.path);
  const removed = await removeAll(paths);
  console.log(`  删除 ${removed}/${paths.length} 个对象`);
}

async function main() {
  console.log('══════════════════════════════════════════════════');
  console.log(' 百度网盘上传并发基准');
  console.log('══════════════════════════════════════════════════');

  if (DO_CLEAN) {
    await clean();
    return;
  }

  await ensureDir(BENCH_DIR);

  // 会员身份决定 block 大小，必须按真实值切，否则服务端拒收
  const uinfo = await req(
    `https://pan.baidu.com/rest/2.0/xpan/nas?method=uinfo&access_token=${AT}`,
  );
  const vipType = Number(uinfo.vip_type ?? uinfo.vipType ?? 0);
  const block = vipType === 2 ? 32 * 1024 * 1024 : 4 * 1024 * 1024;
  const vipLabel = { 0: '普通用户', 1: '会员', 2: '超级会员(SVIP)' }[vipType] || `vip_type=${vipType}`;

  const totalBytes = SIZE_MIB * 1024 * 1024;
  const blocks = Math.ceil(totalBytes / block);

  console.log(`账号类型：${vipLabel}`);
  console.log(`block 大小：${humanBytes(block)}`);
  console.log(`数据大小：${humanBytes(totalBytes)}（${blocks} 个 block）`);
  console.log(`并发档位：${CONCURRENCY_LIST.join(' / ')}`);
  console.log('');

  // 固定随机数据：不可压缩，避免服务端做任何意外的重复剔除
  console.log('生成测试数据 …');
  const body = crypto.randomBytes(totalBytes);
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  console.log(`  ${humanBytes(body.length)}，sha256 ${sha.slice(0, 16)}…`);
  console.log('');

  const upHost = await locateUpload(`${BENCH_DIR}/probe.zip.001`);
  console.log(`上传域名：${upHost}`);
  console.log('');

  const results = [];

  for (const concurrency of CONCURRENCY_LIST) {
    const tag = `bench-c${concurrency}-${Date.now()}`;
    const remotePath = `${BENCH_DIR}/${tag}.zip.001`;

    console.log(`── 并发 ${concurrency} ─────────────────────────────`);

    // 每个组合独立 precreate：不同路径 → 不会秒传
    const t0 = Date.now();
    const pre = await precreate(remotePath, body, block, upHost);
    const preMs = Date.now() - t0;
    const skipped = blocks - pre.need.length;
    console.log(
      `  precreate ${preMs} ms，待传 ${pre.need.length} 块` +
        (skipped ? `（秒传命中 ${skipped} 块）` : ''),
    );

    const t1 = Date.now();
    const durations = await uploadWithConcurrency({
      upHost: pre.upHost,
      remotePath,
      uploadid: pre.uploadid,
      need: pre.need,
      block,
      body,
      concurrency,
    });
    const uploadMs = Date.now() - t1;

    await create(remotePath, body, pre.blockList, pre.uploadid);
    const totalMs = Date.now() - t0;

    const rate = body.length / 1024 / 1024 / (uploadMs / 1000);
    const avgBlock = durations.reduce((s, d) => s + d.ms, 0) / (durations.length || 1);
    // 注意别写成 Math.min(...arr, 0)——那个 0 会被当成一个候选值，结果恒为 0
    const maxBlock = durations.length ? Math.max(...durations.map((d) => d.ms)) : 0;
    const minBlock = durations.length ? Math.min(...durations.map((d) => d.ms)) : 0;

    console.log(`  上传 ${uploadMs} ms  → ${rate.toFixed(2)} MiB/s`);
    console.log(
      `  单块耗时 平均 ${Math.round(avgBlock)} ms / 最快 ${minBlock} ms / 最慢 ${maxBlock} ms`,
    );
    console.log(`  总计（含 precreate+create）${totalMs} ms`);
    console.log('');

    results.push({
      concurrency,
      uploadMs,
      totalMs,
      preMs,
      rate,
      avgBlock: Math.round(avgBlock),
      blocks: durations.length,
      tag,
    });
  }

  // ── 汇总 ────────────────────────────────────────────────────────
  console.log('══════════════════════════════════════════════════');
  console.log(' 汇总');
  console.log('══════════════════════════════════════════════════');
  console.log('并发  上传耗时     速率        单块均值   相对提升');
  // 基线必须是并发 1；只用 --only 跑别的档位时退化为列表首个
  const base = results.find((r) => r.concurrency === 1) || results[0];
  for (const r of results) {
    const gain = base.uploadMs / r.uploadMs;
    console.log(
      `${String(r.concurrency).padStart(3)}  ` +
        `${String(r.uploadMs + ' ms').padStart(10)}  ` +
        `${(r.rate.toFixed(2) + ' MiB/s').padStart(10)}  ` +
        `${String(r.avgBlock + ' ms').padStart(8)}  ` +
        `×${gain.toFixed(2)}`,
    );
  }
  console.log('');

  // gapMs 的等价代价：现在每卷之间 sleep 600ms。
  // 1 GiB 卷在 40 MiB 分卷下是 26 卷，但有 1 GiB 分卷时只有 1 卷。
  console.log('gapMs 影响（当前默认 600 ms，每卷之间 sleep）：');
  for (const vols of [1, 5, 26, 100]) {
    const cost = (vols - 1) * 600;
    console.log(`  ${String(vols).padStart(3)} 卷 → 白等 ${(cost / 1000).toFixed(1)} s`);
  }
  console.log('');

  console.log('测试对象（可手动删除，或跑 --clean）：');
  for (const r of results) console.log(`  ${BENCH_DIR}/${r.tag}.zip.001`);
  console.log('');

  // 保留数据以便用户核对；清理用 --clean
  console.log('完成后可执行：node test/bench-concurrency.mjs --clean');
}

main().catch((err) => {
  console.error('');
  console.error('失败：', err?.message || String(err));
  if (err?.errno !== undefined) console.error('errno:', err.errno);
  process.exitCode = 1;
});
