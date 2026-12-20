# x-photos-videos-jpg

将 X（Twitter）个人主页的「媒体」拆分为独立的「照片」与「视频」标签，免整页刷新静默切换并保留返回滚动位置；同时将帖文图片的 `src`/`srcset` 转为真正的 JPEG（含失败自动回退）。

Split X (Twitter) profile Media tab into standalone Photos and Videos tabs with silent SPA switching and scroll restoration, while rewriting post image `src`/`srcset` to true JPEG with automatic fallback.

## 功能特性 / Features

- **独立「照片」「视频」标签**：复用 X 原生媒体标签并克隆视频标签，保持与官方一致的外观、明暗主题、多语言文案与激活下划线。
- **免刷新 SPA 静默切换**：在 `/<用户名>/media` 内自动静默通过原生菜单切换视图，同时隐藏旧版 `#layers` 与新版 Base UI 浮层，无菜单闪烁。
- **保留返回滚动位置与 URL 参数**：点开帖文详情后返回不重刷媒体流；直接访问 `?filter=video` / `?filter=photo` 或按住 `Ctrl`/中键新标签页打开时自动尊重目标视图。
- **帖文图片真正 JPEG**：自动将 `pbs.twimg.com/media/` 的 `img` 与 `<picture><source>`（`src`/`srcset`/`type`）改写为 `format=jpg`（跳过 GIF、头像、视频封面），浏览器原生右键「图片另存为」即得真 `.jpg`；若某张图加载失败则自动回退原地址并加入防重试缓存。
- **可选配置**：可在浏览器控制台设置 `localStorage.setItem('xpv-config-v2', JSON.stringify({ defaultMediaType: 'photos', forceJpg: true, debug: false }))`。

## 安装 / Install

1. 安装 [Tampermonkey](https://www.tampermonkey.net/) 或 [Violentmonkey](https://violentmonkey.github.io/)。
2. 点击一键安装：[x-photos-videos-jpg.user.js](https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/tampermonkey/x-photos-videos-jpg/x-photos-videos-jpg.user.js)

## 变更日志

见 [CHANGELOG.md](CHANGELOG.md)。
