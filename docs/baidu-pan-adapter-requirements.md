# 百度网盘 Adapter 需求文档

> 状态：**需求冻结，待落地**。
> 本文档是给新会话直接实施用的，**自包含**——不依赖任何历史对话。
> 前置调研与实测证据见 [baidu-pan-api-research.md](baidu-pan-api-research.md) 与 [baidu-pan-adapter-feasibility.md](baidu-pan-adapter-feasibility.md)。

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
| **内存放大根因已定位且已验修复** | `VolumeSlicingWriter` 每卷 concat 两份整卷 → 峰值 ≈ 2× 单卷；改为直接写 fd 后增长为 0 | 解锁大分卷 |
| **deflate 是不压缩数据的瓶颈** | level 6 只有 66 MiB/s，level 0 有 1162 MiB/s（17×），体积仅差 0.01 MiB | 大分卷必须配「跳过压缩」否则极慢 |
| **AES-256-GCM 很快** | 加密 1503 MiB/s / 解密 1546 MiB/s，体积膨胀 0% | 加密不是性能瓶颈 |

测试账号 `vip_type=0`（普通用户），SVIP 特权**尚未验证**，见 §3 闸门 5。

---

## 2. 未决闸门（落地前必须先测）

这四条文档没给确定答案。**任何一条不通，需求要改**。

| # | 闸门 | 怎么测 | 不通的应对 |
|---|---|---|---|
| **1** | 「个人使用」应用的实际频率配额 | 连调 20 次 `list`，看第 11 次是否 `errno 20012` | 若真是 10 次/小时 → **方案不可行**，转 SMB/对象存储 |
| **2** | Node 直下 40 MB+ 是否受「>50 MB 禁浏览器下载」限制 | 上传 100 MB，Node `fetch` dlink 下载 | 若被拦 → 大分卷不可行，退回小卷或需服务端代理 |
| **4** | `create` 的 `rtype=3` 覆盖语义 | 同名路径重复 `create` | 若不通 → 重试逻辑要改，可能产生重复对象 |
| **5** | SVIP 特权在 API 上是否真生效 | 用 SVIP 账号查 `vip_type` 是否 `2`；试 32 MB block 上传 | 若不生效 → 只能按 4 MB block / 4 GB 单文件设计，请求数 ×8 |

**闸门 1 是决定性的。** 令牌障碍已排除，成败全看配额。

补充：`20012`（访问超限）、`31034`（命中频控）、`9013`（上传频率控制）是三个不同的限流信号，
实测时记录**原始 errno**，别看 HTTP 状态码——百度业务错误都在 body 里，HTTP 经常返 200。

---

## 3. 功能需求

### FR-1 契约实现（必需）

在 `lib/storage/baidupan.js` 实现 [lib/storage/adapter.js](../lib/storage/adapter.js) 的 13 个方法。

| 方法 | 百度映射 | 说明 |
|---|---|---|
| `open()` / `close()` | 无状态 | HTTP 无长连接，`close()` 空实现 |
| `ping()` | `GET /rest/2.0/xpan/nas?method=uinfo` | 顺带取 `vip_type`，决定 block 大小 |
| `put({collection,key,meta,body})` | `precreate` → `locateupload` → `superfile2`×N → `create` | 不返回 ref，不承诺可读 |
| `get({collection,ref})` | `meta` 取 dlink → `GET dlink&access_token` | 必须带 `User-Agent: pan.baidu.com` |
| `list({collection})` | `GET /rest/2.0/xpan/file?method=list&dir=...` | `server_mtime` → `createdAtMs` |
| `remove({collection,refs})` | `filemanager?opera=delete&async=0` | 批量，按**路径** |
| `lockTryCreate` | lock 目录下 `create`+`isdir=1`+`rtype=0` | 冲突即失败 = 原子创建 |
| `lockInspect` | `list` 锁目录，目录名 + `server_mtime` | 必须回传 `serverTimeMs` |
| `lockRenew` | 删旧目录 + 建新目录 | 非原子，靠 nonce 回读兜底 |
| `lockRelease` | `filemanager?opera=delete` | **nonce 不符绝不删** |
| `capacity()` | `GET /api/quota` | 返回整账号容量，`exact: false` |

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

### FR-4 令牌管理（必需）

