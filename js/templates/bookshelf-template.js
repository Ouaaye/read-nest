/**
 * @module templates/bookshelf-template
 * @description 书架视图模板；从 ui/app-template.js 原样拆分。
 */

import { bookDetailTemplate } from './modals-template.js';

/** 桌面打开书架按钮及分隔空行；网页入口编译前由设置模板解析器整段移除。 */
export const BOOKSHELF_LAUNCHER_SECTION = `\
        <button type="button" data-testid="shelf-open-launcher"
                class="wr-shelf-btn px-3 py-1.5 rounded-full text-xs inline-flex items-center gap-1.5"
                style="border-color:var(--shelf-border-color)"
                :disabled="shelfLauncherBusy" :aria-busy="shelfLauncherBusy"
                @click="openShelfLauncher"><span class="shrink-0" v-html="icon('book')" aria-hidden="true"></span> 打开书架</button>
`;

export const bookshelfTemplate = /* html */ `\
  <!-- ═════════ 书架 ═════════ -->
  <div v-if="state.view === 'shelf'" class="min-h-screen"
       style="background:var(--shelf-bg-body);color:var(--shelf-text-primary)"
       @dragover.prevent="state.dragOver = true" @dragleave.self="state.dragOver = false" @drop.prevent="onDrop">
    <header class="sticky top-0 z-20 flex flex-wrap items-center gap-3 px-6 py-3 border-b backdrop-blur-md"
            style="background:var(--shelf-header-bg);border-color:var(--shelf-border-color)">
      <h1 class="text-lg font-semibold mr-2 inline-flex items-center gap-1.5"><span class="shrink-0" v-html="icon('bookOpen')" aria-hidden="true"></span> ReadNest</h1>
      <input v-model="shelf.query" type="search" data-omni-search aria-label="搜索书架" aria-keyshortcuts="Control+F Meta+F" placeholder="搜索书名 / 作者 / #标签 / 笔记内容"
             class="flex-1 min-w-[200px] max-w-md px-3 py-1.5 rounded-full border text-sm"
             style="border-color:var(--shelf-border-color);background:var(--shelf-bg-elevated)">
      <div class="ml-auto flex flex-wrap items-center gap-2">
        <button class="wr-shelf-btn px-3 py-1.5 rounded-full text-sm inline-flex items-center gap-1.5"
                @click="onImportClick(fileInput)"><span class="shrink-0" v-html="icon('plus')" aria-hidden="true"></span> 导入</button>
        <button class="wr-shelf-btn px-3 py-1.5 rounded-full text-sm"
                @click="toggleBatchMode()">{{ state.isBatchMode ? '完成' : '管理' }}</button>
${BOOKSHELF_LAUNCHER_SECTION}        <button class="wr-shelf-btn px-3 py-1.5 rounded-full text-sm inline-flex items-center justify-center"
                :aria-label="state.shelfTheme === 'theme-shelf-dark' ? '切换到浅色主题' : '切换到深色主题'"
                :title="state.shelfTheme === 'theme-shelf-dark' ? '切换到浅色主题' : '切换到深色主题'"
                @click="setShelfTheme(state.shelfTheme === 'theme-shelf-dark' ? 'theme-shelf-light' : 'theme-shelf-dark')">
          <span class="shrink-0" v-html="icon(state.shelfTheme === 'theme-shelf-dark' ? 'sun' : 'moon')" aria-hidden="true"></span></button>
        <div class="flex flex-wrap items-center gap-2" data-testid="shelf-sync-status-group">
          <p class="sr-only" role="status" aria-atomic="true"><template v-if="!isDesktopRuntime">Git 状态：{{ syncStatus.label }}；</template>本地备份状态：{{ backupStatus.label }}</p>
          <button v-if="!isDesktopRuntime" type="button" class="wr-sync-pill wr-status-pill" data-testid="shelf-sync-pill"
                  :title="syncStatus.title" :aria-label="syncStatus.label + '。' + syncStatus.title"
                  :disabled="syncStatus.tone === 'syncing'" :aria-busy="syncStatus.tone === 'syncing'"
                  :data-tone="syncStatus.tone" @click="handleSyncStatusClick">
            <span class="wr-status-pill__dot" aria-hidden="true"></span>
            <span class="wr-status-pill__label">{{ syncStatus.label }}</span>
          </button>
          <button type="button" class="wr-status-pill" data-testid="backup-status-pill"
                  :title="backupStatus.title" :aria-label="backupStatus.label + '。' + backupStatus.title"
                  :aria-busy="backupStatus.busy" :data-tone="backupStatus.tone"
                  @click="openSettings(); focusLocalWorkspaceCard()">
            <span class="wr-status-pill__dot" aria-hidden="true"></span>
            <span class="wr-status-pill__label">{{ backupStatus.label }}</span>
          </button>
        </div>
        <button class="wr-shelf-btn px-3 py-1.5 rounded-full text-sm inline-flex items-center justify-center" aria-label="设置" title="设置"
                @click="openSettings"><span class="shrink-0" v-html="icon('settings')" aria-hidden="true"></span></button>
      </div>
      <input ref="fileInput" type="file" multiple class="hidden" accept=".epub,.pdf,.mobi,.azw3,.txt,.md,.fb2" @change="onPickFiles">
    </header>

    <main class="max-w-7xl mx-auto px-6 py-6 space-y-6">
      <!-- Bento 微统计条：左半区四项等分指标，右半区一体化平行微展台 -->
      <!-- Bento 统计横幅：左半区 4 指标 + 右半区一体化平行微展台 -->
      <section class="wr-shelf-bento rounded-2xl p-4 flex flex-col xl:flex-row items-stretch xl:items-center justify-between gap-5">

        <!-- A. 左半区：4 核心指标均匀等分舒展 -->
        <div class="flex-1 grid grid-cols-2 sm:grid-cols-4 gap-4 items-center">
          <div class="flex items-center space-x-3">
            <span class="text-xl opacity-80 shrink-0" v-html="icon('clock', { size: 20 })" aria-hidden="true"></span>
            <div>
              <div class="text-[11px]" style="color:var(--shelf-text-secondary)">累计阅读时长</div>
              <div class="text-sm font-bold" style="color:var(--shelf-text-primary)">{{ periodMetrics.hours || '0.0' }} <span class="text-[10px] font-normal" style="color:var(--shelf-text-secondary)">小时</span></div>
            </div>
          </div>

          <div class="flex items-center space-x-3">
            <span class="text-xl opacity-80 shrink-0" v-html="icon('penLine', { size: 20 })" aria-hidden="true"></span>
            <div>
              <div class="text-[11px]" style="color:var(--shelf-text-secondary)">沉淀划线想法</div>
              <div class="text-sm font-bold" style="color:var(--shelf-text-primary)">{{ periodMetrics.notes || 0 }} <span class="text-[10px] font-normal" style="color:var(--shelf-text-secondary)">条</span></div>
            </div>
          </div>

          <div class="flex items-center space-x-3">
            <span class="text-xl opacity-80 shrink-0" v-html="icon('circleCheck', { size: 20 })" aria-hidden="true"></span>
            <div>
              <div class="text-[11px]" style="color:var(--shelf-text-secondary)">已完整读完</div>
              <div class="text-sm font-bold text-emerald-400">{{ periodMetrics.finished || 0 }} <span class="text-[10px] font-normal" style="color:var(--shelf-text-secondary)">本</span></div>
            </div>
          </div>

          <div class="flex items-center space-x-3">
            <span class="text-xl opacity-80 shrink-0" v-html="icon('book', { size: 20 })" aria-hidden="true"></span>
            <div>
              <div class="text-[11px]" style="color:var(--shelf-text-secondary)">图书数量</div>
              <div class="text-sm font-bold" style="color:var(--shelf-text-primary)">{{ periodMetrics.books || 0 }} <span class="text-[10px] font-normal" style="color:var(--shelf-text-secondary)">本</span></div>
              <div class="text-[10px]" style="color:var(--shelf-text-secondary)">在读 {{ readingBooksCount || 0 }} · 想读 {{ placeholderCount || 0 }}</div>
            </div>
          </div>
        </div>

        <!-- 中间微光分割竖线 -->
        <div class="hidden xl:block w-px h-12 bg-white/[0.08] shrink-0"></div>

        <!-- B. 右半区：一体化平行展台（热力图与重温书籍严格并排，禁止分行堆叠） -->
        <div class="shrink-0 w-full xl:w-auto min-w-0 wr-stage-container rounded-xl p-3 flex items-stretch gap-3 md:gap-4">

          <!-- 子模块 1：阅读节奏区 -->
          <div class="flex-1 min-w-0 flex flex-col justify-between">
            <div class="flex flex-col gap-1 md:flex-row md:items-center md:justify-between text-xs md:gap-3 mb-2 md:h-4 md:leading-4 md:whitespace-nowrap" style="color:var(--shelf-text-secondary)">
              <span class="font-medium shrink-0" style="color:var(--shelf-text-primary)">阅读节奏</span>
              <div class="flex items-center gap-1.5 min-w-0">
                <select
                  :value="state.readingPeriod"
                  @change="setReadingPeriod($event.target.value)"
                  class="wr-shelf-select w-full md:w-auto border rounded px-2 py-1 text-xs focus:outline-none">
                  <option value="all">近 3 个月 (指标全量) ▾</option>
                  <option value="quarter">近 3 个月</option>
                  <option value="half">近半年</option>
                  <option value="ytd">今年 (YTD)</option>
                  <option value="year">近 1 年</option>
                </select>
                <span style="color:var(--shelf-text-secondary)" class="hidden md:inline text-xs">近 12 周</span>
              </div>
            </div>

            <!-- 热力图宿主挂载区（高度固定 45px 与右侧对齐） -->
            <div class="h-[45px] flex items-center">
              <div class="wr-shelf-pulse" role="img" aria-label="近 48 天阅读打卡">
                <span v-for="cell in bentoPulse" :key="cell.date" class="rounded-[2px]"
                      :class="'hm-l' + cell.level" :title="cell.date + ' · 阅读 ' + cell.minutes + ' 分钟'"></span>
              </div>
            </div>
          </div>

          <!-- 内部微光纵向分割线 -->
          <div class="w-px bg-white/[0.08] my-0.5 shrink-0"></div>


          <!-- 子模块 2：拾遗重温区（必须与热力图并排在同一卡片内） -->
          <div v-if="currentStaleBook" class="flex-1 min-w-0 md:flex-none md:w-[260px] flex flex-col justify-between">
            <div class="flex flex-col gap-1 md:flex-row md:items-center md:justify-between text-xs mb-2 md:h-4 md:leading-4 md:whitespace-nowrap">
              <span class="font-bold flex items-center gap-1.5 shrink-0" style="color:var(--shelf-text-primary)">
                <span class="shrink-0" v-html="icon('bookOpen', { size: 14 })" aria-hidden="true"></span>
                <span>拾遗重温</span>
              </span>
              <span
                class="text-amber-400 text-xs cursor-help bg-amber-400/10 px-1.5 py-0.2 rounded border border-amber-400/20 truncate max-w-full md:max-w-none md:ml-2"
                :title="currentStaleBook.tipTitle || ''">
                {{ currentStaleBook.tipText || '待开启阅读' }}
              </span>
            </div>

            <div class="flex items-center gap-2 md:gap-2.5 h-[45px]">
              <!-- 微缩书封 -->
              <div
                class="w-[26px] h-10 md:w-[30px] md:h-11 rounded book-spine-mini shrink-0 flex items-center justify-center p-0.5 text-center bg-blue-900/60 border border-white/10 overflow-hidden"
                v-bind="currentStaleBook.book.vaultCoverHooks?.(currentStaleBook.book)"
                :style="currentStaleBook.book.coverImage ? { backgroundImage: 'url(' + currentStaleBook.book.coverImage + ')', backgroundSize: 'cover' } : {}">
                <span v-if="!currentStaleBook.book.coverImage" class="text-[8px] font-bold text-white/80 leading-tight line-clamp-2">
                  {{ currentStaleBook.book.title?.slice(0, 4) }}
                </span>
              </div>

              <!-- 书名与作者 -->
              <div class="flex-1 min-w-0 pr-1">
                <div class="text-[11px] md:text-xs font-bold truncate" :title="currentStaleBook.book.title" style="color:var(--shelf-text-primary)">
                  {{ currentStaleBook.book.title }}
                </div>
                <div class="text-xs truncate mt-0.5" style="color:var(--shelf-text-secondary)">
                  {{ currentStaleBook.book.author || '未知作者' }}
                </div>
              </div>

              <!-- 微光操作按钮组（严禁出现纯蓝背景方块） -->
              <div class="flex flex-col md:flex-row items-center gap-1 md:gap-1.5 shrink-0 ml-auto">
                <button
                  type="button"
                  @click="openStaleBook(currentStaleBook.book)"
                  class="micro-action-btn w-5 h-5 md:w-[26px] md:h-[26px] rounded-lg flex items-center justify-center text-xs"
                  title="立即阅读" aria-label="立即阅读">
                  <span class="shrink-0" v-html="icon('play', { size: 14 })" aria-hidden="true"></span>
                </button>
                <button
                  type="button"
                  @click="rotateNextStaleBook"
                  class="micro-action-btn w-5 h-5 md:w-[26px] md:h-[26px] rounded-lg flex items-center justify-center text-xs"
                  title="换一本" aria-label="换一本">
                  <span class="shrink-0" v-html="icon('refresh', { size: 14 })" aria-hidden="true"></span>
                </button>
              </div>
            </div>
          </div>

        </div>

      </section>

      <div class="flex flex-col lg:flex-row gap-6">
        <div class="flex-1 min-w-0 space-y-6">
        <!-- 过滤分类 Tabs、智能归档开关与视图模式切换器 -->
        <div class="flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3 pb-2 border-b" style="border-color:var(--shelf-border-color)">
          <!-- 状态过滤胶囊 -->
          <div class="flex items-center space-x-1.5 overflow-x-auto no-scrollbar">
            <button
              v-for="tab in filterTabs"
              :key="tab.id"
              @click="state.currentFilter = tab.id"
              class="wr-shelf-filter-pill px-3 py-1 rounded-full text-xs font-medium transition shrink-0"
              :class="{ 'is-active': state.currentFilter === tab.id }"
            >
              {{ tab.name }} ({{ tab.count }})
            </button>
          </div>

          <!-- 右侧控件：视图切换 + 文件夹折叠开关 + 排序 -->
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <!-- 读完自动归档文件夹折叠开关 -->
            <button
              @click="state.enableArchiveFolder = !state.enableArchiveFolder"
              class="px-2.5 py-1 rounded-lg border text-xs transition flex items-center space-x-1"
              :class="state.enableArchiveFolder ? 'wr-shelf-toggle-pill is-active font-medium' : 'wr-shelf-toggle-pill'"
              title="将已读完的书籍收纳到专属文件夹中，保持书架整洁"
            >
              <span class="shrink-0" v-html="icon('folder', { size: 14 })" aria-hidden="true"></span>
              <span>已读完收纳: {{ state.enableArchiveFolder ? '开启' : '平铺' }}</span>
            </button>

            <!-- 视图模式切换 -->
            <div class="wr-shelf-segment flex p-0.5 rounded-lg border">
              <button
                @click="setShelfViewMode('card')"
                class="wr-shelf-segment-option px-2 py-1 rounded-md transition flex items-center space-x-1"
                :class="{ 'is-active': state.viewMode === 'card' }"
              >
                <span class="shrink-0" v-html="icon('layoutGrid', { size: 14 })" aria-hidden="true"></span><span class="hidden sm:inline">封面</span>
              </button>
              <button
                @click="setShelfViewMode('bar')"
                class="wr-shelf-segment-option px-2 py-1 rounded-md transition flex items-center space-x-1"
                :class="{ 'is-active': state.viewMode === 'bar' }"
              >
                <span class="shrink-0" v-html="icon('chartBar', { size: 14 })" aria-hidden="true"></span><span class="hidden sm:inline">数据条</span>
              </button>
            </div>

            <!-- 排序下拉 -->
            <select
              :value="sortValue" @change="setSort($event.target.value)"
              class="wr-shelf-select border rounded-lg px-2.5 py-1 text-xs focus:outline-none"
            >
              <option value="activity:desc">最近阅读</option>
              <option value="duration:desc">阅读时长最高</option>
              <option value="notes:desc">笔记想法最多</option>
              <option value="progress:desc">阅读进度最高</option>
            </select>
          </div>
        </div>

      <p v-if="!entries.length && !showArchiveFolderCard" class="text-center py-16" style="color:var(--shelf-text-secondary)">
        {{ desktopImportEnabled ? '书架是空的。点击「导入」选择书籍。' : '书架是空的。点击「导入」或把 EPUB / PDF / MOBI / AZW3 / TXT / MD / FB2 文件拖到这里。' }}</p>

      <!-- 卡片视图 -->
      <section v-if="state.viewMode === 'card'" class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-5">
            <!-- 📁 智能文件夹：已读完归档改用亚克力封套，深色下透出微缩书封 -->
            <div
              v-if="showArchiveFolderCard"
              @click="toggleArchiveDrawer"
              class="book-card group cursor-pointer flex flex-col select-none"
            >
              <div class="wr-shelf-acrylic relative aspect-[3/4] rounded-xl overflow-hidden mb-2.5 flex flex-col justify-between p-3.5 transition-transform duration-300 group-hover:-translate-y-1"
                   style="color:var(--shelf-text-primary)">
                <div class="relative z-20 flex justify-between items-start gap-2">
                  <span class="wr-shelf-status-pill text-[10px] px-2 py-0.5 rounded-full font-medium inline-flex items-center gap-1">
                    <span class="shrink-0" v-html="icon('folder', { size: 12 })" aria-hidden="true"></span> 智能收纳夹
                  </span>
                  <span class="text-[10px] font-mono shrink-0" style="color:var(--shelf-text-secondary)">{{ state.archiveOpen ? '已展开 ▾' : '共 ' + finishedBooks.length + ' 本 ▸' }}</span>
                </div>

                <!-- 微缩书封透光网格 -->
                <div class="wr-shelf-acrylic-inner relative z-20 grid grid-cols-2 gap-1.5 p-2 rounded-lg my-auto">
                  <div
                    v-for="(fb, fIdx) in finishedBooks.slice(0, 4)"
                    :key="fb.id"
                    class="h-10 rounded-md p-1 flex items-center justify-center text-[9px] text-center font-bold truncate leading-tight text-white"
                    :class="fb.coverColor || 'bg-gradient-to-br from-slate-600 to-slate-900'"
                  >
                    {{ fb.title.slice(0, 4) }}
                  </div>
                </div>

                <div class="relative z-20 pl-1">
                  <h3 class="font-bold text-sm leading-snug">已读完归档</h3>
                  <p class="text-[11px] mt-0.5" style="color:var(--shelf-text-secondary)">点击{{ state.archiveOpen ? '收起目录' : '展开抽屉浏览' }}</p>
                </div>
              </div>

              <div class="px-1">
                <div class="text-xs font-bold" style="color:var(--shelf-text-primary)">已读完典藏</div>
                <div class="text-[11px] mt-0.5" style="color:var(--shelf-text-secondary)">{{ finishedBooks.length }} 本通读完结</div>
              </div>
            </div>

        <div v-for="e in entries" :key="entryKey(e)" v-show="state.viewMode !== 'card' || !(e.type === 'book' && e.book.isPlaceholder && !state.wishExpanded)">
          <!-- 文件夹 -->
          <div v-if="e.type === 'folder'" class="book-card group cursor-pointer flex flex-col select-none"
               :class="{ 'is-drop-target': state.dragOverTargetId === ('folder:' + e.folder.id) }"
               @click="openFolderView(e.folder.id)"
               @dragover.prevent.stop="onFolderDragOver(e.folder, $event)"
               @dragenter.prevent.stop="onFolderDragOver(e.folder, $event)"
               @dragleave="onFolderDragLeave(e.folder, $event)"
               @drop.prevent.stop="dropBookOnFolder(e.folder, $event)">
            <div class="wr-shelf-acrylic relative aspect-[3/4] rounded-xl overflow-hidden p-3 transition-transform duration-300 group-hover:-translate-y-1"
                 style="color:var(--shelf-text-primary)">
              <div class="wr-shelf-acrylic-inner grid grid-cols-2 gap-1.5 mt-8 p-2 rounded-lg">
                <div v-for="fb in e.books.slice(0,4)" :key="fb.id" v-bind="fb.vaultCoverHooks?.(fb)" class="relative aspect-[3/4] rounded overflow-hidden text-[9px] font-bold flex items-end p-1">
                  <img v-if="fb.coverImage" :src="fb.coverImage" class="absolute inset-0 w-full h-full object-cover opacity-80"><span class="relative truncate">{{ fb.title.slice(0,4) }}</span>
                </div>
              </div><div class="absolute bottom-3 left-3 right-3"><div class="font-bold truncate"><span class="shrink-0" v-html="icon('folder', { size: 14 })" aria-hidden="true"></span> {{ e.folder.name }}</div><div class="text-[11px]" style="color:var(--shelf-text-secondary)">共 {{ e.books.length }} 本</div></div>
            </div>
          </div>
          <!-- 图书 -->
          <div v-else class="relative cursor-pointer rounded-lg"
               :class="[
                 state.selectedBookIds.has(e.book.id) ? 'ring-2 ring-indigo-500 ring-offset-2' : '',
                 state.dragBookId === e.book.id ? 'is-drag-source' : '',
                 state.dragOverTargetId === ('book:' + e.book.id) ? 'is-drop-target' : ''
               ]"
               :draggable="!state.selectMode"
               @dragstart="startBookDrag(e.book, $event)"
               @dragend="endBookDrag"
               @dragover.prevent.stop="onBookDragOver(e.book, $event)"
               @dragenter.prevent.stop="onBookDragOver(e.book, $event)"
               @dragleave="onBookDragLeave(e.book, $event)"
               @drop.prevent.stop="dropBookOnBook(e.book, $event)"
               @click="onCardClick(e.book)">
            <div class="book-cover wr-shelf-cover relative aspect-[3/4] rounded-xl overflow-hidden mb-2.5 text-white" v-bind="e.book.vaultCoverHooks?.(e.book)" :style="coverStyle(e.book)">
              <img v-if="e.book.coverImage" :src="e.book.coverImage" :alt="e.book.title" class="w-full h-full object-cover" loading="lazy">
              <div v-else class="h-full p-4 flex flex-col justify-end">
                <div class="text-sm font-bold leading-snug line-clamp-3">{{ e.book.title }}</div>
                <div class="text-[10px] opacity-70 mt-2 truncate">{{ e.book.author || '未知作者' }}</div>
              </div>
              <div class="w-3.5 h-full absolute left-0 top-0 book-spine-effect pointer-events-none z-20"></div>
              <div class="absolute top-3 left-3 right-10 z-20 flex flex-wrap gap-1">
                <span v-if="e.book.isPinned" class="text-[10px] px-1.5 py-0.5 rounded-full bg-red-500/90 text-white font-bold inline-flex items-center gap-1"><span class="shrink-0" v-html="icon('pin', { size: 12 })" aria-hidden="true"></span> 置顶</span>
                <span v-if="e.book.isPlaceholder" class="text-[10px] px-2 py-0.5 rounded-full bg-amber-500 text-white font-medium">待挂载</span>
                <span v-else-if="!e.book.isPinned" class="text-[10px] px-2 py-0.5 rounded-full bg-black/35 backdrop-blur-sm text-white/90">{{ e.book.progress || 0 }}%</span>
              </div>
            </div>

            <!-- 右上角「···」菜单：全部点击在此处隔离，杜绝穿透到卡片的打开逻辑 -->
            <div v-if="!state.isBatchMode" data-card-menu-root class="absolute top-2 right-2 z-30" @click="$event.stopPropagation()">
              <button class="w-7 h-7 rounded-full bg-black/40 text-white text-sm leading-none hover:bg-black/60" aria-label="更多操作"
                      @click="toggleMenu(e.book.id, $event)">···</button>
              <div v-if="state.menu === e.book.id" class="absolute right-0 top-8 w-52 rounded-lg border shadow-lg py-1 text-sm"
                   style="background:var(--shelf-bg-card);color:var(--shelf-text-primary);border-color:var(--shelf-border-color)">
                <button class="wr-shelf-menu-item inline-flex items-center gap-2 w-full text-left px-3 py-1.5" @click="menuAction(togglePin, e.book, $event)"><span class="shrink-0" v-html="icon('pin', { size: 14 })" aria-hidden="true"></span> {{ e.book.isPinned ? '取消置顶' : '置顶' }}</button>
                <button class="wr-shelf-menu-item inline-flex items-center gap-2 w-full text-left px-3 py-1.5" @click="menuAction(editBookInfo, e.book, $event)"><span class="shrink-0" v-html="icon('penLine', { size: 14 })" aria-hidden="true"></span> 编辑书名作者</button>
                <button class="wr-shelf-menu-item inline-flex items-center gap-2 w-full text-left px-3 py-1.5" @click="menuAction(editTags, e.book, $event)"><span class="shrink-0" v-html="icon('tag', { size: 14 })" aria-hidden="true"></span> 编辑标签</button>
                <button class="wr-shelf-menu-item inline-flex items-center gap-2 w-full text-left px-3 py-1.5" @click="menuAction(openNoteEditor, e.book, $event)"><span class="shrink-0" v-html="icon('penLine', { size: 14 })" aria-hidden="true"></span> 修改笔记</button>
                <button v-if="canRescanVaultBook(e.book)" class="wr-shelf-menu-item inline-flex items-center gap-2 w-full text-left px-3 py-1.5" @click="menuAction(rescanVaultBook, e.book, $event)"><span class="shrink-0" v-html="icon('compass', { size: 14 })" aria-hidden="true"></span> 重扫目录</button>
                <button class="wr-shelf-menu-item inline-flex items-center gap-2 w-full text-left px-3 py-1.5 text-red-500" @click="menuAction(confirmDeleteSingleBook, e.book, $event)"><span class="shrink-0" v-html="icon('trash', { size: 14 })" aria-hidden="true"></span> 移除此书</button>
              </div>
            </div>
            <input v-if="state.isBatchMode" type="checkbox" class="absolute top-2 right-2 z-30 w-5 h-5"
                   :checked="state.selectedBookIds.has(e.book.id)" @click.stop="toggleSelectBook(e.book.id)">

            <div class="wr-card-meta mt-2 px-2 py-1.5 rounded-lg">
              <div class="flex min-w-0 items-center justify-between gap-2" :title="e.addedSince?.tooltip">
                <div class="min-w-0 flex-1 truncate text-xs font-bold"><span v-if="e.book.isPinned" class="shrink-0" v-html="icon('pin', { size: 12 })" aria-hidden="true"></span> {{ e.book.title }}</div>
                <span class="shrink-0 whitespace-nowrap font-mono text-[10px] opacity-75" style="color:var(--shelf-text-secondary)" :title="e.addedSince?.tooltip">{{ e.addedSince?.label }}</span>
              </div>
              <div class="mt-0.5 flex items-center justify-between text-xs" style="color:var(--shelf-text-secondary)">
                <span class="inline-flex items-center gap-1"><span class="shrink-0" v-html="icon('clock', { size: 12 })" aria-hidden="true"></span>{{ formatMinutes(e.book.readMinutes) }}</span>
                <span class="wr-shelf-accent font-medium">{{ noteCount(e.book) }} 条笔记</span>
              </div>
              <div v-if="e.match && e.match.snippets.length" class="mt-1 text-xs space-y-1" style="color:var(--shelf-text-secondary)">
                <div v-for="(s, i) in e.match.snippets.slice(0, 2)" :key="i" v-html="renderSnippet(s)"></div></div>
            </div>
          </div>
        </div>
      </section>
      <button
      v-if="state.viewMode === 'card' && placeholderCount"
  class="w-full text-left text-sm rounded-xl border px-4 py-3 wr-shelf-btn inline-flex items-center gap-1.5"
  @click="state.wishExpanded = !state.wishExpanded"
>
  <span class="shrink-0" v-html="icon('star', { size: 14 })" aria-hidden="true"></span> 待挂载/想读书单 (共 {{ placeholderCount }} 本)
  {{ state.wishExpanded ? '▴ 收起' : '▾ 点击展开' }}
</button>

      <!-- 数据条视图 -->
      <section v-else-if="state.viewMode === 'bar'" class="space-y-3">
        <button v-if="showArchiveFolderCard" @click="openArchiveDrawer" class="w-full p-3 rounded-xl border text-sm text-left inline-flex items-center gap-1.5"><span class="shrink-0" v-html="icon('folder', { size: 14 })" aria-hidden="true"></span> 已读完典藏 · {{ finishedBooks.length }} 本 ▸</button>
        <div class="overflow-x-auto">
          <div class="space-y-2" style="min-width:680px">
            <div v-for="r in barRows" :key="r.book.id" class="grid items-center gap-4 px-4 py-3 rounded-xl border cursor-pointer"
                 style="grid-template-columns:2.5rem minmax(0,1.3fr) repeat(3,minmax(0,1fr));background:var(--shelf-bg-card)"
                 :style="{borderColor: state.selectedBookIds.has(r.book.id) ? 'var(--shelf-accent)' : 'var(--shelf-border-color)', opacity: r.book.isPlaceholder ? 0.7 : 1}"
                 @click="onCardClick(r.book)">
              <div class="book-spine-effect relative w-10 h-14 rounded overflow-hidden" v-bind="r.book.vaultCoverHooks?.(r.book)" :style="r.book.coverImage ? {} : coverStyle(r.book)">
              <!-- 1. 只要有真实封面图，就渲染图片撑满并自适应裁剪 -->
  <img v-if="r.book.coverImage" :src="r.book.coverImage" :alt="r.book.title" class="w-full h-full object-cover" loading="lazy">
                <span v-if="r.book.isPinned" class="absolute -top-1.5 -left-1.5 z-20 text-xs inline-flex" v-html="icon('pin', { size: 14 })" aria-hidden="true"></span>
                </div>
              <div class="min-w-0">
                <div class="font-medium truncate">{{ r.book.title }}</div>
                <div class="text-xs truncate" style="color:var(--shelf-text-secondary)">
                  {{ r.book.author || '未知作者' }}<span v-if="r.folder"> · <span class="shrink-0" v-html="icon('folder', { size: 12 })" aria-hidden="true"></span> {{ r.folder }}</span>
                  <span v-if="r.book.isPlaceholder" class="ml-1 px-1.5 py-0.5 rounded wr-shelf-btn">{{ isWish(r.book) ? '想读' : '待挂载' }}</span></div>
                <div v-if="r.match && r.match.snippets.length" class="text-xs truncate" style="color:var(--shelf-text-secondary)" v-html="renderSnippet(r.match.snippets[0])"></div>
              </div>
              <div>
                <div class="flex justify-between text-xs mb-1" style="color:var(--shelf-text-secondary)"><span>阅读进度</span><span>{{ r.book.progress || 0 }}%</span></div>
                <div class="h-2 rounded" style="background:var(--shelf-border-color)"><div class="h-2 rounded bg-indigo-500" :style="{width: Math.min(100, r.book.progress || 0) + '%'}"></div></div>
              </div>
              <div>
                <div class="flex justify-between text-xs mb-1" style="color:var(--shelf-text-secondary)"><span>累计耗时</span><span>{{ formatMinutes(r.book.readMinutes) }}</span></div>
                <div class="h-2 rounded" style="background:var(--shelf-border-color)"><div class="h-2 rounded bg-emerald-500" :style="{width: ((r.book.readMinutes || 0) / barMax.minutes * 100) + '%'}"></div></div>
              </div>
              <div>
                <div class="flex justify-between text-xs mb-1" style="color:var(--shelf-text-secondary)"><span>笔记数</span><span>{{ noteCount(r.book) }} 条</span></div>
                <div class="h-2 rounded" style="background:var(--shelf-border-color)"><div class="h-2 rounded bg-amber-500" :style="{width: (noteCount(r.book) / barMax.notes * 100) + '%'}"></div></div>
              </div>
            </div>
          </div>
        </div>
      </section>

      </div>
      <aside class="wr-shelf-sidebar w-full lg:w-80 shrink-0 space-y-4">
      <!-- 右侧常驻栏：知识标签投入分布（点击标签联动书架筛选） -->
      <section class="wr-tag-panel wr-shelf-rim rounded-2xl p-4 space-y-2.5">

        <!-- 顶部标题栏 + 展开/收起切换按钮 -->
        <div class="flex items-center justify-between">
          <div class="flex items-center space-x-1.5">
            <span class="text-xs font-bold flex items-center space-x-1" style="color:var(--shelf-text-primary)">
              <span class="inline-flex items-center gap-1"><span class="shrink-0" v-html="icon('tag', { size: 12 })" aria-hidden="true"></span>知识标签投入分布</span>
            </span>
            <span v-if="shelf.currentTag || state.selectedTagFilter"
                  class="px-1.5 py-0.5 rounded text-[10px] font-medium" style="background:color-mix(in srgb,var(--shelf-accent) 14%,transparent);color:var(--shelf-accent)">
              {{ shelf.currentTag || state.selectedTagFilter }}
            </span>
          </div>
          <button class="wr-tag-expand-button px-2 py-0.5 rounded-md text-[11px] font-medium transition cursor-pointer inline-flex items-center gap-1"
                  @click="state.tagPanelExpanded = !state.tagPanelExpanded">
            <template v-if="state.tagPanelExpanded">▴ 收起概览</template>
            <template v-else><span class="shrink-0" v-html="icon('tag', { size: 12 })" aria-hidden="true"></span> 展开标签库 ▾</template>
          </button>
        </div>

        <!-- 状态 B（展开态）：展示全书库所有标签胶囊列表，点击直接联动过滤书架 -->
        <div v-if="state.tagPanelExpanded" class="space-y-2 pt-1">
          <div class="flex flex-wrap gap-1.5 max-h-44 overflow-y-auto no-scrollbar">
            <!-- [ 全部 ] 按钮 -->
            <button @click="shelf.currentTag = ''; state.selectedTagFilter = null"
                    class="wr-tag-pill px-2.5 py-1 rounded-full border text-[11px] transition cursor-pointer"
                    :class="{ 'is-active': !(shelf.currentTag || state.selectedTagFilter) }">
              全部
            </button>

            <!-- 遍历所有可用标签胶囊（兼容 allAvailableTags 与原有的 tagGroups / tagOptions） -->
            <button v-for="t in (typeof allAvailableTags !== 'undefined' && allAvailableTags.length ? allAvailableTags : (tagGroups && tagGroups.length ? tagGroups : (tagOptions || []).map(name => ({ name, count: '' }))))"
                    :key="t.name || t.tag || t"
                    @click="() => { const val = t.name || t.tag || t; const cur = shelf.currentTag || state.selectedTagFilter; const next = (cur === val ? '' : val); shelf.currentTag = next; state.selectedTagFilter = next || null; }"
                    class="wr-tag-pill px-2.5 py-1 rounded-full border text-[11px] flex items-center space-x-1 transition cursor-pointer"
                    :class="{ 'is-active': (shelf.currentTag || state.selectedTagFilter) === (t.name || t.tag || t) }">
              <span>{{ t.name || t.tag || t }}</span>
              <span v-if="t.count !== undefined && t.count !== ''" class="opacity-75 text-[10px]">({{ t.count }})</span>
            </button>

            <span v-if="(!allAvailableTags || !allAvailableTags.length) && (!tagGroups || !tagGroups.length) && (!tagOptions || !tagOptions.length)"
                  class="text-xs py-1" style="color:var(--shelf-text-secondary)">
              当前书库暂未标记任何标签
            </span>
          </div>

          <!-- 底部快速清除筛选条 -->
          <div v-if="shelf.currentTag || state.selectedTagFilter"
               class="wr-tag-filter-strip text-[11px] flex justify-between items-center pt-1.5 border-t border-dashed">
            <span>当前筛选：<b>{{ shelf.currentTag || state.selectedTagFilter }}</b></span>
            <button @click="shelf.currentTag = ''; state.selectedTagFilter = null" class="underline hover:opacity-80 cursor-pointer inline-flex items-center gap-1">
              <span class="shrink-0" v-html="icon('x', { size: 12 })" aria-hidden="true"></span> 取消筛选
            </button>
          </div>
        </div>

        <!-- 状态 A（默认收起态）：展示多色投入堆叠条 + 2x2 Top 标签胶囊 -->
        <div v-else class="space-y-2.5">
          <template v-if="(categoryDistribution && categoryDistribution.length) || (tagDistributions && tagDistributions.length)">
            <!-- 多色堆叠进度条 -->
            <div class="w-full h-2 rounded-full overflow-hidden flex" style="background:var(--shelf-border-color)">
              <div v-for="(item, idx) in (categoryDistribution && categoryDistribution.length ? categoryDistribution : tagDistributions).slice(0, 5)"
                   :key="item.tag"
                   :style="{ width: (item.percentage || item.percent || 0) + '%', background: item.colorClass ? undefined : (['var(--shelf-chart-1)','var(--shelf-chart-2)','var(--shelf-chart-3)','var(--shelf-chart-4)','var(--shelf-chart-5)'])[idx % 5] }"
                   :class="item.colorClass || ''"
                   :title="item.tag + ': ' + (item.percentage || item.percent || 0) + '%'"
                   class="h-full transition-all duration-300"></div>
            </div>

            <!-- Top 4 标签明细网格（点击也可直接联动筛选书架） -->
            <div class="grid grid-cols-2 gap-1.5 pt-0.5">
              <button v-for="(item, idx) in (categoryDistribution && categoryDistribution.length ? categoryDistribution : tagDistributions).slice(0, 4)"
                      :key="item.tag"
                      @click="() => { const cur = shelf.currentTag || state.selectedTagFilter; const next = (cur === item.tag ? '' : item.tag); shelf.currentTag = next; state.selectedTagFilter = next || null; }"
                      :class="{ 'is-active': (shelf.currentTag || state.selectedTagFilter) === item.tag }"
                      class="wr-tag-pill wr-tag-tile flex items-center justify-between px-2 py-1 rounded-lg border text-[11px] transition cursor-pointer">
                <div class="flex items-center space-x-1.5 truncate pr-1">
                  <span class="w-1.5 h-1.5 rounded-full shrink-0"
                        :class="item.colorClass || ''"
                        :style="{ background: item.colorClass ? undefined : (['var(--shelf-chart-1)','var(--shelf-chart-2)','var(--shelf-chart-3)','var(--shelf-chart-4)','var(--shelf-chart-5)'])[idx % 5] }"></span>
                  <span class="truncate" style="color:var(--shelf-text-secondary)">{{ item.tag }}</span>
                </div>
                <b class="shrink-0" style="color:var(--shelf-text-primary)">{{ item.percentage || item.percent || 0 }}%</b>
              </button>
            </div>
          </template>

          <p v-else class="py-4 text-xs text-center" style="color:var(--shelf-text-secondary)">
            暂无有效阅读时长记录
          </p>
        </div>

      </section>


        <section v-for="section in sidebarSections" :key="section.key" class="wr-shelf-panel wr-shelf-rim rounded-2xl p-4 space-y-3">
          <div class="flex items-center justify-between border-b pb-2 gap-2" style="border-color:var(--shelf-border-color)">
            <h3 class="font-bold text-xs">{{ section.title }} <span style="color:var(--shelf-text-secondary)">{{ section.books.length }}</span></h3>
            <div v-if="section.key === 'wish'" class="flex items-center gap-2">
              <button class="text-[10px] wr-shelf-btn px-2 py-1 rounded-lg inline-flex items-center gap-1" @click="openWishForm"><span class="shrink-0" v-html="icon('plus', { size: 12 })" aria-hidden="true"></span> 手动想读</button>
              <button class="text-[10px] wr-shelf-accent" @click="state.wishSort = state.wishSort === 'desc' ? 'asc' : 'desc'">{{ state.wishSort === 'desc' ? '最新加入 ↓' : '最早加入 ↑' }}</button>
            </div>
          </div>
          <form v-if="section.key === 'wish' && state.wishFormOpen" class="wr-shelf-wish-form rounded-xl border p-3 space-y-2" @submit.prevent="submitWishForm">
            <div class="text-[11px] font-bold" style="color:var(--shelf-text-primary)">手动想读</div>
            <input id="shelf-wish-title" v-model="state.wishDraftTitle" type="text" class="wr-shelf-wish-input w-full px-2.5 py-1.5 rounded-lg border text-xs" aria-label="想读书名" placeholder="书名（必填）" @keydown.enter.prevent="submitWishForm" @keydown.esc.prevent="cancelWishForm">
            <input v-model="state.wishDraftAuthor" type="text" class="wr-shelf-wish-input w-full px-2.5 py-1.5 rounded-lg border text-xs" aria-label="想读作者（可选）" placeholder="作者（可选）" @keydown.enter.prevent="submitWishForm" @keydown.esc.prevent="cancelWishForm">
            <div class="flex items-center gap-2">
              <button type="submit" class="wr-shelf-btn px-2.5 py-1 rounded-lg text-xs">加入想读</button>
              <button type="button" class="wr-shelf-btn px-2.5 py-1 rounded-lg text-xs" @click="cancelWishForm">取消</button>
            </div>
          </form>
          <p v-if="!section.books.length" class="text-center py-6 text-xs" style="color:var(--shelf-text-secondary)">{{ section.key === 'finished' ? '暂无读完记录' : section.key === 'wish' ? '还没有想读，点击上方「手动想读」或从下方榜单挑选' : section.key === 'recentRead' ? '暂无阅读记录，开始阅读后会出现在这里' : '阅读时划线，积累你的想法' }}</p>
          <div class="mt-2 space-y-2.5" :class="state.sidebarExpanded[section.key] ? 'max-h-72 overflow-y-auto no-scrollbar' : ''">
            <div v-for="(book, idx) in (state.sidebarExpanded[section.key] ? section.books : section.books.slice(0, section.limit))" :key="book.id" class="flex items-center gap-1.5">
              <button @click="section.key === 'wish' ? openWish(book) : onCardClick(book)" class="wr-shelf-sidebar-item min-w-0 flex-1 text-left p-2.5 rounded-xl border transition flex items-center justify-between gap-2">
              <template v-if="section.key === 'recentRead'">
                <div class="min-w-0 flex-1">
                  <div class="flex items-start justify-between gap-2">
                    <div class="min-w-0 flex items-baseline gap-1.5">
                      <span class="shrink-0 text-[10px] font-mono" style="color:var(--shelf-text-secondary)">{{ idx + 1 }}.</span>
                      <span class="text-xs font-bold truncate">{{ book.title }}</span>
                    </div>
                    <span class="shrink-0 text-[10px] wr-shelf-accent">{{ noteCount(book) }} 条</span>
                  </div>
                  <div class="mt-1 flex items-center gap-1.5 text-[10px]" style="color:var(--shelf-text-secondary)">
                    <span class="inline-flex items-center gap-1"><span class="shrink-0" v-html="icon('clock', { size: 12 })" aria-hidden="true"></span>{{ formatMinutes(book.readMinutes) }}</span>
                    <span class="opacity-50">·</span>
                    <span>{{ recentReadLabel(book) }}</span>
                  </div>
                </div>
              </template>
              <template v-else>
                <div class="min-w-0">
                  <div class="text-xs font-bold truncate">{{ book.title }}</div>
                  <div class="text-[10px] mt-1" style="color:var(--shelf-text-secondary)">{{ section.key === 'wish' ? '加入于 ' + displayWishDateTime(book.wishAddedAt, book.createdAt) : section.key === 'finished' ? '读完于 ' + displayDate(book.finishedAt || book.progressUpdatedAt) : formatMinutes(book.readMinutes) }}</div>
                </div>
                <span class="shrink-0 text-[10px] wr-shelf-accent">{{ section.key === 'wish' ? (book.isPlaceholder ? '待挂载' : '开始阅读') : noteCount(book) + ' 条笔记' }}</span>
              </template>
              </button>
              <button v-if="section.key === 'wish'" type="button" class="wr-shelf-btn shrink-0 px-2 py-1 rounded-lg text-[10px] inline-flex items-center justify-center" :aria-label="'从想读中移除《' + book.title + '》'" :title="'从想读中移除《' + book.title + '》'" @click="removeWish(book)"><span class="shrink-0" v-html="icon('x', { size: 12 })" aria-hidden="true"></span></button>
            </div>
          </div>
          <button v-if="section.books.length > section.limit" class="w-full text-center text-xs wr-shelf-accent pt-2" :aria-expanded="state.sidebarExpanded[section.key]" @click="state.sidebarExpanded[section.key] = !state.sidebarExpanded[section.key]">{{ state.sidebarExpanded[section.key] ? '▴ 收起只看最近' : '▾ 查看更多 (共 ' + section.books.length + ' 本)' }}</button>
        </section>
      </aside>
      </div>
    </main>
    <footer class="border-t mt-12 pt-8 pb-10" style="border-color:var(--shelf-border-color)"><div class="max-w-7xl mx-auto px-6 space-y-6">
      <h2 class="text-sm font-bold inline-flex items-center gap-1.5"><span class="shrink-0" v-html="icon('compass', { size: 14 })" aria-hidden="true"></span> 全网好书风向标与精选榜单</h2>
      <!-- 阅读风向标 -->
      <section class="space-y-2">
        <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-6">
          <div v-for="b in BOARDS" :key="b.key" class="wr-shelf-rim rounded-xl p-4 flex flex-col"
               style="background:var(--shelf-bg-card)">
            <div class="flex items-center justify-between gap-2 mb-3 min-w-0">
              <h3 class="font-semibold text-xs flex-1 min-w-0 truncate whitespace-nowrap" :title="b.title">{{ b.title }}</h3>
              <div class="shrink-0 flex items-center gap-1 whitespace-nowrap">
                <a :href="b.url" target="_blank" rel="noopener noreferrer" title="更多 ↗" class="text-[10px] wr-shelf-accent shrink-0 whitespace-nowrap hover:underline inline-flex items-center gap-1"><span class="shrink-0" v-html="icon('linkExternal', { size: 10 })" aria-hidden="true"></span> 更多</a>
                <span class="shrink-0 px-1.5 py-0.5 rounded-full border text-[9px] leading-none whitespace-nowrap" style="border-color:var(--shelf-border-color);color:var(--shelf-text-secondary)">{{ state.boards[b.key].source === 'live' ? 'L1 实时' : state.boards[b.key].source === 'cache' ? 'L2 温备' : 'L3 内置' }}</span>
                <button class="shrink-0 px-2 py-1 rounded-lg border text-xs whitespace-nowrap inline-flex items-center gap-1" style="border-color:var(--shelf-border-color);color:var(--shelf-text-primary)"
                        :disabled="state.boards[b.key].loading" @click="rotateBoard(b.key)"><span class="shrink-0" v-html="icon('refresh', { size: 12 })" aria-hidden="true"></span> 换一批</button>
              </div>
            </div>
            <ol class="space-y-1.5 text-sm transition-opacity" :class="state.boards[b.key].loading ? 'opacity-40' : ''">
              <li v-for="(item, i) in state.boards[b.key].items" :key="item.title" class="flex items-center gap-2">
                <span class="w-5 h-5 shrink-0 rounded-full text-xs flex items-center justify-center font-semibold" :class="medalClass(i + 1)"
                      :title="['金牌', '银牌', '铜牌'][i] || ''">{{ i + 1 }}</span>
                <a :href="item.detailUrl || item.link" target="_blank" rel="noopener noreferrer" class="flex-1 min-w-0 truncate hover:underline"
                   :title="item.title + ' · ' + item.author">{{ item.title }}<span class="ml-1 text-xs" style="color:var(--shelf-text-secondary)">{{ item.author }}</span></a>
                <button v-if="isWishTitle(item.title)" class="shrink-0 px-1.5 py-0.5 rounded text-xs wr-shelf-btn inline-flex items-center gap-1" disabled><span class="shrink-0" v-html="icon('bookmark', { size: 12 })" aria-hidden="true"></span> 已想读</button>
                <button v-else class="shrink-0 px-1.5 py-0.5 rounded text-xs wr-shelf-btn inline-flex items-center gap-1"
                        @click="addToReadingWish(item)"><span class="shrink-0" v-html="icon('plus', { size: 12 })" aria-hidden="true"></span> 想读</button>
              </li>
            </ol>
          </div>
        </div>
        <p class="text-xs" style="color:var(--shelf-text-secondary)">风向标优先拉取 Open Library 实时公开书单；断网或超时自动读取最近一次 L2 温备，首次冷启动回退内置精选池。「换一批」失败不会清空当前条目。</p>
      </section>
    </div></footer>

    <!-- 批量管理浮岛 -->
    <div v-if="state.isBatchMode" class="fixed bottom-8 left-1/2 -translate-x-1/2 z-70 bg-gray-900/95 text-white backdrop-blur-md shadow-2xl rounded-2xl px-6 py-3 border border-white/10 flex items-center space-x-4 text-sm">
      <span class="bg-blue-600 rounded-full px-3 py-1">已选 {{ state.selectedBookIds.size }} 本</span><button @click="selectAllBooks()">全选</button><button @click="invertSelection()">反选</button><button class="inline-flex items-center gap-1.5" @click="openFolderSheet(null, $event)"><span class="shrink-0" v-html="icon('folder', { size: 14 })" aria-hidden="true"></span> 移入文件夹</button><button class="inline-flex items-center gap-1.5" @click="batchMarkFinished"><span class="shrink-0" v-html="icon('circleCheck', { size: 14 })" aria-hidden="true"></span> 标为已读</button><button class="inline-flex items-center gap-1.5" @click="exportSelected"><span class="shrink-0" v-html="icon('download', { size: 14 })" aria-hidden="true"></span> 导出笔记</button><button class="text-red-300" @click="batchDeleteBooks">移出书架</button><button @click="exitBatchMode()">完成</button>
    </div>

    <div v-if="state.archiveOpen && showArchiveFolderCard" class="fixed inset-0 z-40 flex items-center justify-center p-4" style="background:var(--shelf-scrim)" @click.self="closeArchiveDrawer">
      <section role="dialog" aria-modal="true" aria-label="已读完收纳文件夹" class="wr-shelf-panel wr-shelf-rim w-full max-w-3xl p-5 rounded-2xl space-y-3">
        <div class="flex items-center justify-between border-b pb-2"><h3 class="text-sm font-bold inline-flex items-center gap-1"><span class="shrink-0" v-html="icon('folder', { size: 14 })" aria-hidden="true"></span> 已读完收纳文件夹 ({{ finishedBooks.length }} 本)</h3><button @click="closeArchiveDrawer" class="text-xs inline-flex items-center gap-1">关闭<span class="shrink-0" v-html="icon('x', { size: 12 })" aria-hidden="true"></span></button></div>
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 max-h-80 overflow-y-auto">
          <button v-for="book in finishedBooks" :key="book.id" v-bind="book.vaultCoverHooks?.(book)" class="p-2.5 rounded-xl border text-left transition-colors hover:opacity-90" style="background:var(--shelf-bg-elevated);border-color:var(--shelf-border-color)" @click="closeArchiveDrawer(); onCardClick(book)">
            <img v-if="book.coverImage" :src="book.coverImage" :alt="book.title" class="w-full aspect-[3/4] object-cover rounded-lg mb-2 wr-shelf-cover" loading="lazy">
            <div class="text-xs font-bold truncate">{{ book.title }}</div><div class="text-[10px] mt-1 inline-flex items-center gap-1" style="color:var(--shelf-text-secondary)"><span class="shrink-0" v-html="icon('clock', { size: 12 })" aria-hidden="true"></span>{{ formatMinutes(book.readMinutes) }} · {{ noteCount(book) }} 条笔记</div>
          </button>
        </div>
      </section>
    </div>

    <!-- 文件夹抽屉 -->
    <div v-if="state.folderSheet.open" class="fixed inset-0 z-[70] flex items-center justify-center p-4 backdrop-blur-xs" style="background:var(--modal-scrim)" @click.self="closeFolderPicker()"><section id="shelf-folder-sheet" role="dialog" aria-modal="true" aria-labelledby="shelf-folder-sheet-title" tabindex="-1" @keydown.esc.stop.prevent="closeFolderPicker()" @keydown.tab="trapModalFocus($event)" @click.stop class="wr-shelf-dialog w-full max-w-md rounded-2xl p-6 space-y-4 shadow-2xl" style="background:var(--shelf-bg-card);color:var(--shelf-text-primary)"><div class="flex items-center"><h2 id="shelf-folder-sheet-title" class="font-bold flex-1 inline-flex items-center gap-1.5"><span class="shrink-0" v-html="icon('folder', { size: 16 })" aria-hidden="true"></span> 批量移入文件夹（已选 {{ state.folderSheet.bookIds.length }} 本）</h2><button type="button" class="inline-flex items-center justify-center" aria-label="关闭" @click="closeFolderPicker()"><span class="shrink-0" v-html="icon('x', { size: 16 })" aria-hidden="true"></span></button></div><div class="flex flex-wrap gap-2"><button v-for="folder in shelf.folders" :key="folder.id" class="px-3 py-2 rounded-full border text-sm hover:border-blue-500 inline-flex items-center gap-1.5" @click="confirmMoveToFolder(folder.id)"><span class="shrink-0" v-html="icon('folder', { size: 14 })" aria-hidden="true"></span> {{ folder.name }} ({{ folder.bookIds.length }}本)</button><span v-if="!shelf.folders.length" class="text-sm" style="color:var(--shelf-text-secondary)">暂无已建文件夹</span></div><div class="flex gap-2 border-t pt-4"><input id="folder-sheet-name" v-model="state.folderSheet.name" aria-label="新文件夹名称" class="flex-1 border rounded-lg px-3 py-2" placeholder="输入新文件夹名称..."><button class="rounded-lg bg-indigo-600 text-white px-3" @click="createFolderAndMove(state.folderSheet.name)">确认新建并移入</button></div></section></div>
    <div v-if="openFolder" class="fixed inset-0 flex items-center justify-center p-4 z-[55]" style="background:var(--shelf-scrim)" @click.self="closeFolderView">
      <div class="w-full max-w-3xl rounded-2xl p-5 max-h-[70vh] overflow-y-auto no-scrollbar pb-16" style="background:var(--shelf-bg-card);color:var(--shelf-text-primary)">
        <div class="flex items-center gap-3 mb-4">
          <h2 class="font-semibold text-lg flex-1 truncate"><span class="shrink-0" v-html="icon('folder', { size: 16 })" aria-hidden="true"></span> {{ openFolder.folder.name }} <span class="text-xs" style="color:var(--shelf-text-secondary)">共 {{ openFolder.books.length }} 本书</span></h2>
          <button class="text-sm border rounded-full px-3 py-1 inline-flex items-center gap-1.5" @click="renameFolder(openFolder.folder)"><span class="shrink-0" v-html="icon('penLine', { size: 14 })" aria-hidden="true"></span> 重命名</button><button class="text-sm text-red-500 border border-red-200 rounded-full px-3 py-1 inline-flex items-center gap-1.5" @click="dissolveFolder(openFolder.folder)"><span class="shrink-0" v-html="icon('trash', { size: 14 })" aria-hidden="true"></span> 解散文件夹</button><button class="text-sm inline-flex items-center justify-center" aria-label="关闭文件夹" title="关闭文件夹" @click="closeFolderView"><span class="shrink-0" v-html="icon('x', { size: 16 })" aria-hidden="true"></span></button>
        </div>
        <div class="grid gap-3" style="grid-template-columns:repeat(auto-fill,minmax(140px,1fr))">
          <div v-for="b in openFolder.books" :key="b.id" class="rounded-lg border p-2 cursor-pointer" style="border-color:var(--shelf-border-color)" @click="closeFolderView(); onCardClick(b)">
            <div class="relative aspect-[3/4] rounded overflow-hidden book-card-shadow" v-bind="b.vaultCoverHooks?.(b)" :style="b.coverImage ? {} : coverStyle(b)"><img v-if="b.coverImage" :src="b.coverImage" class="w-full h-full object-cover"><span class="absolute bottom-1 left-1 right-1 text-[10px] text-white font-bold truncate">{{ b.title }}</span><span class="absolute top-1 right-1 text-[9px] bg-black/50 text-white rounded px-1">{{ b.progress || 0 }}%</span></div><button class="text-xs mt-1 wr-shelf-accent inline-flex items-center gap-1.5" @click.stop="removeFromFolder([b.id])"><span class="shrink-0" v-html="icon('upload', { size: 12 })" aria-hidden="true"></span> 移出文件夹</button>
          </div>
        </div>
        <p v-if="!openFolder.books.length" class="text-sm" style="color:var(--shelf-text-secondary)">文件夹为空</p>
      </div>
    </div>

    <!-- 导入真书时确认是否合并到想读；所有候选只提示，不自动改写。 -->
    <div v-if="state.wishImportMerge?.open" class="fixed inset-0 z-[80] flex items-center justify-center p-4" style="background:var(--modal-scrim)" @click.self="closeWishImportMerge()">
      <section id="shelf-wish-import-merge" role="dialog" aria-modal="true" aria-labelledby="shelf-wish-import-merge-title" tabindex="-1" @keydown.esc.stop.prevent="closeWishImportMerge()" @keydown.tab="trapModalFocus($event)" @click.stop class="wr-shelf-dialog w-full max-w-lg rounded-2xl p-6 space-y-4 shadow-2xl" style="background:var(--shelf-bg-card);color:var(--shelf-text-primary)">
        <div class="flex items-start gap-3">
          <h2 id="shelf-wish-import-merge-title" class="font-bold flex-1">确认导入《{{ state.wishImportMerge.importedTitle }}》</h2>
          <button type="button" class="inline-flex items-center justify-center" aria-label="关闭并取消本次导入" @click="closeWishImportMerge()"><span class="shrink-0" v-html="icon('x', { size: 14 })" aria-hidden="true"></span></button>
        </div>
        <template v-if="!state.wishImportMerge.retrying">
          <p class="text-sm" style="color:var(--shelf-text-secondary)">发现可能对应的想读记录。只有选择“合并到这本想读”后，才会继承想读时间、标签和置顶状态。</p>
          <fieldset class="space-y-2">
            <legend class="text-xs font-bold mb-2">选择要合并的想读</legend>
            <label v-for="candidate in state.wishImportMerge.candidates" :key="candidate.wishId" class="flex items-start gap-2 rounded-xl border p-3 text-sm" style="border-color:var(--shelf-border-color)">
              <input type="radio" name="wish-import-candidate" :value="candidate.wishId" :checked="state.wishImportMerge.selectedWishId === candidate.wishId" @change="state.wishImportMerge.selectedWishId = candidate.wishId">
              <span class="min-w-0">
                <span class="block font-bold truncate">《{{ candidate.title }}》</span>
                <span class="block text-xs mt-1" style="color:var(--shelf-text-secondary)">{{ candidate.author || '作者未知' }} · {{ candidate.reason }}{{ candidate.authorConflict ? ' · 作者不一致' : '' }}</span>
              </span>
            </label>
          </fieldset>
        </template>
        <p v-else role="alert" class="text-sm rounded-xl border p-3" style="border-color:var(--shelf-border-color)">真书已导入，但想读状态尚未保存。{{ state.wishImportMerge.errorMessage }}</p>
        <div class="flex flex-wrap justify-end gap-2 border-t pt-4">
          <button type="button" class="wr-shelf-btn px-3 py-1.5 rounded-lg text-sm" @click="closeWishImportMerge()">{{ state.wishImportMerge.retrying ? '稍后处理' : '取消本次导入' }}</button>
          <button v-if="!state.wishImportMerge.retrying" id="wish-import-new" type="button" class="wr-shelf-btn px-3 py-1.5 rounded-lg text-sm" @click="importAsNewBook()">作为新书导入</button>
          <button v-if="!state.wishImportMerge.retrying" id="wish-import-merge-confirm" type="button" class="wr-shelf-btn px-3 py-1.5 rounded-lg text-sm" @click="mergeWishImport()">合并到这本想读</button>
          <button v-else id="wish-import-retry" type="button" class="wr-shelf-btn px-3 py-1.5 rounded-lg text-sm" @click="mergeWishImport()">重试保存想读状态</button>
        </div>
      </section>
    </div>

    <div v-if="state.noteEditorBookId" class="fixed inset-0 z-50 flex items-center justify-center p-4" style="background:var(--modal-scrim)" @click.self="closeNoteEditor">
      <section id="shelf-note-editor" role="dialog" aria-modal="true" aria-labelledby="shelf-note-editor-title" tabindex="-1" @keydown.esc.stop.prevent="closeNoteEditor()" @keydown.tab="trapModalFocus($event)" class="wr-shelf-dialog w-full max-w-2xl max-h-[80vh] overflow-y-auto rounded-2xl p-5 space-y-3" style="background:var(--shelf-bg-card)"><div class="flex justify-between"><h2 id="shelf-note-editor-title" class="font-bold inline-flex items-center gap-1.5"><span class="shrink-0" v-html="icon('penLine', { size: 16 })" aria-hidden="true"></span> 修改笔记 · {{ shelf.books.find(b=>b.id===state.noteEditorBookId)?.title }}</h2><button type="button" class="inline-flex items-center justify-center" aria-label="关闭" title="关闭" @click="closeNoteEditor"><span class="shrink-0" v-html="icon('x', { size: 16 })" aria-hidden="true"></span></button></div><div v-for="note in (shelf.books.find(b=>b.id===state.noteEditorBookId)?.notes || [])" :key="note.id" class="border rounded-xl p-3"><div class="text-sm">{{ note.quote }}</div><textarea class="wr-shelf-note-input w-full border rounded p-2 mt-2 text-sm" :aria-label="'补充想法：' + (note.quote || '划线')" :value="note.comment || ''" @change="updateNote(shelf.books.find(b=>b.id===state.noteEditorBookId), note, 'comment', $event.target.value)" placeholder="补充想法"></textarea><button class="text-xs text-red-500 mt-1" @click="deleteNoteFromEditor(shelf.books.find(b=>b.id===state.noteEditorBookId), note)">删除划线</button></div><button class="rounded-lg bg-indigo-600 text-white px-3 py-1 inline-flex items-center gap-1.5" @click="exportBook(shelf.books.find(b=>b.id===state.noteEditorBookId))"><span class="shrink-0" v-html="icon('download', { size: 14 })" aria-hidden="true"></span> 导出 Markdown 笔记</button></section>
    </div>
    <div v-if="state.tagEditorBookId" class="fixed inset-0 z-50 flex items-center justify-center p-4" style="background:var(--modal-scrim)" @click.self="closeTagEditor">
      <section id="shelf-tag-editor" role="dialog" aria-modal="true" aria-labelledby="shelf-tag-editor-title" tabindex="-1" @keydown.esc.stop.prevent="closeTagEditor()" @keydown.tab="trapModalFocus($event)" class="wr-shelf-dialog w-full max-w-md rounded-2xl p-5 space-y-3" style="background:var(--shelf-bg-card)"><h2 id="shelf-tag-editor-title" class="font-bold inline-flex items-center gap-1.5"><span class="shrink-0" v-html="icon('tag', { size: 16 })" aria-hidden="true"></span> 编辑标签</h2><div class="flex flex-wrap gap-2"><button v-for="tag in tagPresets" :key="tag" class="px-2 py-1 rounded-full border text-xs" @click="toggleTagPreset(tag)">{{ tag }}</button></div><input id="tag-editor-input" v-model="state.tagDraft" aria-label="自定义标签，逗号分隔" class="w-full border rounded px-2 py-1" placeholder="自定义标签，逗号分隔"><div class="flex justify-end gap-2"><button @click="closeTagEditor">取消</button><button class="bg-indigo-600 text-white rounded px-3 py-1" @click="saveTagEditor">保存</button></div></section>
    </div>

${bookDetailTemplate}

    <!-- 正文挂载引导浮层 -->
    <div v-if="mountBook" class="fixed inset-0 z-50 flex items-center justify-center p-4" style="background:var(--modal-scrim)" @click.self="closeMount"
         @dragover.prevent.stop="state.mountDrag = true" @dragleave.prevent.stop="state.mountDrag = false" @drop.prevent.stop="onMountDrop">
      <div class="w-full max-w-md rounded-2xl p-6 shadow-xl space-y-4" role="dialog" aria-modal="true" aria-label="挂载正文"
           style="background:var(--shelf-bg-card);color:var(--shelf-text-primary)">
        <h2 class="text-lg font-semibold">挂载正文</h2>
        <p class="text-sm" style="color:var(--shelf-text-secondary)">
          《{{ mountBook.title }}》{{ isWish(mountBook) ? '目前只是一条「想读」记录' : '的笔记与进度已通过云端同步到本机，但本机还没有正文' }}。
          请提供{{ isWish(mountBook) ? '这本书的电子书文件' : '同一份电子书文件（内容一致才能自动关联笔记）' }}。</p>
        <label class="flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed py-8 cursor-pointer text-sm text-center"
               :class="state.mountDrag ? 'border-indigo-500 bg-indigo-50 text-indigo-600' : ''"
               :style="state.mountDrag ? {} : {borderColor:'var(--shelf-border-color)'}">
          <span class="text-2xl inline-flex" v-html="icon('upload', { size: 24 })" aria-hidden="true"></span>
          <span>{{ state.mountDrag ? '松开以挂载' : '把文件拖到这里，或点击选取文件' }}</span>
          <span class="text-xs" style="color:var(--shelf-text-secondary)">EPUB / PDF / MOBI / AZW3 / TXT / MD / FB2</span>
          <input type="file" class="hidden" accept=".epub,.pdf,.mobi,.azw3,.txt,.md,.fb2" @change="onMountPick">
        </label>
        <div class="flex justify-end">
          <button class="px-4 py-1.5 rounded-lg border text-sm" style="border-color:var(--shelf-border-color)" @click="closeMount">取消</button>
        </div>
      </div>
    </div>

    <div v-if="state.dragOver" class="fixed inset-0 z-50 flex items-center justify-center bg-indigo-500/20 text-xl pointer-events-none">{{ desktopImportEnabled ? '桌面版请用导入按钮选择文件' : '松开以导入书籍' }}</div>
  </div>`;
