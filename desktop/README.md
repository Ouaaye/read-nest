# ReadNest 桌面壳（阶段 1：隔离桌面壳与本地运行资源）

> 规格锚点：`docs/ReadNest-Electron-首版技术方案.md` §1/§7、`docs/ReadNest-Electron-首版分阶段施工文档.md` 阶段 1、
> `AGENTS.md` §2.7 桌面窄例外、`SPEC.md` §27。
> **本轮全部验收为 NOT-RUN**：未安装依赖、未下载 vendor、未生成 CSS、未启动 Electron、未跑任何测试。

## 1. 目录职责

| 路径 | 职责 |
| --- | --- |
| `src/main/main.cjs` | 装配：单实例锁、应用资料路径、协议注册、安全策略、IPC、主窗口 |
| `src/main/app-scheme.cjs` | `app://readnest/` 白名单解析与全部拒绝分支 |
| `src/main/security-policy.cjs` | 外部导航 / 新窗口 / 权限 / webview 默认拒绝 + CSP 注入 |
| `src/main/app-data-paths.cjs` | `%LOCALAPPDATA%/ReadNest/` 目录骨架与机器配置读写边界（不接金库） |
| `src/main/ipc-registry.cjs` | 固定通道表、调用来源校验、参数校验、失败信封 |
| `src/main/storage/memory-store.cjs` | 阶段 1 临时/内存存储适配器，Main 为唯一写者、写入串行 |
| `src/preload/preload.cjs` | 只暴露固定窄方法，不暴露 `ipcRenderer` / 通用 invoke |
| `src/renderer/index.html` | 桌面入口：导入映射 + 本地 vendor + 离线 CSS + 主题样式 |
| `src/renderer/bootstrap.mjs` | 校验全局依赖、探测桌面桥、预置 pdf.js 与同版本 Worker |
| `src/renderer/entry.mjs` | 等装配完成后再加载 `js/app.js` |
| `styles/` | Tailwind 离线生成配置与入口样式 |
| `scripts/` | 离线生成 CSS 与 vendor 落位的 PowerShell 脚本（不执行） |
| `vendor/` | 本地运行资源目录布局（清单与许可证模板；本轮无字节） |
| `locks/` | 依赖锁定文本产物（模板） |

网页树 `js/`、`css/`、`index.html`、`scripts/` 本轮零改动；桌面壳通过 `app://readnest/js/**`、`/css/**` 只读映射它们。

## 2. 运行前提（全部未执行）

1. `npm ci`（安装轮，需 User 授权；本轮无 `node_modules`）。
2. `npm run stage:vendor`：把锁定版 vue / jszip / pdfjs-dist（含同版本 Worker）落位到 `vendor/`，并写出填好 sha256 的 `vendor/manifest.json`。
3. foliate-js 整树按 `manifest.template.json` 的 `pinnedCommit` 下载到 `vendor/foliate/` 并逐文件登记 sha256 与 LICENSE。
4. `npm run build:css`：生成 `src/renderer/generated/tailwind.css`。
5. `npm start`：断网启动，验证本地资源可达。

第 2–5 步任一未做，桌面壳会**以可观测错误失败**而不是回落到远程脚本：
缺 vendor 时 `js/` 内的远程动态 `import()` 被 CSP `script-src` 拒绝，EPUB 报 `FOLIATE_LOAD_FAILED`、PDF 报 `PDFJS_LOAD_FAILED`；
缺 Vue 或桌面桥时 `entry.mjs` 渲染可见错误并抛出。

## 3. `app://readnest/` 白名单与拒绝分支

挂载表（`app-scheme.cjs` 的 `selectMount`）是最长前缀匹配的唯一入口表：

| URL 前缀 | 物理根 | 说明 |
| --- | --- | --- |
| `/js/` | `<repo>/js` | 网页树模块；`/js/testing/` 在 `DENIED_PREFIXES` 中显式拒绝（程序入口与开发测试入口分离） |
| `/css/` | `<repo>/css` | 主题样式 |
| `/vendor/` | `<desktop>/vendor` | 本地运行资源 |
| `/` | `<desktop>/src/renderer` | 桌面入口 `index.html`、`entry.mjs`、`bootstrap.mjs`、`generated/tailwind.css` |

