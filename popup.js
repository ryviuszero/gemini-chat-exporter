/**
 * Gemini Chat Exporter - Popup Controller
 * 1-click export current Gemini chat to .md or copy Markdown to clipboard.
 */
(function () {
  const chatTitleEl = document.getElementById('chatTitle');
  const chatMetaEl = document.getElementById('chatMeta');
  const btnExportCurrent = document.getElementById('btnExportCurrent');
  const btnCopyCurrent = document.getElementById('btnCopyCurrent');
  const btnOpenGemini = document.getElementById('btnOpenGemini');
  const currentActions = document.getElementById('currentActions');
  const notGeminiActions = document.getElementById('notGeminiActions');
  const historyStat = document.getElementById('historyStat');
  const toastEl = document.getElementById('toast');

  let activeTabId = null;
  let settings = {};
  let exportedHistory = {};

  function showToast(text, kind = 'success') {
    toastEl.textContent = text;
    toastEl.className = `toast ${kind}`;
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

  async function loadStorage() {
    const data = await chrome.storage.local.get(['settings', 'exportedHistory']);
    settings = data.settings || {};
    exportedHistory = data.exportedHistory || {};
    const count = Object.keys(exportedHistory).length;
    historyStat.textContent = `累计已导出 ${count} 条对话`;
  }

  async function recordExported(chat) {
    const latest = await chrome.storage.local.get(['exportedHistory']);
    const map = latest.exportedHistory || {};
    map[chat.id] = {
      title: chat.title,
      url: chat.url,
      messageCount: chat.messageCount,
      exportedAt: new Date().toISOString()
    };
    await chrome.storage.local.set({ exportedHistory: map });
    exportedHistory = map;
    historyStat.textContent = `累计已导出 ${Object.keys(map).length} 条对话`;
  }

  function renderExportBadge(chatId, turnCount) {
    chatMetaEl.innerHTML = '';

    const countSpan = document.createElement('span');
    countSpan.textContent = `${turnCount} 条消息块`;
    chatMetaEl.appendChild(countSpan);

    const badge = document.createElement('span');
    const prev = chatId && exportedHistory[chatId];
    if (prev) {
      let dateStr = '';
      if (prev.exportedAt) {
        const d = new Date(prev.exportedAt);
        if (!Number.isNaN(d.getTime())) {
          const pad = (n) => String(n).padStart(2, '0');
          dateStr = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        }
      }
      badge.className = 'status-pill exported';
      badge.textContent = `✓ 已导出 ${dateStr}`;
    } else {
      badge.className = 'status-pill unexported';
      badge.textContent = '未导出';
    }
    chatMetaEl.appendChild(badge);
  }

  async function detectCurrentTab() {
    await loadStorage();
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    if (!tab || !tab.url || !tab.url.startsWith('https://gemini.google.com/')) {
      chatTitleEl.textContent = '当前标签页不是 Gemini';
      chatMetaEl.textContent = '切换到已打开的 Gemini 对话，或直接进入批量导出中心。';
      currentActions.classList.add('hidden');
      notGeminiActions.classList.remove('hidden');
      return;
    }

    activeTabId = tab.id;

    const resp = await chrome.runtime.sendMessage({
      type: 'SEND_TO_GEMINI_TAB',
      tabId: activeTabId,
      payload: { type: 'PING' }
    });

    if (!resp || !resp.ok || !resp.data?.ok) {
      chatTitleEl.textContent = '无法连接当前 Gemini 页面';
      chatMetaEl.textContent = resp?.error || '请刷新一下 Gemini 页面后重试';
      return;
    }

    const info = resp.data;
    if (!info.turnCount || info.turnCount === 0) {
      chatTitleEl.textContent = '尚未打开具体对话';
      chatMetaEl.textContent = '请在左侧点击一条对话，或进入批量导出中心勾选导出。';
      btnExportCurrent.disabled = true;
      btnCopyCurrent.disabled = true;
      return;
    }

    chatTitleEl.textContent = info.title || tab.title || '当前 Gemini 对话';
    renderExportBadge(info.chatId, info.turnCount);
    btnExportCurrent.disabled = false;
    btnCopyCurrent.disabled = false;
  }

  async function fetchCurrentMarkdown() {
    const resp = await chrome.runtime.sendMessage({
      type: 'SEND_TO_GEMINI_TAB',
      tabId: activeTabId,
      payload: {
        type: 'EXTRACT_CURRENT_CHAT',
        settings
      }
    });

    if (!resp || !resp.ok || !resp.data?.ok) {
      throw new Error(resp?.data?.error || resp?.error || '提取对话失败');
    }
    return resp.data.chat;
  }

  btnExportCurrent.addEventListener('click', async () => {
    const originalText = btnExportCurrent.textContent;
    btnExportCurrent.disabled = true;
    btnExportCurrent.textContent = '⏳ 正在加载并转换...';
    toastEl.classList.add('hidden');

    try {
      const chat = await fetchCurrentMarkdown();
      const blob = new Blob([chat.markdown], { type: 'text/markdown;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      const savePath = buildDownloadPath(settings.exportSubfolder, chat.filename);

      await chrome.downloads.download({
        url: blobUrl,
        filename: savePath,
        saveAs: false,
        conflictAction: 'uniquify'
      });

      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
      await recordExported(chat);
      renderExportBadge(chat.id, chat.messageCount);
      showToast(`已导出：${savePath}（共 ${chat.messageCount} 条消息）`, 'success');
    } catch (err) {
      showToast(err?.message || String(err), 'error');
    } finally {
      btnExportCurrent.disabled = false;
      btnExportCurrent.textContent = originalText;
    }
  });

  btnCopyCurrent.addEventListener('click', async () => {
    const originalText = btnCopyCurrent.textContent;
    btnCopyCurrent.disabled = true;
    btnCopyCurrent.textContent = '⏳ 正在转换...';
    toastEl.classList.add('hidden');

    try {
      const chat = await fetchCurrentMarkdown();
      await navigator.clipboard.writeText(chat.markdown);
      showToast(`已复制《${chat.title}》Markdown 到剪贴板！`, 'success');
    } catch (err) {
      showToast(err?.message || String(err), 'error');
    } finally {
      btnCopyCurrent.disabled = false;
      btnCopyCurrent.textContent = originalText;
    }
  });

  btnOpenGemini.addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://gemini.google.com/app' });
  });

  document.getElementById('btnOpenBatch').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  document.getElementById('openOptionsTop').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  detectCurrentTab().catch((err) => {
    showToast(err?.message || String(err), 'error');
  });
})();
