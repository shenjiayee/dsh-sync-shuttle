# 上传/下载并发优化记录（百度网盘 adapter）

状态：**上传并发已复测并结案（维持串行）；下载卷级并发已实现（×2.67）。**

- §1–§9 写于 2026-12-01（上行 4–5 MiB/s 的机器），结论是上传并发收益仅 19%，**暂缓**。
- §10 是 2026-12-02 换到带宽更大的机器后的复测：上传仍是 ×1.10，**维持串行**；
  但顺带测出**下载侧卷级并发真实有效**。
- §11 是下载并发的实测与实现（含「单文件 Range 并发禁用」的依据）。

> 一句话结论：**上传别并发（带宽打满，并发只把排队从客户端挪到网卡）；
> 下载该并发（卷级 3 路 ×2.67），但单文件内绝不要用 Range 分块。**

记录日期：2026-12-01（§1–§9）、2026-12-02（§10–§11）
实测机器：本机（§1–§9 上行约 4–5 MiB/s；§10–§11 换机后上行约 10 MiB/s、下行 >30 MiB/s）
实测对象：百度网盘 SVIP 账号（`vip_type=2`，block 32 MiB）

---

## 1. 现状：上传是两层全串行

| 层次 | 代码位置 | 说明 |
|---|---|---|
| 卷与卷之间 | `lib/upload.js:299` | `for (const vol of volumes) { await putVolumeViaStorage(...) }`，逐个 await |
| 块与块之间 | `lib/storage/baidupan.js:318` | `for (const seq of need) { await client.request(...superfile2...) }`，逐个 await |
| 卷间额外等待 | `lib/upload.js:466` | `if (gapMs > 0 && vol.index < total) await sleep(gapMs)`，**百度后端已为 0，见 §6** |

唯一的并行在 `lib/storage/baidupan.js:487-514` 的 `downloadSidecars()`（`Promise.all`，且**无并发上限**），但它属于 `list()` 路径，与上传无关。

## 2. 为什么理论上可以并行

`precreate` 返回 `uploadid` 和 `block_list`，每块请求自带 `partseq` 序号，服务端按序号拼接，**块之间没有顺序依赖**。所以把块循环改成并发池在协议层是安全的。

需要注意的边界（尚未实测）：
- 并发写接口是否触发频控。此前「并发 100 次零失败」的结论只针对只读 `list` 接口（见 `docs/baidu-pan-live-test-results.md`）。
- 每块要各自持有一份 32 MiB 的 Buffer。并发 N 就让上传峰值内存再涨 N×32 MiB。

## 3. 实测数据（128 MiB / 4 块，只改块间并发数这一个变量）

| 并发 | 上传耗时 | 速率 | 相对串行 |
|---|---|---|---|
| 1 | 27395 ms | 4.67 MiB/s | — |
| 2 | 23864 ms | 5.36 MiB/s | ×1.15 |
| 4 | 22948 ms | 5.58 MiB/s | ×1.19 |
| 8 | 22880 ms | 5.59 MiB/s | ×1.20 |

单块耗时随并发近似线性变长：6843 → 11751 → 17490 → 18282 ms。这是典型的**链路已打满、请求只能排队**的表现，不是服务端限流。

## 4. 瓶颈判定：本地宽带上行

用 Cloudflare 的裸上行端点做对照（`https://speed.cloudflare.com/__up`，不经过百度）：

| 测试 | 速率 |
|---|---|
| 32 MiB 单次 | 4.14 MiB/s |
| 16 MiB × 并发 1 | 2.96 MiB/s |
| 16 MiB × 并发 2 | 4.31 MiB/s |
| 16 MiB × 并发 4 | 3.04 MiB/s |

裸上行和百度实际上行同一量级，并发同样没有提升。

**结论：瓶颈在本地出口带宽，不在百度侧，也不在客户端的串行结构。**

## 5. 决策

**不改。** 理由：

