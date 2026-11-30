# Magpie 内嵌账号调度

此目录是 AGY 的调度适配器和 Magpie 宿主源码补丁。适配器在插件进程内使用现有的 AccountPool、QuotaManager 和 ProxyManager。当前交付供开发集成，正式插件安装包及内置 OAuth 管理页仍在开发中。

## 调用路径

Magpie 完成调用方 Key 授权、模型路由和账号筛选后，只把本次可用的登录身份交给该 Provider 的选号钩子。点名请求只提供点名账号。每个登录身份的 `metadata.routingId` 对应一个 AGY 账号的稳定 ID。插件在进程内复用同一个账号池及调度器，按 Gemini 或 Claude/GPT 的额度、会话轮数和实时空位选择账号。余额相近时沿用核心的加权选择。Magpie 用返回的索引确定本次请求的登录身份，并按该身份写入原生用量账本。

选中账号时就占用并发位，成功才计一轮。一个临时凭证将并发位交给同一账号、会话和模型的 fetch，使用一次即失效。交接前会复核模型权限、账号启停和额度；发送期间锁住出口绑定。取消、超时或停用插件都会释放待交接的并发位。宿主缺少选号接口时，发送入口返回 `host_account_selection_required`。

```js
// pool and proxies belong to the same embedded instance.
// Create proxies with requireBinding: true, and attach the quota manager to pool.
const routing = createAccountRouting(pool, proxies);

// Add these to the provider's auth hooks.
const selectAccount = routing.selectAccount;
const cancelSelection = routing.cancelSelection;

// Inside auth.loader(getAuth)'s fetch, after request normalization:
const result = await routing.dispatch(getAuth, init.headers, normalized, model, {
  signal: init.signal
});
// On plugin shutdown:
routing.close();
```

## 本地回归

宿主补丁基线为 Magpie `v0.1.5159`。也验证了已有本机补丁 `+bailey.7413` 的源码基线。在单独的 Magpie 源码目录中应用补丁，构建临时可执行文件即可验收。四个绝对路径分别指向 AGY 仓库、Magpie 测试检出、宿主补丁、临时构建的可执行文件。

```sh
git -C "$magpie_checkout" apply --check "$selection_patch"
git -C "$magpie_checkout" apply "$selection_patch"
(cd "$magpie_checkout" && go build -tags nogui -o "$magpie_binary" .)
(cd "$agy_checkout" && node --test tests/magpie-account-routing.test.js)
python3 "$agy_checkout/plugins/magpie/tests/run.py" "$magpie_binary"
```

宿主验收需要 macOS、Bun、Python 3 和已安装依赖的 AGY 仓库。测试在独立 HOME 中安装测试 Provider。三个测试账号分别绑定三个回环代理，原生传输 helper 只与本地代理通信。测试覆盖普通会话 20 轮、低额度 5 轮、满 5 路分流、点名和受限 Key，以及全部触线时的 429。每次都用代理回执与 Magpie 原生账本核对执行账号。实际 Google 生成、OAuth、工具签名续接和宿主正式发布是后续验收项。

[宿主源码补丁](patches/magpie-0.1.5159-account-selection.patch) · [隔离宿主验收](tests/run.py)

在上述隔离宿主上，经普通模型入口发起的会话首先选中 C（5 小时剩 98%、周剩 84%），连续 20 次成功后换到 A。三账号两个窗口都降到 20% 及以下时，第 6 轮换到 A。并发场景让测试代理暂缓回复，C 保持 5 笔在途时，第 6 笔已到达 A 的出口。显式点名 B 和仅授权 B 的调用方 Key 都由 B 执行。该 Key 点名 C 返回 403，全池触线返回 429 和 15 秒退避，这两次均未到达代理。显式配置的路由组可以在 Gemini 触线后使用仍有额度的 Claude 测试模型。成功的 38 笔在三个出口分别记录 C 32 笔、A 4 笔、B 2 笔，宿主账本的输出 token 逐账号吻合。

## Stravia 实现对照

查阅提交 `c1f82c9` 时，Stravia 将路由目标筛选和 Antigravity 模型参数解析放在两个位置。

| 源码 | 实现与本次取舍 |
| --- | --- |
| [宿主选路](https://github.com/Stravia-AI/StraviaPlatform/blob/c1f82c90dd21263e33bdd0c6ec9195224c73bf9a/backend/crates/stravia-core/src/router/selector.rs#L649) | 宿主先过滤停用、凭据失效、额度挂起或处于冷却的目标，再按策略选路。本次沿用这个分工，Magpie 负责授权范围，AGY 负责已有的 20／5 轮和每账号 5 路策略。 |
| [模型档位](https://github.com/Stravia-AI/StraviaPlatform/blob/c1f82c90dd21263e33bdd0c6ec9195224c73bf9a/backend/crates/stravia-vendor-antigravity/src/selector.rs#L60) | 按目录中的 variant 解析具体模型和思考档。显式请求不支持的档位会报错。适合后续做模型参数回归。 |
| [额度解析](https://github.com/Stravia-AI/StraviaPlatform/blob/c1f82c90dd21263e33bdd0c6ec9195224c73bf9a/backend/crates/stravia-vendor-antigravity/src/allowance.rs#L166) | 区分额度缺失、明确为零和额度项被禁用。按 bucket 去重，拒绝相互矛盾的重复记录。这给额度解析增加了可靠的测试用例。 |
| [会话状态](https://github.com/Stravia-AI/StraviaPlatform/blob/c1f82c90dd21263e33bdd0c6ec9195224c73bf9a/backend/crates/stravia-vendor-antigravity/src/lifecycle.rs#L546) | 用版本校验提交会话状态，避免较晚返回的旧请求覆盖新状态。本项目用现有核心的成功计数和一次性交接约束并发请求。 |

StraviaPlatform 使用 AGPL-3.0。本次独立实现了接口与测试，没有移植其 Rust 源码。对照范围为源码和测试设计；社区分享的线上成功率未经独立测量。

## English

This development adapter reserves one AGY account from the logins authorized by Magpie and transfers that reservation to the selected provider fetch. The gateway then bills the same login that actually served the request. The isolated macOS acceptance harness requires the opt-in host patch above. Its upstream is a loopback responder. No Google sign-in, deployment, or desktop application update is performed.
