/**
 * @module config/themes
 * @description 主题与排版相关的静态配置池（纯数据，无副作用）。
 *
 * 核心职责：
 *   - 提供阅读器纸色主题字典 READER_THEMES；
 *   - 提供 5 款莫兰迪划线高亮色 HIGHLIGHT_COLORS；
 *   - 提供正文字体选项 FONT_FAMILY_OPTIONS。
 *
 * 设计思想：
 *   色值与 css/themes.css 保持一一对应。CSS 负责运行时渲染（通过 CSS 自定义属性），
 *   本模块负责 JS 侧需要色值的场景（设置面板色块预览、Canvas 导出、主题 meta 标签等）。
 *   修改色值时请同步更新两处。
 *
 * 关联模块：css/themes.css、js/config/constants.js（DEFAULT_CONFIG.theme 引用此处的 id）。
 */

/**
 * @typedef {Object} ReaderTheme
 * @property {string}  id      主题 ID，对应 DOM 属性 data-reader-theme 的取值
 * @property {string}  label   设置面板展示名称
 * @property {string}  bodyBg  阅读器外围背景色（--reader-bg-body）
 * @property {string}  pageBg  正文纸面背景色（--reader-bg-page）
 * @property {string}  elevated 浮层/次级背景色（--reader-bg-elevated）
 * @property {string}  title   标题文字色（--reader-text-title）
 * @property {string}  text    正文文字色（--reader-text-main）
 * @property {string}  sub     辅助文字色（--reader-text-sub）
 * @property {string}  border  分割线颜色（--reader-border-line）
 * @property {boolean} isDark  是否为深色主题（用于联动系统 color-scheme / 滚动条样式）
 */

/**
 * 阅读器纸色主题字典，以主题 id 为键。
 * @type {Readonly<Record<string, ReaderTheme>>}
 */
export const READER_THEMES = Object.freeze({
  ivory: Object.freeze({
    id: 'ivory',
    label: '象牙柔白',
    bodyBg: '#f2f4f7',
    pageBg: '#fafafa',
    elevated: '#f0f2f5',
    title: '#18191c',
    text: '#2a2e35',
    sub: '#7d8592',
    border: '#e8eaee',
    isDark: false,
  }),
  sepia: Object.freeze({
    id: 'sepia',
    label: '羊皮温润奶杏',
    bodyBg: '#efe8d8',
    pageBg: '#faf6ee',
    elevated: '#eee6d5',
    title: '#2e261b',
    text: '#42382c',
    sub: '#8a7e6c',
    border: '#e5dcbe',
    isDark: false,
  }),
  sage: Object.freeze({
    id: 'sage',
    label: '晨露浅鼠尾草绿',
    bodyBg: '#deeadb',
    pageBg: '#ebf3eb',
    elevated: '#dfece0',
    title: '#1a2a1d',
    text: '#28382b',
    sub: '#69806c',
    border: '#d3e2d3',
    isDark: false,
  }),
  charcoal: Object.freeze({
    id: 'charcoal',
    label: '墨晶炭黑极黑',
    bodyBg: '#121316',
    pageBg: '#1c1d21',
    elevated: '#25272d',
    title: '#e6e8eb',
    text: '#e2e4e9',
    sub: '#8b909a',
    border: '#2b2d33',
    isDark: true,
  }),
});

/**
 * 划词工具条与 PDF 高亮所需的 JS 色值镜像。
 * DOM/样式消费 css/themes.css 的 --hl-*-swatch / --hl-*-swatch-border；
 * 引擎 Canvas/iframe 渲染仍使用本冻结数据，修改色值时须同步 CSS Token。
 *
 * @type {Readonly<Record<string, Readonly<{bg: string, border: string}>>>}
 */
export const MORANDI_COLORS = Object.freeze({
  yellow: Object.freeze({ bg: '#FFC107', border: '#F5A700' }),
  green: Object.freeze({ bg: '#22C55E', border: '#16A34A' }),
  blue: Object.freeze({ bg: '#3B82F6', border: '#2563EB' }),
  pink: Object.freeze({ bg: '#EC4899', border: '#DB2777' }),
  purple: Object.freeze({ bg: '#A855F7', border: '#9333EA' }),
});

