# 百度网盘 Adapter 需求文档

> 状态：**需求冻结，待落地**。**2026-11-30 已完成全部关键闸门实机实测** →
> 结果见 [baidu-pan-live-test-results.md](baidu-pan-live-test-results.md)。
> 四条闸门全部通过，方案可行；配额实测为 **1.4 万次/小时**，不是文档说的 10 次/小时。
> 本文档是给新会话直接实施用的，**自包含**——不依赖任何历史对话。
> 前置调研见 [baidu-pan-api-research.md](baidu-pan-api-research.md) 与 [baidu-pan-adapter-feasibility.md](baidu-pan-adapter-feasibility.md)。

---

## 0. 背景与目标

`dsh-sync-shuttle` 现有唯一存储后端是 `qqmail`（QQ 邮箱 IMAP）。
目标：**新增 `baidupan` 后端**，让用户可以用自己的百度网盘（含 SVIP）作为中转存储。

已有架构（见 [adapter-refactor.md](adapter-refactor.md)）：

```
核心流程  upload / download / manifest / config-store
   │      只认 adapter 契约
   ▼
租约层    lib/lease.js（重试、排队、心跳、陈锁判定、nonce 校验）
   │      只认 lock* 四个原语
   ▼
适配层    lib/storage/{qqmail,baidupan}.js
   ▼
传输层    lib/{mail,http}.js
```

**核心流程一行都不用改**——这是本次工作的前提，也是验收标准之一。

---

## 1. 已完成的前置验证（不要再重测）

| 结论 | 证据 | 影响 |
|---|---|---|
| **多条 token 链可并存** | 同一 AppId 下 A/B 两条 `access_token` 同时有效 | 「两台不同时开机」的架构冲突**不成立**，方案可行 |
| **`refresh_token` 可重复使用** | 同一 RT 连续用两次均成功（非官方文档所述的严格一次性） | 崩溃窗口风险低；每台机器各存自己的 RT 即可 |
| **跨模式签发也能并存** | A 用设备码、B 用授权码，互不干扰 | 授权方式可自由选择 |
| **设备码模式不能绕过 RT 一次性** | 该页关于 RT 的表述与授权码模式**逐字相同** | 它只解决「免浏览器授权」，不解决凭据轮换 |
| **部分加密无效** | ZIP 魔数 `PK\x03\x04` 有 N 个（N=文件数）散落各卷；文件名每个出现 2 次（本地头 + 中央目录） | 只加密首卷/尾卷/加前缀字节**全部无效**，必须整包加密 |
| **内存放大根因已定位且已验修复** | `VolumeSlicingWriter` 每卷 concat 两份整卷 → 峰值 ≈ 2× 单卷；改为直接写 fd 后增长恒定为 ~60 MiB | 解锁大分卷（打包侧） |
| **deflate 是不压缩数据的瓶颈** | level 6 只有 66 MiB/s，level 0 有 1162 MiB/s（17×），体积仅差 0.01 MiB | 大分卷必须配「跳过压缩」否则极慢 |
| **AES-256-GCM 很快** | 加密 1503 MiB/s / 解密 1546 MiB/s，体积膨胀 0% | 加密不是性能瓶颈 |

测试账号 `vip_type=0`（普通用户），SVIP 特权**尚未验证**，见 §3 闸门 5。

---

## 2. 闸门状态（2026-11-30 全部实测完成）

**四条闸门全部通过。** 详细数据见 [baidu-pan-live-test-results.md](baidu-pan-live-test-results.md)。

| # | 闸门 | 结果 | 实测数据 |
|---|---|---|---|
| **1** | 频率配额 | ✅ **通过** | 串行 60 次 × 2s 全成功；**并发 100 次零失败，4 次/秒 ≈ 1.4 万次/小时**。不是 10 次/小时 |
| **2** | dlink 下载 | ✅ 通过 | Range 返回 **206**，`Content-Range` 正确；UA **不强制**（node/curl 也 200） |
| **4** | `rtype=3` 覆盖 | ✅ 可用 | 同名路径重复 create 成功 |
| **5** | SVIP 特权 | ✅ **确认生效** | `vip_type=2`，**32 MiB block 被接受**（40 MiB 文件切 32+8 两块上传成功） |

> 编号跳过 3 是历史原因：原「闸门 3 = 令牌能否多链并存」已实测通过，移入 §1；
> 编号不重排，以免与之前的讨论记录对不上。

### 配额不再是风险，新瓶颈是带宽

实测上行 **4–5 MiB/s**、下行 **2.04 MiB/s**。传 1 GiB 约需 3.5 分钟——
**这是现在的真实瓶颈**，配额反而有巨大余量（1.4 万次/小时 vs 259 次/GiB）。

### 实测推翻/修正的 5 个认知（实施时必须按实测来）

