'use strict';

const DEFAULT_SETTINGS = {
  subdir: 'transcript-viewer',
  extensionSubdir: 'extension',
  providerSubfolders: true,
  accountSubfolders: true,
  allowDownloadsFallback: false,
  overwrite: true,
};

const schema = globalThis.__TV_SCHEMA__;
const folders = globalThis.__TV_FOLDERS__;
const $ = id => document.getElementById(id);

let activeTab = null;
let siteInfo = null;
let currentAccount = null;
let folderHandle = null;
let folderPerm = 'none'; // 'none' | 'granted' | 'prompt' | 'denied'
let accountNicknames = {};
let exportedIndex = {};
let scannedItems = null; // classified items from last scan
let selectedIds = new Set();
let lastSavedEntry = null;
let busy = false;

function detectSite(urlStr) {
  if (!urlStr) return null;
  let u;
  try { u = new URL(urlStr); } catch { return null; }
  const host = u.hostname;
  if (host === 'claude.ai') {
    const isCode = /^\/code(\/|$)/.test(u.pathname);
    const chatMatch = /^\/chat\/([0-9a-f-]+)/i.exec(u.pathname);
    return {
      provider: 'claude',
      script: 'extractors/claude.js',
      source: isCode ? 'claude.ai/code' : 'claude.ai',
      currentChatId: chatMatch ? chatMatch[1] : null,
      label: isCode ? 'Claude Code web' : 'Claude',
      supportsBulk: !isCode,
      supportsScan: !isCode,
    };
  }
  if (host === 'gemini.google.com') {
    const appMatch = /\/(?:u\/\d+\/)?(?:app|gem\/[\w-]+)\/([\w-]+)/i.exec(u.pathname);
    return {
      provider: 'gemini',
      script: 'extractors/gemini.js',
      source: 'gemini.google.com',
      currentChatId: appMatch ? appMatch[1] : null,
      label: 'Gemini',
      supportsBulk: true,
      supportsScan: true,
    };
  }
  if (host === 'chatgpt.com') {
    const isCodex = /^\/codex(\/|$)/.test(u.pathname);
    const codexMatch = /^\/codex\/tasks\/([\w-]+)/i.exec(u.pathname);
    const chatMatch = /\/c\/([0-9a-f-]+)/i.exec(u.pathname);
    return {
      provider: 'chatgpt',
      script: 'extractors/chatgpt.js',
      source: isCodex ? 'chatgpt.com/codex' : 'chatgpt.com',
      currentChatId: isCodex ? (codexMatch && codexMatch[1]) : (chatMatch && chatMatch[1]),
      label: isCodex ? 'Codex web' : 'ChatGPT',
      supportsBulk: true,
      supportsScan: true,
    };
  }
  return null;
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
}

