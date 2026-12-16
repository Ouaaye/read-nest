/**
 * @module templates/app-style
 * @description 全局注入样式 APP_STYLE 的唯一真源；仅承载纯 CSS 字符串。
 * @returns {string} 注入 document <style id="wr-app-style"> 的 CSS 文本。
 * @sideEffects 无；本模块不访问 DOM、网络、存储或用户数据。
 */
export const APP_STYLE = /* css */ `
/* 1. 拖拽分割线：平时仅 1px 极细融合，鼠标放上去才柔和显形 */
.wr-handle {
  width: 4px;
  flex: none;
  cursor: col-resize;
  touch-action: none;
  background: transparent;
  border-left: 1px solid var(--reader-border-line);
  transition: background-color 0.2s, width 0.2s;
  z-index: 20;
}
.wr-handle:hover, .wr-handle:focus-visible {
  background: rgba(27, 136, 238, 0.45);
  outline: none;
}
.wr-reader-accent{color:var(--reader-accent)}
.wr-reader-accent-bg{background:var(--reader-accent);color:var(--reader-on-accent)}
.wr-reader-accent-bg:hover{background:var(--reader-accent-hover);color:var(--reader-on-accent)}
.wr-reader-accent-soft{background:color-mix(in srgb,var(--reader-accent) 15%,transparent);color:var(--reader-accent);border:1px solid color-mix(in srgb,var(--reader-accent) 30%,transparent)}
.wr-reader-accent-soft:hover{background:var(--reader-accent);color:var(--reader-on-accent)}
.wr-reader-accent-border{border-color:var(--reader-accent)}
.wr-reader-accent-hover:hover{color:var(--reader-accent)}

.wr-pane{flex:none;overflow:hidden}
.wr-pane.is-collapsed{border:0}
.reader-shell > header[data-reader-chrome] {
  transition: opacity .18s ease, transform .18s ease, margin-bottom .18s ease, background-color .2s, border-color .2s, color .2s;
}
.reader-shell > header[data-reader-chrome].is-auto-hidden {
  opacity: 0;
  transform: translateY(-100%);
  margin-bottom: -3.5rem;
  pointer-events: none;
}
/* R042：顶栏书名截断规则从 768px 媒体段提升为全局，桌面宽度下超长书名不得挤爆中段/右段 */
.reader-shell > header[data-reader-chrome] > div:first-child {
  flex: 1 1 auto;
  min-width: 0;
}
.reader-shell > header[data-reader-chrome] > div:first-child .wr-reader-book-title {
  flex: 1 1 auto;
  min-width: 0;
  max-width: min(46ch, 42%);
}
@media (prefers-reduced-motion: reduce) {
  .reader-shell > header[data-reader-chrome] {
    transition: none;
  }
}
  /* 2. 侧边栏滚动容器：彻底消灭刺眼的白色原生滚动条轨道，改为 4px 隐形微缩滑块 */
.wr-scroll {
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: thin;
  scrollbar-color: rgba(144, 147, 153, 0.25) transparent;
}
  .wr-scroll::-webkit-scrollbar {
  width: 4px;
  height: 4px;
}
.wr-scroll::-webkit-scrollbar-track {
  background: transparent !important;
}
.wr-scroll::-webkit-scrollbar-thumb {
  background: rgba(144, 147, 153, 0.25);
  border-radius: 9999px;
}
.wr-scroll::-webkit-scrollbar-thumb:hover {
  background: rgba(144, 147, 153, 0.5);
}
/* 3. 左侧目录条目：主题自适应的轻量微卡片反馈 */
.wr-toc-item {
  border-radius: 9px;
  color: var(--reader-text-main);
  transition: background-color .18s ease, box-shadow .18s ease, color .18s ease, transform .18s ease;
}
.wr-toc-item:hover,
.wr-toc-item:focus-visible {
  background-color: var(--reader-hover-bg);
  box-shadow: var(--reader-hover-shadow);
  color: var(--reader-text-title);
  transform: translateX(2px);
  outline: none;
}
@media (prefers-reduced-motion: reduce) {
  .wr-toc-item {
    transition: none;
  }
  .wr-toc-item:hover,
  .wr-toc-item:focus-visible {
    transform: none;
  }
}
/* 4. 字体下拉框瘦身：120px 上限内单行截断，完整名称由 title 提供 */
.wr-font-select {
  width: 120px;
  max-width: 120px;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
  /* 5. 让暗色主题下的原生表单控件与滚动条自动启用深色渲染（Token 真源在 themes.css） */
mark{background:var(--hl-yellow-mask);color:inherit;border-radius:2px}
[v-cloak]{display:none}
.wr-heatmap{background:transparent}
.wr-heatmap .hm-grid{grid-template-rows:repeat(7,14px);grid-auto-columns:14px;gap:6px}
.wr-heatmap .hm-board{flex-wrap:nowrap}
.wr-heatmap-compact .hm-grid{grid-template-rows:repeat(7,9px);grid-auto-columns:9px;gap:2px}
.wr-heatmap-compact .hm-board{gap:0}
/* 书架微光层级：Rim 描边 / 展台阴影 / 亚克力封套全部走主题 Token */
.wr-shelf-rim{border:1px solid var(--shelf-rim-border);box-shadow:var(--shelf-rim-shadow)}
.wr-shelf-bento{background:var(--shelf-bg-card);border:1px solid var(--shelf-border-color);box-shadow:var(--shelf-rim-shadow)}
.wr-shelf-bento-heat{min-width:0}
.wr-shelf-metric{display:flex;align-items:flex-start;gap:.55rem;min-width:0}
.wr-shelf-metric-icon{font-size:1.05rem;line-height:1.3;opacity:.85}
.wr-shelf-metric-label{font-size:11px;line-height:1.3;color:var(--shelf-text-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wr-shelf-metric-value{font-size:15px;font-weight:700;line-height:1.3;color:var(--shelf-text-primary);font-variant-numeric:tabular-nums}
.wr-shelf-metric-unit{margin-left:.2rem;font-size:10px;font-weight:400;color:var(--shelf-text-secondary)}
.wr-shelf-metric-sub{margin-top:.05rem;font-size:10px;color:var(--shelf-text-secondary);white-space:nowrap}
.wr-shelf-select-xs{padding:.1rem .4rem;font-size:10px}
.wr-shelf-btn{border:1px solid var(--shelf-border-color);background:var(--shelf-bg-elevated);color:var(--shelf-text-primary);transition:background-color .18s ease,border-color .18s ease}
.wr-shelf-btn:hover{background:color-mix(in srgb,var(--shelf-text-primary) 7%,var(--shelf-bg-elevated));border-color:color-mix(in srgb,var(--shelf-text-primary) 18%,var(--shelf-border-color))}
/* R042：preflight 将 svg 置为块级；图标宿主兜底恢复行内基线，非 flex 容器不再顶成独立行 */
.wr-shelf-btn svg,.wr-reader-accent-bg svg{display:inline-block;vertical-align:-0.125em}
/* FEAT-WISH-01：手动想读表单只消费书架主题 Token，明暗主题共用 */
.wr-shelf-wish-form{border-color:var(--shelf-border-color);background:var(--shelf-bg-card)}
.wr-shelf-wish-input{display:block;background:var(--shelf-bg-elevated);border:1px solid var(--shelf-border-color);color:var(--shelf-text-primary)}
.wr-shelf-wish-input::placeholder{color:color-mix(in srgb,var(--shelf-text-secondary) 90%,var(--shelf-text-primary))}
.wr-shelf-wish-input:focus-visible{outline:2px solid var(--shelf-accent);outline-offset:2px}
/* FEAT-UI-01：仅笔记想法输入框消费书架主题 Token，焦点环继续复用 D-08 */
.wr-shelf-note-input{background:var(--shelf-bg-elevated);border:1px solid var(--shelf-border-color);color:var(--shelf-text-primary)}
.wr-shelf-note-input::placeholder{color:color-mix(in srgb,var(--shelf-text-secondary) 90%,var(--shelf-text-primary))}
.wr-sync-pill{display:flex;align-items:center;gap:.375rem;padding:.375rem .75rem;border-radius:9999px;font-size:.75rem;line-height:1;background:var(--shelf-sync-pill-bg);border:1px solid var(--shelf-sync-pill-border);color:var(--shelf-text-primary);transition:background-color .18s ease,border-color .18s ease}
.wr-sync-pill:hover:not(:disabled){background:color-mix(in srgb,var(--shelf-text-primary) 8%,var(--shelf-sync-pill-bg));border-color:color-mix(in srgb,var(--shelf-text-primary) 18%,var(--shelf-sync-pill-border))}
.wr-sync-pill:disabled{cursor:wait;opacity:.85}
/* FEAT-UI-02 start：双端 Git/本地自动备份状态胶囊与单一隐藏汇总 live region */
.wr-status-pill{display:inline-flex;align-items:center;gap:.375rem;max-width:100%;padding:.375rem .75rem;border-radius:9999px;font-size:.75rem;line-height:1;border:1px solid var(--shelf-sync-pill-border);background:var(--shelf-sync-pill-bg);color:var(--shelf-text-primary);transition:background-color .18s ease,border-color .18s ease}
.wr-status-pill:hover:not(:disabled){background:color-mix(in srgb,var(--shelf-text-primary) 8%,var(--shelf-sync-pill-bg));border-color:color-mix(in srgb,var(--shelf-text-primary) 18%,var(--shelf-sync-pill-border))}
.wr-status-pill:disabled{cursor:wait;opacity:.85}
.wr-status-pill__dot{width:.375rem;height:.375rem;border-radius:9999px;flex:none;background:var(--status-tone-idle,var(--shelf-text-secondary))}
.wr-status-pill__label{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
/* 状态 tone → 语义色单一映射表：ready 绿 / syncing 蓝·动效 / idle 中性 / error 红；书架与阅读器共用 */
.wr-status-pill,.wr-vault-badge{--status-tone-ready:var(--hl-green-swatch);--status-tone-syncing:var(--shelf-accent);--status-tone-idle:var(--shelf-text-secondary);--status-tone-error:var(--hl-pink-swatch-border)}
.wr-status-pill[data-tone="ready"] .wr-status-pill__dot,.wr-vault-badge[data-tone="ready"] .wr-status-pill__dot{background:var(--status-tone-ready);box-shadow:0 0 8px color-mix(in srgb,var(--status-tone-ready) 55%,transparent)}
.wr-status-pill[data-tone="idle"] .wr-status-pill__dot,.wr-vault-badge[data-tone="idle"] .wr-status-pill__dot{background:var(--status-tone-idle)}
.wr-status-pill[data-tone="syncing"] .wr-status-pill__dot,.wr-vault-badge[data-tone="syncing"] .wr-status-pill__dot{background:var(--status-tone-syncing);animation:wr-status-pill-pulse 1.2s ease-in-out infinite}
.wr-status-pill[data-tone="error"] .wr-status-pill__dot,.wr-vault-badge[data-tone="error"] .wr-status-pill__dot{background:var(--status-tone-error);box-shadow:0 0 0 2px color-mix(in srgb,var(--status-tone-error) 22%,transparent)}
.wr-status-pill--reader{background:var(--reader-bg-elevated);border-color:var(--reader-border-line);color:var(--reader-text-main)}
.wr-status-pill--reader:hover:not(:disabled){background:color-mix(in srgb,var(--reader-text-main) 7%,var(--reader-bg-elevated));border-color:color-mix(in srgb,var(--reader-text-main) 18%,var(--reader-border-line))}
.wr-status-pill--reader{--status-tone-syncing:var(--reader-accent);--status-tone-idle:var(--reader-text-sub);--status-tone-error:var(--reader-danger)}
.wr-status-pill--compact{padding:.2rem .5rem;font-size:.6875rem}
.wr-reader-status-strip{display:flex;flex-wrap:wrap;align-items:center;gap:.375rem;flex:none;padding:.25rem .75rem;border-bottom:1px solid var(--reader-border-line);background:var(--reader-bg-page);color:var(--reader-text-sub)}
@keyframes wr-status-pill-pulse{0%,100%{opacity:1}50%{opacity:.45}}
@media (max-width:400px){.wr-reader-status-strip{padding-left:.5rem;padding-right:.5rem;gap:.25rem}.wr-status-pill--compact{padding:.2rem .45rem;font-size:.625rem}}
@media (prefers-reduced-motion:reduce){.wr-status-pill[data-tone="syncing"] .wr-status-pill__dot,.wr-vault-badge[data-tone="syncing"] .wr-status-pill__dot{animation:none}}
/* FEAT-UI-02 end */
.wr-shelf-acrylic{background:var(--shelf-acrylic-bg);border:1px solid var(--shelf-acrylic-border);box-shadow:var(--shelf-acrylic-shadow);backdrop-filter:var(--shelf-acrylic-blur);-webkit-backdrop-filter:var(--shelf-acrylic-blur)}
.wr-shelf-acrylic-inner{background:var(--shelf-acrylic-inner);border:1px solid var(--shelf-acrylic-border)}
.wr-stage-container{background:rgba(255,255,255,0.02)!important;border:1px solid rgba(255,255,255,0.06)!important;box-shadow:inset 0 1px 0 rgba(255,255,255,0.03)}
.wr-shelf-pulse{display:grid;grid-auto-flow:column;grid-template-rows:repeat(4,9px);grid-auto-columns:9px;gap:2px;height:42px}
.wr-shelf-pulse .hm-l0{background:var(--heat-l0)}
.wr-shelf-pulse .hm-l1{background:var(--heat-l1)}
.wr-shelf-pulse .hm-l2{background:var(--heat-l2)}
.wr-shelf-pulse .hm-l3{background:var(--heat-l3)}
.wr-shelf-pulse .hm-l4{background:var(--heat-l4)}
.book-spine-mini{box-shadow:inset 2px 0 3px -1px rgba(0,0,0,0.45),inset -1px 0 1px rgba(255,255,255,0.15),0 2px 6px rgba(0,0,0,0.5)}
.micro-action-btn{background:rgba(255,255,255,0.06)!important;border:1px solid rgba(255,255,255,0.08)!important;color:var(--shelf-text-primary)!important;transition:all .2s ease}
.micro-action-btn:hover{background:rgba(255,255,255,0.14)!important;border-color:rgba(255,255,255,0.18)!important;color:var(--shelf-text-primary)!important}
.micro-action-btn:active{transform:scale(0.92)}
.wr-shelf-cover{box-shadow:var(--shelf-cover-shadow);transition:box-shadow .25s ease,transform .25s ease}
.theme-shelf-light .wr-stage-container{background:rgba(17,24,39,0.02)!important;border-color:rgba(17,24,39,0.06)!important}
.theme-shelf-light .micro-action-btn{background:rgba(17,24,39,0.05)!important;border-color:rgba(17,24,39,0.10)!important;color:var(--shelf-text-primary)!important}
.theme-shelf-light .micro-action-btn:hover{background:rgba(17,24,39,0.10)!important;border-color:rgba(17,24,39,0.16)!important;color:var(--shelf-text-primary)!important}
.wr-shelf-cover:hover{box-shadow:var(--shelf-cover-shadow-hover);transform:translateY(-4px)}
.book-card:hover .wr-shelf-acrylic{transform:translateY(-4px)}
.wr-shelf-menu-item{color:var(--shelf-text-primary)}
.wr-shelf-menu-item:hover{background:color-mix(in srgb,var(--shelf-text-primary) 7%,transparent)}
.wr-shelf-accent{color:var(--shelf-accent)}
/* D-08：三个书架弹层统一焦点环，只消费现有主题 Token */
.wr-shelf-dialog:focus-visible{outline:2px solid var(--shelf-accent);outline-offset:2px}
.wr-shelf-dialog :is(input,textarea,select,button,a[href],[tabindex]):focus-visible{outline:2px solid var(--shelf-accent);outline-offset:2px}
.wr-shelf-panel{background:var(--shelf-bg-card);border-color:var(--shelf-border-color)}
.wr-tag-panel{background:var(--shelf-bg-card);border-color:var(--shelf-border-color);color:var(--shelf-text-primary)}
.wr-tag-expand-button{background:var(--shelf-bg-elevated);border:1px solid var(--shelf-border-color);color:var(--shelf-text-primary)}
.wr-tag-expand-button:hover{background:color-mix(in srgb,var(--shelf-text-primary) 8%,var(--shelf-bg-elevated))}
.wr-tag-pill{border-color:var(--shelf-border-color);background:var(--shelf-bg-elevated);color:var(--shelf-text-secondary)}
.wr-tag-pill:hover{border-color:color-mix(in srgb,var(--shelf-text-primary) 38%,var(--shelf-border-color));color:var(--shelf-text-primary)}
.wr-tag-pill.is-active{background:color-mix(in srgb,var(--shelf-text-primary) 12%,var(--shelf-bg-elevated));border-color:color-mix(in srgb,var(--shelf-text-primary) 38%,var(--shelf-border-color));color:var(--shelf-text-primary);font-weight:700}
.wr-tag-tile.is-active{box-shadow:inset 2px 0 0 color-mix(in srgb,var(--shelf-text-primary) 48%,transparent)}
.wr-tag-filter-strip{border-color:var(--shelf-border-color);color:var(--shelf-text-primary)}
.wr-shelf-status-pill{border:1px solid var(--shelf-border-color);background:var(--shelf-bg-elevated);color:var(--shelf-text-primary)}
.wr-shelf-status-pill.is-reading{background:color-mix(in srgb,var(--shelf-text-primary) 7%,var(--shelf-bg-elevated))}
.wr-shelf-status-pill.is-wish{background:color-mix(in srgb,var(--shelf-text-secondary) 10%,var(--shelf-bg-elevated));color:var(--shelf-text-secondary)}
.wr-shelf-filter-pill{border:1px solid var(--shelf-border-color);background:transparent;color:var(--shelf-text-secondary)}
.wr-shelf-filter-pill:hover,.wr-shelf-filter-pill.is-active{background:color-mix(in srgb,var(--shelf-text-primary) 10%,var(--shelf-bg-elevated));border-color:color-mix(in srgb,var(--shelf-text-primary) 35%,var(--shelf-border-color));color:var(--shelf-text-primary)}
.wr-shelf-toggle-pill{border:1px solid var(--shelf-border-color);background:transparent;color:var(--shelf-text-secondary)}
.wr-shelf-toggle-pill.is-active{background:color-mix(in srgb,var(--shelf-text-primary) 8%,var(--shelf-bg-elevated));color:var(--shelf-text-primary)}
.wr-shelf-segment{background:var(--shelf-bg-elevated);border-color:var(--shelf-border-color)}
.wr-shelf-segment-option{color:var(--shelf-text-secondary)}
.wr-shelf-segment-option.is-active{background:color-mix(in srgb,var(--shelf-text-primary) 10%,var(--shelf-bg-card));color:var(--shelf-text-primary);font-weight:700;box-shadow:0 1px 3px color-mix(in srgb,var(--shelf-text-primary) 10%,transparent)}
.wr-shelf-select{background:var(--shelf-bg-elevated);border-color:var(--shelf-border-color);color:var(--shelf-text-primary)}
.wr-card-meta{background:var(--shelf-bg-elevated);color:var(--shelf-text-primary)}
.wr-shelf-sidebar{background:var(--shelf-bg-body);border-color:var(--shelf-border-color)}
.wr-shelf-sidebar-item{background:transparent;border-color:var(--shelf-border-color);color:var(--shelf-text-primary)}
.wr-shelf-sidebar-item:hover{background:var(--shelf-bg-elevated)}
.is-drag-source{opacity:.46}
.is-drop-target{transform:translateY(-2px) scale(1.015);outline:2px solid color-mix(in srgb,var(--shelf-text-primary) 52%,var(--shelf-border-color));outline-offset:3px;box-shadow:0 10px 26px color-mix(in srgb,var(--shelf-text-primary) 14%,transparent)}
.theme-shelf-dark .book-cover img,.theme-shelf-dark .book-spine-effect img{filter:brightness(0.88) contrast(0.95);transition:filter .25s ease}
.theme-shelf-dark .book-cover:hover img,.theme-shelf-dark .book-cover:active img,.theme-shelf-dark .book-spine-effect:hover img,.theme-shelf-dark .wr-shelf-cover:hover img{filter:none}
.theme-shelf-dark .book-cover::after{content:"";position:absolute;inset:0;background:var(--shelf-cover-veil);pointer-events:none;z-index:10;transition:opacity .25s ease}
.theme-shelf-dark .book-cover:hover::after,.theme-shelf-dark .book-cover:active::after{opacity:0}
@media (prefers-reduced-motion: reduce){.is-drop-target,.wr-tag-pill,.wr-shelf-filter-pill,.wr-shelf-segment-option{transition:none;transform:none}}
.no-scrollbar{scroll-behavior:smooth}

/* 会话切换：仅淡入与轻微位移，不改变右侧栏尺寸 */
.ai-session-enter-active,.ai-session-leave-active{transition:opacity .16s ease,transform .16s ease}
.ai-session-enter-from{opacity:0;transform:translateY(4px)}
.ai-session-leave-to{opacity:0;transform:translateY(-4px)}

/* 一体化输入底座：底部动作行与技能浮层共用相对定位容器 */
.ai-input-dock {
  position: relative;
  overflow: visible;
}
.ai-input-textarea {
  display: block;
  height: 84px;
  min-height: 84px;
  max-height: 140px;
  overflow-y: auto;
}
.ai-input-textarea::placeholder {
  color: color-mix(in srgb, var(--reader-text-sub) 82%, transparent);
}
.ai-dock-plus {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.75rem;
  height: 1.75rem;
  border: 1px solid var(--reader-border-line);
  border-radius: 999px;
  background: color-mix(in srgb, var(--reader-bg-page) 55%, transparent);
  color: var(--reader-text-sub);
  line-height: 1;
  cursor: pointer;
  transition: color .16s ease, border-color .16s ease, background .16s ease;
}
.ai-dock-plus:hover {
  border-color: color-mix(in srgb, var(--reader-text-title) 28%, var(--reader-border-line));
  background: color-mix(in srgb, var(--reader-text-main) 6%, var(--reader-bg-page));
  color: var(--reader-text-main);
}
.ai-dock-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.75rem;
  height: 1.75rem;
  border: 1px solid var(--reader-border-line);
  border-radius: 999px;
  background: var(--reader-bg-elevated);
  color: var(--reader-text-main);
  line-height: 1;
  cursor: pointer;
  transition: background .16s ease, color .16s ease, opacity .16s ease, box-shadow .16s ease, transform .16s ease;
}
.ai-dock-action:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--reader-text-title) 24%, var(--reader-border-line));
  transform: translateY(-1px);
}
.ai-dock-action.is-send:not(:disabled) {
  background: color-mix(in srgb, var(--reader-text-title) 12%, var(--reader-bg-elevated));
  color: var(--reader-text-title);
}
.ai-dock-action.is-stop {
  background: color-mix(in srgb, var(--reader-text-title) 16%, var(--reader-bg-elevated));
  color: var(--reader-text-title);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--reader-text-title) 20%, transparent);
}
.ai-dock-action:disabled {
  opacity: .36;
  cursor: default;
  box-shadow: none;
}

/* 技能浮层：频次排序列表 + 固定底部“添加技能”，全部消费阅读器主题变量 */
.ai-skill-menu {
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(100% + .45rem);
  z-index: 60;
  display: flex;
  max-height: min(16rem, 50vh);
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--reader-border-line);
  border-radius: .7rem;
  background: var(--reader-bg-elevated);
  color: var(--reader-text-main);
  box-shadow: 0 14px 30px color-mix(in srgb, var(--reader-text-main) 14%, transparent);
}
.ai-skill-menu-list {
  min-height: 0;
  overflow-y: auto;
  padding: .25rem;
  scrollbar-width: thin;
  scrollbar-color: var(--reader-border-line) transparent;
}
.ai-skill-menu-list::-webkit-scrollbar { width: 6px; }
.ai-skill-menu-list::-webkit-scrollbar-thumb {
  border-radius: 999px;
  background: var(--reader-border-line);
}
.ai-skill-menu-option {
  display: flex;
  width: 100%;
  align-items: center;
  justify-content: space-between;
  gap: .5rem;
  padding: .5rem .6rem;
  border: 0;
  border-radius: .45rem;
  background: transparent;
  color: var(--reader-text-main);
  text-align: left;
  font-size: .75rem;
  cursor: pointer;
}
.ai-skill-menu-option:hover,
.ai-skill-menu-option.is-active {
  background: var(--reader-bg-page);
  color: var(--reader-text-title);
}
.ai-skill-usage {
  flex: 0 0 auto;
  min-width: 1.15rem;
  padding: 0 .3rem;
  border-radius: 999px;
  background: color-mix(in srgb, var(--reader-text-main) 9%, transparent);
  color: var(--reader-text-sub);
  font-size: .6rem;
  line-height: 1.1rem;
  text-align: center;
}
.ai-skill-menu-empty {
  padding: .65rem .6rem;
  color: var(--reader-text-sub);
  font-size: .72rem;
}
.ai-skill-menu-add {
  flex: 0 0 auto;
  width: 100%;
  padding: .55rem .65rem;
  border: 0;
  border-top: 1px solid var(--reader-border-line);
  background: color-mix(in srgb, var(--reader-bg-page) 55%, transparent);
  color: var(--reader-text-title);
  text-align: left;
  font-size: .72rem;
  cursor: pointer;
}
.ai-skill-menu-add:hover { background: var(--reader-bg-page); }

/* 会话分组抽屉：分组头部、列表项与悬浮删除均消费阅读器主题变量 */
.ai-new-session-btn {
  border: 1px solid var(--reader-border-line);
  background: color-mix(in srgb, var(--reader-text-main) 6%, transparent);
  color: var(--reader-text-main);
}
.ai-new-session-btn:hover {
  background: color-mix(in srgb, var(--reader-text-main) 11%, transparent);
  color: var(--reader-text-title);
}
.ai-session-drawer {
  scrollbar-width: thin;
  scrollbar-color: var(--reader-border-line) transparent;
}
.ai-session-drawer::-webkit-scrollbar { width: 6px; }
.ai-session-drawer::-webkit-scrollbar-thumb {
  border-radius: 999px;
  background: var(--reader-border-line);
}
.ai-session-item {
  color: var(--reader-text-main);
  background: transparent;
}
.ai-session-item:hover {
  background: color-mix(in srgb, var(--reader-text-main) 7%, var(--reader-bg-page));
}
.ai-session-item.is-active {
  color: var(--reader-text-title);
  background: color-mix(in srgb, var(--reader-text-title) 12%, var(--reader-bg-elevated));
}
.ai-session-group-header {
  color: var(--reader-text-main);
  background: transparent;
  cursor: pointer;
  transition: background .14s ease;
}
.ai-session-group-header:hover {
  background: color-mix(in srgb, var(--reader-text-main) 7%, var(--reader-bg-page));
}
.ai-session-delete {
  opacity: 0;
  color: var(--reader-text-sub);
  transition: opacity .14s ease, color .14s ease, background .14s ease;
}
.ai-session-item:hover .ai-session-delete,
.ai-session-item:focus-within .ai-session-delete {
  opacity: 1;
}
.ai-session-delete:hover {
  color: var(--reader-text-title);
  background: color-mix(in srgb, var(--reader-text-main) 9%, transparent);
}
@media (hover: none) {
  .ai-session-delete { opacity: .65; }
}

/* 伴读助手消息 Markdown 排版：全部走阅读器主题 Token，不硬编码色值 */
.ai-md-body p { margin: 0 0 .4em; }
.ai-md-body p:last-child { margin-bottom: 0; }
.ai-md-body .ai-md-heading { margin-top: .35em; font-size: 1.02em; }
.ai-md-body strong { color: var(--reader-text-title); font-weight: 700; }
.ai-md-body code {
  font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
  font-size: .92em;
  padding: 1px 4px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--reader-text-main) 10%, transparent);
}
.ai-md-body pre {
  margin: .4em 0;
  padding: 8px 10px;
  overflow-x: auto;
  border: 1px solid var(--reader-border-line);
  border-radius: 8px;
  background: color-mix(in srgb, var(--reader-text-main) 7%, var(--reader-bg-page));
}
.ai-md-body pre code { padding: 0; background: transparent; }
.ai-md-body ul, .ai-md-body ol { margin: .2em 0 .5em 1.25em; padding: 0; }
.ai-md-body li { margin: .1em 0; }
.ai-md-body .ai-md-quote {
  margin: .4em 0;
  padding: 2px 10px;
  border-left: 3px solid var(--reader-border-line);
  color: var(--reader-text-sub);
}
.ai-md-body .ai-md-hr { border: 0; border-top: 1px solid var(--reader-border-line); margin: .55em 0; }

    /* 仿真精装书立体书脊阴影 */
    .book-spine-effect {
      box-shadow: inset 4px 0 6px -2px rgba(0, 0, 0, 0.35), inset -1px 0 2px rgba(255, 255, 255, 0.15);
    }
    .book-card-shadow {
      box-shadow: 0 6px 18px -4px rgba(0, 0, 0, 0.08), 0 2px 5px -1px rgba(0, 0, 0, 0.04);
      transition: all 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
    }
    .book-card-shadow:hover {
      transform: translateY(-4px);
      box-shadow: 0 16px 26px -6px rgba(0, 0, 0, 0.14), 0 4px 10px -2px rgba(0, 0, 0, 0.06);
    }
    .no-scrollbar::-webkit-scrollbar { display: none; }
    .no-scrollbar { -ms-overflow-style: none; scrollbar-width: none; }

    /* 4 套阅读器主题变量由 css/themes.css 唯一提供，APP_STYLE 只消费语义 Token。 */

/* 设置弹窗上下文语义层：书架态走 --shelf-*，阅读器态继承 --reader-*，
   避免书架浅色 + 阅读器炭黑组合下弹窗整块发黑。 */
.wr-settings-modal {
  --settings-bg-page: var(--reader-bg-page);
  --settings-bg-elevated: var(--reader-bg-elevated);
  --settings-bg-input: var(--reader-bg-elevated);
  --settings-text-title: var(--reader-text-title);
  --settings-text-main: var(--reader-text-main);
  --settings-text-sub: var(--reader-text-sub);
  --settings-border: var(--reader-border-line);
  --settings-hover-bg: var(--reader-hover-bg);
}
.wr-settings-modal[data-settings-context="shelf"] {
  --settings-bg-page: var(--shelf-bg-card);
  --settings-bg-elevated: var(--shelf-bg-elevated);
  --settings-bg-input: var(--shelf-bg-elevated);
  --settings-text-title: var(--shelf-text-primary);
  --settings-text-main: var(--shelf-text-primary);
  --settings-text-sub: var(--shelf-text-secondary);
  --settings-border: var(--shelf-border-color);
  --settings-hover-bg: color-mix(in srgb, var(--shelf-text-primary) 8%, var(--shelf-bg-elevated));
}

/* 炭黑阅读器正文插图夜间柔化：只锁定正文主区，不触碰书架封面与工具栏图标 */
.reader-shell[data-reader-theme="charcoal"] .wr-reader-main img {
  filter: brightness(0.82) contrast(0.92);
  transition: filter 0.25s ease, opacity 0.25s ease;
  transform: translateZ(0);
  backface-visibility: hidden;
}
.reader-shell[data-reader-theme="charcoal"] .wr-reader-main img:hover,
.reader-shell[data-reader-theme="charcoal"] .wr-reader-main img:active {
  filter: none;
}
@media (prefers-reduced-motion: reduce) {
  .reader-shell[data-reader-theme="charcoal"] .wr-reader-main img {
    transition: none;
  }
}

/* 移动端双侧栏抽屉：桌面端完全不受影响 */
.wr-mobile-only { display: none !important; }
.wr-mobile-backdrop { display: none; }
html.wr-mobile-drawer-lock,
body.wr-mobile-drawer-lock {
  overflow: hidden !important;
  touch-action: none !important;
  overscroll-behavior: none;
}

@media (max-width: 768px) {
  .reader-shell {
    width: 100vw;
    max-width: 100vw;
    overflow: hidden;
  }
  .reader-shell .wr-reader-body {
    width: 100vw;
    max-width: 100vw;
    overflow: hidden;
  }
  .reader-shell .wr-reader-main {
    flex: 1 0 100% !important;
    width: 100vw !important;
    max-width: 100vw !important;
    min-width: 0 !important;
  }
  .reader-shell .wr-handle,
  .reader-shell .wr-desktop-only {
    display: none !important;
  }
  .reader-shell > header[data-reader-chrome] {
    gap: .5rem;
    padding-left: .75rem;
    padding-right: .75rem;
  }
  .reader-shell > header[data-reader-chrome] > div:last-child {
    flex: 0 0 auto;
    min-width: 0;
  }
  .wr-mobile-only {
    display: inline-flex !important;
  }
  .reader-shell .wr-pane {
    position: fixed;
    inset-block: 0;
    z-index: 60;
    flex: none !important;
    height: 100dvh;
    max-height: 100vh;
    max-width: 100vw;
    overflow: hidden;
    background: var(--reader-bg-elevated) !important;
    border-color: var(--reader-border-line) !important;
    box-shadow: var(--reader-hover-shadow), 0 24px 64px color-mix(in srgb, var(--reader-text-main) 20%, transparent);
    will-change: transform;
    transition: transform .24s cubic-bezier(.2, .8, .2, 1);
    pointer-events: none;
  }
  .reader-shell .wr-pane-left {
    left: 0;
    right: auto;
    width: min(82vw, 360px) !important;
    transform: translateX(-100%);
    border-right: 1px solid var(--reader-border-line);
  }
  .reader-shell .wr-pane-right {
    right: 0;
    left: auto;
    width: min(90vw, 420px) !important;
    transform: translateX(100%);
    border-left: 1px solid var(--reader-border-line);
  }
  .reader-shell .wr-pane.is-mobile-open {
    transform: translateX(0);
    pointer-events: auto;
  }
  .wr-mobile-backdrop {
    display: block;
    position: fixed;
    inset: 0;
    z-index: 50;
    background: var(--reader-scrim);
    backdrop-filter: blur(4px);
    -webkit-backdrop-filter: blur(4px);
  }
  .wr-mobile-drawer-trigger {
    flex: none;
    align-items: center;
    justify-content: center;
    min-width: 2rem;
    min-height: 2rem;
    padding: .25rem .5rem;
    border: 1px solid var(--reader-border-line);
    border-radius: .6rem;
    background: var(--reader-bg-elevated);
    color: var(--reader-text-title);
    font-size: 1rem;
    line-height: 1;
    cursor: pointer;
  }
  .wr-drawer-tabs {
    padding-right: 2.5rem;
  }
  .wr-mobile-drawer-close {
    position: absolute;
    right: .5rem;
    top: 50%;
    z-index: 1;
    align-items: center;
    justify-content: center;
    width: 1.75rem;
    height: 1.75rem;
    transform: translateY(-50%);
    border: 1px solid var(--reader-border-line);
    border-radius: 9999px;
    background: var(--reader-hover-bg);
    color: var(--reader-text-main);
    font-size: 1rem;
    line-height: 1;
    cursor: pointer;
  }
  .reader-shell.is-mobile-drawer-open,
  .reader-shell.is-mobile-drawer-open .wr-reader-body,
  .reader-shell.is-mobile-drawer-open .wr-reader-main {
    overflow: hidden !important;
    touch-action: none !important;
    overscroll-behavior: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .reader-shell .wr-pane {
    transition: none !important;
  }
}

`;
