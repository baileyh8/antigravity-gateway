# Magpie native quota overview: remote account pools

[remote-pool-overview.patch](remote-pool-overview.patch) is a source patch for [yetone/magpie at 7d0a9ee](https://github.com/yetone/magpie/tree/7d0a9ee73451bf94a2d571fc84c22e07c294d4d3). The AGY plugin sends quota data through Magpie’s public usage contract. Magpie owns the native quota card’s DOM, fold settings, masking, locale, used/remaining mode and account focus. This patch belongs to the host UI. The plugin package can be installed independently.

On the native Overview, a shared remote subscription with at least four named accounts and pooled percentage readings starts collapsed for profiles without saved fold preferences. The existing **All N accounts** control remains available. A profile with prior preferences retains them, including an older explicitly opened card. Each percentage window shows the number of included accounts, its oldest contributing cache timestamp when present, and a button identifying its lowest remaining reading. Click or use the keyboard to open that account's native detail, including reset times and history where available. The summary never prints unmasked account names.

The calculation uses the host’s existing per-plan, per-pool and per-window aggregation. A cached reading past its reset time is excluded; a missing reading is not a zero balance. The lowest button always names remaining percentage, even when the other meters show used. Cash balances, gateway keys, single accounts, the original tray layout, nonremote subscriptions, and the table view retain their layouts. A new pool on a legacy profile can be folded manually if earlier global preferences had already been saved.

## Source verification

From a checkout of the upstream commit linked above:

```sh
git apply --check /path/to/remote-pool-overview.patch
git apply /path/to/remote-pool-overview.patch
node --test --test-name-pattern="shared quota pool|en: a provider.s accounts fold" internal/gui/tests/usage-all-fold.test.cjs
```

Use the upstream GUI test dependencies, with Playwright's Chromium and WebKit installed. All four cases passed against native pages and synthesized loopback responses. They cover cached/expired readings, coverage, lowest-account selection, account masking boundaries, click/keyboard expansion, persistence after reload and preservation of an older saved preference. The same patch also passed `git apply --check` against v0.1.5159 with the existing compaction fix. No updater, provider credentials or gateway configuration is part of the patch.
