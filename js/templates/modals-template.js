/**
 * @module templates/modals-template
 * @description 书籍详情、全局设置弹窗与全局提示模板。
 */

import { SETTINGS_MODAL_TEMPLATE } from './settings-templates.js';

export const bookDetailTemplate = /* html */ `\
    <!-- 书籍详情抽屉（居中） -->
    <div v-if="detailBook" class="fixed inset-0 z-50 flex items-center justify-center p-4" style="background:var(--modal-scrim)" @click.self="closeDetail">
      <div class="w-full max-w-md rounded-2xl p-6 shadow-xl" role="dialog" aria-modal="true" aria-label="书籍详情"
           style="background:var(--shelf-bg-card);color:var(--shelf-text-primary)">
        <div class="flex items-start gap-4">
          <div class="book-spine-effect relative w-28 shrink-0 self-start rounded-lg overflow-hidden p-3 pl-5 text-white text-sm font-semibold flex items-end"
               style="aspect-ratio:3/4" v-bind="detailBook.vaultCoverHooks?.(detailBook)" :style="detailBook.coverImage ? {} : coverStyle(detailBook)">
            <img v-if="detailBook.coverImage" :src="detailBook.coverImage" :alt="detailBook.title" class="absolute inset-0 w-full h-full object-cover">
            <span v-else class="w-full" style="display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere;word-break:break-word">{{ detailBook.title }}</span>
          </div>
          <div class="min-w-0 flex-1 flex flex-col space-y-1.5 text-sm">
            <h2 class="text-lg font-semibold leading-snug line-clamp-2 break-words">{{ detailBook.title }}</h2>
            <p style="color:var(--shelf-text-secondary)">{{ detailBook.author || '未知作者' }}</p>
            <p class="inline-flex items-center gap-1.5"><span class="shrink-0" v-html="icon('clock')" aria-hidden="true"></span> 累计阅读时长：{{ formatMinutes(detailBook.readMinutes) }}</p>
            <p class="inline-flex items-center gap-1.5"><span class="shrink-0" v-html="icon('bookOpen')" aria-hidden="true"></span> 当前章节：{{ chapterLabel(detailBook) }}</p>
            <p class="inline-flex items-center gap-1.5"><span class="shrink-0" v-html="icon('chartLine')" aria-hidden="true"></span> 阅读进度：{{ detailBook.progress || 0 }}%</p>
            <p class="inline-flex items-center gap-1.5"><span class="shrink-0" v-html="icon('penLine')" aria-hidden="true"></span> 笔记：{{ noteCount(detailBook) }} 条</p>
          </div>
        </div>
        <div class="mt-4 h-2 rounded" style="background:var(--shelf-border-color)">
          <div class="h-2 rounded bg-indigo-500" :style="{width: Math.min(100, detailBook.progress || 0) + '%'}"></div></div>
        <div class="mt-5 flex justify-end gap-2">
          <button class="px-4 py-1.5 rounded-lg border text-sm" style="border-color:var(--shelf-border-color)" @click="closeDetail">关闭</button>
          <button class="px-4 py-1.5 rounded-lg bg-indigo-600 text-white text-sm inline-flex items-center gap-1.5" @click="continueReading(detailBook)"><span class="shrink-0" v-html="icon('bookOpen')" aria-hidden="true"></span> 进入阅读</button>
        </div>
      </div>
    </div>`;

export const modalsTemplate = /* html */ `\
  ${SETTINGS_MODAL_TEMPLATE}

  <div v-if="state.toast" class="fixed top-4 left-1/2 -translate-x-1/2 z-[60] px-4 py-2 rounded-lg shadow-lg bg-gray-900 text-white text-sm">{{ state.toast }}</div>`;