/**
 * @typedef {Object} HighlightColor
 * @property {string} key        颜色键名，持久化到笔记数据中，一经发布不可更改
 * @property {string} name       设置面板展示名称
 * @property {string} lineColor  下划线/波浪线色，rgba，纸感 100% 不透明莫兰迪主题色
 * @property {string} maskColor  马克笔背景色，rgba，纸感透明 0.40~0.42（炭黑覆盖见 CSS Token）
 * @property {string} cssVarLine 对应 css/themes.css 中的 line 变量名
 * @property {string} cssVarMask 对应 css/themes.css 中的 mask 变量名
 */

/**
 * 划线高亮色列表（莫兰迪五色纸感默认值）。
 *
 * 透明度取值说明：line 1.0（不透明描边保证笔画锐利）/ mask 0.40~0.42，
 * 炭黑夜读态由 [data-reader-theme="charcoal"] 覆盖为 0.26~0.28 透光带。
 * 数组顺序即选色器展示顺序，首项为默认高亮色。
 *
 * @type {ReadonlyArray<Readonly<HighlightColor>>}
 */
export const HIGHLIGHT_COLORS = Object.freeze([
  Object.freeze({
    key: 'yellow',
    name: '奶油杏黄',
    lineColor: 'rgba(214, 158, 46, 1)',
    maskColor: 'rgba(240, 198, 116, 0.40)',
    cssVarLine: '--hl-yellow-line',
    cssVarMask: '--hl-yellow-mask',
  }),
  Object.freeze({
    key: 'blue',
    name: '雾霾浅蓝',
    lineColor: 'rgba(122, 152, 196, 1)',
    maskColor: 'rgba(154, 180, 214, 0.40)',
    cssVarLine: '--hl-blue-line',
    cssVarMask: '--hl-blue-mask',
  }),
  Object.freeze({
    key: 'pink',
    name: '浅樱柔粉',
    lineColor: 'rgba(201, 128, 152, 1)',
    maskColor: 'rgba(226, 170, 186, 0.42)',
    cssVarLine: '--hl-pink-line',
    cssVarMask: '--hl-pink-mask',
  }),
  Object.freeze({
    key: 'green',
    name: '薄荷晨露绿',
    lineColor: 'rgba(132, 166, 130, 1)',
    maskColor: 'rgba(168, 196, 166, 0.40)',
    cssVarLine: '--hl-green-line',
    cssVarMask: '--hl-green-mask',
  }),
  Object.freeze({
    key: 'purple',
    name: '香芋淡紫',
    lineColor: 'rgba(158, 140, 190, 1)',
    maskColor: 'rgba(186, 170, 214, 0.42)',
    cssVarLine: '--hl-purple-line',
    cssVarMask: '--hl-purple-mask',
  }),
]);

/**
 * @typedef {Object} FontFamilyOption
 * @property {string} id     字体选项 ID，持久化到排版偏好中
 * @property {string} label  设置面板展示名称
 * @property {string} stack  完整 CSS font-family 回退栈（字体未安装时自动降级）
 */

/**
 * 正文字体选项。
 * 本项目不打包字体文件：优先使用用户本机已安装字体，缺失时依次回退，
 * 最终落到通用 serif / sans-serif，保证任何环境都能正常显示。
 *
 * @type {ReadonlyArray<Readonly<FontFamilyOption>>}
 */
export const FONT_FAMILY_OPTIONS = Object.freeze([
  Object.freeze({
    id: 'source-han-serif',
    label: '思源宋体',
    stack: '"Source Han Serif SC", "Noto Serif SC", "Songti SC", "SimSun", serif',
  }),
  Object.freeze({
    id: 'lxgw-wenkai',
    label: '霞鹜文楷',
    stack: '"LXGW WenKai", "LXGW WenKai Screen", "KaiTi", "STKaiti", serif',
  }),
  Object.freeze({
    id: 'source-han-sans',
    label: '思源黑体',
    stack: '"Source Han Sans SC", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", sans-serif',
  }),
  Object.freeze({
    id: 'system',
    label: '系统默认',
    stack: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  }),
]);