| 项 | 文档/原设计 | **实测** |
|---|---|---|
| `filemetas` 返回字段 | `list` 数组 | ⚠️ **`info` 数组** |
| `filemanager` 参数位置 | 未明说 | ⚠️ **`opera`/`async` 必须在 query**，`filelist` 在 body。放错位置报 `errno=2` |
| 云端 md5 | 「可用于校验」 | ⚠️ **连 32 位 hex 都不是**（实测含字母 `i`），**完全不可用于校验** |
| `/apps/{appname}` 限制 | 「只能访问该目录」 | ⚠️ **只约束写操作**；`list` 能列全盘（实测 `/` 下 283 个目录） |
| UA 强制 | 「必须 `pan.baidu.com`」 | ⚠️ 实测不强制，但**仍应固定发送** |

补充：`20012`（访问超限）、`31034`（命中频控）、`9013`（上传频率控制）是三个不同的限流信号，
实测**均未触发**。

---

## 3. 功能需求

### FR-1 契约实现（必需）

在 `lib/storage/baidupan.js` 实现 [lib/storage/adapter.js](../lib/storage/adapter.js) 的 13 个方法。

| 方法 | 百度映射 | 说明 |
|---|---|---|
| `open()` / `close()` | 无状态 | HTTP 无长连接，`close()` 空实现 |
| `ping()` | `GET /rest/2.0/xpan/nas?method=uinfo` | 顺带取 `vip_type`，决定 block 大小 |
| `put({collection,key,meta,body})` | `precreate` → `locateupload` → `superfile2`×N → `create` | 不返回 ref，不承诺可读 |
| `get({collection,ref})` | `list` 拿 `fs_id` → **`filemetas`（读 `info` 字段）** 拿 dlink → GET | 必须带 `User-Agent: pan.baidu.com`（虽不强制但固定发送）；dlink **不含 token，需手动拼** |
| `list({collection})` | `GET /rest/2.0/xpan/file?method=list&dir=...` | `server_mtime` → `createdAtMs`；**`errno=-9` 当空数组**（目录未创建）；**必须用 `start` 翻页**，见 FR-3a |
| `remove({collection,refs})` | `POST filemanager?**opera=delete&async=0 在 query**`，`filelist` 在 body | ⚠️ 参数位置错了报 `errno=2`；批量，按**路径**；**必须分批**，见 FR-3a |
| `lockTryCreate` | lock 目录下 `create`+`isdir=1`+`rtype=0` | 冲突即失败 = 原子创建 |
| `lockInspect` | `list` 锁目录，目录名 + `server_mtime` | 必须回传 `serverTimeMs` |
| `lockRenew` | 删旧目录 + 建新目录 | 非原子，靠 nonce 回读兜底 |
| `lockRelease` | `filemanager?opera=delete` | **nonce 不符绝不删** |
| `capacity()` | `GET /api/quota` | 返回整账号容量，**`exact: true`**（`/api/quota` 对第三方应用可用，实测返回真实 total/used/free） |

契约三条硬性要求必须满足（详见 adapter.js 头注释）：

1. **meta 随每个对象走** —— 用旁挂 sidecar，每个分卷一份完整版本清单
2. **`lockInspect()` 必须回传服务器时间** —— 用 `server_mtime`（秒级）
3. **`ref` 只在一次会话内有效，不得跨会话持久化** —— 用绝对路径作为 ref

### FR-2 目录布局（必需，与 qqmail 不同）

平台规定第三方应用**只能有一个** `/apps/{appname}` 目录。qqmail 用的是三个平级目录，百度必须嵌套：

```
/apps/{appname}/
├── data/       ← collection: 'data'
├── config/     ← collection: 'config'
└── lock/       ← 锁（不占 collection）
```

测试隔离沿用现有语义：生产用 `data`/`config`/`lock`，测试用 `Testing-data`/`Testing-config`/`Testing-lock`。

### FR-3 meta 载体（必需）

百度网盘的文件**没有元数据槽**，按契约里给 SMB 预留的办法，用旁挂 sidecar：

```
/apps/{appname}/data/<versionId>.zip.001        ← 分卷本体
/apps/{appname}/data/<versionId>.zip.001.meta.json  ← 该卷的 meta
```

**关键要求**：`meta.json` 里必须放**完整**版本清单（`volumes` 数组，含每卷 index/bytes/sha256），
不是只放这一卷的。这样删到只剩 1 卷仍知道该有几卷——这是「护栏 3」。

sidecar 本身很小（几 KB），用**单步上传**（`method=upload`，上限 2 GB），不要走四步流程。

### FR-3a 列表与批量接口的边界（必需，2026-11-30 实测）

三个边界都反直觉，且都会造成**静默数据问题**而非报错：

#### 1. `list` 不翻页会静默丢卷

`list` **忽略 `limit`**（在 283 条的目录上测 1/2/5/100/1000，返回条数全是 283），
且**不返回 `has_more` / `cursor`** —— 那是 `listall` 的字段，文档混在一起写了。

只发一次请求就拿全的假设只在对象数少于返回上限时成立，超了**静默丢尾**，
表现为「卷莫名其妙少了」而不是报错。

