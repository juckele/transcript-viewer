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

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toISOString().slice(0, 10);
}

function showStatus(el, kind, msg) {
  el.className = `status ${kind}`;
  el.textContent = msg;
}

async function scanAndMergeFolder(handle, forceFull) {
  const statusEl = $('folder-status');
  showStatus(statusEl, 'ok', `Scanning ${handle.name} for existing exports…`);
  try {
    const perm = await folders.ensurePermission(handle, 'readwrite');
    if (perm !== 'granted') {
      showStatus(statusEl, 'err', `Permission not granted for ${handle.name}.`);
      return;
    }
    const stored = await chrome.storage.local.get({ exportedIndex: {}, folderFileCache: {} });
    const cacheMap = stored.folderFileCache || {};
    const prevCache = forceFull ? {} : (cacheMap[folders.ROOT_KEY] || {});
    const scan = await folders.scanFolderForExports(handle, 'claude.ai', prevCache, schema);
    const merged = schema.mergeExportIndex(stored.exportedIndex || {}, scan.entries);
    cacheMap[folders.ROOT_KEY] = scan.cache;
    await chrome.storage.local.set({ exportedIndex: merged.index, folderFileCache: cacheMap });
    const errNote = scan.errors.length ? ` (${scan.errors.length} unreadable)` : '';
    showStatus(
      statusEl,
      'ok',
      `Scanned ${handle.name}: ${scan.totalFiles} file${scan.totalFiles === 1 ? '' : 's'} (${scan.parsedFiles} read, ${scan.skippedFiles} unchanged), added ${merged.added}, updated ${merged.updated}.${errNote}`
    );
  } catch (err) {
    showStatus(statusEl, 'err', `Scan failed: ${err.message || String(err)}`);
  }
  await loadAndRender();
}

async function renderFolders() {
  const nameEl = $('root-folder-name');
  const permEl = $('root-folder-perm');
  const actionsEl = $('root-folder-actions');
  actionsEl.innerHTML = '';

  let handle = null;
  try {
    handle = await folders.getRootFolderHandle();
  } catch {}
  const perm = handle ? await folders.checkPermission(handle, 'readwrite') : null;

  if (handle) {
    nameEl.className = '';
    nameEl.textContent = handle.name;
    permEl.textContent = perm === 'granted' ? 'Ready (read & write)' : 'Needs approval (click Grant access)';
  } else {
    nameEl.className = 'muted';
    nameEl.textContent = 'Not connected';
    permEl.textContent = 'Pick ~/transcript-viewer-web-exports to read & write directly';
  }

  const connectBtn = document.createElement('button');
  connectBtn.className = handle ? 'btn' : 'btn primary';
  connectBtn.type = 'button';
  connectBtn.textContent = handle ? 'Change…' : 'Connect folder…';
  connectBtn.addEventListener('click', async () => {
    try {
      const picked = await window.showDirectoryPicker({ mode: 'readwrite' });
      await folders.saveRootFolderHandle(picked);
      await scanAndMergeFolder(picked, true);
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        showStatus($('folder-status'), 'err', `Could not connect folder: ${err.message || String(err)}`);
      }
    }
  });
  actionsEl.appendChild(connectBtn);

  if (handle) {
    if (perm !== 'granted') {
      const grantBtn = document.createElement('button');
      grantBtn.className = 'btn primary';
      grantBtn.type = 'button';
      grantBtn.textContent = 'Grant access';
      grantBtn.addEventListener('click', () => scanAndMergeFolder(handle, false));
      actionsEl.appendChild(grantBtn);
    } else {
      const scanBtn = document.createElement('button');
      scanBtn.className = 'btn';
      scanBtn.type = 'button';
      scanBtn.textContent = 'Rescan';
      scanBtn.addEventListener('click', () => scanAndMergeFolder(handle, false));
      actionsEl.appendChild(scanBtn);
    }

    const discBtn = document.createElement('button');
    discBtn.className = 'btn danger';
    discBtn.type = 'button';
    discBtn.textContent = 'Disconnect';
    discBtn.addEventListener('click', async () => {
      await folders.deleteRootFolderHandle();
      const stored = await chrome.storage.local.get({ folderFileCache: {} });
      const cacheMap = stored.folderFileCache || {};
      delete cacheMap[folders.ROOT_KEY];
      await chrome.storage.local.set({ folderFileCache: cacheMap });
      await loadAndRender();
    });
    actionsEl.appendChild(discBtn);
  }
}

