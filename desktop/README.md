# ReadNest 桌面壳（阶段 1：隔离桌面壳与本地运行资源）

> 规格锚点：`docs/ReadNest-Electron-首版技术方案.md` §1/§7、`docs/ReadNest-Electron-首版分阶段施工文档.md` 阶段 1、
> `AGENTS.md` §2.7 桌面窄例外、`SPEC.md` §27。
> **状态（2026-12-10，阶段 6 / R008）**：依赖已由调度窗安装（`desktop/node_modules` 与 `package-lock.json` 为实装真源，六件锁定版本已核验一致），Tailwind 离线 CSS 与静态装配已实跑通过；**出包与全部真机验收仍为 NOT-RUN**（`vendor/` 运行资源未落位）。逐项清单见 §10「构建与出包」与 §11「已知 NOT-RUN 汇总」。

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
| `scripts/` | 阶段 1 的离线 CSS 生成与 vendor 落位 PowerShell 脚本（可用；CSS 产物改落 `dist/`） |
| `build/` | 阶段 6 构建与出包脚本：依赖核验、CSS、静态装配、packager 编排 |
| `vendor/` | 本地运行资源目录布局（清单与许可证模板；本轮无字节） |
| `locks/` | 依赖锁定文本产物（模板） |

网页树 `js/`、`css/`、`index.html`、`scripts/` 本轮零改动；桌面壳通过 `app://readnest/js/**`、`/css/**` 只读映射它们。

## 2. 运行前提（状态见各项括注）

1. `npm ci`（**已由调度窗带外安装**；`node_modules` 已落位，但 `pdfjs-dist` 实装缺 `package.json`，见 §10.4）。
2. `npm run stage:vendor`：把锁定版 vue / jszip / pdfjs-dist（含同版本 Worker）落位到 `vendor/`，并写出填好 sha256 的 `vendor/manifest.json`。
3. foliate-js 整树按 `manifest.template.json` 的 `pinnedCommit` 下载到 `vendor/foliate/` 并逐文件登记 sha256 与 LICENSE。
4. `npm run build:css`：生成 `dist/desktop/generated/tailwind.css`（**已实跑，40895 字节**）；源码树不保留产物，出包时装配进 staging。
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

## 5.1 阶段 2：金库原子提交与导入（R003）

| 路径 | 职责 |
| --- | --- |
| `src/main/vault/vault-paths.cjs` | 金库布局、摘要/格式校验、由摘要生成的受控路径解析 |
| `src/main/vault/vault-schema.cjs` | 指针 / 清单 / 记录 / 笔记结构校验与 JSON 快照 |
| `src/main/vault/vault-fs.cjs` | 独占暂存写入、大小与哈希校验、不可变对象发布、同目录临时文件原子替换 |
| `src/main/vault/vault-commit.cjs` | §2 提交时序唯一提交点，区分「未提交」与「结果未知」 |
| `src/main/vault/vault-reducer.cjs` | 命令 → 下一份不可变清单的纯函数推演 |
| `src/main/vault/vault-store.cjs` | 绑定准入、启动核验、串行写队列、只读故障态、固定 revision 读取 |
| `src/main/vault/vault-guard.cjs` | 首开准入判定与全部拒绝分支 |
| `src/main/vault/vault-lock.cjs` | 应用资料目录下的金库写锁（同一金库单一写者） |
| `src/main/vault/vault-ipc.cjs` | 金库窄通道：绑定/书架/导入/覆盖/打开结果/进度/日志/笔记/范围读取 |
| `src/main/identity/book-identity.cjs` | 身份三层：`bookId`（固定 SHA）、`recordId`、版本 ID 与冲突槽 |
| `src/main/import/import-flow.cjs` | §3 导入、重复与覆盖流程 |
| `src/main/source-registry.cjs` | 只读书源令牌，渲染进程拿不到路径 |
| `src/main/progress-coalescer.cjs` | 进度写入合并，仅提交后才宣布持久化成功 |
| `src/main/ipc-sender.cjs` | 来源校验共享实现（内存存储通道与金库通道共用） |

## 5.1.1 阶段 4：笔记结构与单书导出（R005）

