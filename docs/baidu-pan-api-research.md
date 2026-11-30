# 百度网盘开放平台 HTTP API 调研（为第三方同步插件做准备）

数据来源：仅 `pan.baidu.com/union/doc/` 官方中文页面（web_fetch 实抓）。凡文档未写的，标注「文档未说明」。

> **术语提醒**：本文描述的全是**百度侧**概念，因此「分片」一律指百度的 **block**
> （单个文件上传时内部切的块），**不是**本插件的「分卷 / `volumeBytes`」。
> 两者的区分见 [baidu-pan-adapter-feasibility.md](baidu-pan-adapter-feasibility.md) 开头的术语表。


## A. 列目录
- `GET https://pan.baidu.com/rest/2.0/xpan/file?method=list`
- 必填：`method=list`、`access_token`
- 可选：`dir`（默认 `/`）、`start`、`limit`（默认 1000，"建议最大不超过 1000"）、`num`/`page`、`order`(name/time/size)、`desc`、`web=1`（返回 thumbs/dir_empty）、`folder=1`（只返回目录且仅 path）
- 返回字段（`list[]`）：`fs_id`、`path`、`server_filename`、`size`、`server_mtime`、`server_ctime`、`local_mtime`、`local_ctime`、`isdir`、`category`、`md5`、`privacy`、`unlist`、`server_atime`、`share`、`empty`、`oper_id`
- **md5 标注为"云端哈希（非文件真实 MD5）"**，不能与本地 MD5 比对（FAQ 亦确认"云端md5和本地md5是不一样的"）
- 错误码：`-7` 无权访问、`-9` 不存在
- 递归：独立接口 `GET https://pan.baidu.com/rest/2.0/xpan/multimedia?method=listall`，`path` 必填、`recursion=0|1`、`limit` 默认 1000 / 上限 10000、返回 `has_more`+`cursor`；频控 `31034`，"建议不超过每分钟 8–10 次"
- listall 同样标注 `md5` 为"云端哈希值，非文件真实 MD5"

## B. 下载
- 三阶段：list 取 `fs_id` → 查询文件信息取 `dlink` → `GET <DLINK_URL>&access_token=<TOKEN>`
- 源接口 `GET https://pan.baidu.com/rest/2.0/xpan/file?method=download`；必填 `method`、`access_token`、`app_id`、`user_id`、`path`、`check_blue=1`、`esl=1`
- dlink 形态：文档只给 `<DLINK_URL>` 占位，**不披露具体 URL 结构**；"使用 `dlink` 时，必须拼接 `&access_token=<ACCESS_TOKEN>`"；Host "以 dlink 返回的实际域名为准"
- 有效期 **8 小时**；可能 302，需跟随并保留鉴权参数
- `User-Agent: pan.baidu.com` **必填**（缺失 → `31326` 命中防盗链）
- `Range: bytes=0-499` 支持，文档给全四种写法
- Referer：文档未说明。限速：无具体数值；FAQ 只说"下载速度与用户身份有关…会员/超级会员可以享受更快的下载速度"
- "不允许使用浏览器直接下载超过 50 MB 的文件；超过 50 MB 的文件需使用开发者原生软件或 App 下载"
- 错误码：`20011` 路径越界、`31045` token、`31362` 签名、`31326` 防盗链、`31360` 过期（可重试）
- 下载 SDK"仅支持小文件下载"，大文件需自行加分片/断点

## C. 删除
- `POST https://pan.baidu.com/rest/2.0/xpan/file?method=filemanager`（form-urlencoded）
- 必填：`method=filemanager`、`access_token`、`opera=delete`、`async`(0 同步/1 自适应/2 异步)、`filelist`（JSON 字符串）
- 删除的 `filelist` 是**路径字符串数组**：`["/apps/<APP>/target/copy.pdf"]`
- 支持批量（数组多元素）；返回 `info[].errno/path`，异步时返回 `taskid`
- 回收站：FAQ「通过接口删除的文件会进百度端内回收站吗？—— 会」
- 彻底删除：文档未说明（无清空/彻底删除接口）
- `opera` 仅 `copy|move|rename|delete`；错误码 `-9`、`111`（有其他异步任务正在执行）、`-7`
- 仅支持 `/apps/{appname}` 下的文件

## D. 容量
- `GET https://pan.baidu.com/api/quota`（注意：老前缀，非 `/rest/2.0/xpan`）
- 必填 `access_token`；可选 `checkfree`、`checkexpire`
- 返回 `total`、`used`、`free`、`expire`、`errno`、`request_id`（字节）
- 第三方可用性：该页只要求 OAuth 认证，未声明额外接口权限；但对 `/apps` 目录限制的适用性文档未说明

