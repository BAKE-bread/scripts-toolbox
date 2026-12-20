# x-media-archiver · X 原图归档助手

Tampermonkey / Violentmonkey 用户脚本：批量归档 X（Twitter）**喜欢列表**与**用户主页媒体**里的原图（`name=orig`）。

关键词：X 原图归档、Twitter orig、喜欢历史下载、主页媒体下载、瀑布流加宽、新版 X 无 data-testid。

## 安装
点击 [x-media-archiver.user.js](https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/tampermonkey/x-media-archiver/x-media-archiver.user.js)，Tampermonkey 会弹出安装界面。

## 功能
- 下载最大尺寸原图；敏感图、引用帖图、图视频混合帖中的图片、17+ 张轮播均支持。
- 在 `https://x.com/i/history/likes` 与 `https://x.com/<user>/media` 页面使用。
- 本地目录低清图升级、关注复检后取消点赞（带速率保护）。
- 适配 X「取消点赞后帖子瞬间从列表消失」：快速确认、动态校准滚动水位，并提供「刚取赞回看条」「已取赞」视图与可选「手动取赞二次确认」，防手滑找不回原帖。
- 支持浏览器后台标签页持续下载：运行中自动启用 Web Worker 保活定时器（突破 Chrome 后台 5 分钟限频），并在标签页标题显示实时进度。
- 双份冗余、带校验的进度存储，可导入/导出历史 JSON，并支持一键「存储瘦身」清理路过空白主页缓存。
- 支持自定义每批数量（10–500 贴）、一键「补下待处理」与「清理无效待处理」、以及表格单条「处理 / 跳过 / 重试」。
- 瀑布流加宽（默认 1200 物理像素，可关闭或调整）。兼容新旧两版 X 前端。

## 注意
- 取消点赞会真实修改你的账号状态，请先在小范围试用。
- 进度存于 Tampermonkey 存储（键 `xla-v1-*`）。**从旧的本地版（`@namespace local.x.likes-image-archiver`）迁移时**：由于 `@namespace` 已改为 GitHub 地址，Tampermonkey 会视为新脚本，旧脚本的存储不会自动带过来。请先在旧脚本中导出历史 JSON，再在新脚本里导入。

## 兼容性
Chrome / Edge + Tampermonkey 已测；其它管理器未验证。
