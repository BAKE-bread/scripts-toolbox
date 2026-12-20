# scripts-toolbox

实用脚本工具箱：成熟、偏长的日常自动化 / 效率脚本合集。按运行环境分一级目录，**每个脚本独占一个子文件夹**（文件夹名仅用小写字母、数字和连字符）。

A toolbox of practical automation scripts, grouped by runtime. One folder per script (lowercase + hyphens only).

## 脚本索引 / Index

| 脚本 | 环境 | 说明 | 安装 |
| --- | --- | --- | --- |
| [x-media-archiver](tampermonkey/x-media-archiver/) | Tampermonkey / Violentmonkey | X（Twitter）喜欢列表与主页媒体原图归档，兼容新旧前端，可加宽瀑布流 | [一键安装](https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/tampermonkey/x-media-archiver/x-media-archiver.user.js) |
| [x-keep-unliked-in-list](tampermonkey/x-keep-unliked-in-list/) | Tampermonkey / Violentmonkey | X（Twitter）喜欢列表取消点赞时阻止帖子瞬间消失，仅取消红心并原地保留 | [一键安装](https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/tampermonkey/x-keep-unliked-in-list/x-keep-unliked-in-list.user.js) |
| [x-photos-videos-jpg](tampermonkey/x-photos-videos-jpg/) | Tampermonkey / Violentmonkey | X（Twitter）个人主页独立「照片 / 视频」免刷新标签切换 + 帖文图片真 JPEG 改写 | [一键安装](https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/tampermonkey/x-photos-videos-jpg/x-photos-videos-jpg.user.js) |
| [xdown-sidebar-no-ads](qt/xdown-sidebar-no-ads/) | Qt QSS (XDown) | 隐藏 XDown 侧栏「状态」下方推广文案并停用链接，动态刷新后仍生效 | [下载主题](https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/qt/xdown-sidebar-no-ads/xdown-sidebar-no-ads.qbtheme) |

## 目录结构 / Layout

```text
scripts-toolbox/
├── README.md
├── LICENSE
├── CONTRIBUTING.md          # 目录/命名/脚本头/版本约定
├── tampermonkey/            # 用户脚本（*.user.js）
│   └── <script-name>/
│       ├── <script-name>.user.js
│       ├── README.md
│       └── CHANGELOG.md
├── qt/                      # Qt QSS / .qbtheme 主题
│   └── <theme-name>/
│       ├── README.md
│       └── CHANGELOG.md
├── python/                  # 预留
└── shell/                   # 预留
```

约定详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## License

MIT