function relTime(iso) {
  if (!iso) return '';
  const ms = Date.now() - Date.parse(iso);
  if (Number.isNaN(ms)) return '';
  const min = Math.floor(ms / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return fmtDate(iso);
}

function setStatus(kind, text) {
  const el = $('status');
  if (!text) {
    el.className = 'status hidden';
    el.textContent = '';
    return;
  }
  el.className = `status ${kind}`;
  el.textContent = text;
}

function setBusy(isBusy) {
  busy = isBusy;
  $('btn-current').disabled = isBusy;
  $('btn-scan').disabled = isBusy;
  $('btn-bulk').disabled = isBusy;
  $('bulk-limit').disabled = isBusy;
  $('bulk-mode').disabled = isBusy;
  $('btn-cancel').classList.toggle('hidden', !isBusy);
}

function accountDisplay(acct) {
  if (!acct || (!acct.id && !acct.label)) return '';
  const nick = acct.id && (accountNicknames[acct.id] || accountNicknames[acct.shortId]);
  if (nick) return `${nick} (${acct.shortId || acct.id})`;
  if (acct.label && acct.shortId) return `${acct.label} (${acct.shortId})`;
  return acct.label || acct.shortId || acct.id;
}

function renderAccountBadge() {
  const el = $('account-badge');
  const text = accountDisplay(currentAccount);
  if (!text) {
    el.classList.add('hidden');
    return;
  }
  el.textContent = text;
  el.title = currentAccount.id ? `Account/org ID: ${currentAccount.id}` : text;
  el.classList.remove('hidden');
}

function renderKnownCount() {
  if (!siteInfo) return;
  const acctId = currentAccount && currentAccount.id;
  let totalForSource = 0;
  let totalForAccount = 0;
  for (const e of Object.values(exportedIndex)) {
    if (e.source === siteInfo.source) {
      totalForSource++;
      if (acctId && e.account_id === acctId) totalForAccount++;
    }
  }
  const n = acctId && totalForAccount > 0 ? totalForAccount : totalForSource;
  $('known-count').textContent = n ? `${n} known exported` : 'none known yet';
}

function renderCurrentHint() {
  const el = $('current-hint');
  if (!siteInfo || !siteInfo.currentChatId) {
    el.textContent = '';
    return;
  }
  const key = schema.exportIndexKey(siteInfo.source, siteInfo.currentChatId);
  const prev = exportedIndex[key];
  if (!prev) {
    el.textContent = 'Status: not yet exported';
    return;
  }
  el.textContent = `Last exported ${fmtDate(prev.exported_at || prev.updated_at)}${prev.filename ? ` · ${prev.filename}` : ''}`;
}

function renderLastSaved(entry) {
  lastSavedEntry = entry || null;
  const wrap = $('last-saved');
  if (!entry || !entry.filename) {
    wrap.classList.add('hidden');
    return;
  }
  const isFolder = entry.storage === 'folder';
  $('last-saved-title').textContent = `${entry.title || 'Export'} (${entry.messages} msg${entry.messages === 1 ? '' : 's'})`;
  $('last-saved-when').textContent = relTime(entry.exported_at);
  $('last-saved-path').textContent = isFolder ? entry.filename : `Downloads/${entry.filename}`;
  $('btn-reveal').classList.toggle('hidden', isFolder || !entry.downloadId);
  wrap.classList.remove('hidden');
}

function renderDestBadge(allowDownloads) {
  const el = $('dest-badge');
  if (!siteInfo) {
    el.classList.add('hidden');
    return;
  }
  if (folderHandle && folderPerm === 'granted') {
    el.className = 'badge badge-btn connected';
    el.textContent = `Folder: ${folderHandle.name}/`;
    el.title = `Saving directly to canonical folder "${folderHandle.name}". Click to manage.`;
  } else if (folderHandle) {
    el.className = 'badge badge-btn needs-perm';
    el.textContent = `Grant access: ${folderHandle.name}/`;
    el.title = `Click to re-approve access to "${folderHandle.name}" before exporting.`;
  } else if (allowDownloads) {
    el.className = 'badge badge-btn';
    el.textContent = 'Downloads fallback (connect folder…)';
    el.title = 'Saving to ~/Downloads because Downloads fallback is enabled. Click to connect your canonical folder.';
  } else {
    el.className = 'badge badge-btn needs-perm';
    el.textContent = 'Connect canonical folder…';
    el.title = 'Required before exporting. Click to connect your canonical folder (or enable Downloads fallback in Settings).';
  }
  el.classList.remove('hidden');
}

async function getAllowDownloads() {
  const data = await chrome.storage.local.get({ allowDownloadsFallback: false });
  return !!data.allowDownloadsFallback;
}

async function ensureExportDestination() {
  if (folderHandle && folderPerm === 'granted') return;
  const allowDownloads = await getAllowDownloads();
  if (allowDownloads) return;
  if (folderHandle) {
    throw new Error(`Access to "${folderHandle.name}/" needs approval. Click "Grant access: ${folderHandle.name}/" above before exporting (no file was saved to Downloads).`);
  }
  throw new Error('No canonical folder connected. Click "Connect canonical folder…" above first (or enable Downloads fallback in Settings).');
}

async function loadFolderState() {
  const allowDownloads = await getAllowDownloads();
  if (!siteInfo || !folders) {
    folderHandle = null;
    folderPerm = 'none';
    renderDestBadge(allowDownloads);
    return;
  }
  try {
    folderHandle = await folders.getRootFolderHandle(siteInfo.source);
    folderPerm = folderHandle ? await folders.checkPermission(folderHandle, 'readwrite') : 'none';
  } catch {
    folderHandle = null;
    folderPerm = 'none';
  }
  renderDestBadge(allowDownloads);
}

async function syncConnectedFolder() {
  if (!siteInfo || !folderHandle || folderPerm !== 'granted') return;
  const stored = await chrome.storage.local.get({ exportedIndex: {}, folderFileCache: {} });
  const cacheMap = stored.folderFileCache || {};
  const cacheKey = folders.ROOT_KEY;
  const scan = await folders.scanFolderForExports(
    folderHandle,
    siteInfo.source,
    cacheMap[cacheKey] || {},
    schema
  );
  if (scan.parsedFiles > 0) {
    const merged = schema.mergeExportIndex(stored.exportedIndex || {}, scan.entries);
    cacheMap[cacheKey] = scan.cache;
    exportedIndex = merged.index;
    await chrome.storage.local.set({ exportedIndex: merged.index, folderFileCache: cacheMap });
  } else {
    exportedIndex = stored.exportedIndex || {};
  }
}

async function savePayload(convOrMeta, payload, settings, extra) {
  const accountId = (extra && extra.accountId) || null;
  const bulk = !!(extra && extra.bulk);

  if (folderHandle && folderPerm === 'granted') {
    const relPath = schema.buildCanonicalRelativePath(convOrMeta, {
      accountId,
      providerSubfolders: settings.providerSubfolders,
      accountSubfolders: settings.accountSubfolders,
      extensionSubdir: settings.extensionSubdir,
      rootFolderName: folderHandle.name,
      bulk,
    });
    const written = await folders.writeJsonToFolder(folderHandle, relPath, payload);
    await chrome.runtime.sendMessage({
      type: 'tv-record-export',
      filename: written.displayPath,
      payload,
      storage: 'folder',
    });
    await refreshStoredIndex();
    return { path: written.displayPath, storage: 'folder' };
  }

  if (!settings.allowDownloadsFallback) {
    if (folderHandle) {
      throw new Error(`Access to "${folderHandle.name}/" needs approval. Click "Grant access: ${folderHandle.name}/" above before exporting.`);
    }
    throw new Error('No canonical folder connected. Click "Connect canonical folder…" above first (or enable Downloads fallback in Settings).');
  }

  const filename = schema.buildFilename(convOrMeta, { ...settings, accountId, bulk });
  await sendDownload(filename, payload);
  return { path: `Downloads/${filename}`, storage: 'downloads' };
}

function updateBulkButtonLabel() {
  const btn = $('btn-bulk');
  if (scannedItems) {
    const n = selectedIds.size;
    btn.textContent = n ? `Export ${n} selected chat${n === 1 ? '' : 's'}` : 'Select chats to export';
    btn.disabled = busy || n === 0;
  } else {
    const mode = $('bulk-limit').value;
    btn.textContent = mode === 'new' ? 'Find & export new / updated' : 'Export chats';
    btn.disabled = busy;
  }
}

function renderChatList() {
  if (!scannedItems) return;
  const showExported = $('show-exported').checked;
  const listEl = $('chat-list');
  const visible = scannedItems.filter(it => showExported || it.status !== 'exported');

  if (!visible.length) {
    listEl.innerHTML = '<div class="empty-list">All chats are already up to date.</div>';
    updateBulkButtonLabel();
    return;
  }

  listEl.innerHTML = '';
  for (const it of visible) {
    const row = document.createElement('label');
    row.className = 'chat-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = selectedIds.has(it.uuid);
    cb.addEventListener('change', () => {
      if (cb.checked) selectedIds.add(it.uuid);
      else selectedIds.delete(it.uuid);
      updateBulkButtonLabel();
    });

    const meta = document.createElement('div');
    meta.className = 'chat-meta';
    const title = document.createElement('div');
    title.className = 'chat-title';
    title.textContent = it.name || it.uuid;

    const sub = document.createElement('div');
    sub.className = 'chat-sub';
    const pill = document.createElement('span');
    pill.className = `pill ${it.status}`;
    pill.textContent = it.status === 'exported' ? 'exported' : it.status;
    const dateSpan = document.createElement('span');
    dateSpan.textContent = it.updated_at ? fmtDate(it.updated_at) : '';
    sub.appendChild(pill);
    if (dateSpan.textContent) sub.appendChild(dateSpan);
    if (it.status === 'updated' && it.last_updated_exported) {
      const prevSpan = document.createElement('span');
      prevSpan.textContent = `(was ${fmtDate(it.last_updated_exported)})`;
      sub.appendChild(prevSpan);
    }

    meta.appendChild(title);
    meta.appendChild(sub);
    row.appendChild(cb);
    row.appendChild(meta);
    listEl.appendChild(row);
  }
  updateBulkButtonLabel();
}

async function loadState() {
  const data = await chrome.storage.local.get({
    ...DEFAULT_SETTINGS,
    exportedIndex: {},
    recentDownloads: [],
    accountNicknames: {},
  });
  $('opt-subdir').value = data.subdir;
  $('opt-provider-folders').checked = !!data.providerSubfolders;
  $('opt-account-folders').checked = !!data.accountSubfolders;
  $('opt-overwrite').checked = !!data.overwrite;
  exportedIndex = data.exportedIndex || {};
  accountNicknames = data.accountNicknames || {};
  renderLastSaved((data.recentDownloads || [])[0] || null);
  return data;
}

async function saveSettings() {
  const s = {
    subdir: schema.sanitizeSubdir($('opt-subdir').value) || DEFAULT_SETTINGS.subdir,
    providerSubfolders: $('opt-provider-folders').checked,
    accountSubfolders: $('opt-account-folders').checked,
    overwrite: $('opt-overwrite').checked,
  };
  await chrome.storage.local.set(s);
  return s;
}

async function injectExtractor(tabId, scriptFile) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['lib/schema.js', scriptFile],
  });
}

