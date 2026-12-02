# 上传并发优化 TODO（百度网盘 adapter）

状态：**暂缓**。已实测并发收益上限约 19%，不值当前代价。等换到上行带宽更大的机器再复测。

记录日期：2026-12-01
实测机器：本机（上行约 4–5 MiB/s）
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

## 10. 相关文档

- `docs/baidu-pan-adapter-requirements.md` —— adapter 落地需求、TC-1（1 GiB 分卷决策）、TC-1a（重试粒度）、TC-2（内存放大）
- `docs/baidu-pan-live-test-results.md` —— 真实接口实测数据，含 list/filemetas/delete 的边界
- `docs/design-spec-v0.2.md:482`、`:769` —— 「百度忽略 gapMs」的原始设计结论（**现已落地实现**，见 §6）