async function loadAndRender() {
  const data = await chrome.storage.local.get({
    ...DEFAULT_SETTINGS,
    exportedIndex: {},
    recentDownloads: [],
    accountNicknames: {},
  });

  $('opt-ext-subdir').value = data.extensionSubdir;
  $('opt-subdir').value = data.subdir;
  $('opt-provider-folders').checked = !!data.providerSubfolders;
  $('opt-account-folders').checked = !!data.accountSubfolders;
  $('opt-allow-downloads').checked = !!data.allowDownloadsFallback;
  $('opt-overwrite').checked = !!data.overwrite;

  await renderFolders();
  renderGroups(data.exportedIndex || {}, data.accountNicknames || {});
  renderRecent(data.recentDownloads || []);
}

function renderGroups(index, nicknames) {
  const groups = new Map();
  for (const e of Object.values(index)) {
    const acct = e.account_id || '';
    const gkey = `${e.source}||${acct}`;
    let g = groups.get(gkey);
    if (!g) {
      g = { source: e.source, account_id: acct, count: 0, newest: '' };
      groups.set(gkey, g);
    }
    g.count++;
    if (e.updated_at && e.updated_at > g.newest) g.newest = e.updated_at;
  }

  const tbody = $('groups-body');
  tbody.innerHTML = '';
  const rows = [...groups.values()].sort((a, b) => (b.newest || '').localeCompare(a.newest || ''));
  $('groups-empty').classList.toggle('hidden', rows.length > 0);
  $('groups-table').classList.toggle('hidden', rows.length === 0);

  for (const g of rows) {
    const tr = document.createElement('tr');
    const shortId = g.account_id ? schema.shortAccountId(g.account_id) : '';

    const tdSrc = document.createElement('td');
    const srcCode = document.createElement('code');
    srcCode.textContent = g.source;
    tdSrc.appendChild(srcCode);

    const tdAcct = document.createElement('td');
    if (shortId) {
      const acctCode = document.createElement('code');
      acctCode.textContent = shortId;
      acctCode.title = g.account_id;
      tdAcct.appendChild(acctCode);
    } else {
      const span = document.createElement('span');
      span.className = 'muted';
      span.textContent = 'unknown';
      tdAcct.appendChild(span);
    }

    const tdNick = document.createElement('td');
    if (g.account_id) {
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'nick-input';
      inp.placeholder = 'e.g. Personal';
      inp.value = nicknames[g.account_id] || nicknames[shortId] || '';
      inp.addEventListener('change', async () => {
        const cur = (await chrome.storage.local.get({ accountNicknames: {} })).accountNicknames || {};
        const val = inp.value.trim();
        if (val) cur[g.account_id] = val;
        else delete cur[g.account_id];
        await chrome.storage.local.set({ accountNicknames: cur });
      });
      tdNick.appendChild(inp);
    } else {
      tdNick.innerHTML = '<span class="muted">—</span>';
    }

    const tdCount = document.createElement('td');
    tdCount.textContent = String(g.count);

    const tdNewest = document.createElement('td');
    tdNewest.textContent = fmtDate(g.newest);

    const tdAct = document.createElement('td');
    const btn = document.createElement('button');
    btn.className = 'btn danger';
    btn.type = 'button';
    btn.textContent = 'Forget';
    btn.addEventListener('click', async () => {
      const cur = (await chrome.storage.local.get({ exportedIndex: {} })).exportedIndex || {};
      for (const [k, e] of Object.entries(cur)) {
        if (e.source === g.source && (e.account_id || '') === g.account_id) delete cur[k];
      }
      await chrome.storage.local.set({ exportedIndex: cur });
      loadAndRender();
    });
    tdAct.appendChild(btn);

    tr.append(tdSrc, tdAcct, tdNick, tdCount, tdNewest, tdAct);
    tbody.appendChild(tr);
  }
}