拒绝分支（逐条可在 `resolveAppRequest` 中核对）：

| 原因 | 状态码 | 触发条件 |
| --- | --- | --- |
| `invalid-url` | 400 | URL 无法解析 |
| `foreign-origin` | 403 | scheme 或 host 不是 `app://readnest` |
| `invalid-encoding` | 400 | 百分号解码失败 |
| `illegal-path-character` | 403 | 含 NUL 或反斜杠 |
| `path-traversal` | 403 | 解码后出现 `.` / `..` 段 |
| `denied-prefix` | 403 | 命中 `/js/testing/` |
| `no-mount` | 403 | 未命中任何挂载前缀 |
| `extension-not-allowed` | 403 | 扩展名不在 `ALLOWED_EXTENSIONS`（含 `.map`、`.md`、`.ps1`） |
| `escaped-mount-root` | 403 | `realpath` 落在挂载根之外（符号链接/重解析点逃逸） |
| `not-a-regular-file` | 403 | 目标是目录或设备 |
| `not-found` | 404 | 文件不存在 |

每次拒绝都写一条 `console.error`，不静默。

## 4. IPC 通道与来源校验

| 通道 | 载荷 | 返回 |
| --- | --- | --- |
| `readnest:runtime:info` | 无 | `{ ok, value: { appVersion, electron, chrome, node, platform, storageAdapter, storageKeys } }` |
| `readnest:storage:read` | `{ key }` | `{ ok, value }` 或失败信封 |
| `readnest:storage:write` | `{ key, value }` | `{ ok, value: { bytes } }` 或失败信封 |

来源校验（`assertTrustedSender`）：主窗口存在且未销毁、调用帧是主框架、发送方是主窗口 webContents、帧 URL 以 `app://readnest/` 开头；
任一不满足返回 `{ ok: false, code: 'denied-sender' }`。预加载只暴露 `getRuntimeInfo()` 与 `storage.read/write`，
不暴露 `ipcRenderer`，不接受调用方自选通道，没有文件路径或命令参数。

失败一律走信封 `{ ok: false, code, message }`，错误码不跨 IPC 丢失。

## 5. 存储适配器边界（本轮未接线）

`memory-store.cjs` 只接内存：键白名单 `books` / `reading_logs` / `settings`（生词本按 §2.7 第 3 项裁剪，不暴露），
值必须是可 JSON 序列化的对象或数组，单值上限 8 MiB，写入经串行队列并以 JSON 往返生成快照。

**渲染侧本轮没有接线**：`js/storage/*` 一行未改，网页应用在桌面壳里仍使用 IndexedDB；
桌面适配器要到阶段 2 才替换持久化接口。因此本轮不能声称「桌面已用内存适配器运行」。
`js/storage/r2-sync-driver.js`、`webdav-sync-driver.js` 等旧云驱动按 §2.7 第 3 项不接线、也不删除。

调用方约定：跨 IPC 的值必须是 `deepToRaw()` 之后的快照，否则结构化克隆直接 `DataCloneError`（预加载脚本已注明）。

## 6. 动态类覆盖（替换 Tailwind CDN 的关键风险）

离线 Tailwind 只扫描静态文本，动态拼接的类名会丢。审计结论：`js/` 内**没有任何 Tailwind 工具类被动态拼接**，
因此 `styles/tailwind.config.cjs` 的 `safelist` 为空。证据：

| 动态类族 | 位置 | 性质 | 是否需要 safelist |
| --- | --- | --- | --- |
| `wr-hl-${tone}` | `js/reader/reader-notes-controller.js:612` | 自定义类名，仓库内无对应 CSS 定义，不属于 Tailwind 工具类 | 否 |
| `hm-l${level}` | `js/ui/heatmap-renderer.js:173` | 自定义类，定义在 `js/templates/app-style.js:159-163` 与 `heatmap-renderer.js:192-194` 内联样式 | 否 |
| `theme-${theme}` | `js/ui/heatmap-renderer.js:227` | 自定义主题类，定义在 `css/themes.css` | 否 |
| `theme-shelf-*` | `js/ui/bookshelf-actions.js:900-901` | 自定义主题类，定义在 `css/themes.css` | 否 |