- 每台机器**独立保存自己的** `refresh_token`（多链并存已验证，无需互相搬运）
- `access_token` 有效期 30 天，过期前主动刷新
- 刷新是危险临界区：**先写盘新 RT，用原子写**，防「服务端已轮换、客户端未收到」窗口
  - 现有 [lib/util.js](../lib/util.js) 的 `writeFileAtomic` 可复用
- 凭据放 `$DSH_HOME/sync-shuttle/credentials.json`（权限 600），**绝不进 `cordis.patch.yml`**
- 需要保存：`appKey`、`appSecret`、`accessToken`、`refreshToken`、`accessTokenExpiresAt`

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

### TC-1 `volumeBytes` 要大（1–2 GB）

与 qqmail **反向**：qqmail 瓶颈是单对象硬上限（51 MiB）所以卷要小；百度瓶颈是**调用次数**所以卷要大。

两个独立杠杆，别混：

| 杠杆 | 作用 |
|---|---|
| `volumeBytes` 调大 | 减少**分卷数** → 省 precreate/locateupload/create/sidecar 固定开销 |
| block 调大（SVIP） | 减少**每卷块数** → 省 superfile2 请求数 |

一个 2 GB 分卷的请求数：

| 身份 | block | 请求数 |
|---|---|---|
| SVIP | 32 MB | 1+1+**64**+1+1 = **68** |
| 普通 | 4 MB | 1+1+**512**+1+1 = **516** |

**但 TC-1 依赖 TC-2 先修好**（内存）和 TC-3（跳过压缩），否则 1–2 GB 分卷会 OOM 且极慢。

### TC-2 必须先修内存放大（阻塞项）

`lib/archive.js` 的 `VolumeSlicingWriter`（[L104–L154](../lib/archive.js#L104-L154)）当前实现：

```js
while (this.pendingLen >= this.volumeBytes) {
  const all = Buffer.concat(this.pending);        // 复制 1：整卷
  const take = all.subarray(0, this.volumeBytes);
  const rest = all.subarray(this.volumeBytes);
  this.#flush(take);
  this.pending = rest.length ? [Buffer.from(rest)] : [];  // 复制 2：整卷
}
```

**实测**：内存增长 ≈ `2.02 × volumeBytes + 75 MiB`。

| volumeBytes | 峰值增长 |
|---|---|
| 160 MiB | 397 MiB |
| 512 MiB | ~1112 MiB |
| 2048 MiB | **~4222 MiB** |

**已验证的修复**：按「当前卷剩余空位」切 chunk，`fs.writeSync(fd, buf, offset, take)` 直接落盘，
永不构造整卷 Buffer。实测各尺寸下**增长均为 0**，且产出仍是合法 zip（`testArchive` 通过）。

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
| 单文件上限 4 GB（普通）/ 20 GB（SVIP）+ block ≤1024 | 超大目录要切多卷 | `volumeBytes` 取 1–2 GB |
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

改动分三次提交，出问题好定位：

| 步骤 | 内容 | 依赖 | 风险 |
|---|---|---|---|
| **1** | 修 `VolumeSlicingWriter` 内存放大 | 无 | 低（纯 bug 修复，可独立回滚） |
| **2** | 跳过不可压缩数据的压缩 | 无 | 低（行为不变，只变速度） |
| **3** | 加密层（整包 AES-GCM） | 步骤 1（共用「直接写 fd」结构） | 中（改变归档格式，需处理兼容） |
| **4** | 百度 adapter 本体 | 步骤 1–2（否则大分卷 OOM/极慢） | 中 |
| **5** | UI + 配置项 | 步骤 4 | 低 |

**步骤 1–2 与百度无关**，是现在就该做的独立优化，且能立刻惠及 qqmail 后端。

---

## 10. 给实施者的第一件事

**先跑闸门 1**，零代码，半天：

```powershell
# 用已授权的 token 连调 20 次 list，观察第几次开始报 20012
# 需要时可用 test/_baidu-oauth.mjs 获取 token（该脚本在 .gitignore 内）
```

token 获取与多链验证脚本 `test/_baidu-oauth.mjs` 已存在（`auth A --device` / `auth B` / `run`）。
其中 `run` 跑的多链矩阵**已经跑过并通过**，不需要重跑。

闸门 1 不通 → 本文档后半部分作废，转而评估 SMB 或对象存储。
闸门 1 通过 → 按 §9 顺序开工。