## E. 上传
- 四步：`locateupload`（取上传域名）→ `precreate` → `superfile2`（分片）→ `create`
- **precreate** `POST https://pan.baidu.com/rest/2.0/xpan/file?method=precreate`
  - 必填：`method`、`access_token`、`path`、`size`、`isdir`、`block_list`、`autoinit=1`
  - 可选：`rtype`(1 重命名/2 block_list 不同才重命名/3 覆盖)、`uploadid`、`content-md5`、`slice-md5`（前 256KB）、`local_ctime`、`local_mtime`
  - `block_list` = **各 block 的 MD5 组成的 JSON 数组字符串，MD5 为 32 位小写**
  - <4MB 时 `block_list` 只有整体 MD5；>4MB 时按 block 大小切分
  - 返回 `uploadid`、`return_type`、`block_list`（需上传的 block 序号，索引从 0）
  - 错误 `-7`、`-10` 容量不足
- **分片上传（superfile2）** `POST https://<UPLOAD_HOST>/rest/2.0/pcs/superfile2?method=upload&type=tmpfile`（multipart）
  - 必填 `method`、`access_token`、`type=tmpfile`、`path`、`uploadid`、`partseq`、`file`
  - 返回该 block 的 `md5`
  - **block 大小：普通用户固定 4MB、单文件 4GB；会员 16MB/10GB；超级会员 32MB/20GB；block 数 ≤1024**
  - 错误 `31024` 无上传权限、`31299` 首片<4MB、`31364` 超 block 大小、`31363` block 缺失
- **create** `POST https://pan.baidu.com/rest/2.0/xpan/file?method=create`
  - 必填 `method`、`access_token`、`path`、`size`、`isdir`、`block_list`、`uploadid`
  - 可选 `rtype`(默认 0 冲突失败)、`local_ctime`、`local_mtime`、`mode`、`is_revision`、`zip_quality`/`zip_sign`、`exif_info`
  - 返回 `fs_id`、`md5`、`server_filename`、`category`、`path`、`size`、`ctime`、`mtime`、`isdir`
  - 错误 `-7`、`-8`、`-10`、`10`、`31190`、`31355`、`31365`
- **单步上传** `POST https://<UPLOAD_HOST>/rest/2.0/pcs/file?method=upload`；必填 `path`、`file`，可选 `ondup`；**上限 2GB**
- 上传域名 `GET https://d.pcs.baidu.com/rest/2.0/pcs/file?method=locateupload&appid=250528&upload_version=2.0`
- 秒传：文档导航**不存在** `rapidupload` 接口，文档未说明秒传协议；仅在「查询文件信息」页提到 `md5`"可用于校验和秒传"
- 其它限制：不支持空文件上传；不支持 gzip；不支持跨域；分片可并发但失败率上升

## F. 会员身份
- `GET https://pan.baidu.com/rest/2.0/xpan/nas?method=uinfo`，可选 `vip_version=v2`
- `vip_type`：`0` 普通用户、`1` 普通会员、`2` 超级会员（指定 `vip_version=v2` 时含义相同：0 普通 / 1 VIP / 2 SVIP）
- 另有 `GET https://pan.baidu.com/rest/2.0/xpan/device?method=iotqueryuinfo`（**需 `device_id`，硬件场景**）：`has_privilege`、`is_svip`、`is_iot_svip`、`start_time`、`end_time`

## G. Token
- `access_token` 有效期 **30 天 = 2592000 秒**（响应 `expires_in: 2592000`）
- `refresh_token` 有效期 **10 年**，**一次性**，刷新后作废并返回新值
- 刷新：`GET https://openapi.baidu.com/oauth/2.0/token?grant_type=refresh_token&refresh_token=&client_id=&client_secret=`
- 授权码 `code` 10 分钟、一次性
- 重复申请 token 会使前一个失效；简化模式 token **不能刷新**

### G1. 四种授权模式对照（已读完四页原文）

| 模式 | 拿 code 方式 | 官方定位 | 能否刷新 | refresh_token 一次性 |
|---|---|---|---|---|
| 快速授权 | 未细读 | 快速接入 | 待确认 | 待确认 |
| **授权码模式** | 浏览器回调 `redirect_uri` | 有 Server 端的应用 | ✅ | ✅ 一次性 |
| 简化模式 | 浏览器直接返回 token | 纯前端 | ❌ 不能刷新 | — |
| **设备码模式** | `device_code` 轮询（≥5s） | **弱输入设备**（儿童手表等） | ✅ | ✅ 一次性 |

