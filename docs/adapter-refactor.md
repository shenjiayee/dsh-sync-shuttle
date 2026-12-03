# 存储 Adapter 重构方案

> 状态：**三步全部完成**，且已经用第二个后端（百度网盘）验证过这层抽象是真的立住了。
> 最近一次全量：离线 896 项（25 套）+ 联网 86 项（3 套）全绿。
> 目标：把「上传/下载/加锁」抽象成 adapter，使后端可插拔、可运行期切换。

---

## 0. 事后验证：抽象是否抽对了

这份文档写于只有 qqmail 一个实现的时候，当时自评是「投机性抽象，可能没抽到点上」。
后来接入百度网盘（`lib/storage/baidupan.js`，1135 行，传输机制与 IMAP 毫无关系）时，
**`upload.js` / `download.js` / `manifest.js` / `config-store.js` / `lease.js` 一行都没改**
——这件事本身就是抽象成立的证据。

按当初的猜测核对，命中了 4 条、没猜到 2 条：

| 当初的判断 | 实际 |
|---|---|
| 对象读写（put/get/remove）会变 | ✅ 命中，`body` 传 Buffer 在两边都成立 |
| 锁原语会变 | ✅ 命中，邮件文件夹 CREATE ↔ 网盘固定文件名创建 |
| 限额会变 | ✅ 命中，51 MiB ↔ 20 GB/4 GB 且运行时按 `vip_type` 决定 |
| 分卷大小会变 | ✅ 命中，40 MiB ↔ 1 GiB |
| ~~`ref` 是会话内标识，需重新 list~~ | ❌ 猜窄了：网盘的 `ref` 是**稳定绝对路径**，不需要重试前重新 list |
| ~~每个对象旁挂 `.meta.json` 只对 SMB 有意义~~ | ❌ 猜窄了：百度也用旁挂 sidecar，因为平台同样没有「随对象走的 head」 |

还有一条**没预料到**的：`put()` 不返回 `ref` 这个决定救了命——网盘写入后要额外
3 次请求才能定位对象，如果契约要求返回 `ref`，百度侧要么多一轮全量 list、
要么破坏「写完立刻可读」的假设。当初只是嫌 IMAP 定位慢，结果成了正确取舍。

---

## 1. 为什么叫 qqmail 而不是 imap

实现依赖的是**腾讯 QQ 邮箱的实测行为**，不是 IMAP 协议通用要求：

| 行为 | 说明 |
|---|---|
| 必须用 seq 读 | UID 一律返回空 |
| EXISTS 不刷新 | append 后同连接 fetch 仍 0 封，必须 close + 重新 SELECT |
| INTERNALDATE 可信 | 客户端时钟可能差几分钟，陈锁判定必须用它 |
| 51 MiB 硬上限 | 52 MiB 起报 `TOOBIG` |
| 头值必须纯 ASCII | 否则被 RFC 2047 编码且 mailparser 不解码 |
| 非空文件夹不能 DELETE | 必须先清空 |

网易 163/126/yeah 共用本实现，但**未真机实测**，UI 需标注。

---

## 2. 接口契约

见 `lib/storage/adapter.js`。核心只认这些：

```js
{
  id, displayName,
  volumeBytes,        // 固定常量，非用户配置
  maxObjectBytes,     // null = 不限制

  open() / close() / ping()

  put({ collection, key, meta, body })  // => { accepted: true }（不返回 ref）
  get({ collection, ref })              // => { key, meta, body }
  list({ collection })                  // => [{ ref, key, meta, sizeBytes, createdAtMs }]
  remove({ collection, refs })          // => { removed }

  lockTryCreate({ owner, nonce, ttlMs, op })
  lockInspect()   // => { holder, serverTimeMs } | null
  lockRenew({ nonce })
  lockRelease({ nonce, force })

  capacity()      // => { totalBytes, exact, note }
}
```

`collection` 只有两个值：`data`（项目分卷）、`config`（本机配置备份）。

### 三条硬性要求