唯一可靠的模式是 `start` 递增，靠"本页条数是否达到阈值"判断有无下一页：

```js
let start = 0;
for (;;) {
  const page = await list(dir, start, 1000);
  all.push(...page);
  if (page.length < 1000) break;  // 短页即末页
  start += page.length;
}
```

正常目录（对象数 < 1000）只发 1 次请求，无额外开销。

#### 2. `filemetas` 批量最多 100 个 fs_id

| 个数 | 结果 |
|---|---|
| 100 | ✅ |
| **101** | ❌ `errno=3`（参数错误），HTTP 仍 200 |
| 450 | ❌ HTTP 414 Request-URI Too Large |

**阈值是 id 个数，不是 URL 长度**：101 个时 URL 才 2091 字节就已失败。
两个附带坑：**重复 id 会被去重**（10 个相同 id 只回 2 条，测上限必须用不同 id）；
**空数组 `fsids=[]` 返回 `errno=2`**（必须先短路）。

#### 3. `remove` 必须分批，不能一次提交全部路径

40/52/72 个路径都成功过，**没找到硬上限**，但真实遇到过一次 52 个路径的
**HTTP 500**（响应体是 nginx 的 HTML 错误页，非 JSON），原样重试即成功。

问题在于：一次提交全部路径时，一次偶发 500 会让整个清理失败、**旧版本永远删不掉**。
所以按 20 个一批 + 单批重试一轮，失败只跳过该批不连累其它批。

返回值必须只数**确实删掉的分卷**（从响应 `info[].path` 取集合比对），
不能把 `<分卷>.meta.json` 也算进去——否则 `removed` 虚高。

#### 4. 请求数：不要每卷读一次 sidecar

`readSidecar()` 如果内部再 `list` 一次目录，N 卷的 `list()` 就是 `1 + 3N` 次请求
（1 list + N filemetas + N dlink）。26 卷 79 次、100 卷 301 次，卷数一多就撞配额。

**优化依据**：`put()` 往每份 sidecar 里写的 `volumes` 是**完整**卷清单，
所以同版本 N 份 sidecar 除 `savedAtMs` 和 `volume` 外完全相同
→ 只读**最低 index 那卷**就能重建全部卷的 `bytes` / `sha256`。

护栏 3 不受影响：`remove()` 是「分卷 + 自己的 sidecar」同删，剩下任一卷都带自己的 sidecar，
按最低 index 读不会落空；真的一份都读不到时才退化为最小 meta（`total: 0`）让上层报缺卷。

配合批量 `filemetas`，实测请求数变为**恒定 3 次**（1 list + 1 批量 filemetas + 每个版本 1 份 sidecar）：

| 卷数 | 改造前 | 改造后 |
|---|---|---|
| 1 | 4 | **3** |
| 26 | 79 | **3** |
| 100 | 301 | **3** |

### FR-4 令牌管理（必需）

**实测结论（2026-11-30）**：

- **首次授权必须手动**（设备码 / 授权码都需真人在浏览器确认），这一步无法自动化，是设计使然
- **续期完全自动**：`grant_type=refresh_token` 纯 HTTP，实测 196 ms，无需任何交互
- **刷新有频率限制**：连续第 3 次刷新触发 `Trigger security policy`，等 180 s 仍未解除
  → **必须惰性刷新，禁止每次请求前都刷**
- **旧 refresh_token 刷新后仍可用**（可复用），所以两台机器可各自持有独立 rt

实现要求：

1. **惰性刷新**：只在 `accessTokenExpiresAt - now < 3 天` 时刷新（30 天有效期，提前 3 天足够）
2. **硬性保险**：记录 `lastRefreshAt`，24 小时内不重复刷新
3. **刷新成功后立即原子写盘**（复用 [lib/util.js](../lib/util.js) 的 `writeFileAtomic`），
   防「服务端已轮换、客户端未收到」窗口
4. **刷新失败不要重试**（重试会加重风控）——直接报错，提示用户在设置页重新授权
5. 每台机器**独立保存自己的** `refresh_token`（多链并存已验证，无需互相搬运）
6. 凭据放 `$DSH_HOME/sync-shuttle/credentials.json`（权限 600），**绝不进 `cordis.patch.yml`**
7. 需要保存：`appKey`、`appSecret`、`accessToken`、`refreshToken`、`accessTokenExpiresAt`、`lastRefreshAt`

### FR-5 配置项（必需）

`lib/settings.js` 的 `PRESETS` 是邮箱服务商表，百度需要另一套字段：

```yaml
storageKind: baidupan
# 百度专用
appName: ''            # /apps/{appName}，即创建应用时填的应用名称
appKey: ''             # 控制台「凭证」页（放 credentials.json 更好）
# 通用
capacityBytes: 0       # 0 = 用 quota 接口真实值
readOnly: false
```

### FR-6 UI（必需）

`client/client.js` 设置页要按 `storageKind` 分支：

