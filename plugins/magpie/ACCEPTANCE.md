# 0.2.0 验收记录

2026-12-01。使用 GitHub 官方 Magpie 0.1.5231 的 macOS arm64 和 Linux x64 CLI/Web 发行包，下载摘要与 GitHub Release 一致。没有应用选号或压缩钩子补丁，日常 Magpie 的配置和自动更新保持原状。

| 检查 | 结果 |
| --- | --- |
| 全量核心回归 | 1022 通过，0 失败 |
| 插件定向回归 | 15 通过，覆盖池身份、权限、准入、绑定、取消、模型、额度、错误及管理接口 |
| 官方 macOS 宿主回环 | 39 次合成上游调用全部完成；另有 1 次预期的本地保留线拒绝 |
| 原生总账 | 40 笔含 1 笔拒绝，78 输出 token，与 39 次合成结果各 2 token 一致；均记到 AGY 账号池 |
| 调度 | 普通第 21 轮、低额度第 6 轮切换；5 路满载后第 6 路分流；固定出口收据匹配实际账号 |
| 登录与 Key | 真实账号额度身份无模型、不能生成；原单账号受限 Key 和越权点名被拒绝；池 Key 正常 |
| 额度分组 | Gemini 到保留线后，模型分组仍可使用额度充足的 Claude/GPT；宿主不再冷却整个池 |
| 工具往返 | 合成参数、调用 ID、单个回执及原签名保持；非流式和 SSE 均通过 |
| 真实 Google | 从插件安装包加载正式入口，Hydrogen High 工具调用及带签名回执两轮均 200，最终 OK |
| 真实耗时 | 最终验收约 2.24 秒 / 1.74 秒；完成后到下一次调用等待 65 秒 |
| 真实记账 | 原生池账本 2 笔、104 输出 token；AGY 请求日志两笔均属于实际执行账号 |
| 管理和数据 | 导入、固定绑定、鉴权及实际账号日志通过；缺少绑定不发送；临时 access-only 凭据已删除 |
| 生产隔离 | 独立网关的账号文件和代理配置前后摘要一致；没有替换生产网关或日常 Magpie |

本版共执行两组真实工具往返，4 次生成均 200。第一组生成、签名和原生总账已通过，但脚本在第二条请求日志的定时刷盘前检查，误报日志不齐；没有上游拒绝。补上刷盘等待后，重新验收两轮并核对两条实际账号日志。第一组耗时约 2.00 / 1.71 秒，原生总账 2 笔、123 输出 token；两组均保持相同账号和原绑定出口，不重放业务会话。

测试覆盖真实 Hydrogen High。新 OAuth 浏览器登录继续复用网关现有流程，钩子用合成授权响应回归；本轮真实登录态由 VPS 内的已有有效 access token 提供，不携带 refresh token、不搬到本机、不写回生产。没有探测账号并发上限。

1022 项回归不包含旧版宿主选号桥的 8 项测试；新版移除了该桥，新增标准池入口相关回归，不能直接用测试数量与旧版比较覆盖程度。一次独立测试遇到守护端口冲突，重跑通过，后续完整测试通过。

## 运行检查

```sh
node --test tests/magpie-*.test.js
python3 plugins/magpie/tests/run.py /absolute/path/to/official-magpie
```

回环脚本只用合成凭据和回环代理，禁止外部网络；真实 Google 验收另行在授权 VPS 的隔离 HOME 执行。通过单元测试、通过真实请求与发布安装包是分别核对的步骤。


## 0.3.0 管理页与图片目录验收

- 在带有 `sandbox allow-scripts` 的隔离页面中加载正式 HTML、ES 模块和实际插件管理 API。合成账号用于排版验证，账号、模型、出口、看板、用量与日志页面均可打开。四档测试模型展示文本与图片输入，查看单条日志能读到首字时间。
- 实际 Magpie 宿主的隔离回环通过，40 次合成上游调用。目录区分图片输入与纯文本模型；测试 PNG 通过 Chat Completions 传给 provider 后字节摘要一致，签名工具回执也通过。
- 1,025 项网关测试在并行度 2 下通过。账号绑定、保留额度与原生按池记账继续工作。宿主原生卡布局是独立的可选界面补丁，参见[说明](../../docs/magpie-native-quota/README.md)。

![正式管理页的合成账号截图](screenshots/accounts-desktop.png)

[手机账号页](screenshots/accounts-mobile.png) · [用量页](screenshots/usage-desktop.png)

## 0.4.0 生图与视频输入验收

- 1,029 项 Node 测试通过。覆盖仅出现在上游专用生图目录的模型、撤权、模型停用、排队期间停用、固定出口、首次 429 和格式校验。
- 使用三组 macOS Magpie 组合进行隔离双跳回归，服务端为官方 0.1.5159 或 0.1.5231，连接端为官方 0.1.5159 或补丁版 0.1.5159。每组 12 次回环请求。文生图与参考图编辑均返回预期图片，Chat 两种视频格式、Responses 和 Messages 的 MP4 字节均与原文件匹配。只授权对话的密钥无法生图。
- 在管理页沙箱打开模型列表，四档测试对话模型显示视频输入，生图行可直接打开专用接口详情。
- 真实出图单次 200，返回可解码的 1024 × 1024 JPEG。参考图编辑的验证使用回环夹具。

在 macOS 上可用以下命令单独复验双跳媒体传输，调用两个隔离的 Magpie 进程及本地合成上游。

```sh
python3 plugins/magpie/tests/native_media.py /absolute/path/to/magpie
```

## 0.4.1 发布前验收

在官方 Magpie 0.1.5231 与本机 0.1.5159 补丁宿主分别从候选 npm 包冷安装，完成池身份登录，重启后管理页可用。用候选包内的生产模块和合成上游验证了 43 次调度回环，覆盖固定出口、额度保护和签名工具回执。两组宿主组合各完成 12 次视频和生图回环。维护仓库的 Linux Node 20/24、管理后台和发行包 CI 均已通过。[修复 PR](https://github.com/baileyh8/antigravity-gateway/pull/67)

Cold-install checks on both Magpie hosts used isolated data. Routing and media tests used synthetic upstreams. The preceding 0.4.0 section records the earlier live media results.

## 0.4.3 发布前验收

- 账号额度页卡片底部新增备注展示与编辑入口（最多 500 字、支持清空与并发修改冲突提示），已暂停账号同样可用；备注持久化在插件数据目录的 `account-notes.json`，在真实 Magpie 管理页 390px 与 1091px 视口完成保存、刷新回读与无溢出验收。
- 扩展 `ANTIGRAVITY_SEMANTIC_INSTRUCTION_ENVELOPE=all` 覆盖含 Claude 在内的全部模型（同时保留 `gemini` 仅限 Gemini 范围及默认捕获路径对非 Gemini 模型不改动的行为）。同账号同出口 A/B 对照确认 Codex 长系统指令在 `claude-opus-5-5-high` 上未封装返回 429、封装后返回 200，随后通过真实 Codex → 本机 Magpie → 东京 Magpie → AGY 插件 0.4.3 端到端实测返回 HTTP 200。
- 全量核心测试、管理后台检查/测试/构建、Go 原生传输测试及插件冷装冒烟全部通过。

Account card notes (viewing, editing, clearing, optimistic conflict checks) were verified on the live management UI at 390px and 1091px viewports. Setting `ANTIGRAVITY_SEMANTIC_INSTRUCTION_ENVELOPE=all` now covers non-Gemini models including Claude Opus 5.5, verified with controlled A/B probes and an end-to-end Codex → Magpie → AGY 0.4.3 request returning HTTP 200.