async function runInTab(tabId, fn, args) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: fn,
    args: args || [],
  });
  if (!results || !results.length) throw new Error('No response from page script.');
  const res = results[0].result;
  if (res && res.__tvError) throw new Error(res.__tvError);
  return res;
}

async function sendDownload(filename, payload) {
  const resp = await chrome.runtime.sendMessage({ type: 'tv-download', filename, payload });
  if (!resp || !resp.ok) throw new Error((resp && resp.error) || 'Download failed.');
  await refreshStoredIndex();
  return resp;
}

async function refreshStoredIndex() {
  const data = await chrome.storage.local.get({ exportedIndex: {}, recentDownloads: [] });
  exportedIndex = data.exportedIndex || {};
  renderLastSaved((data.recentDownloads || [])[0] || null);
  renderKnownCount();
  renderCurrentHint();
}

async function probeAccount() {
  if (!activeTab || !siteInfo) return;
  try {
    await injectExtractor(activeTab.id, siteInfo.script);
    const acct = await runInTab(activeTab.id, async () => {
      try {
        const ext = globalThis.__TV_EXTRACTOR__;
        return ext && ext.getAccountInfo ? await ext.getAccountInfo() : null;
      } catch {
        return null;
      }
    });
    if (acct) {
      currentAccount = acct;
      renderAccountBadge();
      renderKnownCount();
    }
  } catch {}
}

