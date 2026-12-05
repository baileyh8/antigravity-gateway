# AGY for Magpie

账号额度页支持在卡片底部查看、编辑或清空备注（最多 500 字）。已暂停账号也可编辑。备注保存在插件数据目录。

Account cards support viewing, editing and clearing notes of up to 500 characters, including for paused accounts. Notes are stored in the plugin data directory.

通过 `magpie-agy-embedded`，可以把 AGY 账号池直接装进 Magpie。供应商 ID 为 `agyembedded`。管理员可以为每个账号绑定固定代理出口、查看剩余额度和实际用量，也可以随时暂停账号参与调度。

本项目基于 **[LeeFeee/antigravity-gateway](https://github.com/LeeFeee/antigravity-gateway)** 的分支方向发展。感谢 LeeFeee 的原始实现和持续维护；原作者的 MIT 版权与许可随包保留。

## 与其他 Antigravity 插件的区别

社区的 `agy-cli` 通过官方 CLI 的 ACP 接口执行请求，`agy-tui` 通过官方 CLI 的交互界面执行。本插件新登录时从已安装的官方 `agy` 读取登录配置，用户在浏览器完成 Google OAuth 授权。模型请求由 Magpie 内的插件直接发往 Google 的 Antigravity Code Assist 后端（`cloudcode-pa.googleapis.com` 或 `daily-cloudcode-pa.googleapis.com`）。同一 Google 账号通过这三种插件调用模型，消耗的是同一份 Antigravity 额度。

Magpie 社区已停止向新用户提供其先前的直连插件，原因是 Google 曾停用通过这类方式访问 Code Assist 的账号。本插件也使用直连方式，选择前请考虑账号停用风险。[社区原插件说明](https://github.com/magpie-community/plugins/tree/main/packages/antigravity#readme)

## 管理界面与媒体模型

在 Magpie 左侧打开 AGY，六个页面读取插件内的账号、绑定、模型、计量和日志。账号开关、额度、固定出口在同一张卡上；用量可按模型和执行账号查看。原生用量页仍由 Magpie 渲染，插件提供原生周期名称。旧窗口改名后，按名称匹配的历史趋势可能从新采样点开始。

在 **AGY → 模型** 查看各档的输入类型。支持视频的 Hydrogen 接受带 MIME 的视频附件。通过 Chat API 提交 MP4 时，内容块用 `video_url`，值为 `{"url":"data:video/mp4;base64,…"}`。通过 Magpie Responses 提交时使用 `input_file`，提供 `filename` 与带 MIME 的 `file_data`。用实际文件的完整 Base64 替换省略号。

从远程客户端上传附件时也可提供公网 HTTP(S) URL。客户端本地文件请以内联数据提交。插件默认允许 4 个请求同时解析媒体，聊天 JSON 上限为 64 MiB，解析媒体共享 512 MiB 内存预算。

在同一页启用 `gemini-3.1-flash-image` 后刷新供应商目录。具备生图授权的已绑定账号可在 Magpie 的生图入口调用这个模型。外部调用方从 `GET /v1/models?kind=image` 读取完整模型 ID，并将它作为 `model` 提交到 `POST /v1/images/generations`。每次传一条 `prompt`、`n: 1`；需要图片字节时设 `response_format: "b64_json"`。账号级权限、模型启停和实际出口在派发时再次检查。

参考图编辑使用 `POST /v1/images/edits` 的 multipart 表单，单张参考图填 `image`，多张填 `image[]`。支持最多三张 PNG、JPEG 或 WebP，按原始字节提交。尺寸按宽高比传递，支持 1:1、2:3、3:2、3:4、4:3、9:16、16:9。例如 `1536x1024` 对应 3:2，实际像素由模型决定。质量、背景和文件格式使用模型默认值。

## 安装

插件 `magpie-agy-embedded 0.4.3` 使用 Magpie 的标准 Provider 接口。安装插件无需选号补丁或独立更新器，沿用宿主已有的更新设置。原生用量页的紧凑展示另见[可选宿主界面补丁](https://github.com/baileyh8/antigravity-gateway/blob/main/docs/magpie-native-quota/README.md)。

- 在 Magpie 的插件管理中使用 npm 包名 `magpie-agy-embedded`。离线安装可下载 [Release](https://github.com/baileyh8/antigravity-gateway/releases/latest) 的 `magpie-agy-embedded-0.4.3.tgz`，核对同页 `SHA256SUMS`。
- 安装 Bun 1.3+，本次验收使用 1.3.13；原生传输资源及生产依赖随插件分发。
- 新账号 Google OAuth 授权需安装官方 `agy`，插件从其安装文件发现登录配置；也可用插件选项 `agyPath` 指定安装路径。生成请求由插件自身发送。

```sh
tar -xzf magpie-agy-embedded-0.4.3.tgz
magpie plugin add "$PWD/package"
magpie plugin options "$PWD/package" '{"port":19879}'
magpie web --gateway
```

在 Magpie 供应商页找到 **AGY**，选择 **启用 AGY 账号池（调用入口）**。也可执行：

```sh
magpie plugin login agyembedded 3
```

登录引用显示为 **AGY 账号池**，它只引用插件内的池，不包含 Google 凭据。添加真实账号后，在供应商页刷新模型，再将需要的模型和池入口授权给调用方 Key。

## 添加账号和固定出口

1. 打开 Magpie 侧栏 **AGY → 出口 → 添加代理**。配置 HTTP/HTTPS 入口后可查看绑定账号。需要核对公网 IP 时，点「管理 → 检测公网 IP」，该检查经此代理向 ipify 查询。
2. 在供应商 **AGY** 中选择 **Google 账号授权**，输入出口 ID，完成浏览器授权并提交回调地址或授权码。插件保存真实账号与绑定，Magpie 保存该账号的额度展示引用。
3. 已有账号可在 **AGY → 账号额度** 导入本地 JSON 并指定出口，再在供应商页选择 **关联已导入的 AGY 账号**，输入账号详情中的 ID。
4. 真实账号的 Magpie 引用只显示额度，不提供模型、不接收生成请求。启停、调度权重和实际账号状态统一在 AGY 页面维护。

默认数据目录 `~/.config/magpie-agy` 与独立网关分开，可用 `dataDir` 指定绝对路径。卸载插件保留数据，账号凭据和代理配置应作为敏感资料备份。授权、续期、模型发现、额度查询和生成均沿各账号绑定出口；缺少绑定时拒绝发送。

模型设置与用量账本损坏时，先停止读写该目录的 Magpie，备份整个 `dataDir`。在插件安装目录运行 `bun src/recover-store.js "$FILE" --check`，其中 `FILE` 指向 `models.json` 或 `usage/usage-state.json`。用 `--restore` 恢复已核对的上一份快照，恢复记录保存在主文件同目录的 `store-recovery.jsonl`。用量快照依赖同目录下的 `days/`，备份和还原时一起保留。

## 页面与统计

- **额度**：Magpie 原生额度页分别显示真实账号的 Gemini 和 Claude/GPT 窗口；AGY 页面桌面一行三张紧凑卡。蓝色外圈是 5 小时，紫色内圈是周。Argon 不再单列额度，Cloud Code Argon 过渡期共用 Gemini 额度，模型是否存在以上游目录为准。
- **用量**：Magpie 原生账本以 **AGY 账号池** 汇总请求及输入、输出、缓存 token；插件不额外调用 `auth.calls` 或 `magpie.usage`，避免重复记账。实际执行邮箱、逐账号用量及 30 天请求明细在 AGY 页查看。
- **模型**：只有池入口发布已启用、健康且绑定出口账号的权限并集。调度仍逐账号校验权限；模型的上下文、输出上限采用有权限账号的保守共同值，并应用管理员设置。暂停、移除权限后的缓存模型不能绕过发送前检查。
- **Key、路由和分组**：使用 Magpie 原生功能。Key 授权池入口即允许 AGY 在插件内所有启用账号中调度；原生 Key 不再用于限定某一个真实 Google 账号。需要账号隔离时使用独立插件数据目录与独立 Magpie 实例。

## 调度与错误边界

一个持久 AccountPool 负责完整选号。每账号 5 路、总并发及有界队列沿用核心设置；正常会话亲和 20 轮，低额度 5 轮，TTL 5 小时，忙账号可分流。5 小时保留 10%，周保留 5%。发送期间锁定实际出口，取消及关闭会释放账号槽。

Magpie 先验证调用方对池入口和模型的授权。客户端会话标识只用于亲和，不是账号授权；伪造旧选号票据不会生效。上游首次拒绝保留真实状态及合法退避，不换账号重发。429 的公开错误注明对应模型，避免宿主把 Gemini 的保留线扩大成整个池的冷却；容量 503 与账号健康分别处理。

管理端只监听回环，写操作校验 Host、Origin 和每次启动生成的管理令牌。Schema 在线程中校验，原生 helper 按出口复用；数据目录单写者守护防止两个实例同时更新账号状态。

## 从 0.1.0 升级与回滚

先备份插件数据目录和 Magpie 配置，保留原插件安装包。用 0.4.3 替换插件安装路径并重新加载，再用官方 Magpie 启动。已有真实账号引用自动变为额度身份，Google 凭据和出口无需迁移；需额外启用池入口并刷新模型。

原来只授权单账号的调用方 Key 不会被静默改成全池权限，需要由管理员重新授权 **AGY 账号池**。老的账号点名请求会被拒绝。历史原生用量记录仍保留原账号，新调用记到池入口，插件账本继续记录实际账号。

回滚时停止当前实例，恢复原插件包、配置备份及其匹配的宿主。0.1.0 的补丁源码和配套宿主保留在 `.53` Release 与 Git 历史，不是 0.2.0 的依赖。不要同时启动两个实例写同一数据目录。

## 验收

[本版验收记录](https://github.com/baileyh8/antigravity-gateway/blob/main/plugins/magpie/ACCEPTANCE.md)

```sh
node --test tests/magpie-*.test.js
python3 plugins/magpie/tests/run.py /absolute/path/to/official-magpie
node scripts/build-magpie-plugin.js /absolute/path/to/new-staging-directory
(cd /absolute/path/to/new-staging-directory && npm pack)
```

## English

### How this provider accesses Antigravity

The community `agy-cli` plugin sends requests through the official CLI’s ACP interface. The `agy-tui` plugin uses the CLI’s interactive session. For a new sign-in, `magpie-agy-embedded` reads login configuration from the installed official `agy` and opens Google OAuth in the browser. Its Magpie provider, `agyembedded`, then sends model requests directly to Google’s Antigravity Code Assist backend (`cloudcode-pa.googleapis.com` or `daily-cloudcode-pa.googleapis.com`). Operators can bind each account to a fixed proxy, check its remaining quota and actual usage, and pause it in the shared pool. All three plugins consume the same Antigravity quota when used with the same Google account.

Magpie’s community withdrew its earlier direct provider for new users after Google suspended accounts using that access method. This plugin also connects directly, so account suspension is a risk to consider before installation. [Community withdrawal notice](https://github.com/magpie-community/plugins/tree/main/packages/antigravity#readme)

AGY 0.4.3 is an embedded Magpie provider: Google grants, fixed exits, discovery, quota-aware admission and generation run inside its Bun host. No separately deployed AGY gateway is required. It uses standard provider APIs, without a required host patch or a custom updater. Keep Magpie's normal automatic updates. Bun 1.3+ is required; native helpers and production dependencies ship with the plugin. New OAuth sign-ins discover login metadata from an installed official `agy` binary or the `agyPath` option.

Hydrogen video inputs use a Chat `video_url` part or a Responses `input_file` containing the video data URL. Enable the granted image model in AGY’s model settings and refresh the provider. Select it in Magpie’s image generator or request its exact ID from `GET /v1/models?kind=image` and send a prompt to `POST /v1/images/generations`.

Remote clients can send media inline or by public HTTP(S) URL. Send local files inline. The default limits are four concurrent media requests, 64 MiB per chat JSON body, and a shared 512 MiB reservation budget for media processing.

Install the npm package `magpie-agy-embedded` from Magpie, or extract the release package and run `magpie plugin add "$PWD/package"`. Set options with `magpie plugin options`, start Magpie, and choose **启用 AGY 账号池（调用入口）** under AGY sign-in (`magpie plugin login agyembedded 3`). Create a fixed proxy in the AGY page, then sign in through Google OAuth or import and link an existing account. Refresh models after adding accounts. The pool is the only generation identity; individual account references show native quota windows but publish no models and cannot generate.

Magpie authorizes client keys against the pool and models, and records each request once under **AGY 账号池**. Actual-account usage and emails are available in the AGY page. Pool access permits internal scheduling across every enabled AGY account; native keys cannot restrict generation to an individual underlying Google login. Use separate instances/data directories when that isolation is required. Existing account-restricted keys fail closed after migration and require explicit pool authorization.

The persistent AccountPool retains five slots per account, bounded concurrency/queueing, 20/5-turn affinity, five-hour TTL, and 10% five-hour / 5% weekly reserves. Generation locks its fixed exit. Refusals retain their status and delay, without account rotation; model-named 429s prevent cross-model native cooldowns. Credentials and original signed tool histories remain inside the plugin. Back up both plugin data and Magpie settings before upgrading; restoring 0.1.0 requires its matching companion host. See ACCEPTANCE.md for tested paths and limits.

Based on LeeFeee/antigravity-gateway. We thank LeeFeee for the original implementation and continued work. Original MIT attribution is included. StraviaPlatform informed interface/test design; no Stravia source is bundled.
