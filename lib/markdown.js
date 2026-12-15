/**
 * Gemini DOM -> Clean Obsidian Markdown Converter
 * Handles Gemini code blocks (<code-block>), GFM tables, KaTeX/math,
 * nested lists, blockquotes, links, images, and YAML frontmatter.
 */
(function (globalScope) {
  const NOISE_SELECTORS = [
    'script',
    'style',
    'noscript',
    'svg',
    'mat-icon',
    'mat-ripple',
    'mat-tooltip-component',
    'message-actions',
    'response-container-footer',
    'tts-control',
    'thumb-up-button',
    'thumb-down-button',
    'regenerate-button',
    'modify-response-button',
    'share-button',
    'copy-button',
    'sources-carousel-inline',
    '.cdk-visually-hidden',
    '.visually-hidden',
    '[aria-hidden="true"]:not(.katex):not(.katex-html)',
    'button',
    '[role="button"]:not(a)'
  ].join(',');

  const CODE_HEADER_NOISE = /^(copy code|copy|copied|run code|run|复制代码|复制|已复制|运行|use code with caution\.?)$/i;

  function pickFence(codeText) {
    let maxTicks = 2;
    const matches = String(codeText || '').match(/`+/g);
    if (matches) {
      for (const m of matches) {
        if (m.length > maxTicks) maxTicks = m.length;
      }
    }
    return '`'.repeat(Math.max(3, maxTicks + 1));
  }

  function extractCodeBlock(el) {
    let lang = '';

    // 1. Check Gemini's code-block header decoration
    const headerCandidates = el.querySelectorAll(
      '.code-block-decoration span, [data-test-id="code-block-language"], .code-header span'
    );
    for (const span of headerCandidates) {
      const txt = (span.textContent || '').trim();
      if (txt && txt.length <= 32 && !CODE_HEADER_NOISE.test(txt)) {
        lang = txt.toLowerCase();
        break;
      }
    }

    // 2. Fallback: class="language-xxx" or "hljs language-xxx"
    if (!lang) {
      const codeNode = el.querySelector('code[class], pre[class]');
      if (codeNode) {
        const cls = codeNode.className || '';
        const m = cls.match(/(?:language|lang)-([a-zA-Z0-9_+#.-]+)/i);
        if (m) lang = m[1].toLowerCase();
      }
    }

    const codeTarget = el.querySelector('pre code') || el.querySelector('pre') || el.querySelector('code') || el;
    let rawCode = (codeTarget.textContent || '').replace(/\u00a0/g, ' ');
    rawCode = rawCode.replace(/^\n+/, '').replace(/\s+$/, '');

    const fence = pickFence(rawCode);
    return `\n\n${fence}${lang}\n${rawCode}\n${fence}\n\n`;
  }

  function extractMath(el) {
    let tex = el.getAttribute?.('data-math') || '';
    if (!tex) {
      const ann = el.querySelector?.('annotation[encoding="application/x-tex"]');
      if (ann) tex = ann.textContent || '';
    }
    tex = tex.trim();
    if (!tex) return '';

    const isBlock =
      el.classList?.contains('math-block') ||
      el.classList?.contains('katex-display') ||
      Boolean(el.querySelector?.('.katex-display')) ||
      el.tagName === 'DIV';

    if (isBlock) {
      return `\n\n$$\n${tex}\n$$\n\n`;
    }
    return `$${tex}$`;
  }

  function escapeTableCell(md) {
    return md
      .trim()
      .replace(/\|/g, '\\|')
      .replace(/\r?\n+/g, '<br>');
  }

  function convertTable(tableEl, ctx) {
    const rows = Array.from(tableEl.querySelectorAll('tr'));
    if (rows.length === 0) return '';

    const matrix = [];
    let maxCols = 0;

    for (const tr of rows) {
      const cells = Array.from(tr.children).filter(
        (c) => c.tagName === 'TH' || c.tagName === 'TD'
      );
      if (cells.length === 0) continue;
      const rowValues = cells.map((cell) =>
        escapeTableCell(convertChildren(cell, { ...ctx, inTable: true }))
      );
      if (rowValues.length > maxCols) maxCols = rowValues.length;
      matrix.push(rowValues);
    }

    if (matrix.length === 0 || maxCols === 0) return '';

    for (const r of matrix) {
      while (r.length < maxCols) r.push('');
    }

    const lines = [];
    lines.push(`| ${matrix[0].join(' | ')} |`);
    lines.push(`| ${Array(maxCols).fill('---').join(' | ')} |`);
    for (let i = 1; i < matrix.length; i++) {
      lines.push(`| ${matrix[i].join(' | ')} |`);
    }

    return `\n\n${lines.join('\n')}\n\n`;
  }

  function wrapInlineMarker(text, marker) {
    if (!text) return '';
    const leadMatch = text.match(/^\s+/);
    const trailMatch = text.match(/\s+$/);
    const lead = leadMatch ? leadMatch[0] : '';
    const trail = trailMatch ? trailMatch[0] : '';
    const core = text.trim();
    if (!core) return text;
    return `${lead}${marker}${core}${marker}${trail}`;
  }

  function wrapInlineCode(text) {
    const clean = String(text || '').replace(/\u00a0/g, ' ').replace(/\r?\n/g, ' ');
    if (!clean) return '';
    if (!clean.includes('`')) return `\`${clean}\``;
    let ticks = '``';
    while (clean.includes(ticks)) ticks += '`';
    const pad = clean.startsWith('`') || clean.endsWith('`') ? ' ' : '';
    return `${ticks}${pad}${clean}${pad}${ticks}`;
  }

  function convertList(listEl, ctx) {
    const ordered = listEl.tagName === 'OL';
    const start = ordered ? parseInt(listEl.getAttribute('start') || '1', 10) || 1 : 1;
    const depth = ctx.listDepth || 0;
    const indent = '  '.repeat(depth);

    const items = Array.from(listEl.children).filter((c) => c.tagName === 'LI');
    const lines = [];

    items.forEach((li, idx) => {
      const bullet = ordered ? `${start + idx}. ` : '- ';
      const childParts = [];
      const nestedLists = [];

      for (const child of Array.from(li.childNodes)) {
        if (
          child.nodeType === Node.ELEMENT_NODE &&
          (child.tagName === 'UL' || child.tagName === 'OL')
        ) {
          nestedLists.push(convertList(child, { ...ctx, listDepth: depth + 1 }).trimEnd());
        } else {
          childParts.push(convertNode(child, { ...ctx, listDepth: depth + 1 }));
        }
      }

      const mainText = childParts
        .join('')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .split('\n')
        .map((line, lineIdx) => (lineIdx === 0 ? line : `${indent}  ${line}`))
        .join('\n');

      let entry = `${indent}${bullet}${mainText}`;
      if (nestedLists.length > 0) {
        entry += '\n' + nestedLists.map((nl) => nl.replace(/^\n+/, '')).join('\n');
      }
      lines.push(entry);
    });

    const block = lines.join('\n');
    return depth === 0 ? `\n\n${block}\n\n` : `\n${block}`;
  }

  function convertChildren(el, ctx) {
    let out = '';
    for (const child of Array.from(el.childNodes)) {
      out += convertNode(child, ctx);
    }
    return out;
  }

  function convertNode(node, ctx = {}) {
    if (!node) return '';

    if (node.nodeType === Node.TEXT_NODE) {
      let text = node.nodeValue || '';
      text = text.replace(/\u00a0/g, ' ');
      if (!ctx.inPre) {
        text = text.replace(/[ \t\r\n]+/g, ' ');
      }
      return text;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const tag = node.tagName.toUpperCase();

    // Math / KaTeX checks before generic tag handling
    if (
      node.hasAttribute('data-math') ||
      node.classList.contains('math-inline') ||
      node.classList.contains('math-block') ||
      node.classList.contains('katex') ||
      node.classList.contains('katex-display')
    ) {
      const mathMd = extractMath(node);
      if (mathMd) return mathMd;
    }

    // Gemini custom <code-block> or <pre>
    if (
      tag === 'CODE-BLOCK' ||
      tag === 'PRE' ||
      node.classList.contains('code-block')
    ) {
      return extractCodeBlock(node);
    }

    if (tag === 'TABLE') {
      return convertTable(node, ctx);
    }

    if (tag === 'UL' || tag === 'OL') {
      return convertList(node, ctx);
    }

    if (tag === 'BR') {
      return ctx.inTable ? '<br>' : '\n';
    }

    if (tag === 'HR') {
      return '\n\n---\n\n';
    }

    if (/^H[1-6]$/.test(tag)) {
      const level = parseInt(tag[1], 10);
      const headingText = convertChildren(node, ctx).replace(/\s+/g, ' ').trim();
      if (!headingText) return '';
      // Shift headings inside responses by +1 if using ## speaker headers? Keep original or minimum ### if h1/h2 collides, actually preserving semantic level or >=3 is clean; let's preserve exact markdown headings cleanly
      return `\n\n${'#'.repeat(level)} ${headingText}\n\n`;
    }

    if (tag === 'P') {
      const content = convertChildren(node, ctx).trim();
      return content ? `\n\n${content}\n\n` : '';
    }

    if (tag === 'BLOCKQUOTE') {
      const inner = normalizeMarkdownBody(convertChildren(node, ctx));
      if (!inner) return '';
      const quoted = inner
        .split('\n')
        .map((line) => (line.trim() ? `> ${line}` : '>'))
        .join('\n');
      return `\n\n${quoted}\n\n`;
    }

    if (tag === 'STRONG' || tag === 'B') {
      return wrapInlineMarker(convertChildren(node, ctx), '**');
    }

    if (tag === 'EM' || tag === 'I') {
      return wrapInlineMarker(convertChildren(node, ctx), '*');
    }

    if (tag === 'DEL' || tag === 'S' || tag === 'STRIKE') {
      return wrapInlineMarker(convertChildren(node, ctx), '~~');
    }

    if (tag === 'CODE') {
      return wrapInlineCode(node.textContent || '');
    }

    if (tag === 'A') {
      const rawHref = node.getAttribute('href') || '';
      const label = convertChildren(node, ctx).replace(/\s+/g, ' ').trim();
      if (!rawHref || rawHref.startsWith('javascript:')) {
        return label;
      }
      let resolved = rawHref;
      try {
        resolved = new URL(rawHref, location.origin).href;
      } catch (_) {}
      return `[${label || resolved}](${resolved})`;
    }

    if (tag === 'IMG') {
      const src = node.getAttribute('src') || '';
      if (!src || src.startsWith('data:image/svg')) return '';
      const alt = (node.getAttribute('alt') || 'image').replace(/[\[\]\r\n]/g, ' ').trim();
      return `\n\n![${alt}](${src})\n\n`;
    }

    // Block-like containers
    const isBlockDiv =
      tag === 'DIV' ||
      tag === 'SECTION' ||
      tag === 'ARTICLE' ||
      tag === 'MESSAGE-CONTENT';

    const inner = convertChildren(node, ctx);
    if (isBlockDiv && !ctx.inTable) {
      return inner;
    }
    return inner;
  }

  function normalizeMarkdownBody(raw) {
    return String(raw || '')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function htmlElementToMarkdown(sourceEl) {
    if (!sourceEl) return '';
    const clone = sourceEl.cloneNode(true);

    // Strip UI chrome / noisy buttons / icons from clone
    const noisyNodes = clone.querySelectorAll(NOISE_SELECTORS);
    for (const n of noisyNodes) {
      n.remove();
    }

    // Also remove model-thoughts if nested inside model-response body (extracted separately)
    for (const t of clone.querySelectorAll('model-thoughts, [data-test-id="model-thoughts"]')) {
      t.remove();
    }

    const md = convertNode(clone, { listDepth: 0, inPre: false, inTable: false });
    return normalizeMarkdownBody(md);
  }

  function escapeYamlString(str) {
    const clean = String(str ?? '').replace(/\r?\n/g, ' ').trim();
    return `"${clean.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }

  function formatLocalTimestamp(date = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
      date.getHours()
    )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function sanitizeFilenameSegment(input, maxLen = 90) {
    const cleaned = String(input || 'Untitled')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/g, '');
    return (cleaned || 'Untitled').slice(0, maxLen).replace(/[. ]+$/g, '') || 'Untitled';
  }

  function formatChatFilename(pattern, meta, now = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const datetimeStr = `${dateStr}_${pad(now.getHours())}${pad(now.getMinutes())}`;
    const safeTitle = sanitizeFilenameSegment(meta.title || 'Gemini Chat', 85);
    const safeId = sanitizeFilenameSegment(meta.id || 'current', 24);

    const tpl = String(pattern || '{date}_{title}').trim() || '{date}_{title}';
    let result = tpl
      .replace(/\{datetime\}/gi, datetimeStr)
      .replace(/\{date\}/gi, dateStr)
      .replace(/\{title\}/gi, safeTitle)
      .replace(/\{id\}/gi, safeId);

    result = sanitizeFilenameSegment(result, 130);
    if (!result.toLowerCase().endsWith('.md')) {
      result += '.md';
    }
    return result;
  }

  function buildConversationMarkdown(chatData, settings = {}) {
    const {
      includeFrontmatter = true,
      includeThinking = false,
      headingStyle = 'h2'
    } = settings;

    const now = new Date();
    const exportedAt = formatLocalTimestamp(now);
    const title = (chatData.title || 'Untitled Gemini Chat').trim();
    const turns = Array.isArray(chatData.turns) ? chatData.turns : [];

    const parts = [];

    if (includeFrontmatter) {
      const fm = [
        '---',
        `title: ${escapeYamlString(title)}`,
        `id: ${escapeYamlString(chatData.id || '')}`,
        `url: ${escapeYamlString(chatData.url || '')}`,
        'source: gemini',
        `messages: ${turns.length}`,
        `exported_at: ${escapeYamlString(exportedAt)}`
      ];
      if (chatData.gemId) {
        fm.push(`gem: ${escapeYamlString(chatData.gemId)}`);
      }
      fm.push('tags:', '  - gemini-chat', '---', '');
      parts.push(fm.join('\n'));
    }

    parts.push(`# ${title}\n`);

    turns.forEach((turn, idx) => {
      const isUser = turn.role === 'user';
      const body = (turn.markdown || '').trim();
      if (!body && !turn.thinking) return;

      if (idx > 0) {
        parts.push('\n---\n');
      }

      if (headingStyle === 'h1') {
        parts.push(`# ${isUser ? 'You' : 'Gemini'}\n`);
        if (!isUser && includeThinking && turn.thinking) {
          parts.push(formatThinkingCallout(turn.thinking) + '\n');
        }
        parts.push(body + '\n');
      } else if (headingStyle === 'callout' && isUser) {
        const calloutLines = body
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n');
        parts.push(`> [!question]+ You\n${calloutLines}\n`);
      } else {
        parts.push(`## ${isUser ? 'You' : 'Gemini'}\n`);
        if (!isUser && includeThinking && turn.thinking) {
          parts.push(formatThinkingCallout(turn.thinking) + '\n');
        }
        parts.push(body + '\n');
      }
    });

    return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  }

  function formatThinkingCallout(thinkingMd) {
    const lines = String(thinkingMd || '')
      .trim()
      .split('\n')
      .map((l) => (l.trim() ? `> ${l}` : '>'))
      .join('\n');
    return `> [!abstract]- Gemini 思考过程\n${lines}\n`;
  }

  globalScope.GeminiMarkdown = {
    htmlElementToMarkdown,
    buildConversationMarkdown,
    formatChatFilename,
    sanitizeFilenameSegment,
    formatLocalTimestamp
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
