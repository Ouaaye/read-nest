# ReadNest

ReadNest 是一个**本地优先、零构建的双引擎网页阅读器**。它使用原生 ESM 和 Vue 3 CDN 运行时，在浏览器中管理书架、阅读进度、划线笔记、AI 伴读、查词与阅读统计。

项目不依赖 Vite、Webpack 或 npm 构建流程；克隆仓库后通过本地 HTTP 服务或静态托管即可运行。

当前版本：`0.1.0`，变更记录见 [CHANGELOG.md](./CHANGELOG.md)。

## 主要功能

- 多格式阅读：EPUB、MOBI、AZW3、TXT、Markdown、FB2、PDF。
- 双阅读引擎：
  - `foliate-js` 处理流式排版书籍，使用 EPUB CFI 保存跨设备位置。
  - `pdf.js` 处理固定版式 PDF，使用 Canvas 与透明 TextLayer 支持划词。
- 书架管理：文件夹、排序、标签、置顶、想读、阅读状态与热力图。
- 阅读笔记：划线、想法、颜色标记、Markdown 镜像与 Deep Link。
- AI 伴读与查词：多模型 Profile、流式响应、上下文选区。
- 本地工作区：将书籍元数据、笔记、原书镜像和普通设置写入用户绑定目录。
- GitHub Gist 漫游：同步白名单阅读元数据与偏好。
- WebDAV / R2 加密漫游：使用本机口令派生密钥，以版本化 AES-GCM 密文信封同步白名单阅读数据。
- 动态查词语种：内置 ko/ja/de/fr/es，支持自定义语种，并可持久化到本地工作区 `config/dict-languages.json`。
- R2 / 文件冷备：手动导出或上传阅读数据快照，并支持原子恢复。
- 无障碍与主题：键盘操作、对话框焦点圈定、动态状态播报、明暗主题与窄屏布局。

## 技术架构

- **运行时**：现代浏览器、原生 ESM、Vue 3 Composition API（CDN）。
- **样式**：Tailwind CSS CDN + 项目 CSS Token 主题体系。
- **存储**：IndexedDB、localStorage、File System Access API。
- **阅读引擎**：Foliate.js、PDF.js。
- **同步与备份**：GitHub Gist、WebDAV / Cloudflare R2 加密漫游，以及 R2 / 文件冷备。
- **构建**：无。仓库没有 `npm install` 或打包步骤。

```text
index.html
  └─ js/app.js                 应用装配与启动
      ├─ js/core/              双引擎、格式路由、文件导入
      ├─ js/storage/           IndexedDB、Gist、本地工作区
      ├─ js/services/          持久化、同步、备份、导出、AI
      ├─ js/ui/ / js/reader/   书架、阅读器、设置与交互控制器
      ├─ js/templates/         Vue 模板
      └─ css/                  主题与界面样式
```

## 快速开始

### 一键启动（推荐）

双击 `start-readnest.cmd`，或在仓库根目录运行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ./start-readnest.ps1
```

脚本固定使用：

```text
http://127.0.0.1:5577/index.html
```

- 浏览器 IndexedDB 按 origin（协议 + 主机 + 端口）隔离，请始终使用这个地址。
- 如果 5577 已被其他应用占用，脚本会明确报错并以非零码退出，不会自动改用其它端口。
- 如果 5577 上已经运行 ReadNest，脚本会复用现有服务并直接打开浏览器。
- 脚本会为当前进程补充 `NO_PROXY` / `no_proxy`，避免本机请求被系统代理劫持。

### 手动 Python 静态服务

仅在需要自行接管终端时使用：

```powershell
python -m http.server 5577 --bind 127.0.0.1
```

然后打开：

```text
http://127.0.0.1:5577/index.html
```

端口必须保持 5577；手动切换端口会得到另一份 IndexedDB 数据。

### 不要直接双击 `index.html`

当前应用通过 `<script type="module">` 加载本地 ESM。浏览器在 `file://` 下会以 `null` 来源处理页面，通常会因 CORS 策略拦截模块加载，导致白屏。

请始终通过 HTTP 或 HTTPS 打开应用。

## 数据存储与同步边界