1. 收益上限约 19%（真实带宽下只会更小），而代价是改 adapter 契约、增加 N 倍内存、扩大出错面（部分块失败要处理重传与清理）。
2. 并发不能突破物理上行带宽。带宽没变，改代码等于把排队从客户端挪到网卡。
3. 契约目前是 `put({ collection, key, meta, body })`（`lib/storage/adapter.js:45`），`body` 是完整 Buffer（见 `docs/baidu-pan-adapter-requirements.md` TC-2），要做块级并发得先让 adapter 拿到整卷并自己切块，等于把分块逻辑从上传流程搬进 adapter，收益与风险不成比例。

## 6. 真正该做的：去掉 `volumeGapMs`

> **状态：已完成。** 按本节建议实现——`lib/storage/adapter.js` 契约新增可选 `volumeGapMs`，
> `lib/storage/baidupan.js` 声明 `volumeGapMs: 0`，`lib/upload.js:83` 改为
> `const gapMs = Number(storage?.volumeGapMs ?? snap.volumeGapMs);`。
> 未声明该属性的后端（qqmail）行为完全不变；`test/volume-gap.mjs` 新增 9 项回归覆盖
> 「未声明回落配置 / 声明 0 时零等待 / 声明自定义值时以 adapter 为准」三条语义。

`gapMs` 是给邮件后端设计的（连续发信要拉开间隔，避免被判垃圾邮件）。百度网盘没有这个约束，这段等待是**纯损失**：

| 卷数 | 白等时间（600 ms/卷） |
|---|---|
| 1 | 0 s |
| 5 | 2.4 s |
| 26 | 15.0 s |
| 100 | 59.4 s |

`docs/design-spec-v0.2.md:482` 与 `:769` 早已写明「百度忽略」（**现已落地实现，见本节状态说明**）。

### 建议改法（最小侵入）

> 以下三条为实现时的原方案，现已全部落地，保留作为决策记录。

1. `lib/storage/adapter.js` 契约增加**可选**属性 `volumeGapMs`：
   - 不填 = 沿用配置里的 `volumeGapMs`（qqmail 行为不变）
   - 填数字 = 该后端专用值
2. `lib/storage/baidupan.js` 在 adapter 定义里返回 `volumeGapMs: 0`
3. `lib/upload.js:83` 现在是 `const gapMs = Number(storage?.volumeGapMs ?? snap.volumeGapMs);`
   （原为 `const gapMs = Number(snap.volumeGapMs);`）

这条改动小、无风险、立即省下上表的时间，与并发无关，可以独立提交。

## 7. 换大带宽机器后的复测方法

基准脚本已随仓库分发：`test/bench-concurrency.mjs`（无外部依赖，只用 Node 内置 `fetch`/`FormData`/`Blob`）。它是诊断脚本而非单元测试，不在常规回归里跑（会真的往网盘上传数据）。

```powershell
# 需要 tmp-baidu-gate/token.json（含 at 字段）
node test/bench-concurrency.mjs --clean                    # 清理残留
node test/bench-concurrency.mjs --size 128 --only 1         # 串行基线
node test/bench-concurrency.mjs --size 128 --only 2,4,8     # 并发组
```

脚本会自己读 `uinfo` 判断账号类型来选 block 大小（SVIP 32 MiB / 其他 4 MiB），不需要手动指定。默认跑 1/2/4/8 四档、128 MiB，跑完保留测试对象（用 `--clean` 删）。

判据：
- 若并发 4 相对串行 **≥ ×1.6**，说明瓶颈转移到 RTT / 请求开销，**值得做**；
- 若仍停在 ×1.2 附近，说明依旧带宽受限，**维持现状**。

配套要求：先把本机上行实测出来（Cloudflare 对照），否则无法区分「并发无效」和「带宽就这么大」。

