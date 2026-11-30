# AGY for Magpie

AGY 的第二种安装方式。插件在 Magpie 的 Bun 宿主中直接运行 AGY 核心，使用现有的 Google OAuth、原生传输、账号额度和调度。模型调用直接到 Google。Magpie 管理调用方 Key、模型路由与原生用量账本，AGY 页面管理上游账号、出口、模型参数和请求日志。

本项目基于 **[LeeFeee/antigravity-gateway](https://github.com/LeeFeee/antigravity-gateway)** 的分支方向发展。感谢 LeeFeee 的原始实现和持续维护，原作者的 MIT 版权与许可随包保留。Magpie 宿主补丁保留 yetone 的 MIT 许可。

## 安装要求

首版插件为 `magpie-agy-embedded 0.1.0`。自动调度需要 Magpie 的账号选择钩子，官方 `0.1.5159` 尚无该接口。本 Release 同时提供 `0.1.5159+bailey.agy1` 配套命令行宿主，支持 macOS Apple Silicon 和 Linux x64。配套宿主保留本地的压缩钩子补丁，再加入账号选择接口。源码补丁见 [patches](patches)。

- 下载对应平台的 `magpie-agy-selection-*` 与 `magpie-agy-embedded-0.1.0.tgz`，核对 `SHA256SUMS`。
- Bun 需要 1.3 或更高版本。验收使用 Bun 1.3.13。原生传输的已编译资源随插件分发。
- 新账号 OAuth 登录需要安装官方 `agy`，插件从其安装文件发现登录配置。也可通过 `agyPath` 指定文件路径。实际生成由插件内的原生传输执行。
- 官方 Magpie 更新如果缺少选号接口，插件会返回 `host_account_selection_required`。配套宿主以单独文件分发，使用哪个宿主由部署者选择。

在下载目录执行，示例使用 macOS 配套宿主的文件名。

```sh
chmod +x ./magpie-agy-selection-darwin-arm64
tar -xzf magpie-agy-embedded-0.1.0.tgz
./magpie-agy-selection-darwin-arm64 plugin add "$PWD/package"
./magpie-agy-selection-darwin-arm64 plugin options "$PWD/package" '{"port":19879}'
./magpie-agy-selection-darwin-arm64 web --gateway
```

Linux 使用 `magpie-agy-selection-linux-x64`。已有 Magpie 部署可以应用源码补丁自行构建。请在配置中保留配套宿主依赖，升级后运行本文的验收脚本再切换。

## 添加账号与出口

1. 打开 Magpie 侧栏的 **AGY → 出口**，添加 HTTP/HTTPS 出口并记下 ID。
2. 在 Magpie 的供应商中找到 **AGY**，选择 **Google 账号授权**，输入出口 ID。完成浏览器授权，将回调地址或授权码填回 Magpie。
3. 插件将账号和绑定出口一起保存，Magpie 只保存该账号的稳定引用。授权、续期和生成都经过指定出口。
4. 已有账号可在 **AGY → 账号额度** 选择本地 JSON 文件导入并指定出口。然后在 Magpie 选择 **关联已导入的 AGY 账号**，输入账号详情中的 ID。

插件默认数据目录为 `~/.config/magpie-agy`，与独立网关的数据目录分开。`dataDir` 可以指定绝对路径。停用或卸载插件会保留账号和统计文件，备份、迁移或删除由部署者管理。账号文件和代理配置应按敏感资料保管。

## 日常管理

- **账号额度**。桌面一行三张紧凑卡，Gemini 与 Claude/GPT 各显示同心环。蓝色外圈代表 5 小时，紫色内圈代表周。点击邮箱看 ID、状态、重置时间和权限，也可删除账号。卡上直接启停。Argon 的历史独立额度不再显示，Cloud Code Argon 调度共用 Gemini 额度。
- **模型**。按当前登录账号的实时目录发现，保留上下文和输出上限，可启停模型或设置默认输出参数。宿主的模型缓存需要正常刷新后反映设置变化。
- **用量与日志**。原生 Magpie 用量页记录实际执行账号的输入、输出和缓存 token。AGY 页面提供核心用量和 30 天请求明细。两套视图各自读取对应账本，插件不通过 `auth.calls` 重复上报调用。
- **Key 和路由**。使用 Magpie 原生管理。插件不额外创建网关 Key。

## 调度和隔离

宿主先完成调用方授权、模型路由和账号筛选，插件只在获准的候选登录中选号。一次性交接凭证将预留的并发位传给同一账号、会话和模型的 fetch。发送前复核账号启停、实时权限和额度，发送期间锁住出口绑定。

策略复用核心的每账号 5 路、总并发和有界队列，默认 20 轮会话亲和，低额度 5 轮，5 小时保留 10%、周保留 5%。忙账号可以分流。上游拒绝先以真实状态和合法退避时间返回宿主，模型容量退避与账号额度分别处理。

管理服务只监听回环地址，浏览器写操作需要每次启动生成的管理令牌。页面通过 Magpie 的页面服务入口访问。打开页面本身不发模型生成请求。运行目录有单写者守护，Schema 在线程中校验，原生 helper 按出口复用，停止时释放待执行预约并保存统计。

## 验收

[验收明细和安装包截图](ACCEPTANCE.md)

本次从实际安装包启动配套 Magpie，在 VPS 的隔离 HOME 中使用一个现有账号的临时 access-only 登录态及原固定出口。Hydrogen High 完成真实工具调用和带原签名的回执续接，两个请求均 200，间隔至少 65 秒。回执后输出 `OK`，宿主账本按同一账号记录 2 笔和 105 个输出 token。临时登录态已删除。

另有一次工具生成 200，最初的验收脚本只检查响应中的显式签名字段，提前结束了该样本。查阅 Magpie 实现后，修正为接受工具 ID 中的签名引用。续接验收检查 Google 原签名的摘要在原生状态中保留，不写出签名原文。

隔离回环回归共 40 笔，覆盖 20／5 轮轮换、满 5 路分流、点名账号、受限 Key、本地额度拦截、模型组后备、原生额度卡和合成签名往返。安装包另通过管理接口鉴权、账号导入、出口绑定、桌面三列和手机布局检查。真实调用的覆盖模型为 Hydrogen High。新建 OAuth 登录复用现有网关实现，插件钩子已做隔离回归，本次真实调用使用导入的已有登录态。

```sh
node --test tests/magpie-*.test.js
python3 plugins/magpie/tests/run.py /absolute/path/to/patched-magpie
node scripts/build-magpie-plugin.js /absolute/path/to/new-staging-directory
(cd /absolute/path/to/new-staging-directory && npm pack)
```

## Stravia 对照

参考 [StraviaPlatform](https://github.com/Stravia-AI/StraviaPlatform) 的接口与测试设计，采用宿主先过滤授权范围、插件持有账号状态的分工，关注额度缺失与零值的区别。实现复用本项目 AGY 核心。Stravia 的 Rust 源码未移入本安装包。

## English

AGY runs inside Magpie as an embedded provider and connects directly to its existing Google upstream. Magpie owns client keys, routes and its native usage ledger. The plugin owns upstream grants, fixed proxies, quota-aware admission and the management page.

Version 0.1.0 requires the account-selection host hook. Stock Magpie 0.1.5159 lacks it. This release includes opt-in companion CLI builds for macOS arm64 and Linux x64, versioned 0.1.5159+bailey.agy1, plus their MIT-licensed patches. Bun 1.3+ is required. Install the extracted plugin folder with the companion host's plugin add command. Provider options include dataDir, port (19879 by default) and agyPath. A new OAuth sign-in discovers client metadata from an installed official agy binary. Imported accounts can be linked by stable ID from Magpie's provider sign-in.

Actual-package acceptance completed a Hydrogen High tool call and a signed continuation through an isolated Magpie on the VPS, retaining the same account and fixed exit. Both returned 200 and the native ledger recorded two calls. The temporary access-only fixture was removed. Synthetic host tests cover scheduling, restricted keys, quota isolation and signature round-trips. New interactive OAuth uses the gateway's existing flow and was tested at the plugin boundary with synthetic responses. The management page supports compact three-column quota cards and mobile layouts.

Based on LeeFeee/antigravity-gateway. We thank LeeFeee for the original implementation. Original MIT attribution is included, as is yetone's MIT license for the Magpie host patches.
