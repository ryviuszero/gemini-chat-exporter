/**
 * Gemini Chat Exporter - Batch Export Center & Settings Controller (options.js)
 * Free clean-room implementation:
 * - Scan visible or full sidebar history (auto-scroll)
 * - Search, filter (All / Unexported / Exported / Gems), Shift+Click range check
 * - Duplicate prevention (skip already exported) + per-item or bulk history reset
 * - Batch export via fast SPA sidebar click + automatic URL fallback
 * - Single ZIP archive download or individual .md downloads
 */
(function () {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // State
  let chats = []; // [{ id, title, url, isGem, gemId }]
  let selectedIds = new Set();
  let runtimeStatus = new Map(); // id -> { state: 'running'|'done'|'skipped'|'error', text: string }
  let activeFilter = 'all';
  let sortOrder = 'gemini'; // 'gemini' | 'newest' | 'oldest'
  let searchQuery = '';
  let lastClickedIndex = -1;

  let settings = {
    includeFrontmatter: true,
    includeThinking: false,
    headingStyle: 'h2',
    filenamePattern: '{date}_{title}',
    exportSubfolder: 'Gemini-Exports',
    batchMode: 'zip',
    skipExported: true,
    fastRpcExport: true,
    batchConcurrency: 3,
    batchDelayMs: 150,
    autoScrollChatTop: true,
    v12Migrated: true
  };
  let exportedHistory = {};

  let geminiTabId = null;
  let isScanning = false;
  let isBatchRunning = false;
  let stopBatchRequested = false;
  let isDeleting = false;
  let stopDeleteRequested = false;

  // DOM Elements
  const geminiTabStatus = document.getElementById('geminiTabStatus');
  const geminiTabSelect = document.getElementById('geminiTabSelect');
  const btnScanVisible = document.getElementById('btnScanVisible');
  const btnScanAll = document.getElementById('btnScanAll');
  const btnStopScan = document.getElementById('btnStopScan');

  const searchInput = document.getElementById('searchInput');
  const selSortOrder = document.getElementById('selSortOrder');
  const inputKeepRecentN = document.getElementById('inputKeepRecentN');
  const filterTabs = document.getElementById('filterTabs');
  const chkSkipExported = document.getElementById('chkSkipExported');
  const chkHeaderAll = document.getElementById('chkHeaderAll');
  const chatTableBody = document.getElementById('chatTableBody');

  const countAll = document.getElementById('countAll');
  const countUnexported = document.getElementById('countUnexported');
  const countExported = document.getElementById('countExported');
  const countGem = document.getElementById('countGem');
  const selectedCountEl = document.getElementById('selectedCount');

  const selBatchMode = document.getElementById('selBatchMode');
  const btnStartBatch = document.getElementById('btnStartBatch');
  const btnStopBatch = document.getElementById('btnStopBatch');
  const btnBatchDelete = document.getElementById('btnBatchDelete');
  const btnStopDelete = document.getElementById('btnStopDelete');
  const progressArea = document.getElementById('progressArea');
  const progressText = document.getElementById('progressText');
  const progressNumbers = document.getElementById('progressNumbers');
  const progressBar = document.getElementById('progressBar');

  // Delete Confirmation Modal DOM
  const deleteModal = document.getElementById('deleteModal');
  const deleteModalSummary = document.getElementById('deleteModalSummary');
  const deleteUnexportedWarn = document.getElementById('deleteUnexportedWarn');
  const deletePreviewList = document.getElementById('deletePreviewList');
  const inputConfirmDelete = document.getElementById('inputConfirmDelete');
  const btnConfirmDelete = document.getElementById('btnConfirmDelete');

  // Settings DOM
  const setFrontmatter = document.getElementById('setFrontmatter');
  const setThinking = document.getElementById('setThinking');
  const setAutoScrollTop = document.getElementById('setAutoScrollTop');
  const setHeadingStyle = document.getElementById('setHeadingStyle');
  const setFilenamePattern = document.getElementById('setFilenamePattern');
  const filenamePreview = document.getElementById('filenamePreview');
  const setSubfolder = document.getElementById('setSubfolder');
  const setFastRpcExport = document.getElementById('setFastRpcExport');
  const setBatchConcurrency = document.getElementById('setBatchConcurrency');
  const setBatchDelay = document.getElementById('setBatchDelay');
  const settingsSavedHint = document.getElementById('settingsSavedHint');

  const historyTotalCount = document.getElementById('historyTotalCount');
  const logBox = document.getElementById('logBox');

  function log(msg, level = 'info') {
    const line = document.createElement('div');
    const now = new Date().toTimeString().slice(0, 8);
    line.className = `log-line ${level}`;
    line.textContent = `[${now}] ${msg}`;
    logBox.appendChild(line);
    logBox.scrollTop = logBox.scrollHeight;
  }

  function sanitizeSubfolder(folder) {
    return String(folder || '')
      .split(/[\\/]/)
      .map((seg) =>
        seg
          .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
          .trim()
          .replace(/[. ]+$/g, '')
      )
      .filter(Boolean)
      .join('/');
  }

  function buildDownloadPath(subfolder, filename) {
    const cleanFolder = sanitizeSubfolder(subfolder);
    return cleanFolder ? `${cleanFolder}/${filename}` : filename;
  }

  function updateFilenamePreview() {
    const sample = window.GeminiMarkdown.formatChatFilename(
      setFilenamePattern.value || '{date}_{title}',
      { title: '示例对话', id: '1a2b3c4d5e' }
    );
    filenamePreview.textContent = sample;
  }

  async function loadStateFromStorage() {
    const stored = await chrome.storage.local.get(['settings', 'exportedHistory']);
    if (stored.settings) {
      settings = { ...settings, ...stored.settings };
      // One-time upgrade from v1.0/v1.1 (900ms serial) to v1.2 (150ms 3x parallel RPC)
      if (!stored.settings.v12Migrated) {
        settings.fastRpcExport = true;
        settings.batchConcurrency = 3;
        if (settings.batchDelayMs === 900) {
          settings.batchDelayMs = 150;
        }
        settings.v12Migrated = true;
        await chrome.storage.local.set({ settings });
      }
    }
    exportedHistory = stored.exportedHistory || {};

    // Populate UI
    setFrontmatter.checked = Boolean(settings.includeFrontmatter);
    setThinking.checked = Boolean(settings.includeThinking);
    setAutoScrollTop.checked = settings.autoScrollChatTop !== false;
    setHeadingStyle.value = settings.headingStyle || 'h2';
    setFilenamePattern.value = settings.filenamePattern || '{date}_{title}';
    setSubfolder.value = settings.exportSubfolder ?? 'Gemini-Exports';
    setFastRpcExport.checked = settings.fastRpcExport !== false;
    setBatchConcurrency.value = String(settings.batchConcurrency || 3);
    setBatchDelay.value = Number(settings.batchDelayMs) || 150;
    selBatchMode.value = settings.batchMode || 'zip';
    chkSkipExported.checked = settings.skipExported !== false;

    updateFilenamePreview();
    updateHistoryCounter();
  }

  let saveTimer = null;
  async function saveSettings() {
    settings = {
      includeFrontmatter: setFrontmatter.checked,
      includeThinking: setThinking.checked,
      autoScrollChatTop: setAutoScrollTop.checked,
      headingStyle: setHeadingStyle.value,
      filenamePattern: setFilenamePattern.value.trim() || '{date}_{title}',
      exportSubfolder: setSubfolder.value.trim(),
      fastRpcExport: setFastRpcExport.checked,
      batchConcurrency: Math.min(6, Math.max(1, parseInt(setBatchConcurrency.value, 10) || 3)),
      batchDelayMs: Math.max(50, parseInt(setBatchDelay.value, 10) || 150),
      batchMode: selBatchMode.value,
      skipExported: chkSkipExported.checked,
      v12Migrated: true
    };
    await chrome.storage.local.set({ settings });
    updateFilenamePreview();

    settingsSavedHint.classList.remove('hidden');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      settingsSavedHint.classList.add('hidden');
    }, 1800);
  }

  function updateHistoryCounter() {
    historyTotalCount.textContent = String(Object.keys(exportedHistory).length);
  }

  // Concurrency-safe in-memory update + serialized storage flush
  let historyFlushPromise = Promise.resolve();
  let historyDirty = false;

  function flushHistoryToStorage() {
    if (!historyDirty) return historyFlushPromise;
    historyDirty = false;
    const snapshot = { ...exportedHistory };
    historyFlushPromise = historyFlushPromise
      .then(() => chrome.storage.local.set({ exportedHistory: snapshot }))
      .catch(() => {});
    return historyFlushPromise;
  }

  function markChatExportedSync(chat) {
    exportedHistory[chat.id] = {
      title: chat.title,
      url: chat.url,
      messageCount: chat.messageCount,
      exportedAt: new Date().toISOString()
    };
    historyDirty = true;
    updateHistoryCounter();
    flushHistoryToStorage();
  }

  let renderScheduled = false;
  function scheduleRenderTable() {
    if (renderScheduled) return;
    renderScheduled = true;
    requestAnimationFrame(() => {
      renderScheduled = false;
      renderTable();
    });
  }

  async function unmarkChatExported(chatId) {
    const latest = await chrome.storage.local.get(['exportedHistory']);
    const map = latest.exportedHistory || {};
    delete map[chatId];
    await chrome.storage.local.set({ exportedHistory: map });
    exportedHistory = map;
    runtimeStatus.delete(chatId);
    updateHistoryCounter();
    renderTable();
  }

  async function refreshGeminiTabsDropdown() {
    const listResp = await chrome.runtime.sendMessage({ type: 'LIST_GEMINI_TABS' });
    const tabs = listResp?.tabs || [];
    if (tabs.length === 0) {
      geminiTabSelect.classList.add('hidden');
      return [];
    }

    geminiTabSelect.innerHTML = '';
    tabs.forEach((t) => {
      const opt = document.createElement('option');
      opt.value = String(t.id);
      const acctMatch = (t.url || '').match(/\/u\/(\d+)/);
      const acctTag = acctMatch ? `[/u/${acctMatch[1]}] ` : '';
      const shortTitle = (t.title || 'Gemini').replace(/\s*[-–|]\s*Google Gemini$/i, '').slice(0, 26);
      opt.textContent = `#${t.id} ${acctTag}${shortTitle}`;
      geminiTabSelect.appendChild(opt);
    });

    if (geminiTabId && tabs.some((t) => t.id === geminiTabId)) {
      geminiTabSelect.value = String(geminiTabId);
    } else {
      geminiTabId = tabs[0].id;
      geminiTabSelect.value = String(geminiTabId);
    }
    geminiTabSelect.classList.remove('hidden');
    return tabs;
  }

  async function checkGeminiTab(openIfMissing = false) {
    await refreshGeminiTabsDropdown();
    const resp = await chrome.runtime.sendMessage({
      type: 'ENSURE_GEMINI_TAB',
      tabId: geminiTabId || undefined,
      openIfMissing,
      active: false
    });

    if (resp && resp.ok) {
      geminiTabId = resp.tabId;
      await refreshGeminiTabsDropdown();
      const acctMatch = (resp.url || '').match(/\/u\/(\d+)/);
      const acctTag = acctMatch ? ` /u/${acctMatch[1]}` : '';
      geminiTabStatus.className = 'pill pill-green';
      geminiTabStatus.textContent = `✓ 已连接 #${resp.tabId}${acctTag}`;
      return resp.tabId;
    } else {
      geminiTabId = null;
      geminiTabStatus.className = 'pill pill-amber';
      geminiTabStatus.textContent = '未检测到 Gemini 标签页（点击扫描会自动打开）';
      return null;
    }
  }

  function formatLocalDateTime(isoOrMs) {
    if (!isoOrMs) return '';
    const d = new Date(isoOrMs);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
      d.getHours()
    )}:${pad(d.getMinutes())}`;
  }

  function formatLocalDate(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function getFilteredChats() {
    const q = searchQuery.trim().toLowerCase();
    const list = chats.filter((c) => {
      const isExp = Boolean(exportedHistory[c.id]);
      if (activeFilter === 'unexported' && isExp) return false;
      if (activeFilter === 'exported' && !isExp) return false;
      if (activeFilter === 'gem' && !c.isGem) return false;

      if (q) {
        const hitTitle = (c.title || '').toLowerCase().includes(q);
        const hitId = (c.id || '').toLowerCase().includes(q);
        if (!hitTitle && !hitId) return false;
      }
      return true;
    });

    if (sortOrder === 'newest') {
      list.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0) || (a.order ?? 0) - (b.order ?? 0));
    } else if (sortOrder === 'oldest') {
      list.sort((a, b) => {
        const ta = a.updatedAtMs || Number.MAX_SAFE_INTEGER;
        const tb = b.updatedAtMs || Number.MAX_SAFE_INTEGER;
        return ta - tb || (b.order ?? 0) - (a.order ?? 0);
      });
    } else {
      list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    }

    return list;
  }

  function updateCounts() {
    const total = chats.length;
    let exp = 0;
    let gem = 0;
    for (const c of chats) {
      if (exportedHistory[c.id]) exp++;
      if (c.isGem) gem++;
    }
    countAll.textContent = String(total);
    countExported.textContent = String(exp);
    countUnexported.textContent = String(total - exp);
    countGem.textContent = String(gem);

    selectedCountEl.textContent = String(selectedIds.size);
    const busy = isBatchRunning || isScanning || isDeleting;
    btnStartBatch.disabled = busy || selectedIds.size === 0;
    btnBatchDelete.disabled = busy || selectedIds.size === 0;
  }

  function renderStatusBadge(chat) {
    const rt = runtimeStatus.get(chat.id);
    if (rt) {
      const clsMap = {
        running: 'badge-running',
        done: 'badge-done',
        skipped: 'badge-skipped',
        error: 'badge-error'
      };
      return {
        className: `badge-status ${clsMap[rt.state] || 'badge-new'}`,
        text: rt.text
      };
    }

    const hist = exportedHistory[chat.id];
    if (hist) {
      const dt = formatLocalDateTime(hist.exportedAt);
      return {
        className: 'badge-status badge-done',
        text: `✓ 已导出 ${dt}`
      };
    }

    return {
      className: 'badge-status badge-new',
      text: '未导出'
    };
  }

  function renderTable() {
    updateCounts();
    const visible = getFilteredChats();

    if (chats.length === 0) {
      chkHeaderAll.checked = false;
      chatTableBody.innerHTML = `
        <tr class="empty-row">
          <td colspan="5">
            <div class="empty-state">
              <div class="empty-title">尚未加载历史对话列表</div>
              <div class="empty-desc">点击上方「扫描当前已加载列表」或「自动滚动加载全部历史」读取你的 Gemini 对话。</div>
            </div>
          </td>
        </tr>`;
      return;
    }

    if (visible.length === 0) {
      chkHeaderAll.checked = false;
      chatTableBody.innerHTML = `
        <tr class="empty-row">
          <td colspan="5">
            <div class="empty-state">
              <div class="empty-title">没有符合当前筛选条件的对话</div>
              <div class="empty-desc">请尝试清空搜索词或切换筛选标签。</div>
            </div>
          </td>
        </tr>`;
      return;
    }

    chkHeaderAll.checked = visible.every((c) => selectedIds.has(c.id));

    const fragment = document.createDocumentFragment();

    visible.forEach((chat, idx) => {
      const tr = document.createElement('tr');
      const checked = selectedIds.has(chat.id);
      if (checked) tr.classList.add('row-selected');

      // Checkbox cell
      const tdCheck = document.createElement('td');
      tdCheck.className = 'col-check';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = checked;
      cb.disabled = isBatchRunning || isDeleting;
      cb.addEventListener('click', (ev) => {
        const shouldCheck = cb.checked;
        if (ev.shiftKey && lastClickedIndex >= 0 && lastClickedIndex < visible.length) {
          const [from, to] =
            lastClickedIndex < idx ? [lastClickedIndex, idx] : [idx, lastClickedIndex];
          for (let i = from; i <= to; i++) {
            if (shouldCheck) selectedIds.add(visible[i].id);
            else selectedIds.delete(visible[i].id);
          }
        } else {
          if (shouldCheck) selectedIds.add(chat.id);
          else selectedIds.delete(chat.id);
        }
        lastClickedIndex = idx;
        renderTable();
      });
      tdCheck.appendChild(cb);

      // Index cell
      const tdIdx = document.createElement('td');
      tdIdx.className = 'col-index';
      tdIdx.textContent = String(idx + 1);

      // Title cell
      const tdTitle = document.createElement('td');
      tdTitle.className = 'col-title';
      if (chat.isGem) {
        const gemBadge = document.createElement('span');
        gemBadge.className = 'gem-badge';
        gemBadge.textContent = chat.gemId ? `Gem: ${chat.gemId}` : 'Gem';
        tdTitle.appendChild(gemBadge);
      }
      const link = document.createElement('a');
      link.href = chat.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.className = 'chat-link';
      link.textContent = chat.title || '未命名对话';
      tdTitle.appendChild(link);

      const idSub = document.createElement('span');
      idSub.className = 'chat-id-sub';
      const dateLabel = chat.updatedAtMs ? `${formatLocalDate(chat.updatedAtMs)} · ` : '';
      idSub.textContent = `${dateLabel}#${chat.id.slice(0, 10)}`;
      tdTitle.appendChild(idSub);

      // Status cell
      const tdStatus = document.createElement('td');
      tdStatus.className = 'col-status';
      const statusInfo = renderStatusBadge(chat);
      const pill = document.createElement('span');
      pill.className = statusInfo.className;
      pill.textContent = statusInfo.text;
      tdStatus.appendChild(pill);

      // Action cell
      const tdAction = document.createElement('td');
      tdAction.className = 'col-action';
      if (exportedHistory[chat.id] && !isBatchRunning && !isDeleting) {
        const btnResetOne = document.createElement('button');
        btnResetOne.type = 'button';
        btnResetOne.className = 'link-btn';
        btnResetOne.textContent = '重置未导出';
        btnResetOne.title = '清除该条目的已导出标记，以便重新导出';
        btnResetOne.addEventListener('click', () => unmarkChatExported(chat.id));
        tdAction.appendChild(btnResetOne);
      }

      tr.append(tdCheck, tdIdx, tdTitle, tdStatus, tdAction);
      fragment.appendChild(tr);
    });

    chatTableBody.innerHTML = '';
    chatTableBody.appendChild(fragment);
  }

  // Live progress listener during full history scan
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'SCAN_PROGRESS' && isScanning) {
      const modeText = msg.mode === 'rpc' ? '接口分页拉取中' : '侧边栏滚动中';
      btnScanAll.textContent = `⏳ ${modeText}... 已发现 ${msg.count} 条 (第 ${msg.page} 页)`;
    }
  });

  async function runScan(loadAll) {
    if (isScanning || isBatchRunning || isDeleting) return;
    isScanning = true;
    const origScanAllText = '⏬ 拉取全部历史对话（分页全量）';
    btnScanVisible.disabled = true;
    btnScanAll.disabled = true;
    if (loadAll) {
      btnScanAll.textContent = '⏳ 正在连接并拉取分页...';
      btnStopScan.classList.remove('hidden');
    }

    log(
      loadAll
        ? '开始通过 Gemini 原生分页接口全量拉取全部历史对话（不受后台标签页滚动限制）...'
        : '正在扫描侧边栏首屏已加载的对话列表...'
    );

    try {
      const tabId = await checkGeminiTab(true);
      if (!tabId) {
        throw new Error('未能打开或连接 Gemini 标签页，请先登录 https://gemini.google.com');
      }

      const resp = await chrome.runtime.sendMessage({
        type: 'SEND_TO_GEMINI_TAB',
        tabId,
        payload: {
          type: 'SCAN_SIDEBAR_CHATS',
          loadAll,
          maxRounds: 150
        }
      });

      if (!resp || !resp.ok || !resp.data?.ok) {
        throw new Error(resp?.data?.error || resp?.error || '扫描历史列表失败');
      }

      chats = resp.data.chats || [];
      const source = resp.data.source || '';
      runtimeStatus.clear();
      lastClickedIndex = -1;

      // Default select all unexported items for immediate convenience
      selectedIds.clear();
      for (const c of chats) {
        if (!exportedHistory[c.id]) {
          selectedIds.add(c.id);
        }
      }

      const unexportedCount = selectedIds.size;
      const stats = resp.data.stats || {};
      const statsNote =
        typeof stats.domCount === 'number'
          ? `（侧边栏DOM ${stats.domCount} 条 / 接口分页 ${stats.rpcCount || 0} 条）`
          : '';
      const engineLabel =
        source === 'rpc-maziqc'
          ? '原生分页接口全量拉取'
          : source === 'dom-scroll'
          ? `DOM 滚动兜底 (${resp.data.rpcFallbackReason || '接口未命中'})`
          : '首屏快速扫描';
      log(
        `扫描完成 [${engineLabel}]：共发现 ${chats.length} 条对话${statsNote}，未导出 ${unexportedCount} 条。`,
        'ok'
      );
      renderTable();
    } catch (err) {
      log(`扫描失败：${err?.message || String(err)}`, 'err');
    } finally {
      isScanning = false;
      btnScanVisible.disabled = false;
      btnScanAll.disabled = false;
      btnScanAll.textContent = origScanAllText;
      btnStopScan.classList.add('hidden');
      updateCounts();
    }
  }

  async function extractSingleChatInBatch(tabId, item) {
    // 1. Try fast SPA sidebar click first
    const firstTry = await chrome.runtime.sendMessage({
      type: 'SEND_TO_GEMINI_TAB',
      tabId,
      payload: {
        type: 'OPEN_AND_EXTRACT_CHAT',
        chatId: item.id,
        settings,
        afterHardNav: false
      }
    });

    if (firstTry?.ok && firstTry.data?.ok && firstTry.data.chat) {
      return firstTry.data.chat;
    }

    // 2. Fallback to direct URL navigation if sidebar item was virtualized out of DOM
    if (firstTry?.data?.needHardNavigate || !firstTry?.ok) {
      const navResp = await chrome.runtime.sendMessage({
        type: 'NAVIGATE_GEMINI_TAB',
        tabId,
        url: item.url
      });
      if (!navResp?.ok) {
        throw new Error(navResp?.error || '页面跳转失败');
      }

      const secondTry = await chrome.runtime.sendMessage({
        type: 'SEND_TO_GEMINI_TAB',
        tabId,
        payload: {
          type: 'OPEN_AND_EXTRACT_CHAT',
          chatId: item.id,
          settings,
          afterHardNav: true
        }
      });

      if (secondTry?.ok && secondTry.data?.ok && secondTry.data.chat) {
        return secondTry.data.chat;
      }
      throw new Error(secondTry?.data?.error || secondTry?.error || '跳转后提取对话失败');
    }

    throw new Error(firstTry?.data?.error || '提取对话失败');
  }

  async function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    await chrome.downloads.download({
      url,
      filename,
      saveAs: false,
      conflictAction: 'uniquify'
    });
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async function startBatchExport() {
    if (isBatchRunning || selectedIds.size === 0) return;

    const queue = chats.filter((c) => selectedIds.has(c.id));
    if (queue.length === 0) return;

    const tabId = await checkGeminiTab(true);
    if (!tabId) {
      log('无法找到 Gemini 标签页，请先打开 https://gemini.google.com 并登录。', 'err');
      return;
    }

    isBatchRunning = true;
    stopBatchRequested = false;
    const startedAt = Date.now();

    btnStartBatch.classList.add('hidden');
    btnStopBatch.classList.remove('hidden');
    btnStopBatch.disabled = false;
    btnStopBatch.textContent = '⏹ 停止并保存已导出部分';
    btnBatchDelete.disabled = true;
    btnScanVisible.disabled = true;
    btnScanAll.disabled = true;
    progressArea.classList.remove('hidden');
    progressBar.classList.remove('danger-fill');

    const useZip = settings.batchMode === 'zip';
    const zip = useZip ? new window.SimpleZip() : null;
    const useFastRpc = settings.fastRpcExport !== false;
    const concurrency = useFastRpc ? Math.min(6, Math.max(1, settings.batchConcurrency || 3)) : 1;

    let exportedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let finishedSteps = 0;
    const totalSteps = queue.length;

    const updateProgressUi = (currentTitle) => {
      progressNumbers.textContent = `${finishedSteps} / ${totalSteps}`;
      progressBar.style.width = `${Math.round((finishedSteps / totalSteps) * 100)}%`;
      if (currentTitle) {
        progressText.textContent = currentTitle;
      }
    };

    // Pre-filter already-exported items instantly (0ms delay!)
    const workItems = [];
    for (const item of queue) {
      if (settings.skipExported && exportedHistory[item.id]) {
        skippedCount++;
        finishedSteps++;
        runtimeStatus.set(item.id, { state: 'skipped', text: '↷ 已跳过 (防重复)' });
      } else {
        workItems.push(item);
      }
    }
    if (skippedCount > 0) {
      log(`已快速跳过 ${skippedCount} 条此前已导出的对话。`, 'warn');
    }
    updateProgressUi(`准备导出剩余 ${workItems.length} 条对话...`);
    renderTable();

    const saveSingleResult = async (item, extracted) => {
      if (
        (!extracted.title || extracted.title === 'Gemini Conversation') &&
        item.title &&
        item.title !== '未命名对话'
      ) {
        extracted.title = item.title;
      }

      const finalFilename = window.GeminiMarkdown.formatChatFilename(
        settings.filenamePattern,
        extracted
      );

      if (useZip) {
        const zipEntryPath =
          item.isGem && item.gemId
            ? `gems/${window.GeminiMarkdown.sanitizeFilenameSegment(item.gemId, 40)}/${finalFilename}`
            : finalFilename;
        zip.addFile(zipEntryPath, extracted.markdown);
      } else {
        const sub =
          item.isGem && item.gemId
            ? `${settings.exportSubfolder || ''}/gems/${item.gemId}`
            : settings.exportSubfolder;
        const savePath = buildDownloadPath(sub, finalFilename);
        const mdBlob = new Blob([extracted.markdown], {
          type: 'text/markdown;charset=utf-8'
        });
        await downloadBlob(mdBlob, savePath);
      }

      markChatExportedSync(extracted);
      exportedCount++;
      runtimeStatus.set(item.id, {
        state: 'done',
        text: `✓ 成功 (${extracted.messageCount}条)`
      });
    };

    log(
      `开始批量导出：待抓取 ${workItems.length} 条，模式=${
        useFastRpc ? `⚡极速接口直拉 (${concurrency}路并发)` : '传统页面渲染'
      }，输出=${useZip ? 'ZIP 打包' : '独立 .md'}`
    );

    const domFallbackQueue = [];

    if (useFastRpc && workItems.length > 0) {
      // Grab session tokens once up front so workers don't repeat executeScript
      const tokResp = await chrome.runtime.sendMessage({
        type: 'GET_WIZ_TOKENS',
        tabId
      });
      const sharedWizTokens = tokResp?.wizTokens || {};

      let nextIdx = 0;

      const rpcWorker = async (workerId) => {
        // Slight initial stagger across workers
        if (workerId > 0) await sleep(workerId * 70);

        while (!stopBatchRequested) {
          const myIdx = nextIdx++;
          if (myIdx >= workItems.length) break;

          const item = workItems[myIdx];
          runtimeStatus.set(item.id, { state: 'running', text: '⚡ 极速拉取中...' });
          updateProgressUi(`正在并发导出：${item.title}`);
          scheduleRenderTable();

          try {
            const resp = await chrome.runtime.sendMessage({
              type: 'SEND_TO_GEMINI_TAB',
              tabId,
              payload: {
                type: 'FETCH_CHAT_FAST_RPC',
                chatId: item.id,
                titleHint: item.title,
                urlHint: item.url,
                gemId: item.gemId,
                isGem: item.isGem,
                settings,
                wizTokens: sharedWizTokens
              }
            });

            if (resp?.ok && resp.data?.ok && resp.data.chat) {
              const extracted = resp.data.chat;
              await saveSingleResult(item, extracted);
              finishedSteps++;
              updateProgressUi(`已完成：${extracted.title}`);
              log(
                `⚡ 导出成功 [${finishedSteps}/${totalSteps}]: ${extracted.title} (${extracted.messageCount} 条消息)`,
                'ok'
              );
            } else if (resp?.data?.fallbackToDom) {
              runtimeStatus.set(item.id, { state: 'running', text: '⏳ 待页面回退提取' });
              domFallbackQueue.push(item);
            } else {
              throw new Error(resp?.data?.error || resp?.error || '接口返回异常');
            }
          } catch (err) {
            // Queue into DOM fallback rather than failing immediately!
            runtimeStatus.set(item.id, { state: 'running', text: '⏳ 待页面回退提取' });
            domFallbackQueue.push(item);
          }

          scheduleRenderTable();

          if (!stopBatchRequested && nextIdx < workItems.length) {
            await sleep(settings.batchDelayMs || 150);
          }
        }
      };

      const workers = Array.from(
        { length: Math.min(concurrency, workItems.length) },
        (_, w) => rpcWorker(w)
      );
      await Promise.all(workers);
    } else {
      domFallbackQueue.push(...workItems);
    }

    // Sequential DOM fallback for any special conversations (or if user unchecked Fast RPC)
    if (!stopBatchRequested && domFallbackQueue.length > 0) {
      if (useFastRpc) {
        log(`有 ${domFallbackQueue.length} 条特殊对话转入页面渲染回退提取...`, 'warn');
      }

      for (let i = 0; i < domFallbackQueue.length; i++) {
        if (stopBatchRequested) break;
        const item = domFallbackQueue[i];
        runtimeStatus.set(item.id, { state: 'running', text: '⏳ 页面提取中...' });
        updateProgressUi(`正在页面提取：${item.title}`);
        renderTable();

        try {
          const extracted = await extractSingleChatInBatch(tabId, item);
          await saveSingleResult(item, extracted);
          finishedSteps++;
          updateProgressUi(`已完成：${extracted.title}`);
          log(
            `导出成功 [${finishedSteps}/${totalSteps}]: ${extracted.title} (${extracted.messageCount} 条消息)`,
            'ok'
          );
        } catch (err) {
          failedCount++;
          finishedSteps++;
          const reason = err?.message || String(err);
          runtimeStatus.set(item.id, { state: 'error', text: '✗ 导出失败' });
          updateProgressUi(`失败：${item.title}`);
          log(`导出失败 [${finishedSteps}/${totalSteps}] 《${item.title}》: ${reason}`, 'err');
        }

        renderTable();
        if (i < domFallbackQueue.length - 1 && !stopBatchRequested) {
          await sleep(Math.max(500, settings.batchDelayMs || 500));
        }
      }
    }

    if (stopBatchRequested) {
      log('已按指令停止后续任务，正在保存已完成的对话...', 'warn');
    }

    await flushHistoryToStorage();

    if (useZip && zip.files.length > 0) {
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(
        now.getHours()
      )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const zipName = buildDownloadPath(
        settings.exportSubfolder,
        `gemini-chats-${stamp}.zip`
      );
      const zipBlob = zip.generateBlob();
      await downloadBlob(zipBlob, zipName);
      log(`已打包下载 ZIP 文件：${zipName}（内含 ${zip.files.length} 篇 Markdown）`, 'ok');
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    progressText.textContent = `完成（耗时 ${elapsedSec}s）：成功 ${exportedCount} 条，跳过 ${skippedCount} 条，失败 ${failedCount} 条`;
    log(
      `批量导出完成！总耗时 ${elapsedSec} 秒 — 成功 ${exportedCount} 条，防重复跳过 ${skippedCount} 条，失败 ${failedCount} 条。`,
      exportedCount > 0 ? 'ok' : 'warn'
    );

    isBatchRunning = false;
    stopBatchRequested = false;
    btnStopBatch.classList.add('hidden');
    btnStartBatch.classList.remove('hidden');
    btnScanVisible.disabled = false;
    btnScanAll.disabled = false;
    renderTable();
  }

  // ============================================================================
  // Batch Delete Flow (with Safety Modal + Concurrent GzXR5e RPC)
  // ============================================================================

  function openDeleteModal() {
    if (isDeleting || isBatchRunning || isScanning || selectedIds.size === 0) return;

    const targets = chats.filter((c) => selectedIds.has(c.id));
    if (targets.length === 0) return;

    const unexportedCount = targets.filter((c) => !exportedHistory[c.id]).length;
    deleteModalSummary.innerHTML = `你勾选了 <strong>${targets.length}</strong> 条 Gemini 历史对话准备删除。`;

    if (unexportedCount > 0) {
      deleteUnexportedWarn.textContent = `⚠️ 注意：其中包含 ${unexportedCount} 条「尚未导出备份」的对话！强烈建议先点「开始批量导出」保存本地备份后再删除。`;
      deleteUnexportedWarn.classList.remove('hidden');
    } else {
      deleteUnexportedWarn.classList.add('hidden');
    }

    deletePreviewList.innerHTML = '';
    const maxPreview = 8;
    targets.slice(0, maxPreview).forEach((t) => {
      const li = document.createElement('li');
      const statusTag = exportedHistory[t.id] ? '[已备份] ' : '[未备份] ';
      li.textContent = `${statusTag}${t.title || '未命名对话'}`;
      deletePreviewList.appendChild(li);
    });
    if (targets.length > maxPreview) {
      const more = document.createElement('li');
      more.textContent = `……以及其余 ${targets.length - maxPreview} 条对话`;
      deletePreviewList.appendChild(more);
    }

    inputConfirmDelete.value = '';
    btnConfirmDelete.disabled = true;
    btnConfirmDelete.textContent = `🗑️ 确认永久删除 (${targets.length} 条)`;
    deleteModal.classList.remove('hidden');
    requestAnimationFrame(() => inputConfirmDelete.focus());
  }

  function closeDeleteModal() {
    deleteModal.classList.add('hidden');
  }

  async function startBatchDelete() {
    if (isDeleting || isBatchRunning || selectedIds.size === 0) return;

    const queue = chats.filter((c) => selectedIds.has(c.id));
    if (queue.length === 0) return;

    const tabId = await checkGeminiTab(true);
    if (!tabId) {
      log('无法找到 Gemini 标签页，请先打开 https://gemini.google.com 并登录。', 'err');
      return;
    }

    isDeleting = true;
    stopDeleteRequested = false;
    const startedAt = Date.now();

    btnBatchDelete.classList.add('hidden');
    btnStopDelete.classList.remove('hidden');
    btnStopDelete.disabled = false;
    btnStopDelete.textContent = '⏹ 停止删除';
    btnStartBatch.disabled = true;
    btnScanVisible.disabled = true;
    btnScanAll.disabled = true;

    progressArea.classList.remove('hidden');
    progressBar.classList.add('danger-fill');
    progressBar.style.width = '0%';

    const totalSteps = queue.length;
    let finishedSteps = 0;
    let deletedCount = 0;
    let failedCount = 0;
    const deletedIds = new Set();

    const updateDeleteProgress = (text) => {
      progressNumbers.textContent = `${finishedSteps} / ${totalSteps}`;
      progressBar.style.width = `${Math.round((finishedSteps / totalSteps) * 100)}%`;
      if (text) progressText.textContent = text;
    };

    const concurrency = Math.min(3, Math.max(1, settings.batchConcurrency || 3));
    log(`开始批量删除：共 ${totalSteps} 条对话（${concurrency} 路并发）...`, 'warn');
    updateDeleteProgress(`正在删除选中的 ${totalSteps} 条对话...`);

    const tokResp = await chrome.runtime.sendMessage({
      type: 'GET_WIZ_TOKENS',
      tabId
    });
    const sharedWizTokens = tokResp?.wizTokens || {};

    let nextIdx = 0;

    const deleteWorker = async (workerId) => {
      if (workerId > 0) await sleep(workerId * 80);

      while (!stopDeleteRequested) {
        const myIdx = nextIdx++;
        if (myIdx >= queue.length) break;

        const item = queue[myIdx];
        runtimeStatus.set(item.id, { state: 'running', text: '🗑️ 正在删除...' });
        updateDeleteProgress(`正在删除：${item.title}`);
        scheduleRenderTable();

        try {
          const resp = await chrome.runtime.sendMessage({
            type: 'SEND_TO_GEMINI_TAB',
            tabId,
            payload: {
              type: 'DELETE_CHAT_RPC',
              chatId: item.id,
              wizTokens: sharedWizTokens
            }
          });

          if (resp?.ok && resp.data?.ok) {
            deletedCount++;
            deletedIds.add(item.id);
            selectedIds.delete(item.id);
            runtimeStatus.set(item.id, { state: 'done', text: '✓ 已永久删除' });
            finishedSteps++;
            updateDeleteProgress(`已删除：${item.title}`);
            log(`🗑️ 已删除 [${finishedSteps}/${totalSteps}]: ${item.title}`, 'ok');
          } else {
            throw new Error(resp?.data?.error || resp?.error || '服务端未确认删除');
          }
        } catch (err) {
          failedCount++;
          finishedSteps++;
          runtimeStatus.set(item.id, { state: 'error', text: '✗ 删除失败' });
          log(`删除失败 [${finishedSteps}/${totalSteps}] 《${item.title}》: ${err?.message || String(err)}`, 'err');
        }

        scheduleRenderTable();

        if (!stopDeleteRequested && nextIdx < queue.length) {
          await sleep(Math.max(150, settings.batchDelayMs || 180));
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(concurrency, queue.length) },
      (_, w) => deleteWorker(w)
    );
    await Promise.all(workers);

    if (stopDeleteRequested) {
      log('已手动停止剩余删除任务。', 'warn');
    }

    // Remove deleted items from local list so the table reflects the updated cloud state
    if (deletedIds.size > 0) {
      chats = chats.filter((c) => !deletedIds.has(c.id));
      for (const id of deletedIds) {
        runtimeStatus.delete(id);
      }
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    progressText.textContent = `删除结束（耗时 ${elapsedSec}s）：成功删除 ${deletedCount} 条，失败 ${failedCount} 条`;
    log(
      `批量删除完成！耗时 ${elapsedSec} 秒 — 成功删除 ${deletedCount} 条，失败 ${failedCount} 条（刷新 Gemini 页面即可看到侧边栏已同步清理）。`,
      deletedCount > 0 ? 'ok' : 'warn'
    );

    isDeleting = false;
    stopDeleteRequested = false;
    btnStopDelete.classList.add('hidden');
    btnBatchDelete.classList.remove('hidden');
    btnScanVisible.disabled = false;
    btnScanAll.disabled = false;
    renderTable();
  }

  geminiTabSelect.addEventListener('change', async () => {
    const picked = parseInt(geminiTabSelect.value, 10);
    if (picked) {
      geminiTabId = picked;
      await checkGeminiTab(false);
      log(`已切换目标 Gemini 标签页为 #${picked}，请重新点击拉取列表。`);
    }
  });

  // Event Bindings
  btnScanVisible.addEventListener('click', () => runScan(false));
  btnScanAll.addEventListener('click', () => runScan(true));
  btnStopScan.addEventListener('click', async () => {
    if (geminiTabId) {
      await chrome.runtime.sendMessage({
        type: 'SEND_TO_GEMINI_TAB',
        tabId: geminiTabId,
        payload: { type: 'ABORT_SCAN' }
      });
      log('已发送停止滚动指令，正在汇总已发现的对话...', 'warn');
    }
  });

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value;
    lastClickedIndex = -1;
    renderTable();
  });

  selSortOrder.addEventListener('change', () => {
    sortOrder = selSortOrder.value || 'gemini';
    lastClickedIndex = -1;
    renderTable();
  });

  document.getElementById('btnSelectOlderThanN').addEventListener('click', () => {
    if (isBatchRunning || isDeleting) return;
    const keepN = Math.max(0, parseInt(inputKeepRecentN.value, 10) || 0);
    const visible = getFilteredChats();
    selectedIds.clear();
    visible.forEach((c, idx) => {
      if (idx >= keepN) {
        selectedIds.add(c.id);
      }
    });
    renderTable();
    log(`已保留列表最前面 ${Math.min(keepN, visible.length)} 条对话，并自动勾选其余 ${selectedIds.size} 条旧对话。`);
  });

  filterTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.tab-btn');
    if (!btn) return;
    for (const b of filterTabs.querySelectorAll('.tab-btn')) {
      b.classList.remove('active');
    }
    btn.classList.add('active');
    activeFilter = btn.dataset.filter || 'all';
    lastClickedIndex = -1;
    renderTable();
  });

  document.getElementById('btnSelectUnexported').addEventListener('click', () => {
    if (isBatchRunning || isDeleting) return;
    selectedIds.clear();
    for (const c of chats) {
      if (!exportedHistory[c.id]) selectedIds.add(c.id);
    }
    renderTable();
  });

  document.getElementById('btnSelectExported').addEventListener('click', () => {
    if (isBatchRunning || isDeleting) return;
    selectedIds.clear();
    for (const c of chats) {
      if (exportedHistory[c.id]) selectedIds.add(c.id);
    }
    renderTable();
  });

  document.getElementById('btnSelectVisible').addEventListener('click', () => {
    if (isBatchRunning || isDeleting) return;
    for (const c of getFilteredChats()) {
      selectedIds.add(c.id);
    }
    renderTable();
  });

  document.getElementById('btnClearSelection').addEventListener('click', () => {
    if (isBatchRunning || isDeleting) return;
    selectedIds.clear();
    renderTable();
  });

  chkHeaderAll.addEventListener('change', () => {
    if (isBatchRunning || isDeleting) return;
    const visible = getFilteredChats();
    if (chkHeaderAll.checked) {
      for (const c of visible) selectedIds.add(c.id);
    } else {
      for (const c of visible) selectedIds.delete(c.id);
    }
    renderTable();
  });

  btnStartBatch.addEventListener('click', startBatchExport);
  btnStopBatch.addEventListener('click', () => {
    stopBatchRequested = true;
    btnStopBatch.disabled = true;
    btnStopBatch.textContent = '⏳ 正在等待当前条完成并保存...';
  });

  btnBatchDelete.addEventListener('click', openDeleteModal);
  btnStopDelete.addEventListener('click', () => {
    stopDeleteRequested = true;
    btnStopDelete.disabled = true;
    btnStopDelete.textContent = '⏳ 正在停止...';
  });

  document.getElementById('btnCloseDeleteModal').addEventListener('click', closeDeleteModal);
  document.getElementById('btnCancelDelete').addEventListener('click', closeDeleteModal);
  deleteModal.addEventListener('click', (e) => {
    if (e.target === deleteModal) closeDeleteModal();
  });
  inputConfirmDelete.addEventListener('input', () => {
    btnConfirmDelete.disabled = inputConfirmDelete.value.trim() !== 'DELETE';
  });
  inputConfirmDelete.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !btnConfirmDelete.disabled) {
      closeDeleteModal();
      startBatchDelete();
    } else if (e.key === 'Escape') {
      closeDeleteModal();
    }
  });
  btnConfirmDelete.addEventListener('click', () => {
    if (inputConfirmDelete.value.trim() !== 'DELETE') return;
    closeDeleteModal();
    startBatchDelete();
  });

  // Settings change listeners
  [
    setFrontmatter,
    setThinking,
    setAutoScrollTop,
    setHeadingStyle,
    setFilenamePattern,
    setSubfolder,
    setFastRpcExport,
    setBatchConcurrency,
    setBatchDelay,
    selBatchMode,
    chkSkipExported
  ].forEach((el) => {
    el.addEventListener('change', saveSettings);
    if (el.tagName === 'INPUT' && (el.type === 'text' || el.type === 'number')) {
      el.addEventListener('input', updateFilenamePreview);
    }
  });

  // Export / Import / Clear Deduplication History
  document.getElementById('btnExportHistoryJson').addEventListener('click', async () => {
    const blob = new Blob([JSON.stringify(exportedHistory, null, 2)], {
      type: 'application/json;charset=utf-8'
    });
    await downloadBlob(blob, 'gemini-export-history-backup.json');
    log('已导出防重复历史记录备份 JSON。', 'ok');
  });

  document.getElementById('inputImportHistoryJson').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('JSON 格式不正确');
      }
      exportedHistory = { ...exportedHistory, ...parsed };
      await chrome.storage.local.set({ exportedHistory });
      updateHistoryCounter();
      renderTable();
      log(`成功导入历史记录，当前累计 ${Object.keys(exportedHistory).length} 条。`, 'ok');
    } catch (err) {
      log(`导入记录失败：${err?.message || String(err)}`, 'err');
    } finally {
      e.target.value = '';
    }
  });

  document.getElementById('btnClearHistory').addEventListener('click', async () => {
    const count = Object.keys(exportedHistory).length;
    if (count === 0) return;
    if (!confirm(`确定要清空全部 ${count} 条已导出标记吗？清空后批量导出将不再自动跳过它们。`)) {
      return;
    }
    exportedHistory = {};
    runtimeStatus.clear();
    await chrome.storage.local.set({ exportedHistory: {} });
    updateHistoryCounter();
    renderTable();
    log('已清空全部防重复导出历史记录。', 'warn');
  });

  document.getElementById('btnClearLog').addEventListener('click', () => {
    logBox.innerHTML = '';
  });

  // Init
  (async () => {
    await loadStateFromStorage();
    await checkGeminiTab(false);
    renderTable();
    log('就绪。点击上方「扫描当前已加载列表」或「自动滚动加载全部历史」即可免费批量导出。');
  })();
})();