设计要点（复测脚本必须遵守，否则结论无效）：
- 每组用不同文件名。`rtype=3` 秒传会让重复内容直接命中、耗时归零。
- `locateupload` 必须走 `API_PCS`（`https://d.pcs.baidu.com/rest/2.0/pcs/file`）+ `appid=250528` + `upload_version=2.0`，并读响应的 **`host`** 字段（不是 `servers`）。
- `ensureDir` 要从第 2 段开始逐级 create。对 `/apps` 本身调 create 会返回 `errno=102`——`/apps` 是系统目录，不可创建。
- 一次运行只改一个变量。

## 8. 若将来真的要做，实现要点

1. **并发池而非 Promise.all**：`downloadSidecars()` 现在无上限，卷数一多会瞬间打满连接。块级并发同理，必须设上限（建议 4）。
2. **只补缺块**：`precreate` 已返回 `block_list`，失败重试应按 `partseq` 只补失败块，而不是整卷重传（见 requirements TC-1a）。
3. **并发数要可配**，且默认保守值。用户带宽差异极大，写死 8 对低带宽机器只是徒增内存。
4. **内存预算**：并发 N × block 大小（SVIP 32 MiB）= 额外峰值。当前 `lib/upload.js:436` 已经把整卷读进内存，叠加上去容易 OOM。

---

## 9. 换机复测用的 prompt（直接粘贴给另一台机器上的 AI）

下面这段是自包含的，不需要对方读过本文件以外的任何东西：

````text
项目：D:\dsh-project\sync-shuttle（也可用你本机的实际路径），Node ≥22。
任务：复测百度网盘上传的并发收益，判断值不值得把上传改成并发。只测，不改生产代码。

背景：本项目是 DSH 插件，把目录打包成 zip 分卷上传到百度网盘，用来在两台不同时开机的电脑间同步。
上传链路目前是两层全串行：卷与卷之间 await（lib/upload.js:299），块与块之间 await
（lib/storage/baidupan.js:318）。已知块之间没有顺序依赖（precreate 返回 partseq，服务端按序号拼），
所以理论上可以并发。之前的实测（本机上行约 4–5 MiB/s）显示并发收益只有 ×1.2，判定瓶颈在本地带宽。
现在换了机器，需要确认结论是否随带宽改变。

步骤：

1. 准备 token。脚本读 tmp-baidu-gate/token.json 的 at 字段（access_token）。
   如果该文件不存在，先跑 test/_baidu-gate.mjs auth 走设备码授权（需要 .env 或 credentials.json
   里已有 BAIDU_APP_KEY / BAIDU_APP_SECRET），或者直接把一个有效的 access_token 写进
   tmp-baidu-gate/token.json：{"at":"<access_token>"}。
   注意 tmp-baidu-gate/ 被 .gitignore 挡住，不会随仓库同步，必须单独准备。

2. 先测本机裸上行做对照，不经过百度：
   curl -o NUL -X POST --data-binary "@<一个 32MiB 的随机文件>" https://speed.cloudflare.com/__up -w "%{speed_upload}\n"
   记下这个数字（单位 bytes/s）。没有这个对照就无法区分「并发无效」和「带宽就这么大」。

3. 跑基准（会自己读 uinfo 选 block 大小：SVIP 32 MiB / 其他 4 MiB）：
   node test/bench-concurrency.mjs --clean
   node test/bench-concurrency.mjs --size 128 --only 1
   node test/bench-concurrency.mjs --size 128 --only 2,4,8
   跑完用 node test/bench-concurrency.mjs --clean 清理测试对象。

4. 判据：
   - 并发 4 相对串行 ≥ ×1.6  → 瓶颈已从带宽转到 RTT/请求开销，值得做并发；
   - 仍停在 ×1.2 附近       → 依旧带宽受限，维持串行。

