# 测试说明

离线 **943 项**检查（27 套），以及需要真实凭据的联网套件（3 套 86 项）。分三类：

- **离线**：不需要任何凭据，`node test/xxx.mjs` 直接跑
- **联网·邮箱**：需要 QQ 邮箱授权码（`test/e2e-online.mjs`、`test/e2e-version.mjs`）
- **联网·网盘**：需要真实百度 token（`test/baidupan-e2e.mjs`）

## ⚠️ 铁律：测试脚本永远不碰生产

**联网测试全部跑在带前缀的独立目录里，生产的三个目标一个都不会被读写。**

| | 生产 | 测试 |
|---|---|---|
| 邮箱·数据 | `Sync-Shuttle` | `Testing-Sync-Shuttle` |
| 邮箱·配置备份 | `Sync-Shuttle-Config` | `Testing-Sync-Shuttle-Config` |
| 邮箱·锁 | `Sync-Shuttle-Lock` | `Testing-Sync-Shuttle-Lock` |
| 网盘·数据 | `/apps/{应用名}/data` | `/apps/{应用名}/Testing-data` |
| 网盘·配置备份 | `/apps/{应用名}/config` | `/apps/{应用名}/Testing-config` |
| 网盘·锁 | `/apps/{应用名}/lock` | `/apps/{应用名}/Testing-lock` |

### 三层防御（不是靠自觉，是硬校验）

1. **`testFolders()` 内部调用 `assertNotProduction()`** —— 任何调用方都无法绕过
2. **环境变量「存在但非法」直接报错** —— 不做静默兜底
   （`SS_TEST_FOLDER_PREFIX=''` 会抛错，而不是悄悄用默认值）
3. **每个测试/维护脚本显式再断言一次** —— 让「目标是测试文件夹」在代码里一眼可见

被拒绝的前缀输入：

| 输入 | 为什么危险 |
|---|---|
| `''` / `' '` / `'\t'` | 拼出生产名，或只差一个空白字符 |
| `'Sync-Shuttle'` | 误把生产基础名当前缀，拼成 `Sync-Shuttle-Sync-Shuttle` |
| `'Testing-Sync-Shuttle'` | 混淆了「前缀」与「完整文件夹名」 |
| `'-'` / `'--'` | 无意义 |
| `'中文'` / `'a/b'` / `'a b'` | 非 ASCII、路径分隔符、内部空格 |

**为什么这么严**：测试崩溃、清理失败时，残留只会留在测试文件夹里。
若测试与生产共用文件夹，一次残留邮件就足以让「清单聚合」这类断言失败（分组数偏大），
而清理时面对的是**生产文件夹**，风险极高。

### 前缀规则

前缀是**真前缀**，拼在基础名前面（与 `lib/paths.js` 的 `resolveMailFolders()` 语义一致）：

```
folderPrefix=''          → Sync-Shuttle / Sync-Shuttle-Config / Sync-Shuttle-Lock
folderPrefix='Testing-'  → Testing-Sync-Shuttle / Testing-Sync-Shuttle-Config / Testing-Sync-Shuttle-Lock
folderPrefix='MyTest'    → MyTest-Sync-Shuttle / ...   （尾部连字符自动补）
```

默认 `Testing-`，可用 `SS_TEST_FOLDER_PREFIX` 覆盖（值必须合法，否则报错终止）。

## 准备

测试脚本共用 `test/cred.mjs` 解析环境，不把任何本机路径写死：

| 环境变量 | 作用 | 默认值 |
| --- | --- | --- |
| `SS_CRED` | 凭据文件路径（邮箱授权码） | `%USERPROFILE%\Desktop\sync-shuttle-cred.txt` |
| `SS_PLUGIN_ROOT` | 插件源码根目录。**离线测试也必须显式设成工作区** | `%DSH_HOME%\profiles\<profile>\local-plugins\sync-shuttle` |
| `SS_TEST_FOLDER_PREFIX` | 测试文件夹前缀 | `Testing-` |
| `DSH_HOME` | DSH 主目录 | `%USERPROFILE%\.dsh` |
| `DSH_PROFILE` | profile 名 | `desktop` |

