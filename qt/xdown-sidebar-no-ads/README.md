# xdown-sidebar-no-ads · XDown 侧栏去广告主题

这个主题隐藏 XDown 主窗口左侧「状态」筛选下方的推广文字，并停用其中的链接。已在 Windows 版 XDown 2.0.9.5 上验证。

## 广告为什么会重新出现

XDown 可以在运行中把新的 HTML 文案写入侧栏控件，并重新设定它的显示状态和尺寸。测试时，同一版本、同一次启动中，侧栏先为空，随后收到了推广文案。文案的来源和刷新间隔尚未核实。

主题用界面层级和控件属性匹配广告区域，无需维护广告文案或域名列表。主题把后来写入的 HTML 当作普通文本处理，关闭文字交互，并以透明颜色绘制。即使软件重新展开控件，推广文字也不会显示。

## 安装

1. 把 [xdown-sidebar-no-ads.qbtheme](xdown-sidebar-no-ads.qbtheme)（[直链下载](https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/qt/xdown-sidebar-no-ads/xdown-sidebar-no-ads.qbtheme)）放到固定位置，例如 `%APPDATA%\XDown`。
2. 在 XDown 的选项中启用自定义界面主题，选择该文件。
3. 通过「文件 → 退出」结束 XDown，再重新打开。只关闭窗口可能会让 XDown 继续在托盘运行。

如果需要离线设置，可以先退出 XDown，再备份并编辑 `%APPDATA%\XDown\XDown.ini`。在已有的 `[Preferences]` 段中修改以下两项，路径应指向实际主题文件。路径可以使用正斜杠。

```ini
General\UseCustomUITheme=true
General\CustomUIThemePath=C:/path/to/xdown-sidebar-no-ads.qbtheme
```

## 从源码构建

使用 Qt 5 的资源编译器 `rcc`。已验证的构建版本是 Qt 5.15.2。将 `rcc.exe` 放入 `PATH`，然后在 PowerShell 中运行。

```powershell
.\build-theme.ps1
```

也可以通过 `-Rcc` 指定编译器路径，通过 `-OutputPath` 将构建结果输出到其他位置。等效的构建命令如下。

```powershell
rcc --format-version 1 --no-compress --binary theme.qrc -o xdown-sidebar-no-ads.qbtheme
```

| 文件 | 用途 |
| --- | --- |
| [stylesheet.qss](stylesheet.qss) | 匹配广告标签并屏蔽显示和点击 |
| [config.json](config.json) | Qt 主题配置，使用默认配色 |
| [theme.qrc](theme.qrc) | 定义要打包到主题中的资源 |
| [build-theme.ps1](build-theme.ps1) | 使用 Qt 资源编译器生成主题 |
| [xdown-sidebar-no-ads.qbtheme](xdown-sidebar-no-ads.qbtheme) | 可直接导入的主题文件 |
| [CHANGELOG.md](CHANGELOG.md) | 变更记录 |

## 验证与恢复

- 启用主题并重启后，确认左侧状态筛选可用，侧栏推广区为空。若该版本会在启动后刷新文案，再观察一次刷新后的界面。
- 实测 XDown 2.0.9.5 在主题启用后写入了新广告 HTML。辅助功能树能读到普通文本，主窗口内看不到推广内容，也没有可打开的推广链接。主题处理显示和交互，广告数据的获取仍由 XDown 自行处理。
- 主题由用户配置加载，可以放在安装目录之外，自动检查更新可继续启用。如果新版更换了侧栏控件或重置了主题选项，需要更新选择器或重新启用主题。
- 恢复时，在选项中关闭自定义界面主题，或者选回原来的主题，再正常退出并重新打开 XDown。