5. 顺手验证 gapMs。gapMs 是每卷之间 sleep 600ms（lib/upload.js:466，**百度后端现已为 0**），本来是给邮件后端
   防垃圾邮件判定的，百度没有这个约束，属于纯损失。用 100 MiB 随机数据打包成多卷时观察
   总耗时里有多少是在 sleep —— 或者直接数卷数：卷数 × 600ms 就是白等时间。

报告格式：本机裸上行 X MiB/s；百度串行 X MiB/s；并发 2/4/8 分别 X / X / X MiB/s；
相对串行 ×X / ×X / ×X；结论（值得做 / 维持现状）；以及建议的并发数上限。

约束：不要改 lib/ 下任何文件，只跑 test/bench-concurrency.mjs。这个脚本已经踩过的坑都写在
文件头注释里了（每组必须换文件名避免 rtype=3 秒传命中、locateupload 要读 host 字段而不是
servers、ensureDir 要从第 2 段开始因为 /apps 是系统目录），照着用即可。
````

## 10. 2026-12-02 换机复测：上传并发（结论不变，但比原来更硬）

§3 的实测是在上行 4–5 MiB/s 的机器上做的。换到新机器后按 §9 的 prompt 完整复测了一遍。

**环境**：SVIP（`vip_type=2`，block 32 MiB）；1.0 GiB 随机不可压缩数据（32 个 block）；
内存 63 GiB（旧机器只有 5 GB 可用）；测试目录 `/apps/SyncShuttle/Testing-bench`。

| 并发 | 上传耗时 | 速率 | 单块均值 | 最快 / 最慢 | 相对串行 |
|---|---|---|---|---|---|
| 1 | 99 713 ms | 10.27 MiB/s | 3 112 ms | 2 350 / 3 931 | ×1.00 |
| 2 | 90 380 ms | 11.33 MiB/s | 5 628 ms | 3 609 / 11 364 | ×1.10 |
| 4 | 90 473 ms | 11.32 MiB/s | 11 020 ms | 5 853 / 24 410 | ×1.10 |
| 8 | 91 056 ms | 11.25 MiB/s | 21 334 ms | 12 775 / 43 799 | ×1.10 |

**结论：仍是 ×1.10，远低于 §7 的 ×1.6 判据 → 维持串行，与 §5 一致。**

新机器带宽确实大得多（串行 10.27 vs 旧机器 4.67 MiB/s，翻倍），但**并发收益反而更低**
（1.10 vs 原来的 1.19）：链路更宽、串行本身已接近打满，能挤出的余量更少。

单块耗时随并发严格线性膨胀（3 112 → 5 628 → 11 020 → 21 334 ms，即 1.8× / 3.5× / 6.9×），
是教科书式的「请求在队列里排队」，不是服务端限流。并发 8 单块最慢 43.8 秒，收益归零。

### 10.1 对 §7 方法的一处修正（重要）

§7 要求「先把本机上行实测出来（Cloudflare 对照）」。这次做了，但发现**它只适合确定带宽量级，
不适合判断并发趋势**：

| 并发 | 裸上行总吞吐（16 MiB × N） |
|---|---|
| 1 | 5.7 – 7.1 MiB/s |
| 2 | 6.7 – 14.0 MiB/s |
| 4 | **3.6 – 3.9 MiB/s（×0.6–0.7）** |
| 8 | 4.9 – 6.2 MiB/s |

裸上行并发 4 反而掉到 ×0.6，与百度侧 ×1.10 相悖。原因是 `speed.cloudflare.com/__up` 是单端点，
多路 TCP 会互相挤占、还叠加国际链路波动。**判据只应以百度侧数据为准，裸上行只用来确认「带宽不是瓶颈」**。

---

## 11. 下载并发：卷级可行（×2.67），单文件 Range 必须禁用

上传侧维持串行，但**下载侧是可以并发的**——这是本轮新测出来的，与 §5 的上传结论不冲突。

先澄清一个容易搞混的点：`lib/download.js` 的卷循环是 `for (const vol of version.volumes) await ...`，
**逐个 await，完全串行**。而两个后端的并发空间完全不同：