function renderRecent(recent) {
  const tbody = $('recent-body');
  tbody.innerHTML = '';
  $('recent-empty').classList.toggle('hidden', recent.length > 0);
  $('recent-table').classList.toggle('hidden', recent.length === 0);

  for (const r of recent) {
    const tr = document.createElement('tr');
    const tdWhat = document.createElement('td');
    tdWhat.textContent = `${r.title || 'Export'} (${r.messages} msg${r.messages === 1 ? '' : 's'})`;
    const tdPath = document.createElement('td');
    const code = document.createElement('code');
    code.textContent = r.storage === 'folder' ? r.filename : `Downloads/${r.filename}`;
    tdPath.appendChild(code);
    const tdWhen = document.createElement('td');
    tdWhen.textContent = fmtDate(r.exported_at);
    const tdAct = document.createElement('td');
    if (r.storage !== 'folder' && r.downloadId) {
      const btn = document.createElement('button');
      btn.className = 'btn';
      btn.type = 'button';
      btn.textContent = 'Show in Finder';
      btn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'tv-reveal', downloadId: r.downloadId });
      });
      tdAct.appendChild(btn);
    } else {
      const span = document.createElement('span');
      span.className = 'muted';
      span.textContent = 'In folder';
      tdAct.appendChild(span);
    }
    tr.append(tdWhat, tdPath, tdWhen, tdAct);
    tbody.appendChild(tr);
  }
}

async function importFiles(files) {
  const statusEl = $('import-status');
  const fallbackAccount = $('import-account').value.trim() || null;
  const fallbackSource = $('import-source').value || 'claude.ai';
  if (!files || !files.length) return;

  try {
    const cur = (await chrome.storage.local.get({ exportedIndex: {} })).exportedIndex || {};
    let merged = cur;
    let totalFiles = 0, totalAdded = 0, totalUpdated = 0, totalSeen = 0;

    for (const file of files) {
      const text = await file.text();
      const data = JSON.parse(text);
      const parsed = schema.indexEntriesFromExportData(data, {
        source: fallbackSource,
        account_id: fallbackAccount,
        origin: 'import',
        filename: file.name,
      });
      const res = schema.mergeExportIndex(merged, parsed.entries);
      merged = res.index;
      totalFiles++;
      totalSeen += parsed.count;
      totalAdded += res.added;
      totalUpdated += res.updated;
    }

    await chrome.storage.local.set({ exportedIndex: merged });
    showStatus(
      statusEl,
      'ok',
      `Scanned ${totalFiles} file${totalFiles === 1 ? '' : 's'} (${totalSeen} chats): added ${totalAdded}, updated ${totalUpdated}.`
    );
    await loadAndRender();
  } catch (err) {
    showStatus(statusEl, 'err', `Import failed: ${err.message || String(err)}`);
  }
}

async function saveSettings() {
  await chrome.storage.local.set({
    extensionSubdir: schema.sanitizeSubdir($('opt-ext-subdir').value),
    subdir: schema.sanitizeSubdir($('opt-subdir').value) || DEFAULT_SETTINGS.subdir,
    providerSubfolders: $('opt-provider-folders').checked,
    accountSubfolders: $('opt-account-folders').checked,
    allowDownloadsFallback: $('opt-allow-downloads').checked,
    overwrite: $('opt-overwrite').checked,
  });
  const s = $('settings-status');
  s.classList.remove('hidden');
  setTimeout(() => s.classList.add('hidden'), 1500);
}

const dz = $('dropzone');
const fileInput = $('file-input');
dz.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => importFiles(fileInput.files));
dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('drag'); });
dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
dz.addEventListener('drop', e => {
  e.preventDefault();
  dz.classList.remove('drag');
  importFiles(e.dataTransfer.files);
});

$('btn-clear-all').addEventListener('click', async () => {
  await chrome.storage.local.set({ exportedIndex: {}, folderFileCache: {} });
  showStatus($('import-status'), 'ok', 'Cleared all tracked exports.');
  loadAndRender();
});

for (const id of ['opt-ext-subdir', 'opt-subdir', 'opt-provider-folders', 'opt-account-folders', 'opt-allow-downloads', 'opt-overwrite']) {
  $(id).addEventListener('change', saveSettings);
}

loadAndRender();