| 后端 | 设置页展示 |
|---|---|
| qqmail | 现有「邮箱地址 + 授权码」 |
| baidupan | **OAuth 授权流程**（不是填授权码）：显示设备码或授权链接，用户完成授权后回填 |

必须包含「前往百度授权」按钮 + 设备码/用户码展示（设备码模式免浏览器，体验更好）。

### FR-7 容量与删除的特殊处理（必需）

**百度删文件进回收站，容量不释放**，且**文档没有彻底删除接口**。
这与 qqmail「删信即释放」语义不同，必须处理：

- `remove()` 成功后，UI 明确提示「已移入网盘回收站，需手动清空才真正释放空间」
- `capacity()` 的 `note` 不能沿用 QQ 那套文案，要单独写
- 容量满时（`errno -10`）给出明确指引，不要让用户对着「本插件占用很小」的数字困惑

---

## 4. 技术约束

### TC-1 `volumeBytes` 统一取 1 GiB（普通用户与 SVIP 不分档）

**先纠正一个容易搞反的因果关系**：请求数主要由 `总字节 / block 大小` 决定，
`volumeBytes` 只贡献**每卷固定开销**（precreate + create + sidecar ≈ 3 次）。
而普通 ↔ SVIP 的 block 差异是 **8 倍**，量级远大于卷大小的影响。

两个杠杆必须分开看：

| 杠杆 | 作用 | 影响幅度 |
|---|---|---|
| block 大小（4 MiB / 32 MiB） | 减少 `superfile2` 分片请求数 | **主导**，8× |
| `volumeBytes` 调大 | 减少分卷数 → 省每卷 3 次固定开销 + sidecar 数 | 次要，普通用户 ~22%，SVIP ~73% |

传输 **1 GiB**（= 1073741824 B）数据。每卷固定开销 = precreate 1 + create 1 + sidecar 1 = 3 次
（`locateupload` 一次运行只需 1 次，可缓存复用，不计入每卷）：

| 组合 | 分卷数 | 分片请求 | 固定开销 | 合计 |
|---|---|---|---|---|
| 普通用户 · 1 GiB 卷（4 MiB block） | 1 | 256 | 3 | **259** |
| SVIP · 1 GiB 卷（32 MiB block） | 1 | 32 | 3 | **35** |
| 普通用户 · 40 MiB 卷（4 MiB block） | 26 | 256 | 78 | **334** |
| SVIP · 40 MiB 卷（32 MiB block） | 26 | 51 | 78 | **129** |

> **注意 SVIP 那一行的 51 而不是 52**：40 MiB = 41.94 MB，不是 32 MiB 的整数倍。
> 前 25 卷每卷 `ceil(41.94/32) = 2` 块 = 50 块，最后一卷只剩 24 MiB = 1 块，共 51 块。
> 更关键的是那 26 个「第 2 块」各自只有 8 MiB 数据，却各占**一整次** `superfile2` 请求——
> 配额按请求数计费，这种半空块纯亏。这是小卷在百度侧独有的额外损失，qqmail 没有
> （那边 1 卷 = 1 封邮件，不存在块对齐）。
> 普通用户的 40 MiB 恰好是 4 MiB 的 **10 倍整**，所以**没有**块浪费，这也解释了
> 为什么普通用户放大卷只省固定开销那点（334 → 259）。
>
> 结论：**`volumeBytes` 取 block 大小的整数倍**很重要。1 GiB 配 4 MiB / 32 MiB 天然对齐。

> ⚠️ **更正**：本文档早期版本写过「百度瓶颈是调用次数所以卷要大」，只说对了一小半。
> **配额问题靠调卷大小解决不了，只能靠调 block 大小解决**；而 block 大小由 `vip_type` 决定，
> 所以 `vip_type` 仍然要查——但目的是选 block，不是选卷。
>
> 看表可知：普通用户放大卷只省 **75 次（334→259，22%）**，SVIP 省 **94 次（129→35，73%）**。
> 绝对值相近（75 vs 94），但 SVIP 基数小所以比例悬殊。两者在「10 次/小时」面前都不够看。
>
> **另一点**：SVIP 下 40 MiB 卷的第 2 块只有 8 MiB（41.94 − 32），
> 却要占满**一整次** `superfile2` 请求。配额货币是「请求数」不是「字节数」，
> 所以这种「半空块」纯亏——1 GiB 卷配 32 MiB block 无此问题（每块都是满 32 MiB）。

**决策：`volumeBytes` 作为 adapter 常量返回 1 GiB，普通用户与 SVIP 一致，不按 `vip_type` 分档。**

理由：
- 只有在「1 GiB 卷 + 全用 4 MiB block」这个组合下，才**完全不需要**在选卷时查 `vip_type`，
  简化了一个必须联网的分支；