| 后端 | `volumeBytes` | 卷级并发 | 单文件内 Range 并发 |
|---|---|---|---|
| baidupan | 1 GiB | ✅ **有效（×2.67）** | ❌ **有害，且会被封** |
| qqmail | 40 MiB | ❌ 受 IMAP 单连接约束 | ❌ 不适用 |

> ⚠️ 一个曾经搞错的说法：不能因为「1 GiB 的测试文件恰好只有 1 卷」就推论「百度不能卷级并发」。
> `volumeBytes` 是**单卷上限**，不是项目总量上限——5 GB 项目就是 5 卷、100 GB 就是 100 卷，
> 并发空间与项目大小成正比。

### 11.1 卷级并发实测（3 卷 × 1 GiB = 3072 MiB）

| 并发 | 耗时 | 速率 | 相对串行 |
|---|---|---|---|
| 1 | 264 553 ms | 11.61 MiB/s | ×1.00 |
| **2** | 99 197 ms | **30.97 MiB/s** | **×2.67** |
| **3** | 99 075 ms | **31.01 MiB/s** | **×2.67** |
| 4 | 119 590 ms | 25.69 MiB/s | ×2.21 |

**峰值在 2–3 路，4 路反而回落到 25.69。**

稳定性复核（序列 3 → 1 → 3 → 1 → 3，用来排除「后面几档命中 CDN 缓存」这个混杂因素）：

| 轮次 | 并发 | 速率 |
|---|---|---|
| 1 | 3 | 31.67 MiB/s |
| 2 | 1 | 19.45 MiB/s |
| 3 | 3 | 28.67 MiB/s |
| 4 | 1 | 16.56 MiB/s |
| 5 | 3 | **74.92 MiB/s** |

**并发 3 恒快于并发 1（1.5×–4.5×），与顺序无关 → 真实并发收益，不是缓存假象。**

注意第 5 轮那个 74.92 MiB/s（≈600 Mbps）：它说明下行带宽很宽，但波动达 2.6 倍，
**规划时应按保守值 30 MiB/s 估算，把 72 当作乐观上限**。

### 11.2 单文件 Range 并发：慢 3 倍，且 ≥4 路会撞防盗链

1 GiB 单文件：

| 方式 | 耗时 | 速率 | 相对整包 |
|---|---|---|---|
| 整包 GET | 35 562 ms | **28.79 MiB/s** | ×1.00 |
| Range 16MiB × 并发 1 | 96 006 ms | 10.67 MiB/s | **×0.37** |
| Range 16MiB × 并发 2 | 39 547 ms | 25.89 MiB/s | ×0.90 |
| Range 16MiB × 并发 4 | — | — | ❌ 第 12/64 块失败 |
| Range 16MiB × 并发 8 | — | — | ❌ 第 12/64 块失败 |

**仅仅「用了 Range」就慢 3 倍**（并发 1 = 10.67 vs 整包 28.79）。每个 Range 请求都要重建连接、
独立开 TCP 流，而整包 GET 是一条长连接持续灌数据。并发 2 也只追到整包的 90%。

> 这与 `baidu-pan-live-test-results.md` §4 的旧结论一致（当时整包 5.50、分块并发 3.82，慢 30%）。
> 但因为新机器带宽更大，这个劣势反而更明显（×0.37 vs 当年 ×0.70）。

### 11.3 `errno=31326` 到底是什么（本轮查清的）

失败响应原文：

```json
{"error_code":31326,"error_msg":"user is not authorized, hitcode:102"}
```

这是**防盗链**错误码，**不是限流**（限流是 `20012 / 31034 / 9013`）。逐一排除的假设：