| 路径 | 职责 |
| --- | --- |
| `src/main/notes/note-model.cjs` | 统一容器 `entry:{chapter, quote[], thought[], stamp, annotated, date}`、控制器 `quote/comment/cfi` 映射、TOC 次序排序、金库记录互转 |
| `src/main/notes/note-flow.cjs` | 新建 / 编辑 / 删除 / 列表；全部经金库唯一写路径 `writeNote`，删除写墓碑 |
| `src/main/notes/note-anchor.cjs` | EPUB CFI（foliate）与 PDF 页码/偏移（pdf.js）结构一致性校验与导出排序键 |
| `src/main/notes/notes-ipc.cjs` | 笔记窄通道：`readnest:notes:save` / `delete` / `list` |
| `src/main/export/export-naming.cjs` | `norm_book` 语义：清首尾书括号、半角逗号改顿号；`_`、Windows 保留字符/设备名、尾随点空格一律要求合规短名 |
| `src/main/export/export-render.cjs` | §6 黄金格式渲染、原文结构转义、`来源：ReadNest 导出于 YYYY-MM-DD` 落款 |
| `src/main/export/export-destination.cjs` | 目的地准入与不透明令牌；**无自动镜像入口，无默认 07-Highlights 路径** |
| `src/main/export/export-writer.cjs` | 不覆盖新建、覆盖前指纹重校验、`(n)` 另存；失败不截断旧文件 |
| `src/main/export/export-flow.cjs` | 单书确认式导出：当前书 + 版本绑定 + 计划一次性 + 覆盖/另存/取消三分支 |
| `src/main/export/export-ipc.cjs` | 导出窄通道：选择目录（普通导出或阅读伙伴目录）/ 预览 / 确认 |
| `tests/notes/*.test.mjs` | 统一容器、缺失语义、多段、排序、墓碑、只走 `writeNote` |
| `tests/export/*.test.mjs` | 黄金样例逐字、命名清洗、同名三分支、覆盖前重校验、副本编辑不改金库 |
| `tests/export/fixtures/golden-tide-note.md` | 技术方案 §6《潮汐,手记》黄金样例 fixture |

导出流程的边界：

- 普通导出不要求配置阅读伙伴目录；阅读伙伴目录只能由用户显式指定并登记令牌，本流程不做路径推断、不遍历目录、不运行 skill。
- 覆盖分支在写盘前重读目标指纹（大小、摘要、inode），与确认时不一致即 `export-target-changed`，旧文件保持原样。
- 导出只读金库，不回写源笔记；导出副本被编辑或移除不影响金库字节。
- `stamp` / `date` 缺失落盘为空字符串；`createdAt` / `updatedAt` 保留来源时间原值与时区，导出按保存时区表达。

## 5.2 阶段 3：完整备份、恢复与失败隔离（R004）

| 路径 | 职责 |
| --- | --- |
| `src/main/vault/vault-closure.cjs` | 清单引用闭包：备份必须包含、启动必须核验的唯一文件集合（由清单派生，不枚举目录） |
| `src/main/backup/backup-manifest.cjs` | `backup.json` 契约、派生（去机器回执）、`totals`、快照一致性核验 |
| `src/main/backup/backup-paths.cjs` | 目的地准入（规范化后拒绝金库内路径与链接绕回）、规范包名与 `.partial` 暂存名 |
| `src/main/backup/backup-copy.cjs` | 流式复制 + 复制后重摘；绑定文件系统门面的 `createCopyTools()` |
| `src/main/backup/backup-package.cjs` | 读包并核验结构 / 路径封闭 / 无多余重复项 / 逐文件摘要 / 闭包 / 快照一致性 |
| `src/main/backup/backup-flow.cjs` | 生成备份：固定快照 → 复制闭包到同级 `.partial` → 整包复核 → 重命名为最终包名 |
| `src/main/backup/restore-flow.cjs` | 恢复：预览 → 二次核验（包指纹 + 逐文件重摘）→ 新提交纪元整份切换 |
| `src/main/backup/backup-destinations.cjs` | 目的地/包令牌表（渲染进程拿不到绝对路径），令牌与选定包名一起登记 |
| `src/main/backup/backup-ipc.cjs` | 窄通道：选择目的地 / 生成 / 选择包 / 预览恢复 / 确认恢复（绑定当前 revision） |
| `tests/backup/backup-matrix.test.mjs` | 注入矩阵（不同字节、同 SHA 异进度、同名异格式、损坏/缺文件、未知版本、重复路径、越界、revision 漂移、包被换、备份写入隔离、撤回） |