1. **meta 随每个对象走**，不能每版本只写一份清单。
   这是原「护栏 3」：删到只剩 1 个对象仍知道该有几卷。
   IMAP 靠邮件头 + 正文双份；网盘/SMB 没有这个能力，必须给每个分片旁挂 `<分片>.meta.json`。

2. **`lockInspect()` 必须回传 `serverTimeMs`**。
   陈锁判定用服务器时间，不用本地时钟。
   IMAP = 邮件 INTERNALDATE；百度 = 文件 `server_mtime`；SMB = 文件 mtime。
   拿不到时**不许判陈**，按活跃处理。

3. **`list()` 必须给出 `createdAtMs`**（服务器记录的创建时刻）。
   清单靠它决定「哪一版最新」，缺了会让两台机器算出不同结果。

另有一条反过来成立的：**`ref` 只在一次会话内有效时，不得跨会话持久化**
（qqmail 的 seq 如此，重试必须重新 `list()`）；但若后端给的是稳定标识
（百度的绝对路径），则不受此限。

---

## 3. 分层

```
核心流程  upload.js / download.js / manifest.js / config-store.js
   │  只认 adapter 契约
   ▼
租约层    lease.js（重试、排队、心跳、陈锁判定、nonce 校验）
   │  只认 lock* 四个原语
   ▼
适配层    storage/qqmail.js           storage/baidupan.js
   │  翻译 collection/meta/body ↔     │  翻译 collection/meta/body ↔
   │  文件夹/邮件头/附件               │  /apps 下的文件 + sidecar
   ▼                                   ▼
传输层    mail.js / envelope.js       http.js / baidu-auth.js
          / builder.js（IMAP 内部）    （HTTP + OAuth 内部）
```

`lib/lock.js` 已删除：它的排队/心跳逻辑抽到了 `lease.js`，
四个锁原语落在各 adapter 的 `lock*` 方法里。

**运行期切换**：`lib/index.js` 不导出 adapter 变量，而是导出 getter
`storageRef = { current, kind, rebuild() }`。所有使用方走 `storageRef.current`，
所以设置页切完后端立即生效。`rebuild()` 失败时**保留旧 adapter**
——宁可继续用旧后端，也不要让整个插件不可用。

---

## 4. 分卷大小归 adapter

`volumeBytes` 从 `cordis.patch.yml` 删除，改为 adapter 常量：

- qqmail：**40 MiB**（依据：51 MiB 上限留 11 MiB 余量）
- baidupan：**1 GiB**（4 MiB / 32 MiB block 的整数倍，天然无半空块；
  1 GiB 而非 2 GiB 是因为传输路径有 1× 内存放大）
- SMB（未来）：可按需设大，或干脆不分卷

旧配置里的 `volumeBytes` 启动时忽略并打日志提示。
好处：从设计上消灭「贴着服务商上限用导致某次超限」这类误配置。

---

## 5. 容量

- qqmail：手填基线，`exact: false`，文案「仅统计本插件占用」
- baidupan：`/api/quota` 真实值，`exact: true`，但仍是**整账号**口径
- SMB（未来）：`statfs` 真实总量，`exact: true`

`capacityBytes` **保留在配置里**，只被 qqmail 读取，其他后端忽略。

---

## 6. 落地节奏

### 第一步（✅ 已完成）

- [x] `lib/storage/adapter.js` —— 契约 + `validateMeta` + `assertAdapter`
- [x] `lib/storage/qqmail.js` —— QQ 实现
- [x] `lib/storage/index.js` —— 工厂
- [x] `lib/lease.js` —— 通用租约
- [x] `lib/index.js` 构造 adapter 并注入 dispatcher
- [x] `lib/settings.js` 增加 `storageKind`
- [x] `lib/web-rpc.js` 接收 `storage`，`status.get` 暴露 `storageInfo`
- [x] `test/adapters.mjs` —— 42 项契约测试（离线，不联网）
- [x] 现有 180 项测试全绿、行为零变化

### 第二步（✅ 已完成）