async function handleScan() {
  if (!activeTab || !siteInfo || !siteInfo.supportsScan || busy) return null;
  setBusy(true);
  setStatus('', '');
  try {
    if (folderHandle && folderPerm === 'granted') {
      await syncConnectedFolder().catch(() => {});
    }
    await injectExtractor(activeTab.id, siteInfo.script);
    const listed = await runInTab(activeTab.id, async () => {
      try {
        return await globalThis.__TV_EXTRACTOR__.listChats({ limit: 0 });
      } catch (e) {
        return { __tvError: e.message || String(e) };
      }
    });
    if (listed.account) {
      currentAccount = listed.account;
      renderAccountBadge();
    }
    const data = await chrome.storage.local.get({ exportedIndex: {} });
    exportedIndex = data.exportedIndex || {};
    const classified = schema.classifyChats(listed.items || [], exportedIndex);
    scannedItems = classified.items;
    selectedIds = new Set(
      scannedItems.filter(it => it.status === 'new' || it.status === 'updated').map(it => it.uuid)
    );

    const c = classified.counts;
    $('scan-summary').textContent = `${c.new} new · ${c.updated} updated · ${c.exported} already exported (${c.total} total)`;
    $('scan-summary').classList.remove('hidden');
    $('picker-wrap').classList.remove('hidden');
    $('quick-limit-row').classList.add('hidden');
    renderChatList();
    renderKnownCount();
    return classified;
  } catch (err) {
    setStatus('err', err.message || String(err));
    return null;
  } finally {
    setBusy(false);
    updateBulkButtonLabel();
  }
}