`:class="cond ? 'a b c' : ''"` 形式的三元字面量（`bookshelf-template.js`、`reader-template.js` 多处）会被 Tailwind 文本扫描正常提取，
不构成动态类。后续若引入 `bg-${x}` 这类拼接，必须同步在 `safelist` 登记。

## 7. CSP 与临时口径

`security-policy.cjs` 对 `app://readnest/` 响应注入 CSP：

- `script-src 'self' 'unsafe-eval'`：Vue 全局构建含运行时模板编译器，`js/app.js` 用字符串模板，必须 `new Function`。
- `style-src 'self' 'unsafe-inline'`：`js/templates/app-style.js` 与适配器注入 `<style>` 与元素内联样式。
- `connect-src 'self' https:`：**临时口径**。AI 伴读与查词的 baseUrl 由用户配置，静态 CSP 无法枚举；收紧需后续轮按配置生成白名单。
- `img-src` 含 `https:`：阅读榜封面来自远端图床，去掉会回退封面显示。
- `frame-src` / `worker-src` 含 `blob:`、`data:`：foliate 正文 iframe 与 pdf.js Worker 的加载形态，**真机未验证**。
- iframe 导航不设事件级拦截（会误伤正文加载），改由 `frame-src` 约束；主框架外部导航由 `will-navigate` 拒绝。

若真机验证发现 CSP 阻断阅读器，只允许在 `security-policy.cjs` 内放宽对应指令并记账；
**不得**关闭沙箱、不得恢复远程可执行脚本（技术方案 §1）。

## 8. 依赖锁定与待核验项

| 包 | 锁定版本 | 状态 |
| --- | --- | --- |
| electron | `33.2.0` | **未联网核验**：安装轮必须先 `npm view electron dist-tags` 确认其仍属受维护版本，不符则上调并重锁 |
| @electron/packager | `18.3.5` | 未联网核验 |
| tailwindcss | `3.4.15` | 未联网核验；v3 CLI 与 CDN 默认配置一致，v4 需改用 `@tailwindcss/cli` 并重做配置 |
| vue | `3.5.13` | 未联网核验；替换 `index.html:15` 未固定的 `vue@3` |
| jszip | `3.10.1` | 与 `js/core/file-importer.js:22` 的 CDN 版本一致 |
| pdfjs-dist | `4.4.168` | 与 `js/core/pdf-adapter.js:46` 的 `PDFJS_VERSION` 一致，Worker 必须同版本 |
| foliate-js | commit `78914aef…e9b1` | 与 `js/core/foliate-adapter.js:31` 的 `DEFAULT_FOLIATE_CDN` 一致 |

`locks/package-lock.template.json` 是**结构模板**：`resolved`/`integrity` 为占位符，`npm ci` 会失败；
真实 lockfile（含全部传递依赖）只能由安装轮 `npm install --package-lock-only --ignore-scripts` 生成。

## 9. NOT-RUN 清单

- npm 安装、lockfile 生成、`node_modules` 产生：**NOT-RUN**（需 User 授权）。
- vendor 下载与落位、`manifest.json` 实测 sha256：**NOT-RUN**。
- Tailwind 离线 CSS 生成：**NOT-RUN**（`src/renderer/generated/` 不存在）。
- Electron 断网启动、单实例复唤起：**NOT-RUN**。
- EPUB / PDF 合成样书打开、主题 / 动态类 / 划词 / 快捷键回归：**NOT-RUN**。
- CSP 对阅读器 iframe 与 pdf.js Worker 的实际影响：**NOT-RUN**。
- 打包（`@electron/packager`）、ZIP / ASAR 白名单：**NOT-RUN**（阶段 6）。
- 真实金库、真实书库、云同步凭据：**不动**。
- 命令行基线（`check-baseline.ps1`）与引擎回归：施工方不跑，由 precheck 与审计实跑收证。