| 层 | 保存内容 | 位置 |
| --- | --- | --- |
| `WeReadProDB` | 书籍正文、章节、封面、阅读日志、设置快照 | 浏览器 IndexedDB |
| `WeReadProVault` | 本地工作区目录句柄 | 浏览器 IndexedDB |
| localStorage | 本机偏好、AI/查词配置、Gist 凭据、设备标识、云同步口令 | 当前浏览器来源 |
| 本地工作区 | 书架索引、单书 JSON、Markdown 笔记、原书镜像、普通设置、查词语种表 | 用户绑定目录 |
| GitHub Gist | 白名单阅读元数据、笔记和非敏感偏好 | 私有 Gist |
| WebDAV / R2 漫游 | 端到端加密的白名单阅读元数据、笔记和非敏感偏好 | 用户配置的 WebDAV/R2 |
| R2 / 文件冷备 | 书籍元数据、日志与设置快照 | R2 或本地 JSON 文件 |

### 本地工作区

绑定目录后，典型结构如下：

```text
vault/
├─ config/
│  ├─ settings.json
│  └─ dict-languages.json
├─ database/
│  ├─ shelf-index.json
│  ├─ books/
│  │  └─ {bookId}.json
│  └─ files/
│     └─ {bookId}.{ext}
└─ notes/
   └─ {安全书名}.md
```

- `database/books/{bookId}.json` 是书籍元数据真源。
- `config/dict-languages.json` 是已绑定工作区的查词目标语种真源；未绑定时使用 localStorage 缓存。
- `notes/*.md` 是由笔记生成的派生镜像。
- `database/files/` 保存原书二进制，便于换设备后重新解析恢复正文。
- 本地工作区**不生成 `secure-keys.json`**，也不会把 Gist Token、AI/查词 API Key 等敏感配置写入 `settings.json`。
- 旧版本遗留的 `secure-keys.json` 会被忽略，不会被恢复流程读取。

### GitHub Gist

Gist 使用私有单文件 `weread_pro_sync_v1.json` 保存轻量同步快照，当前协议上限为 1 MiB。

原书文件、章节正文、封面二进制和 API Key 不进入 Gist 同步载荷。Gist 合并不是完整 CRDT，并发设备仍可能发生覆盖。

### WebDAV / R2 加密漫游

除 Gist 外，应用支持浏览器直连 WebDAV 与 Cloudflare R2。漫游载荷使用用户在本机输入的口令，经 PBKDF2-SHA256 派生密钥后以 AES-GCM 加密；错误口令或密文篡改会失败关闭。

WebDAV/R2 地址、账号、访问密钥和同步口令只保存在本机，不进入同步载荷、普通设置备份或 Git。真实服务端需自行配置 CORS。

### R2 与文件冷备

R2 冷备由用户手动触发，不会随每次阅读进度自动上传。快照包含书籍元数据、阅读日志和设置，不包含原书二进制或章节正文；恢复时通过 IndexedDB 事务原子替换书籍和日志数据。

> 冷备可能包含 AI/查词配置与 Gist 凭据，导出或上传前请确认备份内容。

## 安全说明

- Gist Token、AI/查词 API Key、R2 访问密钥等凭据只应保存在本机。
- 不要将 `.env`、Token、目录授权信息或真实备份文件提交到 Git。
- 笔记正文属于用户文本，避免在笔记中主动填写密码或密钥。
- 浏览器数据按来源隔离：`127.0.0.1`、`localhost`、不同端口和不同 HTTPS 域名会看到不同数据。
- 本地工作区绑定依赖 File System Access API，推荐使用最新版 Chrome 或 Edge。

## 已知限制

- 不支持直接通过 `file://` 打开，必须使用 HTTP/HTTPS。
- 尚未实现完整 PWA、Service Worker 离线缓存和安装入口。
- 首次加载需要联网获取 Vue、Tailwind 和阅读引擎 CDN 资源。
- Gist 同步有 1 MiB 上限，超限会明确失败，不会静默丢弃笔记。
- Gist 的 Pull → Merge → Push 不是服务器原子事务，不保证跨设备线性一致。
- Foliate 章节加载超时目前不能保证真正取消底层加载。
- 冷备可能包含 AI/查词配置与 Gist 凭据，导出前须核对；云同步凭据与口令已排除。
- 真实云同步、PDF、AI 流式与完整用户数据回归仍为 NOT-RUN。

## 项目文档

- [CHANGELOG.md](./CHANGELOG.md)：版本变更记录。
- [LICENSE](./LICENSE)：MIT 授权条款。

## 许可

本项目基于 [MIT License](./LICENSE) 发布，版权持有人为 chen。
