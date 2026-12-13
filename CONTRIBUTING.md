# 约定（增量开发用）

## 命名
- 脚本文件夹、脚本文件名：**仅小写字母、数字、连字符**，例如 `x-media-archiver`。
- 用户脚本文件名必须以 `.user.js` 结尾，且与文件夹同名：`<name>/<name>.user.js`。
- 其它环境下的工具包、主题产物（如 `qt/` 下的 `.qbtheme`）与配套构建脚本同样使用小写字母、数字和连字符。

## 用户脚本头模板
```javascript
// ==UserScript==
// @name         <中文名>
// @name:en      <English name>
// @namespace    https://github.com/BAKE-bread/scripts-toolbox
// @version      <semver>
// @description  <一句话>
// @description:en <one line>
// @author       BAKE-bread
// @license      MIT
// @homepageURL  https://github.com/BAKE-bread/scripts-toolbox/tree/main/tampermonkey/<name>
// @supportURL   https://github.com/BAKE-bread/scripts-toolbox/issues
// @updateURL    https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/tampermonkey/<name>/<name>.user.js
// @downloadURL  https://raw.githubusercontent.com/BAKE-bread/scripts-toolbox/main/tampermonkey/<name>/<name>.user.js
// @match        ...
// @connect      ...
// @grant        ...
// @run-at       ...
// ==/UserScript==
```
- `@namespace` 与 `@name` 一旦发布**不要再改**：Tampermonkey 以二者识别脚本及其 `GM_*` 存储，改动会被当成新脚本、旧数据不会迁移。
- 每次发布必须递增 `@version`（更新检测只看它），并在该脚本的 `CHANGELOG.md` 记一笔。

## 版本与 tag
- 语义化版本。仓库 tag 带脚本前缀，如 `x-media-archiver-v3.0.0`。

## 提交
- 提交信息前缀写脚本名：`x-media-archiver: fix quote-tweet extraction`。
- 不在脚本里写入个人路径/令牌。