凭据文件格式（两行，顺序不限，`#` 开头是注释）：

```
你的账号@qq.com
16位授权码
```

授权码在邮箱网页版开启 IMAP 后生成，**不是登录密码**，只显示一次。
插件把它存在 `%DSH_HOME%\sync-shuttle\credentials.json`（mode 0600），不进仓库、不进日志。

## 跑法

联网测试**必须**加 `--preserve-symlinks --preserve-symlinks-main`：
插件通过 Junction 挂在 profile 下，ESM 默认会把软链解析回真实路径，
于是从 workspace 找不到 profile 的 `node_modules`（`imapflow` 等）。

### ⚠️ 代码新鲜度检查（会拒绝运行）

`test/cred.mjs` 在加载时会比对 **`PLUGIN_ROOT` 指向的 `lib/`** 与**测试脚本所在的**工作区**，
不一致就直接报错终止**。

原因：插件通过 Junction 挂在 profile 下，而那个 Junction 可能指向**另一份旧副本**。
不检查的话，测试会安安静静地在旧代码上跑完并「全部通过」——这真实发生过一次，
当时 `capacityBytes` 明明改成了 12 GiB，测试读到的却还是 16 GiB。

报错长这样：

```
拒绝运行：PLUGIN_ROOT 指向的代码与工作区不一致

  PLUGIN_ROOT : C:\Users\<你>\.dsh\profiles\desktop\local-plugins\sync-shuttle
  工作区      : <仓库根目录>

  差异：
  · 内容不同 paths.js
  · 缺少 lease.js（工作区有，PLUGIN_ROOT 没有）
```

解决办法（任选其一）：

| 做法 | 命令 |
|---|---|
| **显式指定工作区（推荐）** | `$env:SS_PLUGIN_ROOT='<仓库根目录绝对路径>'` |
| 把 Junction 指向工作区 | 重做 junction |
| 确实要测旧副本 | `$env:SS_SKIP_PLUGIN_ROOT_CHECK='1'`（会打印醒目警告） |

工作区根目录是**从 `cred.mjs` 自身位置反推**的（它位于 `<workspace>/test/`），
所以无论从哪个 cwd 执行都能正确判断。

### 命令

```powershell
cd <仓库根目录>

# 离线：不需要任何凭据（27 套，943 项）
$env:SS_PLUGIN_ROOT='<仓库根目录的绝对路径，如 E:\IdeaProjects\dsh-sync-shuttle>'
node --preserve-symlinks --preserve-symlinks-main test\smoke-local.mjs            # 65
node --preserve-symlinks --preserve-symlinks-main test\folder-safety.mjs          # 36
node --preserve-symlinks --preserve-symlinks-main test\capacity.mjs               # 18
node --preserve-symlinks --preserve-symlinks-main test\capacity-guard.mjs         # 17
node --preserve-symlinks --preserve-symlinks-main test\adapters.mjs               # 55
node --preserve-symlinks --preserve-symlinks-main test\config-backup.mjs          # 21
node --preserve-symlinks --preserve-symlinks-main test\e2e-archive.mjs         # 58
node --preserve-symlinks --preserve-symlinks-main test\download-concurrency.mjs   # 19
node --preserve-symlinks --preserve-symlinks-main test\download-progress.mjs      # 75
node --preserve-symlinks --preserve-symlinks-main test\volume-progress.mjs        # 39
node --preserve-symlinks --preserve-symlinks-main test\load-smoke.mjs             # 19
node --preserve-symlinks --preserve-symlinks-main test\rpc-smoke.mjs              # 53
node --preserve-symlinks --preserve-symlinks-main test\capacity-backend.mjs       # 21
node --preserve-symlinks --preserve-symlinks-main test\stage-progress.mjs         # 29
node --preserve-symlinks --preserve-symlinks-main test\packing-progress-units.mjs # 29
node --preserve-symlinks --preserve-symlinks-main test\joblog.mjs                 # 17
node --preserve-symlinks --preserve-symlinks-main test\static-refs.mjs            # 33
node --preserve-symlinks --preserve-symlinks-main test\storage-switch.mjs         # 33
node --preserve-symlinks --preserve-symlinks-main test\baidu-appkey.mjs           # 27
node --preserve-symlinks --preserve-symlinks-main test\baidupan-adapter.mjs       # 113
node --preserve-symlinks --preserve-symlinks-main test\baidupan-auth.mjs          # 32
node --preserve-symlinks --preserve-symlinks-main test\baidupan-token-expiry.mjs  # 23
node --preserve-symlinks --preserve-symlinks-main test\bigfile.mjs                # 24
node --preserve-symlinks --preserve-symlinks-main test\reconnect.mjs              # 22
node --preserve-symlinks --preserve-symlinks-main test\archive-level.mjs          # 23
node --preserve-symlinks --preserve-symlinks-main test\volume-gap.mjs             # 12
node --preserve-symlinks --preserve-symlinks-main test\bindings.mjs               # 29

# 联网·邮箱：需要授权码（自动跑在 Testing-* 测试文件夹）
node --preserve-symlinks --preserve-symlinks-main test\e2e-online.mjs            # 21
node --preserve-symlinks --preserve-symlinks-main test\e2e-version.mjs           # 14

# 联网·网盘：需要真实百度 token
node --preserve-symlinks --preserve-symlinks-main test\baidupan-e2e.mjs          # 51
```

