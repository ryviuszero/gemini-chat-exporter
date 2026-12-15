/**
 * Gemini Chat Exporter - Content Script v1.1.0 (https://gemini.google.com/*)
 * Handles:
 * 1. Full history discovery via Gemini's native `MaZiqc` batchexecute pagination RPC
 *    (immune to background-tab IntersectionObserver throttling, fetches 100s/1000s of chats in seconds)
 * 2. Fixed real-scrollable DOM sidebar scroller as secondary/enrichment engine
 * 3. Extracting current conversation (auto-scrolling lazy-loaded chat top if needed)
 * 4. Fast SPA sidebar switching + URL fallback for batch export
 */
(function () {
  const CONTENT_VERSION = '1.3.3';

  if (window.__GEMINI_EXPORTER_VERSION__ === CONTENT_VERSION) return;
  if (typeof window.__GEMINI_EXPORTER_CLEANUP__ === 'function') {
    try {
      window.__GEMINI_EXPORTER_CLEANUP__();
    } catch (_) {}
  }
  window.__GEMINI_EXPORTER_VERSION__ = CONTENT_VERSION;

  let abortScanRequested = false;
  let cachedWizTokens = null;
  let cachedRpcEndpoint = '';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function notifyScanProgress(detail) {
    try {
      chrome.runtime.sendMessage({ type: 'SCAN_PROGRESS', ...detail }).catch(() => {});
    } catch (_) {}
  }

  function getAccountPrefix() {
    const m = location.pathname.match(/^(\/u\/\d+)/);
    return m ? m[1] : '';
  }

  function parseRouteInfo(urlString = location.href) {
    try {
      const u = new URL(urlString, location.origin);
      const gemMatch = u.pathname.match(/^(?:\/u\/\d+)?\/gem\/([^/?#]+)(?:\/([a-zA-Z0-9_-]{8,}))?/);
      if (gemMatch) {
        return {
          id: gemMatch[2] || '',
          gemId: gemMatch[1] || '',
          isGem: true,
          url: u.href
        };
      }
      const appMatch = u.pathname.match(/^(?:\/u\/\d+)?\/app\/([a-zA-Z0-9_-]{8,})/);
      if (appMatch) {
        return {
          id: appMatch[1],
          gemId: '',
          isGem: false,
          url: u.href
        };
      }
    } catch (_) {}
    return { id: '', gemId: '', isGem: false, url: urlString };
  }

  // ============================================================================
  // Engine 1: Native `MaZiqc` batchexecute Paginated History Discovery
  // ============================================================================

  function resolveWizTokens(passed = {}) {
    let at = passed.at || '';
    let bl = passed.bl || '';
    let fsid = passed.fsid || '';
    const hl = passed.hl || document.documentElement?.lang || navigator.language || 'zh-CN';

    if (!at || !bl) {
      const scripts = document.querySelectorAll('script');
      for (const s of scripts) {
        const txt = s.textContent || '';
        if (!txt.includes('SNlM0e') && !txt.includes('cfb2h')) continue;
        if (!at) {
          const mAt = txt.match(/"SNlM0e"\s*:\s*"([^"]+)"/);
          if (mAt) at = mAt[1];
        }
        if (!bl) {
          const mBl = txt.match(/"cfb2h"\s*:\s*"([^"]+)"/);
          if (mBl) bl = mBl[1];
        }
        if (!fsid) {
          const mSid = txt.match(/"FdrFJe"\s*:\s*"([^"]+)"/);
          if (mSid) fsid = mSid[1];
        }
        if (at && bl) break;
      }
    }

    if (at) {
      cachedWizTokens = { at, bl, fsid, hl };
    } else if (cachedWizTokens?.at) {
      return cachedWizTokens;
    }

    return { at, bl, fsid, hl };
  }

  function scanTopLevelJsonArrays(rawText) {
    const cleaned = String(rawText || '').replace(/^\)\]\}'\s*/, '');
    const arrays = [];
    let i = 0;
    const len = cleaned.length;

    while (i < len) {
      const start = cleaned.indexOf('[', i);
      if (start === -1) break;

      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = -1;

      for (let j = start; j < len; j++) {
        const ch = cleaned[j];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
        } else {
          if (ch === '"') {
            inString = true;
          } else if (ch === '[') {
            depth++;
          } else if (ch === ']') {
            depth--;
            if (depth === 0) {
              end = j;
              break;
            }
          }
        }
      }

      if (end !== -1) {
        const slice = cleaned.slice(start, end + 1);
        try {
          arrays.push(JSON.parse(slice));
        } catch (_) {}
        i = end + 1;
      } else {
        break;
      }
    }

    return arrays;
  }

  function extractWrbPayloads(outerArrays, rpcId) {
    const payloads = [];

    function walk(node) {
      if (!Array.isArray(node)) return;
      if (node[0] === 'wrb.fr' && node[1] === rpcId && typeof node[2] === 'string') {
        try {
          payloads.push(JSON.parse(node[2]));
        } catch (_) {}
        return;
      }
      for (const child of node) {
        if (Array.isArray(child)) walk(child);
      }
    }

    for (const arr of outerArrays) {
      walk(arr);
    }
    return payloads;
  }

  function extractTimestampMsFromRow(row) {
    for (let i = 2; i < Math.min(row.length, 10); i++) {
      const val = row[i];
      if (
        Array.isArray(val) &&
        typeof val[0] === 'number' &&
        val[0] > 1650000000 &&
        val[0] < 2200000000
      ) {
        return val[0] * 1000;
      }
    }
    return 0;
  }

  function parseMaZiqcPayload(inner) {
    if (!Array.isArray(inner)) return { items: [], nextCursor: '' };

    const prefix = getAccountPrefix();
    const items = [];
    const seenInPage = new Set();

    function collectChatRows(node, depth = 0) {
      if (!Array.isArray(node) || depth > 6) return;

      // Detect a single conversation row: ["c_<id>", "<title>", ...]
      if (
        typeof node[0] === 'string' &&
        /^c_[a-zA-Z0-9_-]{6,}$/.test(node[0]) &&
        (typeof node[1] === 'string' || node[1] === null || node[1] === undefined)
      ) {
        const id = node[0].slice(2);
        if (!seenInPage.has(id)) {
          seenInPage.add(id);
          const title =
            typeof node[1] === 'string' && node[1].trim()
              ? node[1].trim()
              : '未命名对话';
          const updatedAtMs = extractTimestampMsFromRow(node);
          items.push({
            id,
            title,
            url: `${location.origin}${prefix}/app/${id}`,
            isGem: false,
            gemId: '',
            updatedAtMs
          });
        }
        return;
      }

      for (const child of node) {
        if (Array.isArray(child)) {
          collectChatRows(child, depth + 1);
        }
      }
    }

    collectChatRows(inner, 0);

    // Extract pagination cursor token (typically at inner[1], or inner[0][1] if wrapped)
    let nextCursor = '';
    const isCursorCandidate = (v) =>
      typeof v === 'string' && v.length >= 4 && !v.startsWith('c_');

    if (isCursorCandidate(inner[1])) {
      nextCursor = inner[1];
    } else {
      for (const entry of inner) {
        if (isCursorCandidate(entry)) {
          nextCursor = entry;
          break;
        }
      }
      if (!nextCursor && Array.isArray(inner[0]) && isCursorCandidate(inner[0][1])) {
        nextCursor = inner[0][1];
      }
    }

    return { items, nextCursor };
  }

  async function callMaZiqcSinglePage(endpoint, tokens, argsArray) {
    const prefix = getAccountPrefix();
    const params = new URLSearchParams();
    params.set('rpcids', 'MaZiqc');
    params.set('source-path', `${prefix}/app`);
    if (tokens.bl) params.set('bl', tokens.bl);
    if (tokens.fsid) params.set('f.sid', tokens.fsid);
    if (tokens.hl) params.set('hl', tokens.hl);
    params.set('_reqid', String(100000 + Math.floor(Math.random() * 899999)));
    params.set('rt', 'c');

    const fReq = JSON.stringify([[['MaZiqc', JSON.stringify(argsArray), null, 'generic']]]);
    const body = new URLSearchParams();
    body.set('f.req', fReq);
    if (tokens.at) body.set('at', tokens.at);

    const resp = await fetch(`${endpoint}?${params.toString()}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'X-Same-Domain': '1'
      },
      body: body.toString()
    });

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }

    const rawText = await resp.text();
    const outer = scanTopLevelJsonArrays(rawText);
    const payloads = extractWrbPayloads(outer, 'MaZiqc');
    if (payloads.length === 0) {
      return null;
    }

    // Merge all wrb.fr frames in case Google splits pinned & recent into separate frames
    const mergedItems = [];
    const seenIds = new Set();
    let nextCursor = '';
    for (const p of payloads) {
      const parsed = parseMaZiqcPayload(p);
      for (const it of parsed.items) {
        if (!seenIds.has(it.id)) {
          seenIds.add(it.id);
          mergedItems.push(it);
        }
      }
      if (!nextCursor && parsed.nextCursor) {
        nextCursor = parsed.nextCursor;
      }
    }
    return { items: mergedItems, nextCursor };
  }

  async function fetchAllChatsViaRpc(wizTokens = {}, maxPages = 250) {
    const tokens = resolveWizTokens(wizTokens);
    if (!tokens.at) {
      return { ok: false, reason: '未获取到页面会话令牌 SNlM0e', chats: [] };
    }

    const prefix = getAccountPrefix();
    const endpoints = [
      `${location.origin}${prefix}/_/BardChatUi/data/batchexecute`,
      `${location.origin}${prefix}/_/BardFrontendUi/data/batchexecute`
    ];

    const firstPageArgsVariants = [
      { size: 20, args: [20, null, [0, null, 1]] },
      { size: 20, args: [20, '', [0, null, 1]] },
      { size: 13, args: [13, null, [0, null, 1]] },
      { size: 50, args: [50, null, [0, null, 1]] }
    ];

    let workingEndpoint = '';
    let workingSize = 20;
    let firstPageResult = null;

    outerProbe: for (const ep of endpoints) {
      for (const variant of firstPageArgsVariants) {
        if (abortScanRequested) break outerProbe;
        try {
          const parsed = await callMaZiqcSinglePage(ep, tokens, variant.args);
          if (parsed && (parsed.items.length > 0 || parsed.nextCursor)) {
            workingEndpoint = ep;
            cachedRpcEndpoint = ep;
            workingSize = variant.size;
            firstPageResult = parsed;
            break outerProbe;
          }
        } catch (_) {}
      }
    }

    if (!firstPageResult || !workingEndpoint) {
      return { ok: false, reason: 'MaZiqc 分页接口未返回有效列表', chats: [] };
    }

    const rpcMap = new Map();

    // Helper to paginate any MaZiqc filter bucket completely without stopping early on sparse/empty pages
    const paginateBucket = async (filterSuffix, initialRes = null, isPinned = false) => {
      let pageRes = initialRes;
      let pageNum = 1;
      if (!pageRes) {
        try {
          const args = filterSuffix === undefined
            ? [50, null]
            : [workingSize, null, filterSuffix];
          pageRes = await callMaZiqcSinglePage(workingEndpoint, tokens, args);
        } catch (_) {
          return;
        }
      }
      if (!pageRes) return;

      for (const item of pageRes.items) {
        if (!rpcMap.has(item.id)) {
          rpcMap.set(item.id, { ...item, pinned: isPinned, order: rpcMap.size });
        }
      }

      notifyScanProgress({
        mode: 'rpc',
        page: pageNum,
        count: rpcMap.size,
        hasMore: Boolean(pageRes.nextCursor)
      });

      let cursor = pageRes.nextCursor;
      const seenCursors = new Set();
      let consecutiveZeroNew = 0;

      while (cursor && pageNum < maxPages && !abortScanRequested) {
        if (seenCursors.has(cursor)) break;
        seenCursors.add(cursor);
        pageNum++;

        await sleep(110);
        if (abortScanRequested) break;

        let nextRes = null;
        try {
          const args = filterSuffix === undefined
            ? [50, cursor]
            : [workingSize, cursor, filterSuffix];
          nextRes = await callMaZiqcSinglePage(workingEndpoint, tokens, args);
        } catch (_) {
          await sleep(350);
          try {
            const retryArgs = filterSuffix === undefined
              ? [20, cursor]
              : [20, cursor, filterSuffix];
            nextRes = await callMaZiqcSinglePage(workingEndpoint, tokens, retryArgs);
          } catch (__) {
            break;
          }
        }

        if (!nextRes) break;

        const beforeSize = rpcMap.size;
        for (const item of nextRes.items) {
          if (!rpcMap.has(item.id)) {
            rpcMap.set(item.id, { ...item, pinned: isPinned, order: rpcMap.size });
          }
        }

        notifyScanProgress({
          mode: 'rpc',
          page: pageNum,
          count: rpcMap.size,
          hasMore: Boolean(nextRes.nextCursor)
        });

        // Do NOT break immediately on an empty page if nextCursor still exists (sparse pages after deletions)
        if (rpcMap.size === beforeSize) {
          consecutiveZeroNew++;
          if (consecutiveZeroNew >= 5) break;
        } else {
          consecutiveZeroNew = 0;
        }

        cursor = nextRes.nextCursor;
      }
    };

    // 1. Pinned chats bucket ([0, null, 2])
    await paginateBucket([0, null, 2], null, true);

    // 2. Primary recent chats bucket ([0, null, 1]) using already-fetched page 1
    await paginateBucket([0, null, 1], firstPageResult, false);

    // 3. Unfiltered / catch-all buckets ([0, null, 0] and default [50, null]) to catch any excluded types
    if (!abortScanRequested) {
      await paginateBucket([0, null, 0], null, false);
    }
    if (!abortScanRequested) {
      await paginateBucket(undefined, null, false);
    }

    return {
      ok: true,
      chats: Array.from(rpcMap.values())
    };
  }

  // ============================================================================
  // Engine 1B: Ultra-Fast Direct `hNvQHb` Conversation Detail RPC (No Reload!)
  // ============================================================================

  function findFirstRcCandidate(node, depth = 0) {
    if (!Array.isArray(node) || depth > 5) return null;
    if (typeof node[0] === 'string' && /^rc_[a-zA-Z0-9_-]{4,}$/.test(node[0])) {
      return node;
    }
    for (const child of node) {
      if (Array.isArray(child)) {
        const hit = findFirstRcCandidate(child, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  }

  function extractTurnTimestampSec(turn) {
    if (
      Array.isArray(turn[4]) &&
      typeof turn[4][0] === 'number' &&
      turn[4][0] > 1650000000 &&
      turn[4][0] < 2200000000
    ) {
      return turn[4][0] + (typeof turn[4][1] === 'number' ? turn[4][1] / 1e9 : 0);
    }
    for (let i = 1; i < Math.min(turn.length, 10); i++) {
      const v = turn[i];
      if (
        Array.isArray(v) &&
        typeof v[0] === 'number' &&
        v[0] > 1650000000 &&
        v[0] < 2200000000
      ) {
        return v[0] + (typeof v[1] === 'number' ? v[1] / 1e9 : 0);
      }
    }
    return 0;
  }

  function extractRpcUserText(turn) {
    const u = turn[2];
    let text = '';
    if (typeof u === 'string') {
      text = u;
    } else if (Array.isArray(u)) {
      if (typeof u[0] === 'string') {
        text = u[0];
      } else if (Array.isArray(u[0])) {
        text = u[0].filter((x) => typeof x === 'string').join('\n');
      }
    }
    text = text.replace(/\r\n/g, '\n').trim();
    if (!text && Array.isArray(u) && u.length > 1) {
      return '[附件/图片提问]';
    }
    return text;
  }

  function extractRpcModelContent(turn) {
    const cand = findFirstRcCandidate(turn[3]) || findFirstRcCandidate(turn.slice(3));
    if (!cand) return { markdown: '', thinking: '' };

    let markdown = '';
    if (typeof cand[1] === 'string') {
      markdown = cand[1];
    } else if (Array.isArray(cand[1])) {
      markdown = cand[1].filter((x) => typeof x === 'string').join('\n\n');
    }

    let thinking = '';
    if (typeof cand[37]?.[0]?.[0] === 'string') {
      thinking = cand[37][0][0].replace(/\r\n/g, '\n').trim();
    }

    return {
      markdown: markdown.replace(/\r\n/g, '\n').trim(),
      thinking
    };
  }

  function parseHNvQHbPayload(inner) {
    if (!Array.isArray(inner)) return { exchangeList: [], nextCursor: '' };

    const rawExchanges = [];
    const seenRespIds = new Set();

    function collectTurns(node, depth = 0) {
      if (!Array.isArray(node) || depth > 4) return;

      // Turn signature: node[0] === ["c_<convId>", "r_<respId>"]
      if (
        Array.isArray(node[0]) &&
        typeof node[0][0] === 'string' &&
        node[0][0].startsWith('c_') &&
        typeof node[0][1] === 'string' &&
        node[0][1].startsWith('r_')
      ) {
        const respId = node[0][1];
        if (!seenRespIds.has(respId)) {
          seenRespIds.add(respId);
          rawExchanges.push({
            respId,
            ts: extractTurnTimestampSec(node),
            userText: extractRpcUserText(node),
            model: extractRpcModelContent(node)
          });
        }
        return;
      }

      for (const child of node) {
        if (Array.isArray(child)) {
          collectTurns(child, depth + 1);
        }
      }
    }

    collectTurns(inner, 0);

    let nextCursor = '';
    if (
      typeof inner[1] === 'string' &&
      inner[1].length >= 4 &&
      !inner[1].startsWith('c_') &&
      !inner[1].startsWith('r_')
    ) {
      nextCursor = inner[1];
    }

    return { exchangeList: rawExchanges, nextCursor };
  }

  async function callHNvQHbPage(endpoint, tokens, chatId, argsArray) {
    const prefix = getAccountPrefix();
    const params = new URLSearchParams();
    params.set('rpcids', 'hNvQHb');
    params.set('source-path', `${prefix}/app/${chatId}`);
    if (tokens.bl) params.set('bl', tokens.bl);
    if (tokens.fsid) params.set('f.sid', tokens.fsid);
    if (tokens.hl) params.set('hl', tokens.hl);
    params.set('_reqid', String(100000 + Math.floor(Math.random() * 899999)));
    params.set('rt', 'c');

    const fReq = JSON.stringify([[['hNvQHb', JSON.stringify(argsArray), null, 'generic']]]);
    const body = new URLSearchParams();
    body.set('f.req', fReq);
    if (tokens.at) body.set('at', tokens.at);

    const resp = await fetch(`${endpoint}?${params.toString()}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'X-Same-Domain': '1'
      },
      body: body.toString()
    });

    if (!resp.ok) {
      const err = new Error(`HTTP ${resp.status}`);
      err.status = resp.status;
      throw err;
    }

    const rawText = await resp.text();
    const outer = scanTopLevelJsonArrays(rawText);
    const payloads = extractWrbPayloads(outer, 'hNvQHb');
    if (payloads.length === 0) return null;
    return parseHNvQHbPayload(payloads[0]);
  }

  async function fetchChatFastViaRpc({
    chatId,
    titleHint = '',
    urlHint = '',
    gemId = '',
    isGem = false,
    settings = {},
    wizTokens = {}
  }) {
    const tokens = resolveWizTokens(wizTokens);
    if (!tokens.at) {
      return { ok: false, fallbackToDom: true, error: '缺少 SNlM0e 会话令牌' };
    }

    const prefix = getAccountPrefix();
    const endpoints = cachedRpcEndpoint
      ? [cachedRpcEndpoint]
      : [
          `${location.origin}${prefix}/_/BardChatUi/data/batchexecute`,
          `${location.origin}${prefix}/_/BardFrontendUi/data/batchexecute`
        ];

    const cId = chatId.startsWith('c_') ? chatId : `c_${chatId}`;
    const argVariants = [
      [cId, 500, null, 1, [0], [4], null, 1],
      [cId, 100, null, 1]
    ];

    let pageData = null;
    let usedEndpoint = endpoints[0];

    outerTry: for (const ep of endpoints) {
      for (const args of argVariants) {
        try {
          const res = await callHNvQHbPage(ep, tokens, chatId, args);
          if (res && res.exchangeList.length > 0) {
            pageData = res;
            usedEndpoint = ep;
            cachedRpcEndpoint = ep;
            break outerTry;
          }
        } catch (err) {
          if (err?.status === 429 || (err?.status >= 500 && err?.status < 600)) {
            await sleep(700);
            try {
              const retryRes = await callHNvQHbPage(ep, tokens, chatId, args);
              if (retryRes && retryRes.exchangeList.length > 0) {
                pageData = retryRes;
                usedEndpoint = ep;
                cachedRpcEndpoint = ep;
                break outerTry;
              }
            } catch (_) {}
          }
        }
      }
    }

    if (!pageData || pageData.exchangeList.length === 0) {
      return { ok: false, fallbackToDom: true, error: 'hNvQHb 未返回有效消息，自动回退页面提取' };
    }

    const allExchanges = [...pageData.exchangeList];
    let nextCursor = pageData.nextCursor;
    const seenCursors = new Set();

    // Fetch remaining pages if conversation exceeds 500 back-and-forth exchanges
    for (let p = 0; p < 10 && nextCursor && !seenCursors.has(nextCursor); p++) {
      seenCursors.add(nextCursor);
      try {
        const more = await callHNvQHbPage(usedEndpoint, tokens, chatId, [
          cId,
          500,
          nextCursor,
          1,
          [0],
          [4],
          null,
          1
        ]);
        if (!more || more.exchangeList.length === 0) break;
        allExchanges.push(...more.exchangeList);
        nextCursor = more.nextCursor;
      } catch (_) {
        break;
      }
    }

    // Ensure oldest-first chronological order
    const withTs = allExchanges.filter((e) => e.ts > 0);
    if (withTs.length >= 2 && withTs[0].ts !== withTs[withTs.length - 1].ts) {
      if (withTs[0].ts > withTs[withTs.length - 1].ts) {
        allExchanges.reverse();
      }
    } else {
      // hNvQHb default ordering is newest-first
      allExchanges.reverse();
    }

    const turns = [];
    for (const ex of allExchanges) {
      if (ex.userText) {
        turns.push({ role: 'user', markdown: ex.userText });
      }
      if (ex.model.markdown || ex.model.thinking) {
        turns.push({
          role: 'model',
          markdown: ex.model.markdown,
          thinking: ex.model.thinking
        });
      }
    }

    if (turns.length === 0) {
      return { ok: false, fallbackToDom: true, error: '解析后消息为空，回退页面提取' };
    }

    let finalTitle = (titleHint || '').trim();
    if (!finalTitle || finalTitle === '未命名对话') {
      const firstUser = turns.find((t) => t.role === 'user' && t.markdown);
      finalTitle = firstUser
        ? firstUser.markdown.split('\n')[0].replace(/^[#>*\-\s`]+/, '').slice(0, 60) || 'Gemini Conversation'
        : 'Gemini Conversation';
    }

    const finalUrl = urlHint || `${location.origin}${prefix}/app/${chatId}`;
    const chatObj = {
      id: chatId,
      gemId,
      isGem,
      title: finalTitle,
      url: finalUrl,
      turns
    };

    const markdown = window.GeminiMarkdown.buildConversationMarkdown(chatObj, settings);
    const filename = window.GeminiMarkdown.formatChatFilename(
      settings.filenamePattern || '{date}_{title}',
      chatObj
    );

    return {
      ok: true,
      chat: {
        id: chatId,
        gemId,
        title: finalTitle,
        url: finalUrl,
        messageCount: turns.length,
        filename,
        markdown
      }
    };
  }

  // ============================================================================
  // Engine 1C: Batch Delete Conversation via Native `GzXR5e` RPC
  // ============================================================================

  function findWrbFrame(outerArrays, rpcId) {
    let hit = null;
    function walk(node) {
      if (hit || !Array.isArray(node)) return;
      if (node[0] === 'wrb.fr' && node[1] === rpcId) {
        hit = node;
        return;
      }
      for (const child of node) {
        if (Array.isArray(child)) walk(child);
      }
    }
    for (const arr of outerArrays) walk(arr);
    return hit;
  }

  async function callDeleteRpcOnce(endpoint, tokens, chatId) {
    const prefix = getAccountPrefix();
    const cId = chatId.startsWith('c_') ? chatId : `c_${chatId}`;

    const params = new URLSearchParams();
    params.set('rpcids', 'GzXR5e');
    params.set('source-path', `${prefix}/app`);
    if (tokens.bl) params.set('bl', tokens.bl);
    if (tokens.fsid) params.set('f.sid', tokens.fsid);
    if (tokens.hl) params.set('hl', tokens.hl);
    params.set('_reqid', String(100000 + Math.floor(Math.random() * 899999)));
    params.set('rt', 'c');

    const fReq = JSON.stringify([[['GzXR5e', JSON.stringify([cId]), null, 'generic']]]);
    const body = new URLSearchParams();
    body.set('f.req', fReq);
    if (tokens.at) body.set('at', tokens.at);

    const resp = await fetch(`${endpoint}?${params.toString()}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'X-Same-Domain': '1'
      },
      body: body.toString()
    });

    if (!resp.ok) {
      const err = new Error(`HTTP ${resp.status}`);
      err.status = resp.status;
      throw err;
    }

    const rawText = await resp.text();
    const outer = scanTopLevelJsonArrays(rawText);
    const frame = findWrbFrame(outer, 'GzXR5e');
    if (!frame) {
      throw new Error('服务端未返回 GzXR5e 确认帧');
    }
    // frame[5] carries Google RPC error code array if rejected (e.g. [7] PERMISSION_DENIED)
    if (frame[5] && (!Array.isArray(frame[5]) || frame[5].length > 0)) {
      throw new Error(`服务端拒绝删除 (code: ${JSON.stringify(frame[5])})`);
    }
    return true;
  }

  async function deleteChatViaRpc({ chatId, wizTokens = {} }) {
    const tokens = resolveWizTokens(wizTokens);
    if (!tokens.at) {
      return { ok: false, error: '缺少 SNlM0e 会话令牌，请刷新 Gemini 页面后重试' };
    }

    const prefix = getAccountPrefix();
    const endpoints = cachedRpcEndpoint
      ? [cachedRpcEndpoint]
      : [
          `${location.origin}${prefix}/_/BardChatUi/data/batchexecute`,
          `${location.origin}${prefix}/_/BardFrontendUi/data/batchexecute`
        ];

    let lastError = '删除接口调用失败';
    for (const ep of endpoints) {
      try {
        await callDeleteRpcOnce(ep, tokens, chatId);
        cachedRpcEndpoint = ep;
        return { ok: true, id: chatId };
      } catch (err) {
        lastError = err?.message || String(err);
        if (err?.status === 429 || (err?.status >= 500 && err?.status < 600)) {
          await sleep(750);
          try {
            await callDeleteRpcOnce(ep, tokens, chatId);
            cachedRpcEndpoint = ep;
            return { ok: true, id: chatId };
          } catch (retryErr) {
            lastError = retryErr?.message || String(retryErr);
          }
        }
      }
    }

    return { ok: false, error: lastError };
  }

  // ============================================================================
  // Engine 2: Sidebar DOM Discovery & Real-Overflow Scroll Engine
  // ============================================================================

  function extractIdFromElement(el) {
    if (!el) return null;

    const anchor =
      el.tagName === 'A'
        ? el
        : el.querySelector?.('a[href*="/app/"], a[href*="/gem/"]');
    const hrefAttr = el.getAttribute?.('href') || anchor?.getAttribute?.('href') || '';
    if (hrefAttr) {
      const info = parseRouteInfo(hrefAttr);
      if (info.id) {
        return {
          id: info.id,
          gemId: info.gemId,
          isGem: info.isGem,
          url: new URL(hrefAttr, location.origin).href
        };
      }
    }

    const jslogCandidates = [
      el.getAttribute?.('jslog'),
      el.closest?.('[jslog]')?.getAttribute?.('jslog'),
      ...Array.from(el.querySelectorAll?.('[jslog]') || []).map((n) =>
        n.getAttribute('jslog')
      )
    ].filter(Boolean);

    for (const jl of jslogCandidates) {
      const m = jl.match(/c_([a-zA-Z0-9_-]{8,})/);
      if (m) {
        const id = m[1];
        const prefix = getAccountPrefix();
        return {
          id,
          gemId: '',
          isGem: false,
          url: `${location.origin}${prefix}/app/${id}`
        };
      }
    }

    return null;
  }

  function extractSidebarItemTitle(el) {
    const titleNode =
      el.querySelector?.('.conversation-title') ||
      el.querySelector?.('[data-test-id="conversation-title"]') ||
      el.querySelector?.('.title') ||
      el;

    const clone = titleNode.cloneNode(true);
    for (const bad of clone.querySelectorAll(
      'mat-icon, button, [role="button"], svg, .cdk-visually-hidden'
    )) {
      bad.remove();
    }
    const text = (clone.textContent || '').replace(/\s+/g, ' ').trim();
    return text || '未命名对话';
  }

  async function ensureSidebarOpen() {
    const existingList = document.querySelector(
      'conversations-list, [data-test-id="all-conversations"], bard-sidenav [data-test-id="conversation"], a[href*="/app/"]'
    );
    if (existingList && existingList.getBoundingClientRect().width > 20) {
      return true;
    }

    const menuButtons = [
      '[data-test-id="side-nav-menu-button"]',
      'button[aria-label*="Main menu" i]',
      'button[aria-label*="Expand menu" i]',
      'button[aria-label*="主菜单"]',
      'button[aria-label*="菜单"]',
      'button[data-mat-icon-name="menu"]'
    ];
    for (const sel of menuButtons) {
      const btn = document.querySelector(sel);
      if (btn) {
        btn.click();
        await sleep(600);
        break;
      }
    }
    return true;
  }

  function getSidebarConversationNodes() {
    // Search the ENTIRE sidenav (covers multiple <conversations-list> groups: Pinned + Recent + Gems)
    const root =
      document.querySelector('bard-sidenav') ||
      document.querySelector('mat-sidenav') ||
      document.querySelector('[role="navigation"]') ||
      document;

    const itemSelector = [
      '[data-test-id="conversation"]',
      '[data-test-id*="conversation"]',
      'conversations-list a',
      'a[href*="/app/"]',
      'a[href*="/gem/"]',
      '.conversation-items-container .conversation',
      '[jslog*="c_"]'
    ].join(',');

    const collected = [];
    const seenEl = new Set();
    const addNodes = (nodeList) => {
      for (const el of nodeList) {
        if (seenEl.has(el)) continue;
        if (el.closest('chat-window, main message-content, user-query, model-response')) continue;
        seenEl.add(el);
        collected.push(el);
      }
    };

    // First collect from all <conversations-list> elements in document order
    const lists = document.querySelectorAll('conversations-list');
    for (const listEl of lists) {
      addNodes(listEl.querySelectorAll(itemSelector));
    }
    // Also collect any items directly inside sidenav outside <conversations-list>
    addNodes(root.querySelectorAll(itemSelector));

    return collected;
  }

  function collectVisibleSidebarItems(targetMap) {
    const nodes = getSidebarConversationNodes();
    for (const el of nodes) {
      const meta = extractIdFromElement(el);
      if (!meta || !meta.id) continue;

      const title = extractSidebarItemTitle(el);
      if (!targetMap.has(meta.id)) {
        targetMap.set(meta.id, {
          id: meta.id,
          title,
          url: meta.url,
          isGem: meta.isGem,
          gemId: meta.gemId,
          updatedAtMs: 0,
          order: targetMap.size
        });
      } else {
        const existing = targetMap.get(meta.id);
        if (title && title !== '未命名对话' && existing.title === '未命名对话') {
          existing.title = title;
        }
        if (meta.isGem && !existing.isGem) {
          existing.isGem = true;
          existing.gemId = meta.gemId;
          existing.url = meta.url;
        }
      }
    }
    return nodes;
  }

  function isRealScrollableContainer(el) {
    if (!el || el === document.documentElement) return false;
    const style = getComputedStyle(el);
    const overflowY = style.overflowY || '';
    if (!/(auto|scroll|overlay)/i.test(overflowY)) return false;
    return el.scrollHeight > el.clientHeight + 4;
  }

  function findSidebarScrollers() {
    const found = [];
    const addIfScrollable = (el) => {
      if (el && !found.includes(el) && isRealScrollableContainer(el)) {
        found.push(el);
      }
    };

    // 1. Walk ancestors of actual conversation items first (most reliable!)
    const convNodes = getSidebarConversationNodes();
    if (convNodes.length > 0) {
      let curr = convNodes[convNodes.length - 1].parentElement;
      while (curr && curr !== document.body) {
        addIfScrollable(curr);
        curr = curr.parentElement;
      }
    }

    // 2. Scan all descendants inside sidenav for real overflow-y containers
    const sidenavRoot =
      document.querySelector('bard-sidenav') ||
      document.querySelector('mat-sidenav') ||
      document.querySelector('conversations-list');
    if (sidenavRoot) {
      addIfScrollable(sidenavRoot);
      for (const child of sidenavRoot.querySelectorAll('*')) {
        addIfScrollable(child);
      }
    }

    return found;
  }

  function clickLoadMoreInSidebar() {
    const root =
      document.querySelector('conversations-list') ||
      document.querySelector('bard-sidenav') ||
      document.querySelector('mat-sidenav');
    if (!root) return false;

    const directBtn = root.querySelector(
      '[data-test-id="load-more-button"], [data-test-id="show-more-button"], button.load-more'
    );
    if (directBtn && !directBtn.disabled) {
      directBtn.click();
      return true;
    }

    const buttons = root.querySelectorAll('button, [role="button"]');
    for (const btn of buttons) {
      const txt = (btn.textContent || '').trim();
      if (/^(show more|load more|more|显示更多|展开更多|加载更多)$/i.test(txt)) {
        btn.click();
        return true;
      }
    }
    return false;
  }

  async function scrollSidebarDomFallback(discovered, maxRounds = 120) {
    let stagnantRounds = 0;

    for (let round = 0; round < maxRounds; round++) {
      if (abortScanRequested) break;

      const prevCount = discovered.size;
      const clickedMore = clickLoadMoreInSidebar();
      const convNodes = getSidebarConversationNodes();
      const lastNode = convNodes[convNodes.length - 1];

      if (lastNode) {
        try {
          lastNode.scrollIntoView({ block: 'end', behavior: 'instant' });
        } catch (_) {
          lastNode.scrollIntoView(false);
        }
      }

      const scrollers = findSidebarScrollers();
      let moved = false;
      for (const scroller of scrollers) {
        const before = scroller.scrollTop;
        scroller.scrollTop = scroller.scrollHeight;
        scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
        scroller.dispatchEvent(
          new WheelEvent('wheel', { deltaY: 800, bubbles: true, cancelable: true })
        );
        if (Math.abs(scroller.scrollTop - before) > 2) {
          moved = true;
        }
      }

      await sleep(clickedMore ? 950 : 750);
      collectVisibleSidebarItems(discovered);

      notifyScanProgress({
        mode: 'dom',
        page: round + 1,
        count: discovered.size,
        hasMore: true
      });

      const grew = discovered.size > prevCount;
      if (!grew && !moved && !clickedMore) {
        stagnantRounds++;
        if (stagnantRounds >= 4) break;
      } else {
        stagnantRounds = 0;
      }
    }
  }

  async function scanSidebarConversations({
    loadAll = false,
    maxRounds = 150,
    wizTokens = {}
  } = {}) {
    abortScanRequested = false;
    await ensureSidebarOpen();

    const domVisibleMap = new Map();
    collectVisibleSidebarItems(domVisibleMap);

    // Ensure the currently open conversation URL is included even if sidebar hasn't refreshed yet
    const activeRoute = parseRouteInfo(location.href);
    if (activeRoute.id && !domVisibleMap.has(activeRoute.id)) {
      const activeTitle = detectActiveConversationTitle(activeRoute.id, []);
      const prepended = new Map();
      prepended.set(activeRoute.id, {
        id: activeRoute.id,
        title: activeTitle || '当前对话',
        url: activeRoute.url,
        isGem: activeRoute.isGem,
        gemId: activeRoute.gemId,
        updatedAtMs: Date.now(),
        order: 0
      });
      for (const [k, v] of domVisibleMap.entries()) {
        prepended.set(k, { ...v, order: prepended.size });
      }
      domVisibleMap.clear();
      for (const [k, v] of prepended.entries()) domVisibleMap.set(k, v);
    }

    const domCount = domVisibleMap.size;

    if (!loadAll) {
      return {
        chats: Array.from(domVisibleMap.values()),
        source: 'dom-visible',
        stats: { domCount, rpcCount: 0 }
      };
    }

    // Primary Engine: MaZiqc batchexecute pagination (fast, complete, background-tab immune)
    const rpcResult = await fetchAllChatsViaRpc(wizTokens, 300);

    if (rpcResult.ok && rpcResult.chats.length > 0) {
      // Preserve Gemini's exact live sidebar top-to-bottom order first (pinned + most recent),
      // enriching timestamps from RPC, then append all remaining older history from RPC pages.
      const rpcById = new Map(rpcResult.chats.map((item) => [item.id, item]));
      const merged = new Map();

      // 1. Live sidebar visible order first (matches what user sees at top of Gemini!)
      for (const [id, domItem] of domVisibleMap.entries()) {
        const rpcMatch = rpcById.get(id);
        merged.set(id, {
          ...domItem,
          title:
            domItem.title && domItem.title !== '未命名对话'
              ? domItem.title
              : rpcMatch?.title || '未命名对话',
          updatedAtMs: rpcMatch?.updatedAtMs || domItem.updatedAtMs || 0,
          order: merged.size
        });
      }

      // 2. Append remaining older conversations in exact server pagination order
      for (const item of rpcResult.chats) {
        if (!merged.has(item.id)) {
          merged.set(item.id, {
            ...item,
            order: merged.size
          });
        }
      }

      // If somehow RPC returned fewer items than already visible in DOM, supplement with DOM scroll
      if (merged.size < domVisibleMap.size) {
        await scrollSidebarDomFallback(merged, maxRounds);
      }

      return {
        chats: Array.from(merged.values()),
        source: 'rpc-maziqc',
        stats: { domCount, rpcCount: rpcResult.chats.length }
      };
    }

    // Fallback Engine: Fixed real-overflow DOM sidebar scrolling
    await scrollSidebarDomFallback(domVisibleMap, maxRounds);
    return {
      chats: Array.from(domVisibleMap.values()),
      source: 'dom-scroll',
      rpcFallbackReason: rpcResult.reason || '',
      stats: { domCount, rpcCount: 0 }
    };
  }

  // ============================================================================
  // Conversation Turn Extraction & Markdown Conversion
  // ============================================================================

  function findChatHistoryScroller() {
    const sampleTurn = document.querySelector('user-query, model-response');
    let curr = sampleTurn ? sampleTurn.parentElement : null;
    while (curr && curr !== document.body) {
      if (isRealScrollableContainer(curr)) {
        return curr;
      }
      curr = curr.parentElement;
    }

    const selectors = [
      'infinite-scroller.chat-history',
      '[data-test-id="chat-history-container"]',
      'chat-window infinite-scroller',
      'main infinite-scroller'
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.scrollHeight > el.clientHeight + 20) return el;
    }
    return null;
  }

  async function scrollToLoadFullConversation(maxSteps = 35) {
    const scroller = findChatHistoryScroller();
    if (!scroller) return;

    const initialScrollTop = scroller.scrollTop;
    let stableAtTop = 0;

    for (let i = 0; i < maxSteps; i++) {
      const beforeCount = document.querySelectorAll('user-query, model-response').length;
      const beforeHeight = scroller.scrollHeight;
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      await sleep(420);

      const afterCount = document.querySelectorAll('user-query, model-response').length;
      const afterHeight = scroller.scrollHeight;

      if (
        scroller.scrollTop <= 5 &&
        afterCount === beforeCount &&
        Math.abs(afterHeight - beforeHeight) < 8
      ) {
        stableAtTop++;
        if (stableAtTop >= 2) break;
      } else {
        stableAtTop = 0;
      }
    }

    if (initialScrollTop > 0) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  }

  function detectActiveConversationTitle(chatId, turns) {
    const headerSelectors = [
      '[data-test-id="conversation-title"]',
      'conversation-title',
      '.conversation-title-container .conversation-title',
      'top-bar-actions .conversation-title'
    ];
    for (const sel of headerSelectors) {
      const node = document.querySelector(sel);
      if (node && !node.closest('conversations-list, bard-sidenav, mat-sidenav')) {
        const txt = (node.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt && !/^(gemini|google gemini)$/i.test(txt)) return txt;
      }
    }

    if (chatId) {
      const sidebarMap = new Map();
      collectVisibleSidebarItems(sidebarMap);
      const matched = sidebarMap.get(chatId);
      if (matched && matched.title && matched.title !== '未命名对话') {
        return matched.title;
      }
    }

    const selectedSidebar = document.querySelector(
      '[data-test-id="conversation"].selected, [data-test-id="conversation"][aria-selected="true"], conversations-list a[aria-current="page"]'
    );
    if (selectedSidebar) {
      const txt = extractSidebarItemTitle(selectedSidebar);
      if (txt && txt !== '未命名对话') return txt;
    }

    const docTitle = (document.title || '')
      .replace(/\s*[-–|]\s*Google Gemini$/i, '')
      .replace(/\s*[-–|]\s*Gemini$/i, '')
      .trim();
    if (docTitle && !/^(gemini|google gemini)$/i.test(docTitle)) {
      return docTitle;
    }

    const firstUser = turns.find((t) => t.role === 'user' && t.markdown);
    if (firstUser) {
      const firstLine = firstUser.markdown
        .split('\n')
        .map((l) => l.replace(/^[#>*\-\s`]+/, '').trim())
        .find(Boolean);
      if (firstLine) {
        return firstLine.slice(0, 60);
      }
    }

    return 'Gemini Conversation';
  }

  function collectTurnElements() {
    const rawNodes = Array.from(document.querySelectorAll('user-query, model-response'));
    if (rawNodes.length > 0) {
      return rawNodes.filter(
        (el) => !rawNodes.some((other) => other !== el && other.contains(el))
      );
    }

    const fallbackNodes = Array.from(
      document.querySelectorAll(
        '[data-message-author-role], .user-query-container, .model-response-container'
      )
    );
    return fallbackNodes.filter(
      (el) => !fallbackNodes.some((other) => other !== el && other.contains(el))
    );
  }

  function extractUserTurnMarkdown(userEl) {
    const queryTarget =
      userEl.querySelector('.query-text') ||
      userEl.querySelector('[data-test-id="user-query-text"]') ||
      userEl.querySelector('.query-content') ||
      userEl;

    let md = window.GeminiMarkdown.htmlElementToMarkdown(queryTarget);

    const attachmentNames = [];
    const fileChips = userEl.querySelectorAll(
      '[data-test-id*="file"], .file-preview-container, .uploaded-file-name'
    );
    for (const chip of fileChips) {
      if (queryTarget !== userEl && queryTarget.contains(chip)) continue;
      const label = (chip.textContent || '').replace(/\s+/g, ' ').trim();
      if (label && !attachmentNames.includes(label)) {
        attachmentNames.push(label);
      }
    }

    if (attachmentNames.length > 0) {
      const attachNote = attachmentNames.map((n) => `📎 \`${n}\``).join('  ');
      md = md ? `${attachNote}\n\n${md}` : attachNote;
    }

    return md;
  }

  function extractModelTurn(modelEl) {
    let thinking = '';
    const thoughtsNode = modelEl.querySelector(
      'model-thoughts .thoughts-content, model-thoughts, [data-test-id="model-thoughts"]'
    );
    if (thoughtsNode) {
      thinking = window.GeminiMarkdown.htmlElementToMarkdown(thoughtsNode);
    }

    const contentTarget =
      modelEl.querySelector('message-content .markdown') ||
      modelEl.querySelector('.model-response-text .markdown') ||
      modelEl.querySelector('message-content') ||
      modelEl.querySelector('.response-content') ||
      modelEl;

    const markdown = window.GeminiMarkdown.htmlElementToMarkdown(contentTarget);
    return { markdown, thinking };
  }

  async function extractCurrentConversation(settings = {}) {
    if (settings.autoScrollChatTop !== false) {
      await scrollToLoadFullConversation();
    }

    const route = parseRouteInfo(location.href);
    const nodes = collectTurnElements();
    const turns = [];

    for (const el of nodes) {
      const tag = el.tagName.toLowerCase();
      const authorAttr = el.getAttribute('data-message-author-role') || '';
      const isUser =
        tag === 'user-query' ||
        authorAttr === 'user' ||
        el.classList.contains('user-query-container');

      if (isUser) {
        const md = extractUserTurnMarkdown(el);
        if (md) {
          turns.push({ role: 'user', markdown: md });
        }
      } else {
        const { markdown, thinking } = extractModelTurn(el);
        if (markdown || thinking) {
          turns.push({ role: 'model', markdown, thinking });
        }
      }
    }

    if (turns.length === 0) {
      throw new Error('当前页面未检测到对话内容，请确认已打开一条具体的 Gemini 对话。');
    }

    const title = detectActiveConversationTitle(route.id, turns);
    const chatObj = {
      id: route.id || `local_${Date.now()}`,
      gemId: route.gemId,
      isGem: route.isGem,
      title,
      url: location.href,
      turns
    };

    const markdown = window.GeminiMarkdown.buildConversationMarkdown(chatObj, settings);
    const filename = window.GeminiMarkdown.formatChatFilename(
      settings.filenamePattern || '{date}_{title}',
      chatObj
    );

    return {
      id: chatObj.id,
      gemId: chatObj.gemId,
      title: chatObj.title,
      url: chatObj.url,
      messageCount: turns.length,
      filename,
      markdown
    };
  }

  function getDomTurnSignature() {
    const nodes = collectTurnElements();
    if (nodes.length === 0) return '';
    const first = (nodes[0].textContent || '').trim().slice(0, 80);
    const last = (nodes[nodes.length - 1].textContent || '').trim().slice(0, 80);
    return `${nodes.length}::${first}::${last}`;
  }

  function tryClickSidebarChat(targetId) {
    const candidates = getSidebarConversationNodes();
    for (const el of candidates) {
      const meta = extractIdFromElement(el);
      if (meta && meta.id === targetId) {
        el.scrollIntoView({ block: 'nearest' });
        el.click();
        return true;
      }
    }
    return false;
  }

  async function waitForConversationReady(targetId, previousSignature = '', timeoutMs = 16000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const currentRoute = parseRouteInfo(location.href);
      const routeMatches = !targetId || currentRoute.id === targetId;
      const nodes = collectTurnElements();
      const sig = getDomTurnSignature();
      const isBusy = Boolean(
        document.querySelector('chat-window mat-progress-bar, chat-window [aria-busy="true"]')
      );

      if (routeMatches && nodes.length > 0 && !isBusy) {
        if (!previousSignature || sig !== previousSignature || Date.now() - start > 2600) {
          await sleep(350);
          return true;
        }
      }
      await sleep(250);
    }
    return false;
  }

  async function openAndExtractChat({ chatId, settings = {}, afterHardNav = false }) {
    const currentRoute = parseRouteInfo(location.href);

    if (currentRoute.id !== chatId) {
      if (afterHardNav) {
        const ok = await waitForConversationReady(chatId, '', 18000);
        if (!ok) {
          throw new Error(`等待对话 ${chatId} 渲染超时`);
        }
      } else {
        const prevSig = getDomTurnSignature();
        const clicked = tryClickSidebarChat(chatId);
        if (!clicked) {
          return { ok: false, needHardNavigate: true };
        }

        let urlSwitched = false;
        for (let i = 0; i < 14; i++) {
          await sleep(220);
          if (parseRouteInfo(location.href).id === chatId) {
            urlSwitched = true;
            break;
          }
        }
        if (!urlSwitched) {
          return { ok: false, needHardNavigate: true };
        }

        const ready = await waitForConversationReady(chatId, prevSig, 14000);
        if (!ready) {
          throw new Error(`对话 ${chatId} 内容加载超时`);
        }
      }
    } else {
      const ready = await waitForConversationReady(chatId, '', 12000);
      if (!ready) {
        throw new Error(`当前对话 ${chatId} 尚未完成渲染`);
      }
    }

    const data = await extractCurrentConversation(settings);
    return { ok: true, chat: data };
  }

  function onMessageHandler(msg, sender, sendResponse) {
    (async () => {
      switch (msg?.type) {
        case 'PING': {
          const route = parseRouteInfo(location.href);
          const turnCount = collectTurnElements().length;
          sendResponse({
            ok: true,
            version: CONTENT_VERSION,
            url: location.href,
            chatId: route.id,
            gemId: route.gemId,
            turnCount,
            title: turnCount > 0 ? detectActiveConversationTitle(route.id, []) : ''
          });
          return;
        }

        case 'EXTRACT_CURRENT_CHAT': {
          const chat = await extractCurrentConversation(msg.settings || {});
          sendResponse({ ok: true, chat });
          return;
        }

        case 'SCAN_SIDEBAR_CHATS': {
          const res = await scanSidebarConversations({
            loadAll: Boolean(msg.loadAll),
            maxRounds: msg.maxRounds || 150,
            wizTokens: msg.wizTokens || {}
          });
          sendResponse({
            ok: true,
            chats: res.chats,
            source: res.source,
            stats: res.stats || {},
            rpcFallbackReason: res.rpcFallbackReason || ''
          });
          return;
        }

        case 'ABORT_SCAN': {
          abortScanRequested = true;
          sendResponse({ ok: true });
          return;
        }

        case 'OPEN_AND_EXTRACT_CHAT': {
          const res = await openAndExtractChat({
            chatId: msg.chatId,
            settings: msg.settings || {},
            afterHardNav: Boolean(msg.afterHardNav)
          });
          sendResponse(res);
          return;
        }

        case 'FETCH_CHAT_FAST_RPC': {
          const res = await fetchChatFastViaRpc({
            chatId: msg.chatId,
            titleHint: msg.titleHint || '',
            urlHint: msg.urlHint || '',
            gemId: msg.gemId || '',
            isGem: Boolean(msg.isGem),
            settings: msg.settings || {},
            wizTokens: msg.wizTokens || {}
          });
          sendResponse(res);
          return;
        }

        case 'DELETE_CHAT_RPC': {
          const res = await deleteChatViaRpc({
            chatId: msg.chatId,
            wizTokens: msg.wizTokens || {}
          });
          sendResponse(res);
          return;
        }

        default:
          sendResponse({ ok: false, error: '未知的 Content 指令' });
      }
    })().catch((err) => {
      sendResponse({ ok: false, error: err?.message || String(err) });
    });

    return true;
  }

  chrome.runtime.onMessage.addListener(onMessageHandler);
  window.__GEMINI_EXPORTER_CLEANUP__ = () => {
    try {
      chrome.runtime.onMessage.removeListener(onMessageHandler);
    } catch (_) {}
  };
})();