| 假设 | 实验 | 结果 |
|---|---|---|
| dlink 时间失效 | 同一 dlink 在 T+0/30/60/90/120 s 各发一次 | ❌ 全部 206，120 秒仍可用 |
| 请求次数上限 | 同一 dlink 连发 24 次 1 MiB Range | ❌ 24/24 成功 |
| 累计字节阈值 | 同一 dlink 连下 1280 MiB 整包 | ❌ 5/5 成功 |
| 分块大小影响 | 并发 4 ×（1/4/8/16/32 MiB）单轮 | ❌ 各档都成功 |
| **瞬时请求速率** | 并发 4 冲到第 12 块失败后，**用同一 dlink 立刻单请求重试** | ✅ **立即成功** |

决定性证据是最后一行：**失败后同一个 dlink 立刻就能用**。所以不是额度用尽，
而是短时并发请求太密被 CDN 的反爬拦了，速率一降就恢复。

补充观察：失败点反复出现在「前 11–12 块」，而 2×16 MiB 那档完整跑完 64 块——**越快越早撞墙**。

### 11.4 实现（本次提交）

按上面结论，只开**卷级**并发，上限由 adapter 声明：

- `lib/storage/adapter.js` 契约新增**可选**属性 `downloadConcurrency`（缺省 = 1 = 串行，行为不变）
- `lib/storage/baidupan.js` 声明 `downloadConcurrency: 3`
- `lib/storage/qqmail.js` **不声明**（=1）：一条 IMAP 连接同一时刻只能选中一个文件夹、
  持一把 mailbox lock（`lib/mail.js` 的 `holdingLock` 不可重入断言），
  并发读多封必须开多条 IMAP 会话，每条都要 TLS 握手 + SELECT，成本远高于收益
- `lib/download.js` 的卷循环改为**有上限的 worker 池**：
  - `concurrency <= 1` 时走原来的串行分支，执行顺序与报错时机完全不变
  - 失败即停止领取新任务，但等待在途请求落地后再抛第一个错误（Node 无取消语义）
  - 进度 `percent` 改成**只增不减**（并发下完成顺序不确定，否则进度条会来回跳）
  - 合并仍按 `index` 升序（`localVolumes.sort` 原逻辑不动）

**并发不放松任何校验**：每卷仍各自走「读 → 重算 SHA-256 → 比对字节数 → 落盘 → 写 `.ok`」，
任一卷失败整次中止、已下好的卷留在 `tmp/fetch` 供续传。

回归测试 `test/download-concurrency.mjs`（19 项，离线）覆盖：真并发（在途峰值 = 3）、
未声明时严格串行（峰值 = 1）、并发下哈希不符仍中止且不触碰目标目录、续传零次 get、
乱序完成但合并顺序正确（逐文件内容比对）。

### 11.5 明确不做

- **不做单文件 Range 并发**：慢 3 倍，且 ≥4 路撞 31326。整包 GET 已是最优路径。
- **不把 `downloadConcurrency` 做成配置项**：安全上限由后端决定。百度 4 路就开始劣化并触发反爬，
  QQ 邮箱根本不适合并发——开放给用户调只会制造误配置。
- **不做「遇到 31326 自动退化为串行」**：既然不采用 Range 并发，正常路径不会碰到它；
  若将来真要做，必须先让 `fetchByUrl` 识别 `error_code` 再降级（现在它会抛 `BAIDU_DOWNLOAD_FAILED`）。

---

## 12. 相关文档

- `docs/baidu-pan-adapter-requirements.md` —— adapter 落地需求、TC-1（1 GiB 分卷决策）、TC-1a（重试粒度）、TC-2（内存放大）
- `docs/baidu-pan-live-test-results.md` —— 真实接口实测数据，含 list/filemetas/delete 的边界
- `docs/design-spec-v0.2.md:482`、`:769` —— 「百度忽略 gapMs」的原始设计结论（**现已落地实现**，见 §6）
- `test/bench-concurrency.mjs` —— 上传并发基准（诊断脚本，不在回归套件）
- `test/download-concurrency.mjs` —— 下载并发的**离线回归**（19 项，在套件内）

