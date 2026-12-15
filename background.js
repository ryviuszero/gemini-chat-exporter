/**
 * Gemini Chat Exporter - Background Service Worker (MV3)
 * Purely local orchestration: tab lookup, on-demand content script injection,
 * SPA/URL navigation helper for batch export, and settings initialization.
 */

const DEFAULT_SETTINGS = {
  includeFrontmatter: true,
  includeThinking: false,
  headingStyle: 'h2', // 'h1' | 'h2' | 'callout'
  filenamePattern: '{date}_{title}', // supports {date}, {datetime}, {title}, {id}
  exportSubfolder: 'Gemini-Exports',
  batchMode: 'zip', // 'zip' | 'files'
  skipExported: true,
  fastRpcExport: true,
  batchConcurrency: 3,
  batchDelayMs: 150,
  autoScrollChatTop: true
};

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get(['settings', 'exportedHistory']);
  if (!stored.settings) {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  } else {
    await chrome.storage.local.set({
      settings: { ...DEFAULT_SETTINGS, ...stored.settings }
    });
  }
  if (!stored.exportedHistory) {
    await chrome.storage.local.set({ exportedHistory: {} });
  }
});

const REQUIRED_CONTENT_VERSION = '1.3.3';
const verifiedTabs = new Set();
const injectingTabs = new Map();

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    verifiedTabs.delete(tabId);
  }
});
chrome.tabs.onRemoved.addListener((tabId) => {
  verifiedTabs.delete(tabId);
  injectingTabs.delete(tabId);
});

async function ensureContentScript(tabId, forceCheck = false) {
  if (!forceCheck && verifiedTabs.has(tabId)) {
    return true;
  }

  if (injectingTabs.has(tabId)) {
    return injectingTabs.get(tabId);
  }

  const job = (async () => {
    try {
      const pong = await chrome.tabs.sendMessage(tabId, { type: 'PING' });
      if (pong && pong.ok && pong.version === REQUIRED_CONTENT_VERSION) {
        verifiedTabs.add(tabId);
        return true;
      }
    } catch (_) {
      // Not injected or outdated
    }

    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['lib/markdown.js', 'content.js']
    });

    const pong = await chrome.tabs.sendMessage(tabId, { type: 'PING' });
    const ok = Boolean(pong && pong.ok);
    if (ok) verifiedTabs.add(tabId);
    return ok;
  })();

  injectingTabs.set(tabId, job);
  try {
    return await job;
  } finally {
    injectingTabs.delete(tabId);
  }
}

async function findOrOpenGeminiTab({ openIfMissing = false, active = false } = {}) {
  // Prefer currently active Gemini tab in focused window first
  const activeTabs = await chrome.tabs.query({
    active: true,
    currentWindow: true,
    url: 'https://gemini.google.com/*'
  });
  if (activeTabs.length > 0) return activeTabs[0];

  const allGeminiTabs = await chrome.tabs.query({
    url: 'https://gemini.google.com/*'
  });
  if (allGeminiTabs.length > 0) {
    // Prefer the most recently accessed Gemini tab instead of arbitrary tabs[0]
    allGeminiTabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
    return allGeminiTabs[0];
  }

  if (!openIfMissing) return null;

  const created = await chrome.tabs.create({
    url: 'https://gemini.google.com/app',
    active
  });
  await waitForTabComplete(created.id, 25000);
  return created;
}

function waitForTabComplete(tabId, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error('等待 Gemini 页面加载超时'));
    }, timeoutMs);

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(listener);

    chrome.tabs.get(tabId).then((tab) => {
      if (!settled && tab && tab.status === 'complete') {
        // Still allow callers doing tabs.update right before to wait if status hasn't flipped yet
      }
    }).catch(() => {});
  });
}

async function navigateTabToUrl(tabId, url) {
  const waitPromise = waitForTabComplete(tabId, 30000);
  await chrome.tabs.update(tabId, { url });
  await waitPromise;
  // Brief settle time for Angular bootstrap
  await new Promise((r) => setTimeout(r, 900));
  await ensureContentScript(tabId);
  return true;
}

async function getMainWorldWizTokens(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        const w = window.WIZ_global_data || {};
        return {
          at: w.SNlM0e || '',
          bl: w.cfb2h || '',
          fsid: w.FdrFJe || '',
          hl: document.documentElement?.lang || ''
        };
      }
    });
    return results?.[0]?.result || {};
  } catch (_) {
    return {};
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Forward content-script scan progress notifications to extension pages (options.html)
  if (message?.type === 'SCAN_PROGRESS') {
    return false;
  }

  (async () => {
    switch (message?.type) {
      case 'LIST_GEMINI_TABS': {
        const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
        tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
        sendResponse({
          ok: true,
          tabs: tabs.map((t) => ({
            id: t.id,
            title: t.title || 'Google Gemini',
            url: t.url || '',
            active: Boolean(t.active),
            lastAccessed: t.lastAccessed || 0
          }))
        });
        return;
      }

      case 'ENSURE_GEMINI_TAB': {
        let tab = null;
        if (message.tabId) {
          try {
            tab = await chrome.tabs.get(message.tabId);
          } catch (_) {
            tab = null;
          }
        }
        if (!tab) {
          tab = await findOrOpenGeminiTab({
            openIfMissing: Boolean(message.openIfMissing),
            active: Boolean(message.active)
          });
        }
        if (!tab) {
          sendResponse({ ok: false, error: '未检测到已打开的 Gemini 标签页，请先打开 gemini.google.com' });
          return;
        }
        await ensureContentScript(tab.id);
        sendResponse({ ok: true, tabId: tab.id, url: tab.url, title: tab.title });
        return;
      }

      case 'GET_WIZ_TOKENS': {
        const tokens = await getMainWorldWizTokens(message.tabId);
        sendResponse({ ok: true, wizTokens: tokens });
        return;
      }

      case 'SEND_TO_GEMINI_TAB': {
        let tabId = message.tabId;
        if (!tabId) {
          const tab = await findOrOpenGeminiTab({ openIfMissing: Boolean(message.openIfMissing) });
          if (!tab) {
            sendResponse({ ok: false, error: '请先打开 https://gemini.google.com 页面并登录' });
            return;
          }
          tabId = tab.id;
        }
        await ensureContentScript(tabId);
        const payload = { ...(message.payload || {}) };
        if (
          !payload.wizTokens &&
          (payload.type === 'SCAN_SIDEBAR_CHATS' ||
            payload.type === 'FETCH_CHAT_FAST_RPC' ||
            payload.type === 'DELETE_CHAT_RPC')
        ) {
          payload.wizTokens = await getMainWorldWizTokens(tabId);
        }
        let result;
        try {
          result = await chrome.tabs.sendMessage(tabId, payload);
        } catch (_) {
          // Tab reloaded between calls; re-inject once and retry
          verifiedTabs.delete(tabId);
          await ensureContentScript(tabId, true);
          result = await chrome.tabs.sendMessage(tabId, payload);
        }
        sendResponse({ ok: true, tabId, data: result });
        return;
      }

      case 'NAVIGATE_GEMINI_TAB': {
        const { tabId, url } = message;
        if (!tabId || !url) {
          sendResponse({ ok: false, error: '缺少 tabId 或目标 URL' });
          return;
        }
        await navigateTabToUrl(tabId, url);
        sendResponse({ ok: true, tabId });
        return;
      }

      default:
        sendResponse({ ok: false, error: 'Unknown background command' });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || String(err) });
  });

  return true; // async sendResponse
});
