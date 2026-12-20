# Changelog

## 2.0.0 - 2026-12-21

- 合并升级：在免刷新 SPA 独立「照片 / 视频」标签切换（原 1.0.4）基础上，重新合入帖文图片真正 JPEG 改写（`src` / `srcset` / `<source type="image/jpeg">`）、右键另存为保障与加载失败自动回退缓存（原 1.0.0）。
- 修复原 1.0.4 在 `@grant none` 模式下直接调用 `GM_getValue` 导致报错的问题，改为安全读取 `localStorage` 并兼容可选 `GM_getValue`。
- 增强静默切换菜单隐藏样式，除旧版 `#layers` 外同步覆盖新版 X Base UI 浮层，避免切换闪烁。
- 修复直接打开 `?filter=video` 时被默认 `defaultMediaType` 误切回照片的问题，并支持 `Ctrl`/中键点击新标签页直达对应分类与键盘方向键导航。
- 按 `scripts-toolbox` 仓库规范补齐标准脚本头（`@namespace`、`@updateURL`、`@downloadURL` 等）。