`backup.json` 契约（`backup-manifest.cjs` 的 `buildBackupHeader()`）：

| 字段 | 含义 |
| --- | --- |
| `format` | 恒为 `readnest-backup` |
| `backupVersion` | 恒为 `1`；未知版本拒绝恢复 |
| `createdAt` | 产生时间（ISO-8601 UTC 毫秒） |
| `source.vaultId` / `source.revision` / `source.manifestSha256` | 源金库标识、已提交 revision、指针里的清单摘要（追溯用） |
| `snapshot.manifestSha256` / `manifestBytes` / `schemaVersion` | 备份派生清单自身的摘要与字节数（恢复只信这一份） |
| `snapshot.books` / `archives` / `logs` / `sources` | 快照摘要（条目计数） |
| `entries[]` | 每项规范相对路径、字节数、SHA-256：`snapshots/<sha>.json`、`objects/json/<sha>.json`、`objects/source/<sha>.<format>` |
| `excluded` | 显式排除项：机器回执、暂存、恢复区、凭据、导出目录 |
| `totals` | 实际复制后的文件数与总字节数 |

排除规则由闭包派生保证：`deriveBackupManifest()` 把 `dedupe` 清空；备份只遍历闭包内的三类路径，因此
`vault.json` 指针、`staging/`、`recovery/`、机器配置、凭据与未被清单引用的对象都不可能进入包。

恢复双模式（`restore-flow.cjs`）：

- **overwrite**：活动阅读域、设置与归档以备份为准；预览列出将消失条目；机器配置不替换。
- **merge-missing**：按 `recordId` / 版本 SHA / 同名同格式槽判冲突，**任一命中即整条跳过**；不取较新进度、不逐字段合并。

恢复只写当前绑定金库：`vault-reducer.cjs` 的 `restoreSnapshot` 在当前 revision 上加一、`parentManifestSha256` 指向当前清单，
**不回拨 revision**、不引入源 `vaultId`；切换前 `progress-coalescer.discardAll()` 与 `import-flow.invalidatePending()` 让旧写会话失效。
提交前失败继续用原快照；提交后撤回由用户核对差异后把上一快照作为**新 revision**提交。活动指针损坏属只读故障态，恢复入口停用。

本卡全部运行期验收仍为 **NOT-RUN**：未启动 Electron、未跑测试、未写真实金库。

提交时序（`vault-commit.cjs` 内 `commitTransaction`，逐条注释对应 §2）：序列化命令并检查 revision → 同卷独占暂存 →
UTF-8 写入 + 大小/哈希校验 + 句柄刷新关闭 → 先发布不可变对象 → 再发布不可变清单 → 旧指针存 `recovery/previous.json` →
同目录临时文件原子替换 `vault.json` → 回读确认 → 返回已提交 revision。替换之前失败只影响暂存或无引用对象，旧指针不变；
替换之后回读失败记 `commit-outcome-unknown` 并停写，改报「结果未知」，不得声称旧版未改。

绑定与启动：`readnest:vault:choose` 经 `vault-guard` 准入后才加锁；空目录/初始化中断会补完 revision 1 再写机器绑定。
机器配置（`%LOCALAPPDATA%/ReadNest/config/app-config.json`）记录金库根与 `vaultId`；启动时按它恢复绑定并核验，
标识不符、指针/清单/引用缺失或损坏一律进入只读故障态，不静默回滚、不自动新建空库。

渲染侧边界：本轮只交付 Main 侧与窄 IPC；`js/` 一行未改，渲染侧尚未接线到金库通道。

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

`locks/package-lock.template.json` 是**结构模板**（`resolved`/`integrity` 为占位符，`npm ci` 会失败），保留作历史对照。
真实 lockfile 已由 12-10 调度窗安装生成：`desktop/package-lock.json`，`lockfileVersion=3`，316 个 `packages` 节点；
上表六件的 `package.json` 锁定值、lock 根声明、lock 条目与 `node_modules` 实装四方一致（`pdfjs-dist` 实装缺 `package.json`，见 §10.4）。
"未联网核验"一列记录的是 12-10 安装时没有执行 `npm view` 远程复核；本轮仍不联网，标注保留。