**关键结论**：设备码模式页关于 `refresh_token` 一次性 / 刷新失败即作废的三段话，
与授权码模式页**逐字相同**。它优化的是「用户怎么完成授权」（免浏览器、免复制 code），
**不是「凭据怎么轮换」**。因此设备码模式**不能**解决「两台机器共用账号会互相顶掉」的问题。

### G2. 设备码模式接口细节
- 申请：`GET https://openapi.baidu.com/oauth/2.0/device/code?response_type=device_code&client_id=<AppKey>&scope=basic,netdisk`
  - 返回：`device_code`、`user_code`、`verification_url`、`qrcode_url`、`expires_in`(300)、`interval`(5)
  - 二维码内容拼接规则：`https://openapi.baidu.com/device?display=mobile&code=<user_code>`
- 轮询换 token：`GET https://openapi.baidu.com/oauth/2.0/token?grant_type=device_token&code=<device_code>&client_id=&client_secret=`
  - 原文：「轮询此接口每两次请求时间间隔应大于5秒」；「轮询次数限制小于 expire_in/interval」
  - 返回与授权码模式完全一致（`access_token` / `expires_in` / `refresh_token` / `scope`）


## H. 错误码（频率/配额/权限/越界）
| errno | 含义 |
|---|---|
| 20011 | 应用审核中，仅限前 10 个完成 OAuth 授权的用户测试 |
| 20012 | 访问超限，调用次数已达上限，触发限流 |
| 20013 | 权限不足，当前应用无接口权限 |
| 20020 | 路径不在允许的访问范围内 |
| 20022 / 20023 | 路径参数格式不正确 / 缺少必需的路径参数 |
| 31034 | 命中接口频控 |
| 31024 | 没有访问权限 / 没有申请上传权限 |
| 31064 | 上传路径错误（须 `/apps/应用名`） |
| -7 | 文件或目录名错误或无权访问 |
| -10 | 容量不足 / 云端容量已满 |
| 42213 | 共享目录鉴权失败 |
| 9013 | hit frequence control（FAQ 上传，非错误码页） |

## I. 目录限制
- 原文：「第三方应用在网盘只能拥有一个文件夹用于存储、上传和下载文件，该文件夹必须位于 `/apps` 目录下…例如产品名称为"云存储"，那么该文件夹为 `/apps/云存储`，用户看到的文件夹为 `/我的应用数据/云存储`。」
- 原文：「`/rest/2.0/xpan/file?method=download`、`method=filemanager`、`method=meta` 和 `method=move` 仅支持访问 `/apps/{appname}` 目录下的文件。」
- 例外/松动：「权限内目录包括平台为应用生成的默认目录，以及用户根据平台授权能力后续可能增加或调整的其他目录范围。」（具体如何增配未给接口）
- `filemetas` 的 `path` 参数支持共享目录 `/uk-fsid` 与专属空间 `/_pcs_.appdata/xpan/`

## J. 配额与提额
- 未审核：「频率控制：10次/每小时」「最大可使用的用户数量：10个用户」「次数控制：按接口单独说明」
- 已审核：「按需分配（白名单制），逐个说明需要更大配额的接口列表」「用户数量：不限制」
- 提额路径：提交应用上线审核，必填「申请开通的API和必要性说明」，「审核通过后，我们将仅开通在此列出的api接口访问权限」；联系 `ext_mars-union@baidu.com`
- 「个人使用」应用（≤10 人）免审，状态为「已上线」
- 上传单独限制：「上传操作1天不能超过10w次」，超限返回 `errno 9013`；具体频控数值"出于安全策略暂不支持公开"

## 致命限制清单（做同步中转站）
1. 只能写 `/apps/{appname}`，无例外通道 → 不能镜像用户任意目录
2. 空文件不支持，单步 2GB，block 单文件 4GB（普通用户）
3. 列表接口 md5 是"云端哈希"非真实 MD5 → 只能靠 `filemetas` 逐文件取真 MD5，成本高
4. dlink 8 小时过期、必须带 UA `pan.baidu.com` 并拼 access_token
5. >50MB 浏览器直下被禁
6. 删除进回收站，无彻底删除接口
7. 未审核 10 次/小时、10 用户 → 完全不可用于真实同步
8. 无秒传接口文档、无增量/变更订阅、无 Webhook
9. 上传 10w 次/天硬上限
10. token 30 天 + refresh 一次性（需可靠持久化）