> 归档为内置纯 JS ZIP 实现，**不需要安装 7-Zip**，所以离线测试也能直接跑。
> **`SS_PLUGIN_ROOT` 必须显式设置**（见上一节）：默认值指向 profile 下的 Junction，
> 那个 Junction 一旦不存在或不指向当前工作区，27 套里有 9 套会直接崩在加载阶段。

## 各套测什么

| 脚本 | 项数 | 内容 |
| --- | --- | --- |
| `smoke-local.mjs` | 66 | 项目名编码往返（中文/竖线/斜杠/空格/emoji/全角）、纯 ASCII 断言、清单正文解析、版本聚合与最新版判定、凭据脱敏、日志脱敏、原子写、路径校验 |
| `folder-safety.mjs` | 36 | **测试文件夹安全**：13 种非法前缀全部被拒（空串/空白/制表符/换行/只有连字符/非 ASCII/路径符/内部空格/误填生产名）、4 种合法前缀正确生成三文件夹、未设置时用默认、`assertNotProduction` 独立把关（含「去掉首尾空白后等于生产名」） |
| `capacity.mjs` | 18 | **容量看护**：默认基线 12 GiB（非邮箱上限 16 GiB，刻意留 4 GiB 余量）、`cordis.patch.yml` 与代码默认一致、超限时拒绝上传、边界判定、提示是「已用 11 GB / 上限 12 GB」这种人话 |
| `capacity-guard.mjs` | 17 | **容量校验口径按后端取**：adapter 声明 `capacityGuard` 时不再用手填基线（12 GiB 拦不住 5 TB 账号）；**网盘整账号被无关文件占满仍放行**（别人的文件不该拦我们）；本插件自身占满则拒绝且错误信息带后端标签；guard 抛错 / 返回 `total=0` 时回落基线、不误拦也不静默放行；真实百度 adapter 的 `capacityGuard` 用 `/api/quota` 的 `total` + 本插件 `used`，而展示用 `capacity()` 仍是整账号口径 |
| `adapters.mjs` | 55 | 存储 adapter 契约（缺方法在构造期报错、`maxObjectBytes` 可为 null、`volumeGapMs` 是可选属性且允许为 0）、qqmail 分卷常量符合实测依据、`meta` 校验（大写/短一位的哈希必须被拒）、租约状态机（陈锁判定用服务器时间、拿不到时间不许判陈、锁易主不删、空锁等满心跳） |
| `config-backup.mjs` | 21 | 配置备份走 adapter：backup 回读校验 sha256、同机只留最新一份、list/restoreMine 语义、非 JSON 备份被拒绝、无备份时返回 null |
| `e2e-archive.mjs` | 58 | ZIP 打包 → 切片 → CRC32 自检 → 列表 → 拼回 → 解包 → 逐文件哈希；中文路径、空文件、深层目录；数据区损坏与截断检测；路径穿越拒绝；空目录拒绝 |
| `download-concurrency.mjs` | 19 | **下载卷级并发**：声明 `downloadConcurrency=3` 时真并发（在途 get 峰值 = 3）、未声明时严格串行（峰值 = 1）、并发下哈希不符仍中止且不触碰目标目录、续传零次 get、乱序完成但合并顺序正确（逐文件内容比对） |
| `load-smoke.mjs` | 19 | `apply()` 不抛错、注册 `/sync-shuttle` 前缀路由、重复 apply 单例兜底、`dispose()` 干净、目录结构 |
| `rpc-smoke.mjs` | 53 | 请求/响应信封、`rpcId` 回显、405/415/400 拒绝、未知端点 404、`settings.get` 不含 token、真实 `connection.test`、配置恢复与下载确认的回归用例 |
| `capacity-backend.mjs` | 21 | 容量按后端区分（qqmail `exact:false` 手填 vs baidupan `/api/quota` `exact:true`）、`projects.list` 的容量字段、`configured` 按后端判断、取不到容量时回落基线而不是抛错 |
| `stage-progress.mjs` | 29 | 四条进度条（打包 / 校验和 / 写入 / 回读校验）各自的 percent 不互相覆盖、阶段顺序、`stages` 对象形状 |
| `packing-progress-units.mjs` | 29 | **打包进度的单位与空档**：`index/total` 按阶段取单位（打包=文件数、其余=卷数），界面不再把 37739 个文件显示成「37739 卷」；打包与「校验和」之间那段 `testArchive` 全量校验（实测约打包耗时的 1/3）现在有独立阶段 `verify-archive`，首回调在 0ms 发出、全程持续上报 |
| `volume-progress.mjs` | 39 | **卷内进度**：adapter 的 `put()` 可选 `onProgress` 回调，单卷上传期间按块上报，界面不再长时间静止；未声明回调时行为不变 |
| `download-progress.mjs` | 75 | **下载合并/解包/镜像三阶段进度**：merging / extracting / mirroring 各自的 percent 与速率（不再是只有一行静止文字）、阶段顺序、字节总数自洽 |
| `joblog.mjs` | 17 | 进度类消息同阶段只保留最后一条并原地更新、重复文案合并计数、日志上限 200 行、里程碑消息不被吞 |
| `static-refs.mjs` | 33 | 引用未声明的标识符（抓过「`session` 参数已删但调用方还在传」这类真实 bug）；`lib/` 全域不得直接写 stdout（必须走 logger，否则绕过脱敏与分级） |
| `storage-switch.mjs` | 33 | 运行期覆盖优先级（override > patch > default）、落盘与重启后仍记得、白名单键、清除单项、非法值拒绝 |
| `baidu-appkey.mjs` | 27 | 保存/读取 AppKey+SecretKey、合并而非覆盖、写凭据时不丢掉已有 token、脱敏（只回末 4 位，Secret 不回） |
| `baidupan-adapter.mjs` | 113 | **全程离线**（假 `fetch` 模拟百度 API）：契约形状、四步上传与单步上传的分流、`block_list` 构造、`filemetas` 每批 100、sidecar 内容、删除批次与 `removed` 计数、锁原语与 nonce 校验、`volumeGapMs=0`（卷间不空等） |
| `baidupan-auth.mjs` | 32 | 设备码申请、轮询三种状态（pending / success / expired）、`expires_in` 是剩余秒数、过期与错误分支 |
| `baidupan-token-expiry.mjs` | 23 | `expiresAt` 基于**服务器 `Date` 头**计算而非本地时钟、24h 保护不挡临期刷新、刷新失败不重试 |
| `bigfile.mjs` | 24 | 3.4 GB 文件不再触发 `File size is greater than 2 GiB`（按需读、不整包进内存） |
| `reconnect.mjs` | 22 | `client.usable=false` 后自动重建会话、只对连接类错误重连一次、业务错误直接抛 |
| `archive-level.mjs` | 23 | `archiveLevel` 配置项（默认 1）：级别透传到打包、按内容抽样决定是否压缩、非法值回落 |
| `volume-gap.mjs` | 12 | **卷间间隔归 adapter**：未声明 `volumeGapMs` 时回落配置项（qqmail 行为不变）、声明 `0` 时多卷上传零等待、声明自定义值时以 adapter 而非配置项为准；**容量看护**不因 usedBytes 缺失而静默失效（真实 `runUpload` + 内存假 adapter 端到端） |
| `bindings.mjs` | 29 | **本机绑定表自愈**：本机文件合法时绝不联网、损坏文件先改名 `.bak-*` 留档、远端恢复失败后可重试（不会永久放弃）、备份失败不回滚本地、项目名严格相等不做归一化 |

