# 穿梭 · 同步中转（dsh-sync-shuttle）

两台电脑**不同时开机**也能同步文件的 DSH 插件。

原理：把目录打包成 **ZIP**、自行切成固定大小的分片，写入一个**远端存储后端**；
另一台电脑从同一后端读回分片、逐片校验、拼回整包、解包，**镜像覆盖**本地目录。

远端只作中转站，不需要任何一台机器常开，也不需要自建服务器。

当前支持两种存储后端，可在设置页**运行期切换**（不用重启 DSH）：

| 后端 | 传输方式 | 适合 |
|---|---|---|
| **QQ 邮箱（IMAP）** | 长连接 + 邮件自定义头 | 已有 QQ 邮箱、数据量中小（单封 ≤51 MiB） |
| **百度网盘（官方 API）** | 无状态 HTTP + OAuth | 数据量大（分片 1 GiB）、不想占用邮箱 |

两种后端都满足「两台不同时开机也能同步」这个前提——它们都是**常驻的第三方服务**，
不需要你的任何一台电脑或 NAS 保持开机。详见 [存储适配器](#存储适配器) 一章。

归档是**内置纯 JS 实现**（`@zip.js/zip.js`），**不需要在机器上安装 7-Zip 或任何外部命令**。

---

## 快速开始

### 路线 A：QQ 邮箱（IMAP）

1. 在邮箱网页版开启 **IMAP** 服务并生成**授权码**
   （QQ 邮箱：设置 → 账号 → POP3/IMAP/SMTP 服务 → 开启 IMAP → 生成授权码；
   授权码只显示一次，**不是登录密码**）
2. 打开左侧栏 **穿梭 · 同步中转** → 设置 → 填邮箱地址 + 授权码 → 保存 → 测试连接
3. 项目页 → 新建项目（项目名 + 本地目录）→ 上传
4. 另一台电脑：同样配置邮箱（同一个账号）→ 刷新项目页 → 给项目绑定本地目录 → 下载并镜像

### 路线 B：百度网盘（官方 API）

需要先在[百度网盘开放平台](https://pan.baidu.com/developer/)创建应用，拿到 **AppKey / SecretKey**。

1. 设置 → 存储后端 → 选「百度网盘（官方 API）」→ 填**应用名称**（创建应用时填的名字，如 `SyncShuttle`）→ 切换
2. 设置 → 填入 AppKey / SecretKey → 保存
3. 点「开始授权」→ 网页/手机端确认 → 回来点「我已授权」
4. 之后的项目上传/下载与路线 A 完全一样

> **两台电脑都要各自填 AppKey/SecretKey 并各自授权一次。** 凭据不随数据走。
> 应用名称必须与开放平台里填的**完全一致**——数据只写进 `/apps/{应用名}/`，写错了就是另一个空目录。

---

## 概念

| 概念 | 说明 |
|---|---|
| **项目** | 一个名字 + 一个本地目录。名字区分大小写与全半角，创建后不建议改名。 |
| **版本** | 每次上传生成一个版本（时间戳 `Version` + 随机 `Version-Id`）。默认只保留最新一版。 |
| **镜像** | 下载后目标目录与源机该目录**完全一致**：缺的补上、多的删掉、内容不同的覆盖。 |
| **保留上一版** | 单项目可选：保留最近 2 个版本，旧版可随时下载回滚。 |
| **分片** | 归档按适配器声明的 `volumeBytes` 切片；切片是插件自己做的，不是归档库的能力。拼回去就是标准 `.zip`。 |
| **存储后端** | 负责「把分片存到哪儿」的实现（`qqmail` / `baidupan`）。见 [存储适配器](#存储适配器)。 |

> **关于加密**：本版**不支持**加密。ZIP 的 AES 只加密文件内容，文件名永远明文存在中央目录里，
> 无法隐藏「你同步了哪些文件」。因此**不要把敏感数据用本插件同步到不可信邮箱**。

项目卡片三种外观：

- **蓝实心「已联动」** —— 远端有版本、本机有目录绑定
- **灰虚线「待绑定」** —— 远端有版本（另一台传的），本机还没指定目录
- **蓝虚线「未上传」** —— 本机建了项目，还没传过

---

## 数据完整性

**每一次数据交接都算哈希，下一跳必须重算并比对；不一致就停在那里，绝不静默继续。**

```
① 源目录 ──打包──▶ ② 归档 ──切片──▶ ③ 分片 ──写入──▶ ④ 远端存储
                    校验A            校验B            校验C(回读)
                                                            │
⑦ 目标目录 ◀──解包── ⑥ 归档 ◀──拼回── ⑤ 下载的分片 ◀────────┘
   校验F                        校验E        校验D
```

- **校验 A**：打包后立刻逐条目重算 **CRC32** 比对中央目录声明值（zip.js 的 `getData()` 本身**不校验 CRC**，
  实测把数据区改坏一个字节它照样返回全量数据，所以这一步必须自己算）
- **校验 B**：逐片 SHA-256 + 片数 = `ceil(归档字节 / 分片大小)`
- **校验 C（回读）**：写入后**重新列一次、逐片读回、重算 SHA-256 比对**。
  这一步是整套设计的核心 —— **"写入成功"绝不等于"能读回来"**。此步默认强制、不提供跳过开关。
- **校验 D**：逐片下载后立即比对 SHA-256，不符就重下该片
- **校验 E**：拼回后整包 SHA-256 必须等于清单里声明的 `Archive-Sha256`
- **校验 F**：解包后比对文件数与总字节

三道护栏：

1. **新版本校验通过前，旧版本一封不删** —— 远端任何时刻至少有一个完整可用版本
2. **哈希值跟着数据走** —— 体积与哈希随分片一起存，不依赖后端的 size 字段
3. **元数据随每个分片冗余一份** —— 12 片就是 12 份清单，删到只剩 1 片仍知道应该有哪几片

> 诚实边界：这套保证「损坏能被发现」，不保证「数据永不丢」。
> 只留最新版时，若新版被外部删除则无备份可回；存储容量满会被服务商清理；
> 打包过程中源目录被改动，CRC 校验发现不了语义不一致。

---

## 并发控制：远端锁

两台电脑同时操作会互相删分片、下载到半套数据。插件用**锁的原子创建**做全局互斥。

```
锁（一个专用对象）← 创建成功 = 抢到锁；已存在 = 判负。判定由服务器仲裁，无竞态
   └ 锁信息：owner / nonce / at / ttl / op
```

- **租期 300 秒，心跳 60 秒续期** —— 进程崩溃、断网、强杀都不会留下永久死锁
- **释放前必须确认 nonce 还是自己的**，否则会误删别人正在生效的锁
- **陈锁判定必须用服务器时间**，不能用本地时钟（两台机器时钟可能差几分钟）
- **浏览清单不持锁** —— 否则一台机器上传大包时，另一台连页面都打不开
- **拿不到锁默认自动排队**（3 秒 × 20 次），绝不静默失败；顶栏显示对方在做什么

锁的**原语**由适配器实现（它才知道怎么原子创建），**重试 / 心跳 / 陈锁判定**在通用层 `lib/lease.js`。
各后端的原子性来源见 [存储适配器](#存储适配器)。

---

## 存储适配器

核心流程（打包 / 上传 / 回读校验 / 清单 / 下载 / 镜像 / 锁）**不认识具体后端**，
只依赖 `lib/storage/adapter.js` 定义的契约。

```
核心流程  upload / download / manifest / config-store
   │      只认 adapter 契约
   ▼
租约层    lib/lease.js（重试、排队、心跳、陈锁判定、nonce 校验）
   │      只认 lock* 四个原语
   ▼
适配层    lib/storage/qqmail.js          lib/storage/baidupan.js
   ▼                                     ▼
传输层    lib/mail.js / envelope.js    lib/http.js / baidu-auth.js
          / builder.js（IMAP 内部）      （HTTP + OAuth 内部）
```

后端的**运行期切换**由 `lib/index.js` 的 `storageRef` 提供：
它是一个 getter 而不是缓存变量，所有使用方都走 `storageRef.current`，
所以设置页切完后端立即生效，且重建失败时会**保留旧适配器**而不是让插件整体不可用。

### 接口约定

```js
{
  id, displayName,
  volumeBytes,        // 分片大小：适配器的固定常量，不可由用户配置
  maxObjectBytes,     // 单对象硬上限；null = 不限制

  open() / close() / ping()

  put({ collection, key, meta, body })  // => { accepted: true }
  get({ collection, ref })              // => { key, meta, body }
  list({ collection })                  // => [{ ref, key, meta, sizeBytes, createdAtMs }]
  remove({ collection, refs })          // => { removed }

  lockTryCreate({ owner, nonce, ttlMs, op })  // => { acquired, holder? }
  lockInspect()                               // => { holder, serverTimeMs } | null
  lockRenew({ nonce })                        // => { ok }
  lockRelease({ nonce, force })               // => { released, reason }

  capacity()   // => { totalBytes, exact, note }
}
```

`collection` 只有两个值：`data`（项目分片）、`config`（本机配置备份）。

### 三条硬性要求（实现新后端时必须遵守）

1. **`meta` 必须随每个对象走**，不能每个版本只写一份清单。
   这是「护栏 3」的实现要求：删到只剩 1 个对象仍要知道该有几个。
   SMB 这类没有邮件头的后端，必须给每个分片旁挂 `<分片>.meta.json`。

2. **`lockInspect()` 必须回传 `serverTimeMs`**。
   陈锁判定用服务器时间，不用本地时钟。
   拿不到服务器时间时**不许判陈**，按活跃处理——宁可排队，也不能误抢别人正在生效的锁。

3. **`list()` 必须给出 `createdAtMs`**（服务器记录的创建时刻）。
   「哪个版本最新」由它决定，否则两台机器可能算出不同结果。

另有一条：**`put()` 不返回 ref，也不承诺「写完立刻读得到」**。
写入成功 ≠ 读得回来；定位由调用方在所有写完之后 `list()` 一次解决。

### 已实现：qqmail（QQ 邮箱 / IMAP）

> 名字叫 `qqmail` 而不是 `imap`，因为实现依赖的是**腾讯 QQ 邮箱的实测行为**，
> 不是 IMAP 协议通用要求。网易 163 / 126 / yeah 走同一套协议栈共用本实现，但**未真机实测**。

| 项 | 值 / 实现 |
|---|---|
| `volumeBytes` | **40 MiB**（QQ 单封附件上限 ≈51 MiB，留 11 MiB 余量） |
| `maxObjectBytes` | **51 MiB**（实测值，52 MiB 起报 `TOOBIG`） |
| `collection: 'data'` | 邮箱文件夹 `Sync-Shuttle` |
| `collection: 'config'` | 邮箱文件夹 `Sync-Shuttle-Config` |
| 锁 | 邮箱文件夹 `Sync-Shuttle-Lock` 的**原子 CREATE**（服务器返回 `ALREADYEXISTS` 判负） |
| `ref` | 邮件 **seq**（会话内有效，不跨会话缓存） |
| `meta` 载体 | 邮件自定义头 + 正文完整清单（双份冗余） |
| `createdAtMs` | 邮件 **INTERNALDATE**（服务器时钟，误差 < 1 s） |
| `capacity()` | 手填基线，`exact: false`（QQ 不提供 QUOTA） |

**只走 IMAP `APPEND`，不走 SMTP**：一封信只存一份、不产生"已发送"副本、
不触发新邮件提醒、不进收件箱、不消耗发信额度。

#### IMAP 实测约束（换服务商需重测）

| 坑 | 表现 | 应对 |
|---|---|---|
| **UID 不可靠** | `fetchOne(uid, {uid:true})` 一律返回空 | 全部用 **seq** 读；seq 会漂移，不跨会话缓存 |
| **`RFC822.SIZE` 谎报** | 13.5 MiB 报 887 字节 | 不用 `client.download()`；体积/哈希自带在邮件头 |
| **EXISTS 不刷新** | append 后同连接 `fetch('1:*')` 仍返回 0 封 | 读完 `mailboxClose()` 再重新 SELECT |
| **单封上限** | 附件 ≈51 MiB（raw 68.9 MiB），52 MiB 起 `TOOBIG` | 分片固定 40 MiB |
| **QUOTA 不可用** | `getQuota()` 返回 false | 容量靠手填 + 自算（Σ Volume-Bytes，**小于**真实值） |
| **自定义头会编码** | 中文头值被 RFC 2047 编码，mailparser 也不解码 | 头值**必须纯 ASCII**，项目名走 `encodeURIComponent` |
| **头名被规范化大小写** | `X-SS-Lock-Owner` → `X-Ss-Lock-Owner` | 读头必须 `toLowerCase()` |
| **DELETE 非空文件夹失败** | `Error: Command failed` | 先清空邮件再删文件夹 |
| **mailbox lock 不可重入** | 持锁时再取锁 → 永久死锁 | 每次取锁独立作用域，出来立刻 release |

实测吞吐：写入 **8–27 MiB/s**，读回 **≈3.8 MiB/s**。

#### QQ 的容量口径

`QUOTA` 不可用，所以容量条显示的是「**本插件占用** vs 你手填的邮箱总容量」，
不包含收件箱、已发送等其他文件夹，所以**必然小于**邮箱真实用量。设置页有 ⓘ 提示。

### 已实现：baidupan（百度网盘官方 API）

> 走**开放平台官方接口**，不使用 BaiduPCS-Go 之类的非官方私有接口（那有封号风险）。

| 项 | 值 / 实现 |
|---|---|
| `volumeBytes` | **1 GiB**（4 MiB 与 32 MiB 的整数倍，天然无块浪费） |
| `maxObjectBytes` | **20 GB**（SVIP）/ **4 GB**（普通），运行时按 `vip_type` 决定 |
| 目录布局 | 平台只给一个 `/apps/{应用名}/`，故嵌套 `data/`、`config/`、`lock/` |
| `collection: 'data'` | `/apps/{应用名}/data` |
| `collection: 'config'` | `/apps/{应用名}/config` |
| 锁 | `lock/` 下**唯一一个固定文件名** `lock.json`（文件已存在即判负） |
| `ref` | 文件**绝对路径**（天然稳定） |
| `meta` 载体 | 旁挂 `<分片>.meta.json`，内容含**完整**版本清单 |
| `createdAtMs` | 文件 `server_mtime`（服务器时钟，秒精度） |
| `capacity()` | `/api/quota` 真实值，`exact: true`（整账号口径） |

#### 为什么分片取 1 GiB

请求数主要由「总字节 / block 大小」决定，`volumeBytes` 只贡献每卷 3 次固定开销。
1 GiB 是 4 MiB（普通）与 32 MiB（SVIP）的公倍数，**不会产生半空块**——
半空块在百度侧纯亏，因为配额按请求数计费。相比 40 MiB 分片，
SVIP 侧请求数从 129 降到 35（−73%），sidecar 数量降到 1/26。

取 1 GiB 而不是 2 GiB 的直接理由是**内存**：传输路径还有 1× 放大
（`put`/`get` 传完整 Buffer），1 GiB 卷在 5 GB 可用内存的机器上安全。

#### 百度实测约束（换接口版本需重测）

| 坑 | 表现 | 应对 |
|---|---|---|
| **`filemetas` 返回 `info`** | 文档写的是 `list` | 代码兼容两者，优先取 `info` |
| **`filemanager` 参数位置** | `opera`/`async` 必须在 **query**、`filelist` 在 body | 放错报 `errno=2`（试了 8 种组合才定位） |
| **云端 `md5` 不可用** | 实测 `e8d8d6487i1a080d3ffbece610e95ecd`，**连 32 位 hex 都不是**（含字母 `i`） | 逐字节自算 **SHA-256**，绝不信任云端哈希 |
| **`list` 忽略 `limit`** | 目录有 283 条时 `limit=1` 也返回 283 条 | 只能靠 `start` 偏移 + 「短页即末页」翻页 |
| **`/apps` 只约束写** | `list` 能列出全盘 283 个目录 | 适配器**自觉**只读写 `/apps/{应用名}` |
| **应用目录要首次写入才存在** | 创建前 `list` 返回 `errno=-9` | `list` 遇 `-9` 当空数组；`ensureDir` 逐级创建 |
| **`filemetas` 批量上限 100** | 101 个 `fs_id` 直接 `errno=3`（HTTP 仍 200） | 按 100 个一批切分 |
| **空 `fsids=[]` 报错** | 返回 `errno=2` | 空数组先短路，不发请求 |
| **上传的 block 上界** | 普通 4 MiB / SVIP 32 MiB，block 数 ≤1024 | `vip_type` 运行时决定，会员到期自动退回 4 MiB |
| **首片必须 ≥4 MiB** | `errno=31299` | 小于 4 MiB 的对象（尾片、sidecar）走**单步上传** |
| **不支持空文件** | — | 空文件不允许上传 |
| **删除进回收站** | 容量**不立即释放**，且文档无彻底删除接口 | UI 明确提示，容量看护用 `used` 而非 `free` |
| **`locateupload` 域名会过期** | `expire: 60` 秒 | 每次上传重新取，不写死域名 |
| **HTTP 200 ≠ 成功** | 限流、token 失效都返回 200，错误藏在 body 的 `errno` | `lib/http.js` 统一解析 `errno`，按语义化 code 分支 |

实测吞吐：上传 **5.0 MiB/s**，下载 **5.50 MiB/s**；并发 100 次请求零失败（≈1.4 万次/小时）。

#### 百度的容量口径

`/api/quota` 可用，所以容量条显示的是**整账号**的真实容量（含本插件之外的文件）。
注意 `free ≠ total − used`（实测 2055 GiB vs 4796 GiB，可能含会员独立额度），
所以容量看护用 **`used`** 而不是 `free`。删除的文件进回收站仍占空间，需手动清空。

但**展示口径 ≠ 校验口径**：展示用整账号已用（用户想知道网盘还剩多少），
上传校验只用**本插件自己**的占用（用户只该被自己同步的数据拦住）。
两者分别由 `capacity()` 与 `capacityGuard()` 回答，详见「容量校验：谁有真实数据就用谁的口径」。

#### 令牌策略

`access_token` 有效期 30 天，`refresh_token` 名义 10 年。刷新**必须惰性**：
实测连续第 3 次刷新会触发 `Trigger security policy`，且 3 分钟内未解除。

- 只在 `expiresAt − now < 3 天` 时刷新（30 天窗口提前 3 天）
- 同一 token 24 小时内不重复刷新（硬性保险，防把账号刷进风控）
- 刷新**失败不重试**——重试只会加重风控，直接报错让用户重新授权
- 有效期基准优先用**服务器 `Date` 头**，不用本地时钟

### 未实现：局域网 SMB

设计上已预留（`lib/storage/index.js` 的 `STORAGE_KINDS` 里有占位）。

> ⚠️ **SMB 与产品前提冲突**：它需要有一台机器或 NAS 常开，
> 不具备 IMAP / 网盘那样「两台不同时开机也能同步」的能力。
> 真要做，README 必须按后端分别说明能力边界，不能混在一句话里承诺。

接入方式仍然成立：写 `lib/storage/smb.js` 实现契约 → 在 `STORAGE_KINDS` 登记 →
工厂加一个 `case 'smb'`。`upload` / `download` / `manifest` / `config-store` / `lease`
**一行都不用改**（百度后端就是这样接进来的，验证了这层抽象）。

实现时要注意的差异：

| 维度 | qqmail | baidupan | SMB |
|---|---|---|---|
| 分片上限 | 51 MiB 硬限 | 20 GB / 4 GB | 几乎无限，`maxObjectBytes` 可设 `null` |
| 合理的 `volumeBytes` | 40 MiB | 1 GiB | 可设大得多，或干脆不分片 |
| `meta` 载体 | 邮件头 + 正文 | 旁挂 `.meta.json` | 没有头，需旁挂 `<分片>.meta.json` |
| 锁的原子性 | 文件夹 CREATE | 固定文件名创建 | 目录 `mkdir`（同样是服务器仲裁） |
| `serverTimeMs` | INTERNALDATE | `server_mtime` | 锁文件 mtime |
| `createdAtMs` | INTERNALDATE | `server_mtime` | 文件 mtime |
| `capacity()` | 手填，`exact: false` | `/api/quota`，`exact: true` | `statfs` 真实值，`exact: true` |

### 测试与生产的隔离

**测试脚本永远不碰生产数据。** 联网测试跑在带前缀的独立文件夹里：

| | 生产 | 测试 |
|---|---|---|
| 数据 | `Sync-Shuttle` | `Testing-Sync-Shuttle` |
| 配置备份 | `Sync-Shuttle-Config` | `Testing-Sync-Shuttle-Config` |
| 锁 | `Sync-Shuttle-Lock` | `Testing-Sync-Shuttle-Lock` |

前缀由配置项 `folderPrefix` 控制（**生产必须留空**），测试通过 `SS_TEST_FOLDER_PREFIX`
设为 `Testing-`。三层防御：`testFolders()` 内置断言、非法前缀直接报错、
每个脚本显式再断言一次。详见 [test/README.md](test/README.md)。

---

## 本机文件

```
$DSH_HOME/sync-shuttle/
├── projects.json          项目名 → 本地目录（本机权威，自动备份到远端）
├── machine.json           machineId / hostname（机器身份，生成后永不变）
├── credentials.json       邮箱授权码 + 百度 AppKey/SecretKey + OAuth token（权限 600，不进 git、不进配置）
├── runtime-override.json  界面里改的运行期配置（存储后端、应用名、文件夹前缀）
├── cache/                 派生缓存，可删
├── logs/                  sync-shuttle-YYYYMMDD.log（保留 14 天，单文件 50 MB 上限）
└── tmp/
    ├── build/             打包产物，启动时清空
    └── fetch/             下载中间产物，保留用于续传（7 天过期，逐片 SHA-256 校验）
```

**凭据为什么不写进 `cordis.patch.yml`**：patch 是明文，会进 git 与配置快照。
凭据只在本机 `credentials.json`，由界面写入。

**为什么有 `runtime-override.json`**：设置页切换存储后端要立即生效，
但 `cordis.patch.yml` 的改动需要重启 DSH 才生效。所以运行期改动落到这个文件，
取值优先级是 **运行期覆盖 > patch > 代码默认值**。
只有白名单键允许覆盖（`storageKind` / `baiduAppName` / `folderPrefix`）。

---

## 配置

见 `cordis.patch.yml`。主要项：

| 键 | 默认 | 说明 |
|---|---|---|
| `storageKind` | `qqmail` | 存储后端：`qqmail` / `baidupan`。可在设置页运行期切换 |
| `baiduAppName` | `''` | 百度应用名称（`/apps/{应用名}`）。选 `baidupan` 时必填 |
| `folderPrefix` | `''` | 远端文件夹前缀。**生产保持为空**；测试用它把数据隔离到独立文件夹 |
| `preset` | `qq` | 邮箱服务商预设：`qq` / `163` / `126` / `yeah` / `custom` |
| `volumeGapMs` | `600` | 片间间隔，避免触发服务商限流。**对百度后端无意义**（硬配额不是软限流），会被忽略 |
| `keepPrevDefault` | `false` | 新项目是否默认「保留上一版」 |
| `capacityBytes` | `12884901888`（12 GiB） | 容量基线，**手填**（QQ 无 QUOTA 接口）。**仅 qqmail 使用**；百度后端改用 `/api/quota` 的真实总量，此值不参与判定 |
| `lockTtlMs` | `300000` | 租期 5 分钟 |
| `lockHeartbeatMs` | `60000` | 心跳 60 秒 |
| `readOnly` | `false` | 只读模式：只浏览与下载，禁止远端写操作 |

> **分片大小不在配置里**。`volumeBytes` 由各适配器自己声明（qqmail 40 MiB、baidupan 1 GiB）——
> 这是刻意从设计上消灭「贴着服务商上限配置、某次刚好超限」这类误配置。
> 旧配置里的 `volumeBytes` 会被启动时忽略并打日志。

`preset` / `capacityBytes` 等是 **qqmail 专用**的，其他后端会忽略不适用项。

### 容量校验：谁有真实数据就用谁的口径

上传前的容量校验不是简单地拿一个数字比大小，各后端的口径**不一样**，混用会出错：

| | 总量从哪来 | 「已用」算谁 |
|---|---|---|
| **qqmail** | 手填 `capacityBytes`（QQ 无 QUOTA 接口） | **本插件占用**（Σ Volume-Bytes） |
| **baidupan** | `/api/quota` 的真实 `total` | **本插件占用**（不是整账号已用） |

关键在于「已用」两栏**都只算本插件自己的**。百度网盘的 `/api/quota` 虽然能给出整账号已用，
但那个数字里绝大多数是网盘里与你无关的文件——拿它算「还能不能再传」会得出荒谬结论：
网盘存了 4.9 TB 电影、你只想同步 100 MB 文档，却被提示「容量不足」。

所以 `lib/upload.js` 的规则是「**谁有真实数据谁说了算**」：

1. adapter 声明了 `capacityGuard()` → 用它（百度网盘能查真实总量）
2. 没声明 → 回落到手填的 `capacityBytes`（qqmail 路径，行为不变）
3. 两者都没有 → 不做校验

于是新增后端只要照实回答「总量多少、我自己占了多少」，就自动接入，不用再改上传流程。

> 网盘整账号真被别人的文件占满时，本插件算出的占用仍然很小、校验不会拦；
> 那时写入会由百度接口自己报 `errno -10`，adapter 翻译成 `BAIDU_QUOTA_EXCEEDED`。
> 让服务端给权威答案，比用本地估算提前拦截更可靠——也避免「本插件才用了 1 MB 却说满了」这种无从下手的提示。

### 为什么容量基线是 12 GiB 而不是 16 GiB（qqmail）

QQ 免费邮箱上限是 16 GB，但这里**刻意只用 12 GB**，留约 4 GB 余量给：

- 收件箱、已发送、其他文件夹（本插件无法统计，也不该去统计）
- 服务商自身的对齐损耗（附件编码、索引等）
- 临时峰值

**邮箱被占满会导致连正常收信都被拒**——风险远大于少存几 GB。
而且容量统计口径（Σ Volume-Bytes）本身**小于**真实占用（见下方「QQ 的容量口径」），
再贴着实测上限用，等于把两处误差叠在一起。

达到 12 GiB 时上传会被拒绝，提示「请先删除旧项目或调整容量设置」。
确实需要更多空间时，可以在 `cordis.patch.yml` 里调高 `capacityBytes`——
但请自己算好留多少，别把它设成邮箱上限。

---

## 安装

从 GitHub 安装。仓库为 public，目标机器不需要配 SSH key 或凭据助手。

在 DSH 里让 agent 执行：

```
plugin_manager  action=install_bundle
                target=github:你的用户名/sync-shuttle#<40 位完整 commit>
```

或者直接在 Web 侧的插件页安装。

### 前置要求

| 项 | 说明 |
|---|---|
| `git` | 目标机器需要装有 git（安装器会用它拉取仓库） |
| `pnpm` | 没装也没关系，DSH 自带的会被优先使用 |
| 网络 | 首次安装会 `npm install` 依赖（含 `@zip.js/zip.js`） |

### 必须知道的机制

| 事项 | 行为 |
|---|---|
| 安装前预检 | GitHub 仓库会先跑 `git ls-remote` 探测，超时 5 秒（`githubConnectionTimeoutMs`）。探不通就在 pnpm 启动前中止，报 `failedAt: 'spec-host'` |
| **必须 pin 完整 commit** | 只有 pin 到 **40 位完整 commit** 的 git 规格才能用 `updateBundle` 更新。写分支名、标签、范围一律**不可更新**，因为失败重装回不去 |
| 更新 | 推新 commit → `updateBundle` 传新的 40 位 commit。新旧必须 pin 同一仓库同一 `path:` |
| 已装过再装 | HMR 下返回 `already-installed`；换版本要先移除再安装 |
| **换代码要重启** | 替换正在运行的包，必须重启 DSH 才会加载新的模块代 |

取当前 commit 的完整哈希：

```powershell
git rev-parse HEAD
```

### 装完先做三件事

1. **确认 `folderPrefix` 为空** —— 若被设成 `Testing-` 之类，插件会去读写测试文件夹
2. **在设置页完成连接配置**，点「测试连接」：
   - `qqmail`：填邮箱 + 授权码
   - `baidupan`：切后端 → 填应用名称 + AppKey/SecretKey → 完成 OAuth 授权
3. **不需要安装 7-Zip 或任何外部归档工具** —— 归档由内置纯 JS 实现

`private: true` 只挡 `npm publish`，不影响 git 安装。

---

## 验证清单

1. 一台上传 500 MB 目录 → 远端能看到若干 `[SYNC-SHUTTLE]` 主题的邮件（qqmail）或 `data/` 下的分片 + sidecar（baidupan）
2. 另一台刷新 → 项目卡片显示「远端完整」+ 正确片数
3. 下载并镜像 → 目标目录内容与源目录**逐文件 SHA-256 一致**
4. 删掉远端第 3 片 → 项目显示「缺第 3 卷」，下载被拒绝
5. 手动改坏某片一个字节 → 报「第 N 卷哈希不符」并重下
6. 上传过程中强杀 DSH → 5 分钟内另一台拿不到锁，超期后可抢
7. 删掉本机 `projects.json` → 刷新页面自动从远端备份恢复，原文件改名为 `.bak-<ts>`
8. 本机配置合法时打开清单 → **不发起任何远端请求**（快路径）

---

## 实测记录

### 套件总览（最近一次全量：离线 25 套 896 项全绿）

离线套件不碰网络，`SS_PLUGIN_ROOT` 指到工作区即可全跑：

| 测试 | 项数 | 内容 |
| --- | --- | --- |
| 本地冒烟 | 65 | 头字段编码往返、纯 ASCII 断言、清单解析、版本聚合、凭据脱敏、日志脱敏、原子写 |
| 文件夹安全 | 36 | 测试前缀的 13 种非法输入全部被拒（空串/空白/误填生产名等）、合法前缀正确生成三文件夹 |
| 容量看护 | 18 | 默认基线 12 GiB、与配置一致、超限拒绝上传、边界判定、提示是人话不是裸字节 |
| **容量校验口径** | **17** | **按后端取上限**：声明 `capacityGuard` 时不用手填基线、整账号被无关文件占满仍放行、本插件自身占满则拒绝、guard 抛错/返回 0 时回落基线不误拦、百度 adapter 的 `capacityGuard` 用真实 `total` + 本插件 `used`、展示用 `capacity()` 口径不受影响 |
| Adapter 契约 | 55 | 接口形状在构造期校验、分片常量符合实测依据、`meta` 校验、租约状态机 |
| 配置备份 | 21 | backup 回读校验 sha256、同机只留最新一份、list/restoreMine、非 JSON 备份被拒 |
| ZIP 离线链路 | 64 | 打包 → 切片 → CRC32 自检 → 列表 → 拼回 → 解包 → 逐文件哈希；损坏/截断检测 |
| 插件加载 | 19 | `apply()` 不抛错、注册 `/sync-shuttle` 前缀路由、重复 apply 单例兜底、dispose 干净 |
| RPC 线协议 | 53 | 请求/响应信封、rpcId 回显、405/415/400 拒绝、未知端点 404、配置恢复回归 |
| 容量口径 | 21 | 按后端区分 `exact` 与文案、`projects.list` 字段、`configured` 按后端判断、取不到时回落基线 |
| 分阶段进度 | 29 | 打包/校验和/写入/回读校验四条进度条各自的 percent 不互相覆盖 |
| 卷内进度 | 39 | adapter 的 `put()` 可选 `onProgress`：单卷上传期间的块级进度、界面不再长时间静止 |
| 下载进度 | 75 | merging / extracting / mirroring 三个长阶段的 percent 与速率，不再只有一行静止文字 |
| 下载并发 | 19 | adapter 声明 `downloadConcurrency=3` 时真的开 3 路，且并发不放宽任何校验 |
| 卷间间隔 | 12 | `volumeGapMs` 归 adapter 所有：百度后端返回 0，不再每卷白等 600 ms |
| 任务日志 | 17 | 进度类消息同阶段只保留最后一条、重复文案合并计数、日志上限 200 行 |
| 静态引用 | 33 | 引用未声明的标识符（`static-refs`，抓过 `session` 被删但传参没删的真实 bug） |
| 后端切换 | 33 | 运行期覆盖优先级（override > patch > default）、落盘与重启后仍记得、白名单键 |
| 本机绑定 | 29 | `projects.json` 读写与自愈：损坏改名保留、缺文件从远端备份恢复、串行化写入 |
| 压缩级别 | 23 | `archiveLevel` 默认 1、`clampLevel` 收敛 0–9、level 0 与 9 的 method/体积差异 |
| ZIP 离线链路 | 58 | 打包 → 切片 → CRC32 自检 → 列表 → 拼回 → 解包 → 逐文件哈希；空目录保活、store/deflate 按内容分派、损坏与截断检测 |
| 大文件流式 | 24 | 3.4 GB 文件不再触发 `File size is greater than 2 GiB` |
| 百度 AppKey | 27 | 保存/读取 AppKey+SecretKey、合并而非覆盖、不清掉已有 token |
| 百度 Adapter 契约 | 113 | 全程离线（假 fetch 模拟百度 API）：契约形状、单步 vs 四步上传、block_list、filemetas 分批、sidecar、删除批次、锁原语 |
| 百度 OAuth | 32 | 设备码申请、轮询三种状态（pending/success/expired）、过期与错误分支 |
| 百度令牌有效期 | 23 | `expiresAt` 基于**服务器 Date 头**计算、`expire_in` 是剩余秒数、24h 保护不挡临期刷新 |
| 断线重连 | 22 | `client.usable=false` 后自动重建会话，业务错误不重试 |
| 压缩级别 | 23 | `archiveLevel` 默认 1、clamp 边界（99/-3/4.6/'abc'）、level 0 产出 store 条目、不传等同传 1 |
| 本机绑定 | 29 | 绑定表损坏时改名保留而非删除、本机合法就绝不联网、远端恢复、原子写 |
| 卷间间隔 | 12 | `volumeGapMs` 由 adapter 声明、百度后端为 0（不空等）、qqmail 保持 600 |
| 下载并发 | 19 | 声明 `downloadConcurrency=3` 时真并发、未声明时严格串行、并发下哈希不符仍中止、续传零次 get |

联网套件（需真实凭据，3 套 86 项）：

需要真实凭据的联网套件（**不在上面 896 项里**，共 3 套 86 项）：

| 测试 | 项数 | 内容 |
| --- | --- | --- |
| 联网端到端 | 21 | 抢锁 → 上传 → 回读校验 → 换连接看清单 → 下载镜像 → 多余文件被删 → 清理 |
| 版本与保留 | 14 | 归档内容逐文件一致、keepPrev 1/2 版切换、历史版回滚、不支持加密时的明确拒绝 |
| 百度真机 e2e | 51 | 真 token 跑完整 adapter 链路（`/apps/{应用名}/Testing-*`，与生产物理隔离） |

> 联网测试全部跑在带前缀的独立文件夹里（qqmail 是 `Testing-Sync-Shuttle*`，
> 百度是 `/apps/{应用名}/Testing-data|config|lock`），与生产物理隔离，
> 测试崩溃的残留不会污染生产数据。
> 历史口径：加入百度后端之前是「294 项」，0.1.0 阶段一度记为「610 项」。

### 实现时必须守住的几条

这些是当前架构的硬性约束，违反会导致静默故障（测试能发现，但 `node --check` 发现不了）：

| 约束 | 违反的后果 |
|---|---|
| **ZIP 中央目录在文件末尾** | 多片时只读首片必报 `End of central directory not found`，读之前必须先拼回整包 |
| **`findVolumes` 的 baseName 必须是纯文件名** | 传完整路径进去，`readdir` 出来的名字做 `startsWith` 永远不匹配，「多片自动补齐」静默失效 |
| **必须自己校验 CRC32** | zip.js 的 `getData()` 不校验 CRC；数据区改坏一个字节它照样返回全量数据 |
| **`list()` 必须给出 `createdAtMs`（服务器时钟）** | 清单无法确定「哪个版本最新」，两台机器可能算出不同结果 |
| **`config` 的 `get()` 必须返回完整 meta** | 返回 `null` 会让配置备份的完整性校验悄悄失效 |
| **凭据闸门必须按后端判断** | 用邮箱凭据当总闸门会让百度后端被判成「未配置」而整块功能不可用。统一走 `backendReady()` |
| **`storageRef` 必须是 getter 不是缓存变量** | 缓存住 adapter 后切换后端不生效，上传还会写进旧后端 |
| **邮件头值必须纯 ASCII** | 中文被 RFC 2047 编码，mailparser 不解自定义头，永远匹配不上 |
| **读头必须 `toLowerCase()`** | 头名被服务器规范化大小写，区分大小写会全部读不到 |
| **`mailbox lock` 不可重入** | 持锁时再取锁会永久死锁 |
| **百度 `filemetas` 每批 ≤100** | 超过 100 个 `fs_id` 返回 `errno=3` 且 HTTP 仍是 200，误判成成功就丢数据 |
| **百度云端 `md5` 不可用于校验** | 实测不是 32 位 hex，拿它比对永远不符或永远"相符" |
| **百度 `errno` 才是成败判据** | 只看 HTTP 状态码会把限流、token 失效当成成功 |
| **百度 `volumeBytes` 必须是 block 大小的整数倍** | 否则产生半空块，配额按请求数计费，纯亏 |
| **日志必须脱敏** | 授权码、AppSecret、refresh_token、完整邮箱地址会进日志文件 |
| **离线测试必须设 `SS_PLUGIN_ROOT`** | 否则 `test/cred.mjs` 拿不到真实代码路径，19 套测试有 9 套直接崩 |

---

## 不做

- 不做自动定时同步（全手动，符合"两台不同时开机"的场景）
- 不做任意版本数 / 历史归档（只支持 1 或 2 版，不当网盘用）
- 不做锁的公平队列 / 优先级（家里两台电脑，串行就够）
- 不做加密（ZIP 无法隐藏文件名；需要保密请勿用本插件）
- 不做断点续传的跨会话续传语义（`tmp/fetch` 保留 7 天用于同一操作重试）
- 不做增量 / 块级同步（每次全量）