async function handleExtractCurrent() {
  if (!activeTab || !siteInfo || busy) return;
  setBusy(true);
  setStatus('', '');
  try {
    await ensureExportDestination();
    const settings = await saveSettings();
    settings.allowDownloadsFallback = await getAllowDownloads();
    await injectExtractor(activeTab.id, siteInfo.script);
    const res = await runInTab(activeTab.id, async () => {
      try {
        const ext = globalThis.__TV_EXTRACTOR__;
        const account = ext.getAccountInfo ? await ext.getAccountInfo().catch(() => null) : null;
        const conv = await ext.extractCurrent();
        return { conv, account };
      } catch (e) {
        return { __tvError: e.message || String(e) };
      }
    });
    const conv = res.conv;
    const account = res.account || currentAccount;
    if (account) {
      currentAccount = account;
      renderAccountBadge();
      if (!conv.account_id && account.id) conv.account_id = account.id;
    }
    const payload = schema.buildExportPayload([conv], { source: conv.source, account });
    const saved = await savePayload(conv, payload, settings, { accountId: account && account.id });
    const stats = schema.countStats(payload.conversations);
    const details = [
      `${stats.messages} messages`,
      stats.thinking ? `${stats.thinking} thinking` : '',
      stats.toolCalls ? `${stats.toolCalls} tool calls` : '',
    ].filter(Boolean).join(', ');
    setStatus('ok', `Saved ${saved.path} (${details})`);
  } catch (err) {
    setStatus('err', err.message || String(err));
  } finally {
    setBusy(false);
  }
}

