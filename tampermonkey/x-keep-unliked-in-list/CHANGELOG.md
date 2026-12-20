# Changelog

## 1.0.0 - 2026-12-21

- 初始发布：拦截 X 喜欢列表（`/i/history/likes` 与 `/<用户名>/likes`）取消点赞后的列表即时移除与原地重赞置顶，仅切换红心与计数，保持帖子在原处。
- 支持从喜欢列表进入帖子详情页取消点赞后返回仍保留原位。
- 同时内置新版 X（Relay `favorites_by_time_timeline_v2`）精准拦截、store 读取兜底防御与旧版 X（Redux）兼容层。