## 9. NOT-RUN 清单

- npm 安装、lockfile 生成、`node_modules` 产生：**已由调度窗带外完成**（12-10）；`pdfjs-dist` 实装缺 `package.json`，见 §10.4。
- vendor 下载与落位、`manifest.json` 实测 sha256：**NOT-RUN**。
- Tailwind 离线 CSS 生成：**已实跑**（12-10，`dist/desktop/generated/tailwind.css` 40895 字节）；源码树不保留产物。
- Electron 断网启动、单实例复唤起：**NOT-RUN**。
- EPUB / PDF 合成样书打开、主题 / 动态类 / 划词 / 快捷键回归：**NOT-RUN**。
- CSP 对阅读器 iframe 与 pdf.js Worker 的实际影响：**NOT-RUN**。
- 打包（`@electron/packager`）、ZIP / ASAR 白名单：**NOT-RUN**；脚本已交付，但停在 vendor 前置校验，见 §10.3。
- 静态装配（`build/stage-package.cjs` → `dist/desktop/staging/`）：**已实跑**（12-10，137 文件）。
- 真实金库、真实书库、云同步凭据：**不动**。
- 命令行基线（`check-baseline.ps1`）与引擎回归：施工方不跑，由 precheck 与审计实跑收证。
- 阶段 4 真机项：新建 / 编辑 / 删除 / 重开笔记的真实编辑链路、EPUB CFI 与 PDF 定位的真实标注行为、真实 `07-Highlights` 对照、真实阅读伙伴目录写入：**NOT-RUN**。
- 阶段 4 渲染侧接线（笔记面板与导出对话框未接入 `js/`）：**NOT-RUN**（本轮只交付 Main 侧与窄 IPC）。

## 10. 构建与出包（R008 阶段 6）

> 本节记录的三步构建脚本全部实跑过（12-10，施工 `codex`）。出包步骤只跑到前置校验：`vendor/` 运行资源未落位，按设计以 `PACKAGE-NOT-RUN` 停住，没有产出任何包。
> 所有产物只写 `dist/desktop/`（仓库 `.gitignore:28` 已忽略 `dist/`），源目录只读。

### 10.1 一键与分步

```powershell
cd desktop
npm run verify:deps        # 依赖三方对齐（只读）
npm run build:css          # 锁定版 Tailwind CLI 离线生成 CSS
npm run stage:package      # 按白名单装配到 dist/desktop/staging/
npm run build              # 上面三步的顺序编排
npm run package:verify     # 出包前置校验（不出包）
npm run package            # 真正出包，需要 vendor 运行资源已落位
```

`build` 编排对 `verify:deps` 的退出码分级：`0` 全绿、`3` 实装不完整（告警继续，因为构建面不读 `pdfjs-dist/package.json`）、`2` 锁定面冲突与 `4` 未安装则立即停止。

### 10.2 脚本清单（`desktop/build/`）

| 脚本 | 作用 | 前置 | 产物 |
| --- | --- | --- | --- |
| `verify-deps.cjs` | `package.json` / `package-lock.json` 根声明 / lock 条目 / `node_modules` 实装四方比对 | 无（缺 `node_modules` 报 NOT-RUN） | 无（只读） |
| `build-css.cjs` | 调本地 `node_modules/tailwindcss/lib/cli.js` 编译 `styles/tailwind.entry.css` | 本地 Tailwind CLI | `dist/desktop/generated/tailwind.css` |
| `stage-package.cjs` | 白名单装配：`desktop/src`、`desktop/package.json`、`js/`、`css/`、`desktop/vendor`、离线 CSS | 上一步的 CSS | `dist/desktop/staging/`（CSS 落到 `desktop/src/renderer/generated/`） |
| `package-desktop.cjs` | `@electron/packager` 18.3.5 出 Windows x64 包，`--asar` | staging + vendor 运行资源 + 本地 Electron zip 或 `node_modules/electron/dist` | `dist/desktop/ReadNest-win32-x64/` |
| `run-build.cjs` | 三步顺序编排 | 同上 | 同上，不含出包 |

`scripts/build-css.ps1` 与 `scripts/stage-vendor.ps1` 是阶段 1 的 PowerShell 版，保留可用；`build-css.ps1` 与 `build-css.cjs` 等价（同一 CLI、同一配置、同一产物路径），两者都已改到 `dist/desktop/generated/`，源码树不再留产物。