- [x] `manifest.js` 消费 `adapter.list()` 输出（entries 结构，不再解析邮件头）
- [x] `upload.js` 用 `adapter.volumeBytes` / `put` / `get` / `remove`
- [x] `download.js` 用 `storage.get({ref})`，`vol.seq` → `vol.ref`
- [x] `cleanupOldVersions` 支持 `storage` 参数
- [x] `index.js` 的 `makeLock` 改走 `LeaseGuard`
- [x] **删除 `lib/lock.js`**（`storage/qqmail.js` 的 4 个 `lock*` 原语成为唯一实现）
- [x] `cordis.patch.yml` 删 `volumeBytes`，加 `storageKind`
- [x] 联网测试改用 adapter
- [x] 全量测试：276 项全绿

### 第三步：清理过渡代码（✅ 已完成）

- [x] `web-rpc.js` 删掉 `scanRemote` / `findVersion` / `projectDelete` /
      `projectCleanResidue` 里的旧 IMAP 分支，全部走 adapter
- [x] `upload.start` / `download.start` 不再预开 IMAP 会话（adapter 内部 `ensureSession()`）
- [x] `config-store.js` 走 `collection:'config'`（backup / list / download / restoreMine）
- [x] `storage/qqmail.js` 的 config `get()` 补齐 meta（原来返回 null，上层无法做 sha256 回读校验）
- [x] `test/config-backup.mjs` —— 18 项离线测试（假 adapter 驱动，不联网）
- [x] `settings.js` 保留 `volumeBytes` 但注明「仅兜底」

### 第四步：第二个后端（✅ 已完成，2026-11-30）

这一步本来是为「未来的 SMB」准备的，实际先接了百度网盘。

- [x] `lib/storage/baidupan.js` —— 官方 API 实现（1135 行）
- [x] `lib/http.js` —— HTTP 层，统一解析 `errno`（HTTP 200 ≠ 成功）
- [x] `lib/baidu-auth.js` —— 设备码 OAuth + 惰性令牌刷新
- [x] `lib/settings.js` 增加 `baiduAppName`、`runtime-override.json` 运行期覆盖
- [x] `lib/index.js` 的 `storageRef.rebuild()` —— 运行期切换后端且失败保留旧 adapter
- [x] `lib/web-rpc.js` 增加 8 个 `baidu.*` / `storage.*` 端点
- [x] **核心流程零改动** —— 这是抽象成立的判据
- [x] `test/baidupan-adapter.mjs` 101 项离线契约测试（假 fetch）
- [x] `test/baidupan-e2e.mjs` 51 项真机测试

### 最终状态

| 项 | 状态 |
|---|---|
| 核心流程是否仍 import 后端细节 | 否（upload/download/manifest/config-store 里搜不到 `baidu`，也搜不到 IMAP） |
| `lib/lock.js` | 已删除 |
| 旧路径分支 | 已全部移除；adapter 不可用时明确报 `NO_STORAGE` |
| 凭据闸门 | 统一走 `web-rpc.js` 的 `backendReady()`，按后端判断 |
| 测试总数 | 离线 **896** 项（25 套）+ 联网 86 项（3 套） |

---

## 7. 已知取舍

1. **投机性抽象**。写这份文档时只有 qqmail 一个实现，接口可能没抽到点上。
   缓解：只抽象确定会变的东西（对象读写、锁原语、限额、分卷大小），
   不预判用不上的能力。
   **事后核对：接入百度时核心流程确实零改动**，4 条猜测命中、2 条猜窄了
   （见本文档第 0 节）。投机是赌，这次赌对了，但下个后端仍可能翻车。

2. **后端能力边界不同，文档不能一句话承诺**。
   README 宣称「两台电脑不同时开机也能同步」，这依赖「后端是常驻第三方服务」。
   IMAP 与网盘满足，**SMB 不满足**（需要一台机器或 NAS 常开）。
   做 SMB 时文档必须按后端分别说明，不能混在一句话里。

3. **测试项数会变**。`manifest` 入参结构变过、`rpc-smoke` 从 41 项长到 53 项、
   `capacity-backend` 从 12 项长到 21 项。引用「N 项全通过」时务必注明是哪一次全量。
