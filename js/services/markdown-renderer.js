/**
 * @module services/markdown-renderer
 * @description AI 伴读回复的最小 Markdown 渲染器（纯函数、零依赖、无构建）。
 *
 * 设计思想：
 *   - 安全第一：先整体 HTML 转义，再还原本模块自产的白名单标签，杜绝 XSS；
 *   - 覆盖面：AI 回复高频语法——标题(#~######)、**加粗**、*斜体*、`行内代码`、
 *     ```围栏代码块```、无序/有序列表、> 引用、--- 分隔线、段落换行；
 *   - 表格等复杂语法不在支持范围，保持纯文本原样输出（已转义，不裸奔）。
 *
 * 纯函数模块：零 DOM、零存储、零网络依赖，可被 Node 原生 import 直接驱动自测。
 */

import { escapeHtml } from '../core/format-utils.js';

const STREAM_CARET = '<span class="ai-md-caret">▍</span>';

/** 行内语法渲染：先转义并提取行内代码占位，再还原 strong / em，最后回填代码段。 */
function renderInline(text) {
  let s = escapeHtml(text);
  const codeSegments = [];
  s = s.replace(/`([^`]+)`/g, (_, code) => {
    const placeholder = `\u0000<${codeSegments.length}>\u0000`;
    codeSegments.push(`<code>${code}</code>`);
    return placeholder;
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  return s.replace(/\u0000<(\d+)>\u0000/g, (_, index) => codeSegments[Number(index)]);
}

/**
 * 把 AI 伴读回复文本渲染为可直接用于 v-html 的安全 HTML。
 *
 * @param {string} markdown 原始 Markdown 文本（可能仍处于流式输出中）
 * @param {boolean} [streaming] 流式输出中时在末尾追加打字光标
 * @returns {string} 安全 HTML
 */
export function renderAssistantMarkdown(markdown, streaming = false) {
  const text = String(markdown ?? '').replace(/\r\n?/g, '\n');
  return renderBlocks(text) + (streaming ? STREAM_CARET : '');
}

/**
 * 为当前会话创建渲染缓存，复用历史 HTML 和流式回复中已封闭的块。
 * @returns {(markdown: string, streaming?: boolean) => string} 与无缓存入口输出相同的安全 HTML。
 */
export function createAssistantMarkdownRenderer() {
  const completed = new Map();
  let stableLength = 0;
  let stableHtml = '';
  let previousStream = null;

  return (markdown, streaming = false) => {
    const source = String(markdown ?? '');
    if (!streaming && completed.has(source)) return completed.get(source);
    if (streaming && previousStream?.source === source) return previousStream.html;

    const text = source.replace(/\r\n?/g, '\n');
    const canReusePrefix = previousStream && text.startsWith(previousStream.text);
    if (!streaming) {
      let html;
      if (canReusePrefix && text === previousStream.text) html = previousStream.html.slice(0, -STREAM_CARET.length);
      else if (canReusePrefix) html = stableHtml + renderBlocks(text.slice(stableLength));
      else html = renderBlocks(text);
      completed.set(source, html);
      return html;
    }
    if (!canReusePrefix) {
      stableLength = 0;
      stableHtml = '';
    }
    const prefix = stableHtml;
    const tail = text.slice(stableLength);
    const html = prefix + renderBlocks(tail, (lines, blocks, endLine, count) => {
      stableLength += lines.slice(0, endLine).join('\n').length + 1;
      stableHtml += blocks.slice(0, count).join('');
    }) + STREAM_CARET;
    previousStream = { source, text, html };
    return html;
  };
}

/** 解析完整行序列，可返回未来追加文本也不会改变的块前缀。 */
function renderBlocks(text, onStablePrefix) {
  const lines = text.split('\n');
  const blocks = [];
  let paragraph = [];
  let stableEnd = 0;
  let stableCount = 0;

  const appendBlock = (html, endLine) => {
    blocks.push(html);
    // 最后一行仍可续写，留作下一帧的解析上下文（分隔行也可能变成列表项等）。
    if (endLine < lines.length - 1) {
      stableEnd = endLine;
      stableCount = blocks.length;
    }
  };

  const flushParagraph = endLine => {
    if (paragraph.length) {
      appendBlock(`<p>${paragraph.map(renderInline).join('<br>')}</p>`, endLine);
      paragraph = [];
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // 围栏代码块：整段转义进 <pre><code>，流式中未闭合围栏按开围栏容错到结尾
    if (/^\s*```/.test(line)) {
      flushParagraph(i);
      const code = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        code.push(lines[i]);
        i += 1;
      }
      i += 1;
      appendBlock(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`, i);
      continue;
    }

    // ATX 标题（# ~ ######）：契约要求渲染为加粗行
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      flushParagraph(i);
      appendBlock(`<p class="ai-md-heading"><strong>${renderInline(heading[1])}</strong></p>`, i + 1);
      i += 1;
      continue;
    }

    // 无序列表（- / * / +）
    if (/^\s*[-*+]\s+/.test(line)) {
      flushParagraph(i);
      const items = [];
      while (i < lines.length) {
        const item = lines[i].match(/^\s*[-*+]\s+(.*)$/);
        if (!item) break;
        items.push(`<li>${renderInline(item[1])}</li>`);
        i += 1;
      }
      appendBlock(`<ul>${items.join('')}</ul>`, i);
      continue;
    }

    // 有序列表（1. / 1、 / 1)）
    if (/^\s*\d+[.、)]\s+/.test(line)) {
      flushParagraph(i);
      const items = [];
      while (i < lines.length) {
        const item = lines[i].match(/^\s*\d+[.、)]\s+(.*)$/);
        if (!item) break;
        items.push(`<li>${renderInline(item[1])}</li>`);
        i += 1;
      }
      appendBlock(`<ol>${items.join('')}</ol>`, i);
      continue;
    }

    // 引用块（> 行连续归组）
    if (/^\s*>\s?/.test(line)) {
      flushParagraph(i);
      const quotes = [];
      while (i < lines.length) {
        const quote = lines[i].match(/^\s*>\s?(.*)$/);
        if (!quote) break;
        quotes.push(quote[1]);
        i += 1;
      }
      appendBlock(`<blockquote class="ai-md-quote">${quotes.map(renderInline).join('<br>')}</blockquote>`, i);
      continue;
    }

    // 水平分隔线（--- / ***）
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      flushParagraph(i);
      appendBlock('<hr class="ai-md-hr">', i + 1);
      i += 1;
      continue;
    }

    // 空行收束段落
    if (line.trim() === '') {
      flushParagraph(i);
      i += 1;
      continue;
    }

    paragraph.push(line);
    i += 1;
  }
  flushParagraph(i);

  if (stableCount > 0) onStablePrefix?.(lines, blocks, stableEnd, stableCount);
  return blocks.join('');
}
