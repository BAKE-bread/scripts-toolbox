# x-keep-unliked-in-list

在 X（Twitter）喜欢列表中取消点赞时，阻止帖子从当前列表瞬间消失，仅取消红心并原地保留，方便就地重新点赞或继续浏览，无需额外面板。

Keep unliked posts in place on X (Twitter) likes timelines instead of vanishing immediately — toggling only the heart icon so you can re-like in place without any extra panel.

## 功能特性 / Features

- **原地保留不跳动**：在 `/i/history/likes` 与 `/<用户名>/likes` 中手动或脚本取消点赞时，正常向 X 发送取消点赞请求并熄灭红心、更新点赞数，但阻止帖子被立即从列表移除。
- **就地重新点赞不置顶重复**：若误触取消点赞，在原处再次点击红心即可恢复点赞，不会把帖子重复插入或跳动到列表顶部。
- **支持详情页往返**：从喜欢列表点进某条帖子详情页取消点赞后再返回，列表中的原帖依然保持在原处（红心已熄灭）。
- **刷新自然同步**：仅影响当前内存中的列表视图；手动刷新页面后会按 X 服务端最新状态加载。
- **零界面侵入、零常驻性能开销**：无悬浮窗与额外按钮；挂钩完成后自动停止 DOM 监听，兼容新版 Relay 与旧版 Redux 前端，且与 `x-media-archiver` 协同工作无冲突。

## 安装 / Install

1. 安装 [Tampermonkey](https://www.tampermonkey.net/) 或 [Violentmonkey](https://violentmonkey.github.io/)。
2. 点击一键安装：[x-keep-unliked-in-list.user.js](https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/tampermonkey/x-keep-unliked-in-list/x-keep-unliked-in-list.user.js)

## 实现原理 / How It Works

新版 X（Relay）在 `likeButtonControlUnfavoriteMutation` 完成后，会在 `onCompleted` 回调中调用 `RelayEnvironment.commitUpdate`，读取当前用户的 `favorites_by_time_timeline_v2` 时间线并移除对应条目（重新点赞时则执行插入）。本脚本在喜欢列表上下文中精准跳过该时间线列表更新，同时保留点赞突变自身的 `optimisticUpdater` / `updater` 以正常切换红心与点赞数，并附带基于时间窗的 store 代理兜底层及旧版 Redux 兼容层。

## 变更日志

见 [CHANGELOG.md](CHANGELOG.md)。