async function handleBulkExport() {
  if (!activeTab || !siteInfo || !siteInfo.supportsBulk || busy) return;
  const quickMode = $('bulk-limit').value;

  try {
    await ensureExportDestination();
  } catch (err) {
    setStatus('err', err.message || String(err));
    return;
  }

  // If user hasn't scanned yet and chose "New & updated only", scan first.
  if (!scannedItems && quickMode === 'new') {
    const classified = await handleScan();
    if (!classified) return;
    if (!selectedIds.size) {
      setStatus('ok', 'Nothing new or updated to export.');
      return;
    }
  }

  setBusy(true);
  setStatus('', '');
  const progressWrap = $('progress-wrap');
  const progressFill = $('progress-fill');
  const progressText = $('progress-text');
  progressWrap.classList.remove('hidden');
  progressFill.style.width = '0%';
  progressText.textContent = 'Starting…';

  try {
    const settings = await saveSettings();
    settings.allowDownloadsFallback = await getAllowDownloads();
    const mode = $('bulk-mode').value;
    await injectExtractor(activeTab.id, siteInfo.script);

    let result;
    if (scannedItems) {
      const ids = [...selectedIds];
      if (!ids.length) throw new Error('No chats selected.');
      const metaById = Object.fromEntries(scannedItems.map(it => [it.uuid, it]));
      result = await runInTab(
        activeTab.id,
        async (targetIds, opts) => {
          globalThis.__TV_CANCEL__ = false;
          try {
            return await globalThis.__TV_EXTRACTOR__.extractByIds(targetIds, opts, p => {
              chrome.runtime.sendMessage({ type: 'tv-progress', progress: p }).catch(() => {});
            });
          } catch (e) {
            return { __tvError: e.message || String(e) };
          }
        },
        [ids, { source: siteInfo.source, metaById }]
      );
    } else {
      const limit = Number(quickMode) || 0;
      result = await runInTab(
        activeTab.id,
        async opts => {
          globalThis.__TV_CANCEL__ = false;
          try {
            return await globalThis.__TV_EXTRACTOR__.extractBulk(opts, p => {
              chrome.runtime.sendMessage({ type: 'tv-progress', progress: p }).catch(() => {});
            });
          } catch (e) {
            return { __tvError: e.message || String(e) };
          }
        },
        [{ limit }]
      );
    }

    const account = result.account || currentAccount;
    if (account) {
      currentAccount = account;
      renderAccountBadge();
    }

    const convs = result.conversations || [];
    if (!convs.length) {
      if (result.cancelled) throw new Error('Export cancelled before any chats were fetched.');
      const firstErr = result.errors && result.errors[0];
      if (firstErr) {
        throw new Error(`No chats were exported. First error (${firstErr.name || firstErr.id}): ${firstErr.error}`);
      }
      throw new Error('No chats were exported.');
    }

    const accountId = account && account.id;
    if (mode === 'individual') {
      let lastPath = '';
      if (folderHandle && folderPerm === 'granted') {
        for (const c of convs) {
          const payload = schema.buildExportPayload([c], { source: c.source, account });
          const saved = await savePayload(c, payload, settings, { accountId });
          lastPath = saved.path;
        }
      } else {
        const items = convs.map(c => ({
          filename: schema.buildFilename(c, { ...settings, accountId }),
          payload: schema.buildExportPayload([c], { source: c.source, account }),
        }));
        const resp = await chrome.runtime.sendMessage({ type: 'tv-download-batch', items });
        if (!resp || !resp.ok) throw new Error((resp && resp.error) || 'Batch download failed.');
        await refreshStoredIndex();
        lastPath = items.length ? `Downloads/${items[items.length - 1].filename}` : '';
      }
      const stats = schema.countStats(convs);
      const errNote = result.errors && result.errors.length ? ` (${result.errors.length} failed)` : '';
      setStatus('ok', `Saved ${convs.length} files (${stats.messages} messages)${lastPath ? ` · ${lastPath}` : ''}${errNote}${result.cancelled ? ' — cancelled early' : ''}`);
    } else {
      const payload = schema.buildExportPayload(convs, { source: result.source || siteInfo.source, account });
      const saved = await savePayload(
        { source: result.source || siteInfo.source },
        payload,
        settings,
        { accountId, bulk: true }
      );
      const stats = schema.countStats(payload.conversations);
      const errNote = result.errors && result.errors.length ? ` (${result.errors.length} failed)` : '';
      setStatus('ok', `Saved ${saved.path} (${stats.conversations} chats, ${stats.messages} messages)${errNote}${result.cancelled ? ' — cancelled early' : ''}`);
    }

    if (scannedItems) {
      const exportedSet = new Set(convs.map(c => c.uuid));
      scannedItems = scannedItems.map(it =>
        exportedSet.has(it.uuid) ? { ...it, status: 'exported', last_updated_exported: it.updated_at } : it
      );
      for (const id of exportedSet) selectedIds.delete(id);
      renderChatList();
    }

    progressFill.style.width = '100%';
    progressText.textContent = 'Done';
  } catch (err) {
    setStatus('err', err.message || String(err));
  } finally {
    setBusy(false);
    updateBulkButtonLabel();
  }
}