出包参数固定为：`--platform=win32 --arch=x64 --app-version=<package.json version> --asar --prune --no-junk --win32metadata.CompanyName=ReadNest --out=dist/desktop`。不联网的前提是 `@electron/get` 缓存里已有 `electron-v33.2.0-win32-x64.zip`，脚本会把它平面复制到 `dist/desktop/electron-zip/` 供 `--electron-zip-dir` 使用。

### 10.3 12-10 实测记录

| 步骤 | 命令 | 退出码 | 结果 |
| --- | --- | --- | --- |
| 依赖核验 | `node desktop/build/verify-deps.cjs` | 3 | 锁定面 6/6 一致；`node_modules/pdfjs-dist` 缺 `package.json`（详见 §10.4） |
| CSS 生成 | `node desktop/build/build-css.cjs` | 0 | `BUILD-CSS-OK`，`dist/desktop/generated/tailwind.css` 40895 字节 |
| 静态装配 | `node desktop/build/stage-package.cjs` | 0 | `STAGE-PACKAGE-OK`，137 文件 2634607 字节 |
| 出包前置 | `node desktop/build/package-desktop.cjs --verify-only` | 2 | `PACKAGE-PREFLIGHT-NOT-READY`：五项 vendor 运行资源全部缺失 |
| 出包 | `node desktop/build/package-desktop.cjs` | **NOT-RUN** | 因上一行前置未过，按设计停住，无产物 |

### 10.4 已知缺陷（未修，留给安装轮）

- `desktop/node_modules/pdfjs-dist/` 目录存在且 `build/`、`web/`、`standard_fonts/` 齐备，但**缺 `package.json` 与 LICENSE**，`npm ls` 报 `invalid: "4.4.168" from the root project`。同时 `npm ls` 列出 40 个 `extraneous` 包（全部为 `canvas` 的可选依赖链，如 `nan`、`node-pre-gyp`、`tar`）。
- 证据：`node desktop/build/verify-deps.cjs`（退出码 3）、`npm ls --depth=0`（在 `desktop/` 下，退出码 1）。
- 影响：`npm run package` 走 `--prune` 时不受影响；但 `npm ci` 幂等性与 sparkle 的许可证清单核对会失败，须在安装轮重跑安装补齐。
- 本仓库不自动修复：收敛安装属安装轮授权范围，本轮只登记。

## 11. 已知 NOT-RUN 汇总（阶段 6 视角）

以下项目本轮**没有**执行，不得继承历史 PASS：

- **出包本身**：`dist/desktop/ReadNest-win32-x64/` 未产生，依赖 §10.4 之外的 `vendor/` 运行资源落位（`npm run stage:vendor` + foliate 整树下载）。
- **解压包真机验证**：干净 Windows x64 环境解压双击、断网启动、中文/空格路径、临时金库下 EPUB / MOBI / AZW3 / TXT / FB2 / PDF 六种格式、导入 / 重开续读 / 笔记 / 离线 / 完整备份两种恢复 / 换应用目录后金库不变 / 失败提示。
- **ZIP、ASAR、依赖许可证、可执行入口与签名状态**：包不存在，无从核对。
- **Electron 冷启动、单实例复唤起、系统浏览器唤起、真实 My-BookShelf 8752 联动**：真机项，见交接真机待办。
- **浏览器页面回归与 `js/testing/app-test-suite.js`**：不在命令行基线内。
- **真实金库（OneDrive `my-reading-data`）、真实书库、真实云同步凭据**：不写、不删、不改。

## 12. 测试迁移登记去向

旧网页线 24 个 `scripts/*.test.mjs` 与 2 个 `js/testing/*` 的逐行为处置（保留 / 等价迁移 / 部分等价 / 未迁移 / 退役）登记在 `BACKLOG.md`「十五、桌面线测试迁移终账（R008，2026-12-10）」，总数 26 与 `handoff/rounds/R001.md` §3.3 映射一致。
退役行依据 `AGENTS.md` §2.7.3（网页入口、旧云同步 Gist/R2/WebDAV、词汇专属能力）；退役不等于已删，旧件与基线绝对计数（100 + 1 + 24 = 125，引擎回归 114）本轮全部保留不动。