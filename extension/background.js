'use strict';
// MV3 service worker: handles file downloads (so downloads succeed even if the popup closes)
// and stores transient bulk-export progress in chrome.storage.session.

const DEFAULT_SETTINGS = {
  subdir: 'transcript-viewer',
  providerSubfolders: true,
  accountSubfolders: true,
  allowDownloadsFallback: false,
  overwrite: true,
};

const MAX_RECENT_DOWNLOADS = 15;

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

function recordExports(filename, downloadId, payload, extra) {
  return chrome.storage.local.get({ exportedIndex: {}, recentDownloads: [] }).then(data => {
    const convs = (payload && Array.isArray(payload.conversations)) ? payload.conversations : [];
    const acctId = (payload && payload.account && payload.account.id) || null;
    const now = new Date().toISOString();
    const index = { ...(data.exportedIndex || {}) };
    let totalMessages = 0;
    const storage = (extra && extra.storage) || 'downloads';
    const origin = storage === 'folder' ? 'folder-write' : 'extension';

    for (const c of convs) {
      if (!c || !c.uuid) continue;
      const source = c.source || (payload && payload.source) || 'claude.ai';
      const id = String(c.uuid).trim().replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 128);
      const key = `${source}:${id}`;
      totalMessages += Array.isArray(c.chat_messages) ? c.chat_messages.length : 0;
      const prev = index[key];
      const nextUpdated = c.updated_at || c.created_at || now;
      const prevMs = prev && prev.updated_at ? Date.parse(prev.updated_at) : 0;
      const nextMs = Date.parse(nextUpdated) || 0;
      if (!prev || nextMs >= prevMs) {
        index[key] = {
          uuid: id,
          source,
          name: c.name || (prev && prev.name) || null,
          updated_at: nextUpdated,
          exported_at: now,
          account_id: c.account_id || acctId || (prev && prev.account_id) || null,
          origin,
          filename,
        };
      }
    }

    const recentEntry = {
      downloadId: downloadId || null,
      storage,
      filename,
      source: (payload && payload.source) || (convs[0] && convs[0].source) || 'web',
      account_id: acctId || (convs[0] && convs[0].account_id) || null,
      count: convs.length,
      title: convs.length === 1 ? (convs[0].name || convs[0].uuid) : `${convs.length} chats`,
      messages: totalMessages,
      exported_at: now,
    };
    const recentDownloads = [recentEntry, ...(data.recentDownloads || []).filter(r => r.filename !== filename)].slice(0, MAX_RECENT_DOWNLOADS);
    return chrome.storage.local.set({ exportedIndex: index, recentDownloads });
  });
}

function jsonToDataUrl(obj) {
  const text = JSON.stringify(obj, null, 2) + '\n';
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return 'data:application/json;base64,' + btoa(binary);
}

function downloadJson(filename, payload, overwrite) {
  return new Promise((resolve, reject) => {
    const url = jsonToDataUrl(payload);
    chrome.downloads.download(
      {
        url,
        filename,
        saveAs: false,
        conflictAction: overwrite ? 'overwrite' : 'uniquify',
      },
      downloadId => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          recordExports(filename, downloadId, payload)
            .catch(() => {})
            .finally(() => resolve({ downloadId, filename }));
        }
      }
    );
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;

  if (msg.type === 'tv-download') {
    getSettings()
      .then(settings => downloadJson(msg.filename, msg.payload, settings.overwrite))
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(err => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (msg.type === 'tv-download-batch') {
    (async () => {
      const settings = await getSettings();
      const results = [];
      for (const item of msg.items || []) {
        results.push(await downloadJson(item.filename, item.payload, settings.overwrite));
      }
      sendResponse({ ok: true, results });
    })().catch(err => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (msg.type === 'tv-record-export') {
    recordExports(msg.filename, null, msg.payload, { storage: msg.storage || 'folder' })
      .then(() => sendResponse({ ok: true }))
      .catch(err => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (msg.type === 'tv-reveal') {
    const id = Number(msg.downloadId);
    if (Number.isFinite(id) && id > 0) {
      try {
        chrome.downloads.show(id);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err.message || String(err) });
      }
    } else {
      chrome.downloads.showDefaultFolder();
      sendResponse({ ok: true });
    }
    return false;
  }

  if (msg.type === 'tv-progress') {
    chrome.storage.session.set({ lastProgress: msg.progress || null }).catch(() => {});
    return false;
  }

  return false;
});