async function handleCancel() {
  if (!activeTab || !busy) return;
  $('progress-text').textContent = 'Cancelling…';
  try {
    await runInTab(activeTab.id, () => { globalThis.__TV_CANCEL__ = true; });
  } catch {}
}

chrome.runtime.onMessage.addListener(msg => {
  if (!msg || msg.type !== 'tv-progress' || !msg.progress) return;
  const p = msg.progress;
  $('progress-wrap').classList.remove('hidden');
  if (p.total > 0) {
    $('progress-fill').style.width = `${Math.round((p.current / p.total) * 100)}%`;
  }
  if (p.message) $('progress-text').textContent = p.message;
});

async function init() {
  await loadState();

  $('opt-subdir').addEventListener('change', saveSettings);
  $('opt-provider-folders').addEventListener('change', saveSettings);
  $('opt-account-folders').addEventListener('change', saveSettings);
  $('opt-overwrite').addEventListener('change', saveSettings);
  $('bulk-limit').addEventListener('change', updateBulkButtonLabel);
  $('show-exported').addEventListener('change', renderChatList);
  $('btn-current').addEventListener('click', handleExtractCurrent);
  $('btn-scan').addEventListener('click', handleScan);
  $('btn-bulk').addEventListener('click', handleBulkExport);
  $('btn-cancel').addEventListener('click', handleCancel);
  $('btn-open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('dest-badge').addEventListener('click', () => chrome.runtime.openOptionsPage());

  $('pick-new').addEventListener('click', () => {
    if (!scannedItems) return;
    selectedIds = new Set(scannedItems.filter(it => it.status === 'new' || it.status === 'updated').map(it => it.uuid));
    renderChatList();
  });
  $('pick-all').addEventListener('click', () => {
    if (!scannedItems) return;
    selectedIds = new Set(scannedItems.map(it => it.uuid));
    renderChatList();
  });
  $('pick-none').addEventListener('click', () => {
    selectedIds.clear();
    renderChatList();
  });

  $('btn-reveal').addEventListener('click', () => {
    if (!lastSavedEntry) return;
    chrome.runtime.sendMessage({ type: 'tv-reveal', downloadId: lastSavedEntry.downloadId });
  });
  $('btn-copy-path').addEventListener('click', async () => {
    if (!lastSavedEntry) return;
    const text = lastSavedEntry.storage === 'folder' ? lastSavedEntry.filename : `Downloads/${lastSavedEntry.filename}`;
    try {
      await navigator.clipboard.writeText(text);
      const btn = $('btn-copy-path');
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = 'Copy path'; }, 1200);
    } catch {}
  });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tab || null;
  siteInfo = detectSite(tab && tab.url);

  if (!siteInfo) {
    $('site-badge').textContent = 'Unsupported page';
    $('unsupported').classList.remove('hidden');
    return;
  }

  $('site-badge').textContent = siteInfo.label;
  $('controls').classList.remove('hidden');
  await loadFolderState();
  if (folderHandle && folderPerm === 'granted') {
    await syncConnectedFolder().catch(() => {});
  }
  renderKnownCount();
  renderCurrentHint();
  updateBulkButtonLabel();
  if (siteInfo.supportsBulk) {
    $('bulk-section').classList.remove('hidden');
  }
  if (siteInfo.provider === 'gemini') {
    $('gemini-note').textContent = 'Gemini scans the left sidebar and extracts selected chats via SPA navigation (keep the tab open). Because the sidebar has no timestamps, unseen chats are marked "new" and previously extracted ones "exported".';
    $('gemini-note').classList.remove('hidden');
  }
  probeAccount();
}

init();
