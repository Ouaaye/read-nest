/**
 * @module templates/reader-template
 * @description 阅读器视图模板；从 ui/app-template.js 原样拆分。
 */

import {
  DICT_SETTINGS_PANEL_TEMPLATE,
  AI_SKILLS_MODAL_TEMPLATE,
} from '../ui/settings-controller.js';

export const readerTemplate = /* html */ `\
  <!-- ═════════ 阅读器 ═════════ -->
  <div v-else ref="readerShell" class="reader-shell h-screen flex flex-col transition-colors duration-200" :data-reader-theme="state.readerTheme"
       :class="{ 'is-mobile-drawer-open': state.mobileViewport && !!state.mobileDrawer }"
       :data-mobile-drawer="state.mobileDrawer || null"
       style="background:var(--reader-bg-page);color:var(--reader-text-main)">

   <!-- 顶部沉浸式导航栏：高度提升至 h-14 (56px)，呼吸感更强 -->
    <header data-reader-chrome class="h-14 px-6 border-b flex items-center justify-between shrink-0 z-30 select-none text-xs transition-colors duration-200"
            style="background:var(--reader-bg-page);border-color:var(--reader-border-line);color:var(--reader-text-sub)">

      <!-- 左段：返回书架 + 书名 -->
      <div class="flex items-center space-x-2 min-w-0">
        <button @click="closeReader()"
                class="px-3.5 py-1.5 rounded-xl font-bold text-xs flex items-center space-x-1.5 shadow-2xs transition cursor-pointer wr-reader-accent-soft shrink-0">
          <span class="shrink-0" v-html="icon('arrowLeft', { size: 14 })" aria-hidden="true"></span>
          <span class="hidden sm:inline">返回书架</span>
        </button>
        <span class="opacity-20 text-sm hidden sm:inline">|</span>
        <button type="button" class="wr-mobile-only wr-mobile-drawer-trigger"
                aria-label="打开目录与笔记抽屉"
                @click="togglePanel('left', 'toc')"><span class="shrink-0" v-html="icon('menu', { size: 16 })" aria-hidden="true"></span></button>
        <span class="wr-reader-book-title font-bold text-sm truncate" style="color:var(--reader-text-title)">
          {{ state.currentBook && state.currentBook.title }}
        </span>
      </div>

      <!-- 中段：章节进度绝对居中 -->
      <div class="hidden md:flex items-center space-x-2 font-medium text-xs">
        <span style="color:var(--reader-text-title)" class="font-bold">{{ headerProgress.chapterTitle }}</span>
        <span class="opacity-30">·</span>
        <span v-if="headerProgress.isFinished" class="px-2 py-0.5 rounded-full text-[11px]"
              style="background:var(--reader-bg-elevated);color:var(--reader-text-sub);border:1px solid var(--reader-border-line)">
          {{ headerProgress.badgeText }}
        </span>
        <span class="px-2 py-0.5 rounded-full text-[11px]" style="background:var(--reader-bg-elevated);color:var(--reader-text-main)">
          {{ headerProgress.displayPercent }}%
        </span>
        <span class="px-2 py-0.5 rounded-full text-[11px] font-mono tabular-nums" style="background:var(--reader-bg-elevated);color:var(--reader-text-main)" title="当前书籍累计阅读时长">
          阅读时长: {{ formatReadingDuration((state.currentBook?.readMinutes || 0) + state.readSessionSeconds / 60) }}
        </span>
      </div>

      <!-- 右段：主题、排版、导出与伴读四个入口 -->
      <div class="flex items-center space-x-2 flex-1 justify-end min-w-0">
        <label class="relative px-2.5 sm:px-3 py-1.5 rounded-full border text-xs transition hover:opacity-80 cursor-pointer shrink-0"
               style="background:var(--reader-bg-elevated);color:var(--reader-text-main);border-color:var(--reader-border-line)">
          <span class="inline-flex items-center gap-1"><span class="shrink-0" v-html="icon('palette', { size: 14 })" aria-hidden="true"></span><span class="hidden sm:inline"> 主题 ▾</span></span>
          <select :value="state.readerTheme" @change="setReaderTheme($event.target.value)" class="absolute inset-0 h-full w-full opacity-0 cursor-pointer" aria-label="阅读主题">
            <option v-for="(t, id) in READER_THEMES" :key="id" :value="id">{{ t.name || id }}</option>
          </select>
        </label>

        <div class="relative shrink-0">
          <button type="button"
                  data-typography-trigger
                  class="px-3 py-1.5 rounded-full border text-xs transition hover:opacity-80 cursor-pointer"
                  style="background:var(--reader-bg-elevated);color:var(--reader-text-main);border-color:var(--reader-border-line)"
                  :aria-expanded="showTypographyPopover" aria-haspopup="dialog"
                  @click.stop="toggleTypographyPopover()">Aa 排版 ▾</button>
          <div v-if="showTypographyPopover" data-typography-popover
               class="absolute right-0 top-full mt-2 z-[70] w-72 sm:w-80 rounded-xl p-3 space-y-3 text-xs"
               role="dialog" aria-label="排版偏好" @click.stop
               style="background:var(--reader-bg-elevated);color:var(--reader-text-main);border:1px solid var(--reader-border-line);box-shadow:0 16px 40px color-mix(in srgb, var(--reader-border-line) 72%, transparent)">
            <label class="block space-y-1">
              <span class="font-semibold" style="color:var(--reader-text-sub)">字体</span>
              <select class="wr-font-select w-full rounded-lg border px-2.5 py-2 outline-none cursor-pointer"
                      :value="state.fontFamily" title="阅读字体"
                      style="background:var(--reader-bg-page);color:var(--reader-text-main);border-color:var(--reader-border-line)"
                      @change="selectTypographyFont($event.target.value)">
                <option v-for="f in allFontOptions" :key="f.id" :value="f.id">{{ f.label }}</option>
              </select>
            </label>
            <div class="flex items-center justify-between gap-2">
              <span class="font-semibold" style="color:var(--reader-text-sub)">字号</span>
              <div class="flex items-center rounded-full border overflow-hidden" style="border-color:var(--reader-border-line)">
                <button type="button" class="px-3 py-1.5 cursor-pointer hover:opacity-70" style="color:var(--reader-text-main)" @click="adjustFontSize(-1)">A-</button>
                <span class="min-w-14 text-center font-mono tabular-nums" style="color:var(--reader-text-title)">{{ state.fontSize }}px</span>
                <button type="button" class="px-3 py-1.5 cursor-pointer hover:opacity-70" style="color:var(--reader-text-main)" @click="adjustFontSize(1)">A+</button>
              </div>
            </div>
            <div class="flex items-center justify-between gap-2">
              <span class="font-semibold" style="color:var(--reader-text-sub)">版式</span>
              <div class="flex items-center rounded-full border overflow-hidden" role="group" aria-label="正文分栏" style="border-color:var(--reader-border-line)">
                <button type="button" class="px-3 py-1.5 cursor-pointer"
                        :class="state.maxColumnCount === 1 ? 'font-bold' : 'opacity-60'"
                        :style="{color: state.maxColumnCount === 1 ? 'var(--reader-text-title)' : 'var(--reader-text-main)'}"
                        @click="toggleColumnLayout('scrolled')">单栏</button>
                <button type="button" class="px-3 py-1.5 border-l cursor-pointer"
                        style="border-color:var(--reader-border-line)"
                        :class="state.maxColumnCount === 2 ? 'font-bold' : 'opacity-60'"
                        :style="{color: state.maxColumnCount === 2 ? 'var(--reader-text-title)' : 'var(--reader-text-main)'}"
                        @click="toggleColumnLayout('paginated')">双栏</button>
              </div>
            </div>
            <label class="flex items-center justify-between rounded-lg border px-2.5 py-2 cursor-pointer hover:opacity-80"
                   style="border-color:var(--reader-border-line)">
              <span>导入本地字体</span><span class="shrink-0" v-html="icon('plus', { size: 14 })" aria-hidden="true"></span>
              <input type="file" accept=".ttf,.otf,.woff,.woff2" class="hidden" @change="onPickCustomFont">
            </label>
          </div>
        </div>

        <button type="button" @click="exportNotes()" aria-label="导出笔记" class="px-2.5 sm:px-3 py-1.5 rounded-full border text-xs transition hover:opacity-80 cursor-pointer shrink-0 inline-flex items-center gap-1"
                style="background:var(--reader-bg-elevated);color:var(--reader-text-main);border-color:var(--reader-border-line)">
          <span class="shrink-0" v-html="icon('download', { size: 14 })" aria-hidden="true"></span><span class="hidden sm:inline"> 导出</span>
        </button>

        <button @click="togglePanel('right')" class="px-3 py-1.5 rounded-full wr-reader-accent-bg text-xs font-medium transition cursor-pointer shrink-0 inline-flex items-center gap-1.5"
                :title="state.collapsed.right ? '展开伴读' : '收起伴读'">
          <span class="shrink-0" v-html="icon('bot', { size: 14 })" aria-hidden="true"></span> 伴读
        </button>
      </div>
    </header>

    <!-- Git 与本地自动备份双状态：与首页共用同一视图模型，仅使用 --reader-* Token -->
    <div class="wr-reader-status-strip" data-testid="reader-status-strip">
      <p class="sr-only" role="status" aria-atomic="true"><template v-if="!isDesktopRuntime">Git 状态：{{ syncStatus.label }}；</template>本地备份状态：{{ backupStatus.label }}</p>
      <button v-if="!isDesktopRuntime" type="button" class="wr-status-pill wr-status-pill--reader wr-status-pill--compact"
              data-testid="reader-sync-status" :title="syncStatus.title"
              :aria-label="syncStatus.label + '。' + syncStatus.title"
              :disabled="syncStatus.tone === 'syncing'" :aria-busy="syncStatus.tone === 'syncing'"
              :data-tone="syncStatus.tone" @click="handleSyncStatusClick">
        <span class="wr-status-pill__dot" aria-hidden="true"></span>
        <span class="wr-status-pill__label">{{ syncStatus.label }}</span>
      </button>
      <button type="button" class="wr-status-pill wr-status-pill--reader wr-status-pill--compact"
              data-testid="reader-backup-status" :title="backupStatus.title"
              :aria-label="backupStatus.label + '。' + backupStatus.title"
              :aria-busy="backupStatus.busy" :data-tone="backupStatus.tone"
              @click="openSettings(); focusLocalWorkspaceCard()">
        <span class="wr-status-pill__dot" aria-hidden="true"></span>
        <span class="wr-status-pill__label">{{ backupStatus.label }}</span>
      </button>
    </div>

    <div v-if="state.mobileViewport && state.mobileDrawer"
         class="wr-mobile-backdrop" data-testid="reader-mobile-backdrop"
         aria-hidden="true" @click.self="closeMobileDrawer()"></div>

    <div class="wr-reader-body flex flex-1 min-h-0">
      <!-- 左栏：目录 / 笔记（背景与正文同步切换） -->
      <aside ref="leftPane" class="wr-pane wr-pane-left flex flex-col border-r transition-colors duration-200"
             :class="{ 'is-mobile-open': state.mobileViewport && state.mobileDrawer === 'left' }"
             style="background:var(--reader-bg-page);color:var(--reader-text-main);border-color:var(--reader-border-line)">
        <div class="wr-drawer-tabs flex text-sm border-b relative" style="border-color:var(--reader-border-line)">
          <button class="flex-1 py-2.5 transition" :style="{fontWeight: state.leftTab === 'toc' ? 700 : 400, color: state.leftTab === 'toc' ? 'var(--reader-accent)' : 'var(--reader-text-main)'}" @click="switchTab('toc')">目录</button>
          <button class="flex-1 py-2.5 transition" :style="{fontWeight: state.leftTab === 'notes' ? 700 : 400, color: state.leftTab === 'notes' ? 'var(--reader-accent)' : 'var(--reader-text-main)'}" @click="switchTab('notes')">笔记 ({{ sortedNotes.length }})</button>
          <button type="button" class="wr-mobile-only wr-mobile-drawer-close"
                  aria-label="关闭目录与笔记抽屉" @click.stop="closeMobileDrawer()"><span class="shrink-0" v-html="icon('x', { size: 14 })" aria-hidden="true"></span></button>
        </div>
        <div class="wr-scroll flex-1 p-3 text-sm">
          <template v-if="state.leftTab === 'toc'">
            <p v-if="!state.toc.length" style="color:var(--reader-text-sub)">该书没有目录</p>
            <button v-for="(item, i) in state.toc" :key="i" class="wr-toc-item w-full text-left py-2 line-clamp-2 break-words leading-snug"
                    :class="i === state.activeTocIndex ? 'wr-reader-accent-soft wr-reader-accent-border font-bold border-l-2' : ''"
                    :data-toc-idx="i" :title="item.label" :aria-label="item.label"
                    :aria-current="i === state.activeTocIndex ? 'location' : null"
                    :style="{paddingLeft: (item.depth * 14 + 6) + 'px'}" @click="goToc(item)">{{ item.label }}</button>
          </template>
          <template v-else>
            <p v-if="!sortedNotes.length" style="color:var(--reader-text-sub)">划词后在此查看划线与想法</p>
            <div   v-for="n in sortedNotes"
  :key="n.id"
  :id="'reader-note-' + n.id"
  class="mb-3 pb-2 border-b"
  style="border-color:var(--reader-border-line)">
              <div class="flex justify-between items-center mb-1">
                <div class="text-xs break-words leading-snug" style="color:var(--reader-text-sub)">{{ n.chapterTitle && n.chapterTitle !== '定位未知' ? n.chapterTitle : ('第 ' + (n.chapterIndex + 1) + ' 章') }}</div>

              </div>
              <blockquote class="pl-2 border-l-4 cursor-pointer hover:opacity-80 transition-opacity break-words"
                          :class="isNoteQuoteExpanded(n) ? 'max-h-60 overflow-y-auto' : 'line-clamp-3 text-ellipsis overflow-hidden'"
                          :title="n.quote"
                          :style="{borderColor: ({yellow:'var(--hl-yellow-muted)',blue:'var(--hl-blue-muted)',pink:'var(--hl-pink-muted)',green:'var(--hl-green-muted)',purple:'var(--hl-purple-muted)'})[n.color] || 'var(--hl-yellow-muted)'}"
                          @click="jumpToNote(n)">{{ n.quote }}</blockquote>
              <button v-if="isLongNoteQuote(n)" type="button"
                      class="mt-1 text-xs wr-reader-accent-hover transition-colors"
                      style="color:var(--reader-text-sub)"
                      :aria-expanded="isNoteQuoteExpanded(n) ? 'true' : 'false'"
                      @click.stop="toggleNoteQuoteExpanded(n)">{{ isNoteQuoteExpanded(n) ? '收起' : '展开全文' }}</button>
              <p v-if="n.comment" class="mt-1 whitespace-pre-wrap flex items-start gap-1">
                <span class="shrink-0" :style="{color: ({yellow:'var(--hl-yellow-muted)',blue:'var(--hl-blue-muted)',pink:'var(--hl-pink-muted)',green:'var(--hl-green-muted)',purple:'var(--hl-purple-muted)'})[n.color] || 'var(--hl-yellow-muted)'}" v-html="icon('lightbulb', { size: 14 })" aria-hidden="true"></span>
                <span class="min-w-0 break-words">{{ n.comment }}</span>
              </p>
              <div class="mt-2 flex items-center justify-between gap-2 text-xs" style="color:var(--reader-text-sub)">
                <span class="whitespace-nowrap">{{ formatNoteTimestamp(n.createdAt) }}</span>
                <div class="flex items-center gap-3 shrink-0">
                <button class="wr-reader-accent-hover" @click="editNoteComment(n)">想法</button>
                <button class="wr-reader-accent-hover" @click="askAIAboutNote(n)">问 AI</button>
                <button class="hover:text-red-400" @click="requestDeleteNote(n)">删除</button>
                </div>
              </div>
            </div>
          </template>
        </div>
      </aside>
      <div ref="leftHandle" class="wr-handle" role="separator" aria-orientation="vertical" tabindex="0" title="拖拽调整宽度，双击折叠"></div>

      <!-- 中栏：正文（内部左/右边缘精准挂载折叠把手，紧贴箭头所示分界线！） -->
      <main class="wr-reader-main flex-1 min-w-0 relative overflow-hidden" style="background:var(--reader-bg-page)">
        <!-- ◀ 左分界线折叠把手（位于你画左红箭头的位置） -->
        <button
          @click="togglePanel('left')"
          class="wr-desktop-only absolute left-0 top-1/2 -translate-y-1/2 z-30 w-4 h-16 rounded-r-xl flex items-center justify-center transition opacity-50 hover:opacity-100 hover:w-5 shadow-md border border-l-0 cursor-pointer"
          style="background:var(--reader-bg-elevated);color:var(--reader-text-main);border-color:var(--reader-border-line)"
          :title="state.collapsed.left ? '展开左侧目录' : '收起左侧目录'"
          :aria-label="state.collapsed.left ? '展开左侧目录' : '收起左侧目录'"
        >
          <span class="shrink-0 text-[9px]" v-html="icon(state.collapsed.left ? 'chevronRight' : 'chevronLeft', { size: 12 })" aria-hidden="true"></span>
        </button>

        <!-- 滚动主权必须落在满宽宿主：内容边距由 Foliate/PDF 适配器内部承担。 -->
        <div class="relative h-full w-full min-w-0">
          <!-- 核心阅读引擎挂载宿主（不可删改） -->
          <div ref="readerHost" class="relative h-full w-full"></div>
          <div v-if="state.loadingReader" class="absolute inset-0 flex items-center justify-center" style="background:var(--reader-bg-page);color:var(--reader-text-main)">正在加载…</div>
        </div>

        <!-- 分页流由 Vue 外壳承接末章完结入口，避免向 Foliate 分页文档注入额外块级节点。 -->
        <button v-if="showPaginatedFinish"
                type="button"
                class="absolute bottom-4 left-1/2 -translate-x-1/2 z-20 rounded-full border px-5 py-2 text-sm font-semibold shadow-lg transition-opacity inline-flex items-center gap-1.5"
                :disabled="state.readSessionFinished"
                :aria-label="(state.readSessionFinished) ? '全书已读完' : '标记全书已读完'"
                :style="{
                  background: (state.readSessionFinished)
                    ? 'var(--reader-bg-elevated)'
                    : 'color-mix(in srgb, var(--reader-text-title) 88%, var(--reader-bg-page))',
                  color: (state.readSessionFinished)
                    ? 'var(--reader-text-sub)'
                    : 'var(--reader-bg-page)',
                  borderColor: (state.readSessionFinished)
                    ? 'var(--reader-border-line)'
                    : 'var(--reader-text-title)',
                  cursor: (state.readSessionFinished)
                    ? 'default'
                    : 'pointer'
                }"
                @click="finishCurrentBook()">
          <span class="shrink-0" v-html="icon(state.readSessionFinished ? 'circleCheck' : 'trophy', { size: 14 })" aria-hidden="true"></span>
          {{ state.readSessionFinished ? '已读完' : '标记为读完' }}
        </button>

        <!-- ▶ 右分界线折叠把手（位于你画右红箭头的位置） -->
        <button
          @click="togglePanel('right')"
          class="wr-desktop-only absolute right-0 top-1/2 -translate-y-1/2 z-30 w-4 h-16 rounded-l-xl flex items-center justify-center transition opacity-50 hover:opacity-100 hover:w-5 shadow-md border border-r-0 cursor-pointer"
          style="background:var(--reader-bg-elevated);color:var(--reader-text-main);border-color:var(--reader-border-line)"
          :title="state.collapsed.right ? '展开右侧伴读' : '收起右侧伴读'"
          :aria-label="state.collapsed.right ? '展开右侧伴读' : '收起右侧伴读'"
        >
          <span class="shrink-0 text-[9px]" v-html="icon(state.collapsed.right ? 'chevronLeft' : 'chevronRight', { size: 12 })" aria-hidden="true"></span>
        </button>
      </main>

      <div ref="rightHandle" class="wr-handle" role="separator" aria-orientation="vertical" tabindex="0" title="拖拽调整宽度，双击折叠"></div>

      <!-- 右栏：AI / 字典（背景与正文同步切换） -->
      <aside ref="rightPane" class="wr-pane wr-pane-right wr-companion-pane flex flex-col border-l transition-colors duration-200"
             :class="{ 'is-mobile-open': state.mobileViewport && state.mobileDrawer === 'right' }"
             style="background:var(--reader-bg-page);color:var(--reader-text-main);border-color:var(--reader-border-line)">
        <div class="wr-drawer-tabs flex text-sm border-b relative" style="border-color:var(--reader-border-line)">
          <button class="flex-1 py-2.5 transition" :style="{fontWeight: state.rightTab === 'ai' ? 700 : 400, color: state.rightTab === 'ai' ? 'var(--reader-accent)' : 'var(--reader-text-main)'}" @click="switchTab('ai')">AI 伴读</button>
          <button class="flex-1 py-2.5 transition" :style="{fontWeight: state.rightTab === 'dict' ? 700 : 400, color: state.rightTab === 'dict' ? 'var(--reader-accent)' : 'var(--reader-text-main)'}" @click="switchTab('dict')">查词</button>
          <button type="button" class="wr-mobile-only wr-mobile-drawer-close"
                  aria-label="关闭伴读与查词抽屉" @click.stop="closeMobileDrawer()"><span class="shrink-0" v-html="icon('x', { size: 14 })" aria-hidden="true"></span></button>
        </div>

        <!-- AI -->
        <div v-if="state.rightTab === 'ai'" class="flex flex-col flex-1 min-h-0 text-sm"
             @click.self="closeAIInputMention()">
          <div class="px-3 pt-3 pb-0 space-y-2 shrink-0">
            <div class="relative flex items-center gap-2">
              <span class="text-[11px] shrink-0" style="color:var(--reader-text-sub)">模型</span>
              <select :value="currentSession?.modelId || ''" @change="setSessionModel($event.target.value)"
                      class="min-w-0 flex-1 rounded-lg border px-2 py-1.5 text-xs outline-none cursor-pointer"
                      style="background:var(--reader-bg-elevated);color:var(--reader-text-main);border-color:var(--reader-border-line)"
                      aria-label="当前会话模型">
                <option v-if="!state.aiProfiles.length" value="">未配置模型</option>
                <option v-for="profile in state.aiProfiles" :key="profile.id" :value="profile.id">
                  {{ formatAIModelLabel(profile) }}{{ profile.id === state.defaultModelId ? '（默认）' : '' }}
                </option>
              </select>
              <button class="px-2 py-1.5 rounded-lg border text-xs shrink-0 hover:opacity-80 inline-flex items-center justify-center"
                      style="background:var(--reader-bg-elevated);color:var(--reader-text-main);border-color:var(--reader-border-line)"
                      @click="openAISettings(currentSession?.modelId || state.defaultModelId)"
                      title="管理模型配置" aria-label="管理模型配置"><span class="shrink-0" v-html="icon('settings', { size: 14 })" aria-hidden="true"></span></button>
              <button type="button" class="ai-session-drawer-trigger shrink-0 rounded-full border px-2 py-1.5 text-[10px] whitespace-nowrap hover:opacity-80 inline-flex items-center gap-1"
                      style="background:var(--reader-bg-elevated);color:var(--reader-text-main);border-color:var(--reader-border-line)"
                      :aria-expanded="sessionDrawerOpen" aria-haspopup="dialog" title="会话列表"
                      @click.stop="toggleSessionDrawer()"><span class="shrink-0" v-html="icon('messagesSquare', { size: 14 })" aria-hidden="true"></span> 会话 ({{ state.chatSessions.length }})</button>
              <div v-if="sessionDrawerOpen" class="ai-session-drawer absolute right-0 top-full z-[70] mt-2 w-72 max-h-[360px] overflow-y-auto rounded-2xl border p-3 shadow-2xl space-y-3"
                   style="background:var(--reader-bg-elevated);color:var(--reader-text-main);border-color:var(--reader-border-line);box-shadow:0 18px 40px color-mix(in srgb, var(--reader-text-main) 16%, transparent)"
                   role="dialog" aria-label="会话列表"
                   @click.stop @keydown.esc.stop.prevent="closeSessionDrawer()">
                <div v-for="group in sessionGroups" :key="group.id" class="space-y-1">
                  <button type="button" class="ai-session-group-header flex w-full items-center gap-1.5 rounded-lg px-1 py-1.5 text-left"
                          :aria-expanded="group.expanded" :title="group.label"
                          @click="toggleSessionGroup(group.id)">
                    <span class="shrink-0 text-[10px]" style="color:var(--reader-text-sub)" v-html="icon(group.expanded ? 'chevronDown' : 'chevronRight', { size: 12 })" aria-hidden="true"></span>
                    <span class="min-w-0 flex-1 truncate text-[10px] font-semibold" style="color:var(--reader-text-title)">{{ group.label }}</span>
                    <span v-if="group.hasActive" class="shrink-0 text-[9px]" style="color:var(--reader-text-title)" aria-label="包含当前会话">●</span>
                    <span class="shrink-0 text-[10px]" style="color:var(--reader-text-sub)">({{ group.items.length }})</span>
                  </button>
                  <div v-if="group.expanded" class="space-y-1 pl-1">
                    <div v-for="session in group.items" :key="session.id"
                         class="ai-session-item group flex items-center gap-1 rounded-lg px-2 py-1.5 cursor-pointer"
                         :class="{ 'is-active': session.id === state.activeSessionId }"
                         @click="selectSessionFromDrawer(session.id)">
                      <div class="min-w-0 flex-1">
                        <div class="min-w-0 truncate text-xs" :title="session.title">{{ session.title }}</div>
                        <div v-if="session.chapterTitle" class="mt-0.5 truncate text-[10px]" style="color:var(--reader-text-sub)">{{ session.chapterTitle }}</div>
                      </div>
                      <button type="button" class="ai-session-delete shrink-0 rounded px-1 text-[11px] leading-5 inline-flex items-center justify-center"
                              title="删除会话" :aria-label="'删除 ' + session.title"
                              @click.stop="deleteSession(session.id)"><span class="shrink-0" v-html="icon('x', { size: 12 })" aria-hidden="true"></span></button>
                    </div>
                  </div>
                </div>
                <div v-if="!state.chatSessions.length" class="px-1 py-2 text-xs" style="color:var(--reader-text-sub)">暂无会话</div>
              </div>
            </div>

            <div class="flex items-center gap-2" role="group" aria-label="思考强度">
              <span class="text-[11px] shrink-0" style="color:var(--reader-text-sub)">思考</span>
              <div class="ml-auto inline-flex items-center gap-0.5 rounded-full border p-0.5"
                   style="border-color:var(--reader-border-line);background:color-mix(in srgb, var(--reader-bg-elevated) 72%, transparent)">
                <button v-for="option in REASONING_EFFORT_OPTIONS" :key="option.value" type="button"
                        class="min-w-7 px-1.5 py-0.5 rounded-full text-[10px] leading-4 transition hover:opacity-80 disabled:opacity-40"
                        :disabled="!currentAIProfile"
                        :title="'Reasoning effort: ' + option.label"
                        :aria-pressed="(currentAIProfile?.reasoningEffort || 'medium') === option.value"
                        :style="(currentAIProfile?.reasoningEffort || 'medium') === option.value
                          ? 'background:color-mix(in srgb, var(--reader-accent) 20%, var(--reader-bg-elevated));color:var(--reader-text-title);box-shadow:inset 0 0 0 1px color-mix(in srgb, var(--reader-accent) 28%, transparent)'
                          : 'background:transparent;color:var(--reader-text-sub)'"
                        @click="setProfileReasoningEffort(option.value)">{{ option.label }}</button>
              </div>
            </div>

            <div class="flex w-full min-w-0 items-center gap-1.5 border-b pb-1.5" style="border-color:var(--reader-border-line)">
              <div class="ai-session-tabs flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto no-scrollbar" aria-label="伴读会话标签">
                <button v-for="session in currentBookSessions" :key="session.id" type="button"
                        :data-session-id="session.id"
                        class="max-w-[104px] shrink-0 truncate rounded-t-lg border border-b-0 px-2.5 py-1.5 text-xs transition-colors cursor-pointer"
                        :style="session.id === state.activeSessionId
                          ? 'background:var(--reader-bg-elevated);color:var(--reader-text-title);border-color:var(--reader-border-line)'
                          : 'background:transparent;color:var(--reader-text-sub);border-color:transparent'"
                        :title="session.title"
                        @click="activateChatSession(session.id)">{{ session.title }}</button>
              </div>
              <button type="button" class="ai-new-session-btn shrink-0 flex items-center justify-center px-2 py-1 rounded-lg text-xs transition"
                      title="新建会话窗口" aria-label="新建会话窗口"
                      @click="addChatSession()">
                <span class="shrink-0" v-html="icon('plus', { size: 14 })" aria-hidden="true"></span>
              </button>
            </div>
          </div>

          <div v-if="currentSession" class="flex flex-col flex-1 min-h-0 p-3">
            <transition name="ai-session" mode="out-in">
              <div :key="currentSession.id" ref="aiMessagesHost" class="wr-scroll flex-1 space-y-3" @click="closeAIInputMention()">
                <p v-if="!currentSession.messages.length" style="color:var(--reader-text-sub)">划词后点「问 AI」，或直接输入问题。</p>
                <div v-for="(m, i) in currentSession.messages" :key="(m.createdAt || 0) + '-' + i">
                  <div v-if="m.role === 'user'" class="rounded-lg p-2.5 border" style="background:var(--reader-bg-elevated);border-color:var(--reader-border-line)">
                    <div class="flex items-start justify-between gap-2">
                      <div class="font-medium">{{ m.content }}</div>
                      <span v-if="m.modelName" class="text-[10px] shrink-0" style="color:var(--reader-text-sub)">{{ m.modelName }}</span>
                    </div>
                    <div v-if="m.quote" class="text-xs mt-1 line-clamp-3" style="color:var(--reader-text-sub)">“{{ m.quote }}”</div>
                  </div>
                  <div v-else class="mt-2">
                    <details v-if="m.thinking" class="text-xs mb-1" style="color:var(--reader-text-sub)">
                      <summary class="cursor-pointer">思考过程</summary><div class="whitespace-pre-wrap mt-1 pl-2 border-l" style="border-color:var(--reader-border-line)">{{ m.thinking }}</div></details>
                    <div class="ai-md-body leading-relaxed" v-html="renderAssistantMarkdown(m.content, m.streaming)"></div>
                    <div v-if="m.error" class="text-red-400 text-xs mt-1">{{ m.error }}</div>
                    <div v-else-if="m.interrupted" class="text-xs mt-1" style="color:var(--reader-text-sub)">已停止生成，保留已输出内容</div>
                    <button v-if="!m.streaming && m.content" class="text-xs mt-1.5 wr-reader-accent hover:underline inline-flex items-center gap-1" @click="saveAnswerAsNote(m)"><span class="shrink-0" v-html="icon('lightbulb', { size: 14 })" aria-hidden="true"></span> 存为想法</button>
                  </div>
                </div>
              </div>
            </transition>

            <div class="mt-3 p-4 border-t space-y-2 shrink-0" style="border-color:var(--reader-border-line);background:var(--reader-bg-page)">
              <!-- 紧凑引文：未选时 28px 弱化条；已选时最大 44px 截断 -->
              <div v-if="currentSession.quote"
                   class="flex items-start gap-2 rounded-lg border px-2.5 py-1 max-h-11 overflow-hidden"
                   style="background:color-mix(in srgb, var(--reader-bg-elevated) 72%, transparent);border-color:color-mix(in srgb, var(--reader-text-main) 12%, var(--reader-border-line))">
                <span class="shrink-0 pt-0.5 text-[10px] leading-4" style="color:var(--reader-text-sub)">引文</span>
                <span class="min-w-0 flex-1 text-[11px] leading-4 line-clamp-2" :title="currentSession.quote"
                      style="color:var(--reader-text-main)">{{ currentSession.quote }}</span>
                <button type="button"
                        class="shrink-0 -mr-1 px-1 py-0.5 rounded text-[11px] leading-4 hover:opacity-70 inline-flex items-center justify-center"
                        style="color:var(--reader-text-sub)"
                        title="清空当前引文，保留历史消息" aria-label="清空引文"
                        @click.stop="clearActiveSessionQuote()"><span class="shrink-0" v-html="icon('x', { size: 12 })" aria-hidden="true"></span></button>
              </div>
              <div v-else
                   class="flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[10px]"
                   style="background:color-mix(in srgb, var(--reader-bg-elevated) 52%, transparent);border-color:color-mix(in srgb, var(--reader-text-main) 10%, var(--reader-border-line));color:var(--reader-text-sub)">
                <span>引文</span><span class="opacity-60">未选择 · 划词后可引用</span>
              </div>

              <!-- 一体化输入底座：[+] 技能菜单 + 自适应 textarea + [↑/⏹] 动态动作 -->
              <div class="ai-input-dock relative rounded-xl border"
                   style="background:color-mix(in srgb, var(--reader-bg-elevated) 88%, transparent);border-color:var(--reader-border-line)">
                <div v-if="skillMenuOpen" class="ai-skill-menu" role="listbox" aria-label="选择伴读技能"
                     @click.stop @keydown.esc.stop.prevent="closeAIInputMention()">
                  <div class="ai-skill-menu-list">
                    <button v-for="(skill, index) in filteredAISkills" :key="skill.id"
                            type="button" role="option" class="ai-skill-menu-option"
                            :class="{ 'is-active': index === state.aiInputMentionIndex }"
                            :aria-selected="index === state.aiInputMentionIndex"
                            :title="skill.name"
                            @mousedown.prevent
                            @click="selectAISkill(skill)">
                      <span class="truncate">{{ skill.name }}</span>
                      <span v-if="skill.usageCount" class="ai-skill-usage">{{ skill.usageCount }}</span>
                    </button>
                    <div v-if="!filteredAISkills.length" class="ai-skill-menu-empty">没有匹配的技能</div>
                  </div>
                  <button type="button" class="ai-skill-menu-add inline-flex items-center gap-1"
                          @mousedown.prevent
                          @click.stop="closeAIInputMention(); openSkillManager()"><span class="shrink-0" v-html="icon('plus', { size: 14 })" aria-hidden="true"></span> 添加技能</button>
                </div>
                <textarea ref="aiInputHost" v-model="currentSession.input" rows="3"
                          placeholder="输入问题（输入 @ 选择技能；Ctrl/⌘ + Enter 发送）"
                          class="ai-input-textarea w-full min-h-[84px] max-h-[140px] rounded-t-xl border-0 px-3 pt-3 pb-1 text-xs leading-relaxed outline-none resize-none"
                          style="background:transparent;color:var(--reader-text-main)"
                          @input="handleAIInput"
                          @focus="closeAIInputMention()"
                          @click="closeAIInputMention()"
                          @keydown="handleAIInputKeydown"
                          @keydown.ctrl.enter.prevent="sendAI()"
                          @keydown.meta.enter.prevent="sendAI()"></textarea>
                <div class="flex items-center justify-between gap-2 px-2 pb-2">
                  <div class="flex flex-1 min-w-0 items-center gap-1.5">
                    <button type="button" class="ai-dock-plus w-7 h-7 rounded-full shrink-0"
                            :aria-expanded="skillMenuOpen" aria-haspopup="listbox"
                            title="选择或添加技能" aria-label="选择或添加技能"
                            @click.stop="toggleSkillMenu()"
                            @keydown.esc.stop.prevent="closeAIInputMention()">
                      <svg class="w-3.5 h-3.5" viewBox="0 0 20 20" fill="none" stroke="currentColor"
                           stroke-width="2" stroke-linecap="round" aria-hidden="true">
                        <path d="M10 4v12M4 10h12" />
                      </svg>
                    </button>
                    <span v-if="selectedSkillName" class="min-w-0 flex-1 truncate text-[10px]" style="color:var(--reader-text-sub)">{{ selectedSkillName }}</span>
                    <button v-if="selectedSkillName" type="button"
                            class="shrink-0 px-1 py-0.5 rounded text-[11px] leading-4 hover:opacity-70 inline-flex items-center justify-center"
                            style="color:var(--reader-text-sub)"
                            title="取消技能，按普通对话发送" aria-label="取消技能"
                            @click.stop="clearSelectedSkill()"><span class="shrink-0" v-html="icon('x', { size: 12 })" aria-hidden="true"></span></button>
                  </div>
                  <button type="button" class="ai-dock-action w-7 h-7 rounded-full shrink-0"
                          :class="isStreaming ? 'is-stop' : 'is-send'"
                          :disabled="!isStreaming && !canSend"
                          :title="isStreaming ? '停止生成，保留已输出内容' : '发送'"
                          :aria-label="isStreaming ? '停止生成' : '发送'"
                          @click="isStreaming ? stopGeneration() : sendAI()">
                    <svg v-if="isStreaming" class="w-3.5 h-3.5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                      <rect x="5.5" y="5.5" width="9" height="9" rx="1.5" />
                    </svg>
                    <svg v-else class="w-3.5 h-3.5" viewBox="0 0 20 20" fill="none" stroke="currentColor"
                         stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M10 15V5M5 10l5-5 5 5" />
                    </svg>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 字典 -->
        <div v-else class="wr-scroll flex-1 p-3 text-sm space-y-3">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="text-xs font-medium" style="color:var(--reader-text-title)">查词</div>
              <div class="text-[11px] mt-0.5" style="color:var(--reader-text-sub)">划词查询与翻译</div>
            </div>
            <button type="button" data-testid="dict-settings-toggle"
                    class="px-2.5 py-1.5 rounded-lg border text-xs transition hover:opacity-80 shrink-0 inline-flex items-center gap-1"
                    style="background:var(--reader-bg-elevated);color:var(--reader-text-main);border-color:var(--reader-border-line)"
                    :aria-expanded="state.dictSettingsOpen"
                    aria-controls="dict-settings-panel"
                    @click="state.dictSettingsOpen = !state.dictSettingsOpen">
              <span class="shrink-0" v-html="icon('settings', { size: 14 })" aria-hidden="true"></span> 查词设置 <span class="ml-0.5" style="color:var(--reader-text-sub)">{{ state.dictSettingsOpen ? '收起' : '展开' }}</span>
            </button>
          </div>

          ${DICT_SETTINGS_PANEL_TEMPLATE}


          <p v-if="!state.dict.query" style="color:var(--reader-text-sub)">划词后点击工具条的「查词」。</p>
          <div v-else class="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h3 class="min-w-0 text-lg font-semibold truncate"
                :title="state.dict.query"
                style="color:var(--reader-text-title)">{{ state.dict.query }}</h3>
            <div data-testid="dict-view-switch"
                 class="flex items-center gap-1.5 shrink-0 rounded-lg border px-2 py-1 text-xs"
                 style="background:color-mix(in srgb, var(--reader-bg-elevated) 88%, transparent);border-color:var(--reader-border-line);color:var(--reader-text-sub)">
              <button type="button"
                      data-testid="dict-view-toggle"
                      class="px-1 py-0.5 leading-none transition hover:opacity-75 whitespace-nowrap"
                      :aria-label="state.dictViewMode === 'definition' ? '显示目标语言译文' : '返回源文释义'"
                      :aria-pressed="state.dictViewMode === 'translation'"
                      style="color:var(--reader-text-main)"
                      @click="toggleDictViewMode()">{{ dictViewToggleLabel }}</button>
              <select v-if="state.dictViewMode === 'definition'"
                      v-model="state.dictConfig.targetLang"
                      aria-label="目标翻译语言"
                      @change="onTargetLangChange"
                      class="bg-transparent text-xs font-medium outline-none cursor-pointer"
                      style="color:var(--reader-text-main)">
                <option v-for="lang in state.translateTargetLangs"
                        :key="lang.code"
                        :value="lang.code"
                        style="background:var(--reader-bg-elevated);color:var(--reader-text-main)">
                  {{ lang.label }}
                </option>
              </select>
            </div>
          </div>
          <p v-if="state.dict.loading" style="color:var(--reader-text-sub)">查询中…</p>
          <template v-if="state.dict.result">
            <span v-if="dictProviderBadge"
                  data-testid="dict-provider-badge"
                  :data-provider="dictProviderBadge.id"
                  class="ml-auto flex w-fit items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold leading-4 tracking-wide"
                  style="background:color-mix(in srgb, var(--reader-bg-elevated) 86%, transparent);border-color:var(--reader-border-line);color:var(--reader-text-sub)"
                  :aria-label="'查词来源：' + dictProviderBadge.label">{{ dictProviderBadge.label }}</span>
            <div v-if="state.dictViewMode === 'definition'"
                 data-testid="dict-definition-view"
                 class="space-y-3">
              <div v-if="state.dict.result.phonetic"
                   class="rounded-lg border px-3 py-2 text-xs leading-6"
                   style="background:color-mix(in srgb, var(--reader-bg-elevated) 72%, transparent);border-color:var(--reader-border-line);color:var(--reader-text-sub)">
                <span class="mr-2 font-medium">{{ isChineseQuery ? '拼音' : '音标' }}</span>{{ state.dict.result.phonetic }}
                <audio v-if="state.dict.result.phoneticAudio" :src="state.dict.result.phoneticAudio" controls class="h-8 mt-1"></audio>
              </div>
              <article v-for="(d, i) in state.dict.result.definitions" :key="i"
                       class="rounded-xl border p-3 space-y-2"
                       style="background:color-mix(in srgb, var(--reader-bg-elevated) 72%, transparent);border-color:var(--reader-border-line);color:var(--reader-text-main)">
                <div v-if="d.pos" class="flex flex-wrap gap-1.5">
                  <span v-for="(tag, tagIndex) in splitDictionaryLines(d.pos)"
                        :key="tagIndex"
                        class="rounded-full border px-2 py-0.5 text-xs font-semibold leading-5"
                        style="background:color-mix(in srgb, var(--reader-bg-elevated) 52%, transparent);border-color:var(--reader-border-line);color:var(--reader-text-title)">{{ tag }}</span>
                </div>
                <div v-if="dictMeaningRows(d.meaning).length" class="space-y-1.5">
                  <template v-for="(row, rowIndex) in dictMeaningRows(d.meaning)" :key="rowIndex">
                    <div v-if="row.kind === 'entries'" class="flex flex-col gap-1">
                      <div v-for="(entry, entryIndex) in row.entries"
                           :key="entryIndex"
                           class="flex items-start gap-2 text-sm leading-6">
                        <span class="mt-[9px] h-1.5 w-1.5 shrink-0 rounded-full"
                              style="background:color-mix(in srgb, var(--reader-text-title) 45%, var(--reader-border-line))"></span>
                        <span style="color:var(--reader-text-main)">{{ entry }}</span>
                      </div>
                    </div>
                    <p v-else class="leading-7" style="color:var(--reader-text-main)">{{ row.text }}</p>
                  </template>
                </div>
              </article>
            </div>
            <div v-else
                 data-testid="dict-translation-view"
                 class="space-y-3">
              <div v-if="state.dict.result.translatedText"
                   class="rounded-lg border px-4 py-3 leading-7 whitespace-pre-line"
                   style="background:color-mix(in srgb, var(--reader-bg-elevated) 42%, transparent);border-color:var(--reader-border-line);color:var(--reader-text-main)">{{ state.dict.result.translatedText }}</div>
              <article v-for="(d, i) in state.dict.result.definitions" :key="i"
                       class="space-y-3 border-b py-3 last:border-b-0"
                       style="border-color:var(--reader-border-line);color:var(--reader-text-main)">
                <div v-if="d.pos" class="flex flex-wrap gap-1.5">
                  <span v-for="(tag, tagIndex) in splitDictionaryLines(d.pos)"
                        :key="tagIndex"
                        class="rounded-full border px-2 py-0.5 text-xs font-semibold leading-5"
                        style="background:color-mix(in srgb, var(--reader-bg-elevated) 52%, transparent);border-color:var(--reader-border-line);color:var(--reader-text-title)">{{ tag }}</span>
                </div>
                <div class="space-y-1.5">
                  <template v-for="(row, rowIndex) in dictMeaningRows(d.meaning)" :key="rowIndex">
                    <div v-if="row.kind === 'entries'" class="flex flex-wrap gap-1.5">
                      <span v-for="(entry, entryIndex) in row.entries"
                            :key="entryIndex"
                            class="rounded-full border px-2.5 py-0.5 font-semibold leading-6"
                            :class="row.primary ? 'text-base' : 'text-sm'"
                            style="background:color-mix(in srgb, var(--reader-bg-elevated) 52%, transparent);border-color:var(--reader-border-line);color:var(--reader-text-title)">{{ entry }}</span>
                    </div>
                    <p v-else
                       :class="row.primary ? 'text-base font-semibold leading-7' : 'text-sm leading-6'"
                       :style="{color: row.primary ? 'var(--reader-text-title)' : 'var(--reader-text-main)'}">{{ row.text }}</p>
                  </template>
                </div>
                <div v-if="dictExampleRows(d.example).length" class="space-y-3 whitespace-pre-line">
                  <div v-for="(example, exampleIndex) in dictExampleRows(d.example)"
                       :key="exampleIndex"
                       class="border-l-2 pl-3"
                       style="border-color:color-mix(in srgb, var(--reader-text-title) 42%, var(--reader-border-line))">
                    <p class="text-sm leading-6" style="color:var(--reader-text-main)">{{ example.source }}</p>
                    <p v-if="example.translation"
                       class="mt-1 text-sm italic leading-6"
                       style="color:var(--reader-text-sub)">{{ example.translation }}</p>
                  </div>
                </div>
              </article>
            </div>
            <div class="text-xs" style="color:var(--reader-text-sub)">来源：{{ formatDictSource(state.dict.result) }}</div>
            <div class="flex flex-wrap items-center gap-2">
              <button class="px-2.5 py-1 rounded border text-xs inline-flex items-center gap-1" style="background:var(--reader-bg-elevated);color:var(--reader-text-main);border-color:var(--reader-border-line)" @click="askAIAboutQuery()"><span class="shrink-0" v-html="icon('bot', { size: 14 })" aria-hidden="true"></span> 用 AI 深度释义</button>
            </div>
          </template>
        </div>
      </aside>
    </div>
    <div v-if="state.readerComment.open" class="fixed inset-0 flex items-center justify-center p-4"
         style="z-index:10000;background:var(--modal-scrim)" @keydown.esc.stop.prevent="closeReaderComment($event)">
      <section role="dialog" aria-modal="true" aria-labelledby="reader-comment-title"
               tabindex="-1" class="w-full max-w-lg rounded-2xl border p-5 shadow-2xl space-y-4"
               style="background:var(--reader-bg-page);color:var(--reader-text-main);border-color:var(--reader-border-line)"
               @keydown.tab="trapReaderCommentFocus($event)">
        <div class="flex items-center justify-between">
          <h2 id="reader-comment-title" class="font-semibold text-base">编辑想法</h2>
          <button type="button" aria-label="取消编辑" class="px-2 py-1 rounded hover:opacity-70 inline-flex items-center justify-center" @click="closeReaderComment()"><span class="shrink-0" v-html="icon('x', { size: 14 })" aria-hidden="true"></span></button>
        </div>
        <textarea id="reader-comment-input" v-model="state.readerComment.draft" rows="6"
                  aria-label="想法内容" placeholder="写下你的想法…"
                  class="w-full rounded-xl border p-3 text-sm leading-relaxed resize-y outline-none focus:ring-2 focus:ring-blue-500"
                  style="background:var(--reader-bg-elevated);color:var(--reader-text-main);border-color:var(--reader-border-line)"
                  @keydown.ctrl.enter.prevent="saveReaderComment($event)" @keydown.meta.enter.prevent="saveReaderComment($event)"></textarea>
        <div class="flex justify-end gap-3">
          <button type="button" class="rounded-lg border px-4 py-2 text-sm" style="border-color:var(--reader-border-line)" @click="closeReaderComment()">取消</button>
          <button type="button" class="rounded-lg bg-blue-600 text-white px-4 py-2 text-sm" @click="saveReaderComment()">保存想法</button>
        </div>
      </section>
    </div>

    ${AI_SKILLS_MODAL_TEMPLATE}
  </div>`;