以下三套**需要真实凭据**（联网，共 86 项），不属于离线回归：

| 脚本 | 项数 | 内容 |
| --- | --- | --- |
| `e2e-online.mjs` | 21 | 抢锁 → 另一机抢锁被挡 → 上传 → 回读校验（校验 C）→ 释放锁 → 新连接看清单 → 下载镜像 → 逐文件哈希 → 空文件保留 → 多余文件被删 |
| `e2e-version.mjs` | 14 | 归档内容逐文件一致、keepPrev 1/2 版切换、历史版回滚、不支持加密时的明确拒绝（`ENCRYPTED_UNSUPPORTED`）、清理旧版本 |
| `baidupan-e2e.mjs` | 51 | **真 token 跑完整 adapter 链路**：放在 `/apps/{应用名}/Testing-*` 下，与生产物理隔离 |

## 维护脚本

下面三个脚本中，前两个**只操作测试文件夹**，并且在任何写操作之前用 `assertNotProduction()` 硬校验一次。

| 脚本 | 用途 |
| --- | --- |
| `cleanup-remote.mjs` | 清理测试文件夹里的 `SS-E2E-*` / `SS-FIX-*` 邮件、配置备份、残留锁文件夹。<br>加 `--dry` 只查看不删除 |
| `clear-lock.mjs` | 强制清空**测试**锁文件夹（仅测试崩溃残留）。加 `--dry` 只查看 |
| `dbg-hash.mjs` | 打印头字段里的片哈希与正文清单里的同片哈希，定位「哈希不符」。<br>**这是运维工具**：默认只读生产文件夹（唯一允许读生产的脚本），加 `--test` 看测试文件夹 |

> 生产的锁如果真卡住了，不属测试脚本职责——应由用户在插件界面或自行用 IMAP 客户端处理。

## 注意

- 联网测试用 `SS-E2E-<随机>` / `SS-BD-<随机>` 项目名，跑完自动清理。
- **测试跑在带前缀的目录里，与生产物理隔离**，测试崩溃的残留不会污染生产。
- 若某次中断留下残留：`node test/cleanup-remote.mjs`（默认就是测试文件夹）。
- 联网测试会真连邮箱 / 真调网盘接口、真写分片，请勿在正式同步进行中同时跑。
- 想彻底删除测试痕迹，可在网页版手动删掉 `Testing-*` 三个文件夹
  （邮箱的 `Testing-Sync-Shuttle*`；网盘的 `/apps/{应用名}/Testing-data|config|lock`）。
- `test/_*.mjs` 是开发期一次性探针（`_probe-paging*`、`_probe-del*`、`_kdbx-*` 等），
  **不属于测试套件**，全部被 `.gitignore` 挡住。它们记录了若干实测结论的取证过程，
  需要复现某个结论时可以直接跑。
