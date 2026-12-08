# 第三方许可证清单（模板）

> 状态：**TEMPLATE / NOT-RUN**。本轮未安装、未下载、未打包，因此没有任何第三方字节随包。
> 安装轮必须把各组件上游 `LICENSE` 原文一并放入 `desktop/vendor/<id>/LICENSE`，
> 并在打包阶段（阶段 6）核对最终 ASAR 与 ZIP 只含下列组件。
> 下表 SPDX 为预期值，必须以上游仓库实际 LICENSE 文件为准，不得以本表代替原文。

| 组件 | 用途 | 锁定来源 | 预期 SPDX | 原文待落位路径 |
| --- | --- | --- | --- | --- |
| Electron | 桌面运行壳 | `npm:electron@33.2.0`（待核验） | MIT | 随 Electron 发行包 `LICENSE` |
| @electron/packager | 阶段 6 打包工具 | `npm:@electron/packager@18.3.5`（待核验） | BSD-3-Clause | `node_modules/@electron/packager/LICENSE` |
| Tailwind CSS | 离线生成桌面 CSS | `npm:tailwindcss@3.4.15`（待核验） | MIT | `node_modules/tailwindcss/LICENSE` |
| Vue 3 | 渲染进程全局构建 | `npm:vue@3.5.13`（待核验） | MIT | `vendor/vue/LICENSE` |
| JSZip | EPUB 等压缩解析 | `npm:jszip@3.10.1`（待核验） | MIT | `vendor/jszip/LICENSE` |
| pdf.js（pdfjs-dist） | PDF 渲染与 Worker | `npm:pdfjs-dist@4.4.168`（与 `js/core/pdf-adapter.js` 的 `PDFJS_VERSION` 一致） | Apache-2.0 | `vendor/pdfjs/LICENSE` |
| foliate-js | 流式排版引擎 | 仓库 commit `78914aef4466eb960965702401634c2cb348e9b1`（与 `js/core/foliate-adapter.js` 的 `DEFAULT_FOLIATE_CDN` 一致） | MIT | `vendor/foliate/LICENSE` |

## 落位规则

1. 只有实际随包进入 stage 的文件才需要登记许可证；未进入 stage 的开发依赖不登记。
2. 许可证原文缺失即打包失败，不允许只写 SPDX 缩写。
3. 本清单与 `manifest.template.json` 的 `entries[].expectedLicense` 必须一致，不一致时以实际 LICENSE 原文为准并更新两处。