- 若真实约束是「上传 10w 次/天」（errno 9013），`100000 / 259 ≈` **386 GiB/天**，够用；
- 若真实约束是「10 次/小时」，259 和 35 都过不了——那么 1 GiB / 2 GiB / 40 MiB 全部无意义，
  **必须先过闸门 1**（§10）。

`vip_type` 的唯一用途：adapter 内部决定 block 大小（`vip_type === 2` 用 32 MiB，否则 4 MiB）。
**且仅当闸门 1 通过后才值得实现**——闸门 1 不过，这个优化没有意义。

**1 GiB 相比 40 MiB 卷的三个真实好处**（都与配额无关，但确有价值）：
- 100 GiB 只有约 100 个对象（40 MiB 时是 2560 个），`listall` 的 `limit` 上限 10000，分页压力小；
- 每个分卷都要一个 `<分卷>.meta.json`，1 GiB 卷把 sidecar 数减到 **1/26**；
- 卷 = block 整数倍 → SVIP 不再出现「8 MiB 数据占一次满请求」的半空块。

**代价见 TC-2（内存）、TC-1a（重试粒度）、TC-1b（小卷边界）。**

### TC-1a 重试粒度变粗（1 GiB 卷的代价）

[lib/upload.js:28](../lib/upload.js#L28) `MAX_RETRY_PER_VOLUME = 3`，重试以**整卷**为粒度。
1 GiB 卷失败一次要重传 256 个 block。这是选 1 GiB 的真实代价，不是选 2 GiB 的论据。

**缓解（百度 adapter 内应实现）**：`precreate` 返回的 `block_list` 就是「还缺哪些 block 的序号」，
重试时只补缺块，不要重传整卷。`create` 成功后 `block_list` 用于确认完整性。

### TC-1b 小卷边界（任何 `volumeBytes` 都要处理）

文档同时写了 `31299 首片<4MB` 和「不支持空文件上传」。归档的**最后一卷**经常只有几百 KB，
四步流程必然失败。

**要求**：`body.length < 4 MB` 时降级走单步上传
`POST https://<UPLOAD_HOST>/rest/2.0/pcs/file?method=upload`（上限 2 GB）。
sidecar（几 KB）同理走这条路径（见 FR-3）。

### TC-2 必须先修内存放大（阻塞项）——**已修复，见 5228d77**

`lib/archive.js` 的 `VolumeSlicingWriter` 旧实现在切片时连续 `Buffer.concat` 两次，
内存增长 ≈ `2.02 × volumeBytes + 75 MiB`（160 MiB → 397 MiB；2048 MiB → **~4222 MiB**）。

**已修复**（提交 `5228d77`「fix(archive): 消除分卷切片的内存放大」）：
按「当前卷剩余空位」切 chunk，`fs.writeSync(fd, buf, offset, take)` 直接落盘，永不构造整卷 Buffer。
实测 16/40/80/160/512 MiB 卷，峰值增长**恒定约 58–63 MiB，与卷大小无关**，
产出仍是合法 zip，且**新旧代码产出分卷逐字节完全相同**（纯内存优化，格式零变化）。

**但传输路径还有 1× 放大未解决（1 GiB 卷 = 峰值 +1 GiB）**，与 `vip_type` 无关：

- [lib/upload.js:388](../lib/upload.js#L388) `const body = await fs.promises.readFile(vol.file);`
  → 整卷读入内存再交给 `storage.put`（契约传的就是完整 Buffer，见
  [lib/storage/adapter.js:45](../lib/storage/adapter.js#L45)）
- [lib/download.js:165-166](../lib/download.js#L165-L166) `storage.get(...)` 拿回整个 content，L205 `fs.writeFileSync(file, content)`
- [lib/storage/qqmail.js:310](../lib/storage/qqmail.js#L310) `if (body.length > adapter.maxObjectBytes)` 也要求先有完整 Buffer

本机实测可用内存 **5115 MB** → 1 GiB 卷可行，**2 GiB 卷很紧张**。这也是取 1 GiB 而非 2 GiB 的直接理由。
（`mergeVolumes` 是流式的，`buildDir` 在 upload 的 finally 里清理，都不构成额外放大。）

### TC-3 必须跳过不可压缩数据的压缩（阻塞项）

**实测**（64 MiB 不可压缩数据）：

| level | 吞吐 | 输出 |
|---|---|---|
| 0（store） | **1162 MiB/s** | 64.01 MiB |
| 6（默认） | 66 MiB/s | 64.02 MiB |

**慢 17 倍，体积只差 0.01 MiB。** 端到端 128 MiB：现状 2372 ms → store 306 ms。

要求：按扩展名/探测决定 `level`：

- **store（level 0）**：jpg/jpeg/png/heic/gif/webp、mp4/mkv/mov/avi、mp3/flac/aac、zip/7z/rar/gz/xz、pdf（部分）
- **deflate（level 6）**：文本/代码/文档等其余

保守做法：先按扩展名白名单跳过常见媒体格式；未识别的不跳过。

### TC-4 加密（可选，但强烈建议）

**为什么需要**：ZIP 的中央目录明文，文件名不加密。实测 `strings` 就能读出全部文件名。
百度有内容管理义务，文件名是第一优先级信号。

**已验证方案**：整包流式 AES-256-GCM。

| 指标 | 实测值 |
|---|---|
| 加密吞吐 | 1503 MiB/s |
| 解密吞吐 | 1546 MiB/s |
| 体积膨胀 | **0%**（仅 16 字节 tag） |
| 解密后哈希 | 与原归档**完全一致** |
| 篡改 1 bit | ✅ 被检出（GCM 认证失败） |
| 最优 chunk | **256 KiB** |

**可行**：不需要落整包，沿用现有流式结构即可。

**必须整包加密**，局部加密全部无效（已实测）：

| 方案 | 魔数 | 文件名 | 数据 |
|---|---|---|---|
| 加前缀字节 | 部分混淆 | ❌ 全暴露 | ❌ |
| 只加密首卷 | ✅ | ❌ 全暴露（尾卷中央目录） | ❌ 67% |
| 只加密尾卷 | ✅ | ❌ 全暴露（本地文件头后 30 字节） | ❌ **100%** |
| **整包加密** | ✅ | ✅ | ✅ |

**密钥分发（用户已决定）**：密钥**同步到远端**，与数据一起存。
用户明确接受其边界：能挡住**自动扫描**，挡不住**针对性人工调查**。

需要在 UI 与文档里如实说明该边界，不得暗示「完全安全」。

> ⚠️ 加密会改变归档格式。若要做，必须处理**向后兼容**：
> 旧版本（无加密）上传的归档要能正常下载解包。
> 现有 [lib/download.js](../lib/download.js#L102-L108) 有 `if (version.encrypted) throw ENCRYPTED_UNSUPPORTED`（旧版 7z 遗留），需要改成真正的解密逻辑。

---

## 5. 数据模型

### meta 结构（沿用契约）

```js
{
  version: {
    project, version, versionId, total,
    archiveBytes, archiveSha256,
    sourceFiles, sourceBytes,
    encrypted, keepPrev,
  },
  volume: { index, bytes, sha256 }
}
```

`validateMeta()` 会校验：8 个 version 字段非空、`archiveSha256`/`sha256` 必须是 **64 位小写 hex**、
`index >= 1`、`total >= 1`。sidecar 里的内容必须能通过这些校验。

**注意 `archiveSha256` 的语义**：如果加加密，这里应存**明文归档**的哈希（解密后比对），
另存密文分卷哈希用于传输校验。

### 分卷命名

沿用现有约定：`<versionId>.zip.001` / `.002` / …

---

## 6. 验收标准

### 必须通过

1. `test/adapters.mjs` 的契约测试对新后端参数化通过（接口形状、常量合理性、meta 校验、租约状态机）
2. **核心流程零改动**：`upload.js` / `download.js` / `manifest.js` / `config-store.js` / `lease.js` 不出现 `baidu` 字样
3. 另开一个 `test/e2e-baidu.mjs`（联网，走 `Testing-*` 目录），跑通：
   抢锁 → 上传 → 回读校验 → 换连接看清单 → 下载镜像 → 多余文件被删 → 清理
4. `tests/` 里现有 294 项测试不回归
5. 生产与测试目录物理隔离（`Testing-` 前缀）

### 必须满足的数据完整性（与 qqmail 同等）

- 校验 A：打包后逐条目重算 CRC32（zip.js 的 `getData()` 不校验 CRC）
- 校验 B：逐卷 SHA-256 + 片数 == `ceil(archiveBytes / volumeBytes)`
- 校验 C：写入后回读，逐卷重算 SHA-256 比对（**强制，不提供跳过开关**）
- 校验 D：逐卷下载后立即比对 SHA-256
- 校验 E：拼回后整包 SHA-256 == `archiveSha256`
- 校验 F：解包后比对文件数与总字节

---

## 7. 风险清单

| 风险 | 影响 | 缓解 |
|---|---|---|
| **闸门 1 配额不足** | 方案不可行 | 先测，不通就转 SMB/对象存储 |
| 删除不释放容量 | 容量会被回收站吃满，撞 `-10` | UI 明确提示；`capacity()` 用 quota 真实值 |
| 只能访问 `/apps/{appname}` | 无法做通用网盘同步 | 设计上接受，只做应用专属目录 |
| 空文件不支持上传 | `.gitkeep` 之类会失败 | 跳过 0 字节文件并记录 |
| 单文件上限 4 GB（普通）/ 20 GB（SVIP）+ block ≤1024 | 超大目录要切多卷 | `volumeBytes` 统一取 **1 GiB**（见 TC-1） |
| 1 GiB 卷重传代价 | 单卷失败要重传 256 个 block | adapter 内按 `precreate` 的 `block_list` 补缺块（TC-1a） |
| 传输路径 1× 内存放大 | 1 GiB 卷 = 峰值 +1 GiB，2 GiB 卷有 OOM 风险 | 取 1 GiB 不取 2 GiB；如需 2 GiB 先改成流式 `put`（TC-2） |
| 尾卷常 < 4 MB | `31299 首片<4MB` / 不支持空文件 | 降级走单步上传（TC-1b） |
| 内容审核 | 违规内容可能被删 → 缺卷 | 清单机制能**检测**并拒绝下载，不会静默损坏 |
| 令牌并发刷新 | 多实例互相踢 | 单点 token 管理；已验证多链并存，风险低 |
| 合规 | 《使用规范》禁止共享会员权益、搭建迁移工具 | 只做「用户同步自己的文件」；不走非官方接口 |

---

## 8. 明确不做

- ❌ 不做通用网盘同步（只做 `/apps/{appname}` 内）
- ❌ 不走非官方接口（BaiduPCS-Go 那类私有接口明确违规，封号风险）
- ❌ 不做多人共享一份 SVIP
- ❌ 不做增量/块级同步（每次全量，与现有设计一致）
- ❌ 不做自动定时同步（全手动）
- ❌ 不预判秒传（官方文档无该接口）

---

## 9. 落地顺序建议

| 步骤 | 内容 | 依赖 | 状态 |
|---|---|---|---|
| **1** | 修 `VolumeSlicingWriter` 内存放大 | 无 | ✅ **已完成**（`5228d77`） |
| **2** | 跳过不可压缩数据的压缩 | 无 | ⏳ 待做（单独分支） |
| **3** | 加密层（整包 AES-GCM） | 步骤 1 | ⏳ 待做 |
| **4** | 百度 adapter 本体 | 步骤 1 | ✅ **已完成**（见下） |
| **5** | UI + 配置项 | 步骤 4 | ✅ **已完成**（见下） |

### 步骤 4 已完成的内容

| 文件 | 说明 |
|---|---|
| [lib/http.js](../lib/http.js) | 百度 HTTP 传输层：errno 归一、令牌惰性刷新、限流退避 |
| [lib/storage/baidupan.js](../lib/storage/baidupan.js) | 13 个契约方法全部实现 |
| [lib/storage/index.js](../lib/storage/index.js) | 工厂登记 `baidupan` |
| [lib/settings.js](../lib/settings.js) | `baiduCredentials()` / `saveBaiduCredentials()` / `clearBaiduCredentials()` |
| [lib/index.js](../lib/index.js) | 按 `storageKind` 分流注入百度凭据 |
| [test/baidupan-adapter.mjs](../test/baidupan-adapter.mjs) | 离线契约测试 **101 项** |
| [test/baidupan-e2e.mjs](../test/baidupan-e2e.mjs) | 真实环境端到端 **51 项** |

**验证结果**：离线全量 597 项 + 真实端到端 51 项，**全部通过**。

### 步骤 4b 已完成：list 请求数优化（`757cae5`）

原实现每卷单独读一次 sidecar，而 `readSidecar()` 内部又 list 一次目录，
于是 N 卷的 `list()` 要发 `1 + 3N` 次请求（26 卷 79 次、100 卷 301 次），卷数一多就撞配额。

三处改动（详见 FR-3a）：

1. **sidecar 按版本读取**——同版本各份 sidecar 除 `savedAtMs`/`volume` 外完全相同，
   只读最低 index 那卷即可重建全部卷的 `bytes`/`sha256`；护栏 3 不受影响。
2. **`filemetas` 批量取 dlink**——按 100 个 fs_id 分批。
3. **`listDir` 用 `start` 翻页**——原来写死 `limit: 1000` 且不翻页，超 1000 对象会静默丢卷（真 bug）。

顺带修 `remove()`：改为 20 个一批 + 单批重试一轮，且返回值只数确实删掉的分卷
（不把 sidecar 计入，否则 `removed` 虚高）。

实测请求数变为**恒定 3 次**：

| 卷数 | 改造前 | 改造后 |
|---|---|---|
| 1 | 4 | **3** |
| 5 | 16 | **3** |
| 26 | 79 | **3** |
| 50 | 151 | **3** |
| 100 | 301 | **3** |

### 实现中踩到并修正的两个真 bug

1. **锁互斥失效**（严重）：最初按 `lock-<nonce>.json` 分文件写锁，
   于是不同机器写不同文件名、永不冲突，锁完全失效。
   → 改为**固定单一文件名** `lock.json`，互斥才成立。

2. **令牌刷新死锁**：24h 保护逻辑写成「距上次刷新 <24h 就跳过」，
   把「token 临期必须刷新」也挡住了，导致永远刷不成。
   → 改为只有「token 仍健康（未进刷新窗口）」时才受 24h 保护。

### 步骤 5 已完成的内容

| 文件 | 说明 |
|---|---|
| [lib/baidu-auth.js](../lib/baidu-auth.js) | 设备码授权会话（10 分钟 TTL），`startDeviceAuth()` / `pollDeviceAuth()` |
| [lib/web-rpc.js](../lib/web-rpc.js) | `baidu.authStart` / `baidu.authPoll` / `baidu.authClear` / `baidu.tokenStatus` / `baidu.saveApp` / `baidu.appStatus` / `storage.switch` / `storage.status` |
| [lib/settings.js](../lib/settings.js) | 运行期覆盖 `runtime-override.json`（白名单只允许 `storageKind` / `baiduAppName` / `folderPrefix`） |
| [client/client.js](../client/client.js) | `BaiduAuthCard`（用户码+秒表+轮询）、`AppKeyForm`、`StorageCard`（设置页最上） |

两个设计决定：

1. **运行期切换后端**：adapter 从「构造时固定的变量」改为可替换引用（`lib/index.js` 的 `storage()`），
   重建失败时保留旧 adapter 并回滚配置——宁可继续用旧后端，不让插件整体不可用。
2. **AppKey 存 credentials.json 而非环境变量**：`process.env` 改动只影响当前进程、重启即丢；
   `setx` 需重启 DSH 才继承且凭据明文进注册表。存文件（权限 600）立即生效、持久、已被 .gitignore 挡住。
   环境变量仍保留为**回退来源**（优先级低于文件）。

> **注意步骤 1 只解决了打包侧**。传输路径还有 1× 放大（TC-2 末段），
> 所以「步骤 1 已完成」并不等于「2 GiB 卷可以放心用」——要上 2 GiB 得先把 `put`/`get` 改成流式，
> 而 `put`/`get` 是**契约的一部分**（[lib/storage/adapter.js:45](../lib/storage/adapter.js#L45)
> 传完整 Buffer），改它等于改契约，影响 qqmail 后端。所以本轮明确**不为百度改契约**，取 1 GiB。

---

## 10. 给实施者的第一件事

**先跑闸门 1**，零代码，半天。

探测脚本已就绪：`test/_baidu-gate.mjs`（在 `.gitignore` 的 `_*.mjs` 规则内，不提交）。
**全程只读**（只调 `uinfo` / `quota` / `list` / `listall` / `meta` / dlink 下载），
不做任何 `precreate` / 上传 / 删除。

```powershell
# 1) 给 token（二者任一）
$env:BAIDU_ACCESS_TOKEN  = "..."     # 已有 token，最省事
# 或
$env:BAIDU_APP_KEY       = "..."
$env:BAIDU_APP_SECRET    = "..."
node test/_baidu-gate.mjs auth       # 授权码模式换 token，落盘到 tmp-baidu-gate/token.json

# 2) 闸门 1：频率配额
node test/_baidu-gate.mjs probe                 # 默认 20 次、间隔 6s
node test/_baidu-gate.mjs probe --count=60 --interval=2   # 加压试探真实上限

# 3) 闸门 5 + 容量 + 分页
node test/_baidu-gate.mjs quota

# 4) 闸门 2：dlink 下载与 Range
node test/_baidu-gate.mjs download --path=/apps/<appname>/somefile.bin
```

### 结果怎么读（重要）

脚本会**区分「限流」和「其它错误」**，只有 `20012 / 31034 / 9013 / 20011` 才算配额信号：

| 输出 | 含义 |
|---|---|
| 「N 次全部成功」 | 不是 10 次/小时 → **闸门 1 通过**，可继续加压 |
| 「第 ≤10 次被限流」 | 10 次/小时量级确认 → 闸门 1 **不通过**，方案需重新设计 |
| 「第 N(>10) 次被限流」 | 有上限但不是 10 次/小时，按次数与间隔估算窗口 |
| 「**探测无效**：errno=-6 / 31045」 | token 失效，**不是配额结论**，重跑 auth |
| 「**探测无效**：errno=20013」 | 应用无该接口权限，需上线审核 |
| 「**探测无效**：errno=20020」 | 路径越界，`--dir` 只能是 `/apps/{appname}` |

⚠️ 最容易踩的坑：早期版本的脚本把「token 无效」误判成「配额不足」，
会得出**完全相反**的结论。现在这类 errno 一律走「探测无效」分支，不下配额结论。

`quota` 命令还顺带验证两件事：
- **`/api/quota` 对第三方应用是否可用**（不可用则 `capacity()` 只能退回手填基线，与 qqmail 同构）；
- **`listall` 的返回字段**，确认 `md5` 是「云端哈希」而非真实 MD5。

`download` 命令对 dlink 发三次请求（HEAD+正确 UA / HEAD+错误 UA / Range），
用来判断：UA 校验是否强制、是否支持断点续传、大文件是否被拦。

> token 获取与多链验证脚本 `test/_baidu-oauth.mjs` 也在，支持 `auth A --device` / `run` / `whoami`。
> 其中 `run` 跑的多链矩阵**已经跑过并通过**，不需要重跑。

闸门 1 不通 → 本文档后半部分作废，转而评估 SMB 或对象存储。
闸门 1 通过 → 按 §9 顺序开工。
