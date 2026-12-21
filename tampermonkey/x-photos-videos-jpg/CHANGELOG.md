# Changelog

## 2.1.0 - 2026-12-22

- **消除刷新与切换标签时的位置闪烁 / 居中偏移**：
  - 修复 `MutationObserver` 的 100ms 尾防抖在页面加载期间被持续重置（防抖饥饿，实测延迟达 ~1.3 秒才插入「视频」标签导致整行标签横向跳动）的问题，改为标签未分裂时走首帧 `requestAnimationFrame`（<16ms）即时分裂。
  - 修复新版 X 下拉标签隐藏箭头后仍残留 `pe-2`、`gap-2`、`w-4 shrink-0` 占位及未激活态 `group-not-data-active/tab:translate-x-3`（12px 水平位移）的问题，实测「照片」「视频」文字在激活/未激活态均为 0px 精准居中。
  - 切换视频模式后立即重设原生标签文案，防止 React 重绘导致两个标签均显示为「视频」。
- **大幅降低全站 CPU 占用**：
  - 非个人主页路由（如 `/home`、`/i/history/likes`）直接跳过全部标签栏扫描与调度；个人主页标签已就位时走 O(1) 快速路径，并忽略 `<article>` 内部滚动/点赞触发的 DOM 变更。
  - `scanImages` 跳过无子元素的叶子节点 `querySelectorAll`；`toJpegUrl` 增加字符串快速预筛，避免对非 `/media/` 或已是 `format=jpg` 的地址反复构造 `URL` 对象。

## 2.0.0 - 2026-12-21

- 合并升级：在免刷新 SPA 独立「照片 / 视频」标签切换（原 1.0.4）基础上，重新合入帖文图片真正 JPEG 改写（`src` / `srcset` / `<source type="image/jpeg">`）、右键另存为保障与加载失败自动回退缓存（原 1.0.0）。
- 修复原 1.0.4 在 `@grant none` 模式下直接调用 `GM_getValue` 导致报错的问题，改为安全读取 `localStorage` 并兼容可选 `GM_getValue`。
- 增强静默切换菜单隐藏样式，除旧版 `#layers` 外同步覆盖新版 X Base UI 浮层，避免切换闪烁。
- 修复直接打开 `?filter=video` 时被默认 `defaultMediaType` 误切回照片的问题，并支持 `Ctrl`/中键点击新标签页直达对应分类与键盘方向键导航。
- 按 `scripts-toolbox` 仓库规范补齐标准脚本头（`@namespace`、`@updateURL`、`@downloadURL` 等）。
