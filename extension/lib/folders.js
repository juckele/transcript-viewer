'use strict';
// Canonical folder storage using the File System Access API + IndexedDB.
// Allows the extension to read existing exports (conversations.json, *.tv.json) directly from
// Transcript Viewer's canonical folders (e.g. ~/claude-exports) and write new *.tv.json files
// straight into them instead of ~/Downloads.
(function (root) {
  const DB_NAME = 'tv-exporter-db';
  const DB_VERSION = 1;
  const STORE_HANDLES = 'folderHandles';

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_HANDLES)) {
          db.createObjectStore(STORE_HANDLES);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveFolderHandle(source, handle) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLES, 'readwrite');
      tx.objectStore(STORE_HANDLES).put(handle, source);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }

  async function getFolderHandle(source) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLES, 'readonly');
      const req = tx.objectStore(STORE_HANDLES).get(source);
      req.onsuccess = () => { db.close(); resolve(req.result || null); };
      req.onerror = () => { db.close(); reject(tx.error); };
    });
  }

  async function listFolderHandles() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLES, 'readonly');
      const store = tx.objectStore(STORE_HANDLES);
      const out = {};
      const req = store.openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (cur) {
          out[cur.key] = cur.value;
          cur.continue();
        } else {
          db.close();
          resolve(out);
        }
      };
      req.onerror = () => { db.close(); reject(tx.error); };
    });
  }

  async function deleteFolderHandle(source) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_HANDLES, 'readwrite');
      tx.objectStore(STORE_HANDLES).delete(source);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }

  async function checkPermission(handle, mode) {
    if (!handle || !handle.queryPermission) return 'denied';
    try {
      return await handle.queryPermission({ mode: mode || 'readwrite' });
    } catch {
      return 'denied';
    }
  }

  async function ensurePermission(handle, mode) {
    const targetMode = mode || 'readwrite';
    if (!handle) return 'denied';
    const cur = await checkPermission(handle, targetMode);
    if (cur === 'granted') return 'granted';
    if (!handle.requestPermission) return cur;
    return handle.requestPermission({ mode: targetMode });
  }

  // Recursively collect conversations.json and *.tv.json files up to maxDepth folders down.
  async function findExportFiles(dirHandle, maxDepth, prefix, depth, out) {
    const d = depth || 0;
    const p = prefix || '';
    const list = out || [];
    for await (const [name, entry] of dirHandle.entries()) {
      if (!name || name.startsWith('.')) continue;
      const rel = p ? `${p}/${name}` : name;
      if (entry.kind === 'file') {
        if (name === 'conversations.json' || name.endsWith('.tv.json')) {
          list.push({ relPath: rel, name, handle: entry });
        }
      } else if (entry.kind === 'directory' && d < (maxDepth == null ? 4 : maxDepth)) {
        await findExportFiles(entry, maxDepth, rel, d + 1, list);
      }
    }
    return list;
  }

  const ROOT_KEY = 'root';

  const FOLDER_TO_SOURCE = {
    claude: 'claude.ai',
    'claude-code': 'claude.ai/code',
    gemini: 'gemini.google.com',
    chatgpt: 'chatgpt.com',
    codex: 'chatgpt.com/codex',
  };

  async function saveRootFolderHandle(handle) {
    return saveFolderHandle(ROOT_KEY, handle);
  }

  async function getRootFolderHandle(fallbackSource) {
    const rootHandle = await getFolderHandle(ROOT_KEY);
    if (rootHandle) return rootHandle;
    if (fallbackSource) return getFolderHandle(fallbackSource);
    return null;
  }

  async function deleteRootFolderHandle() {
    return deleteFolderHandle(ROOT_KEY);
  }

  // Scan a connected canonical folder for existing exports and return lightweight index entries.
  // Infers provider source from top-level folder names (claude/, gemini/, chatgpt/, codex/, claude-code/)
  // and account/org ID from 8-hex-char folder names (either <acct>/... or <provider>/<acct>/...).
  // Uses fileCache ({ [relPath]: { size, lastModified } }) to skip unchanged files like large exports.
  async function scanFolderForExports(dirHandle, defaultSource, fileCache, schema) {
    const s = schema || root.__TV_SCHEMA__;
    const cache = { ...(fileCache || {}) };
    const found = await findExportFiles(dirHandle, 4);
    let mergedEntries = {};
    let parsedFiles = 0;
    let skippedFiles = 0;
    let chatCount = 0;
    const errors = [];

    for (const item of found) {
      try {
        const file = await item.handle.getFile();
        const prevMeta = cache[item.relPath];
        if (prevMeta && prevMeta.size === file.size && prevMeta.lastModified === file.lastModified) {
          skippedFiles++;
          continue;
        }
        const text = await file.text();
        const data = JSON.parse(text);
        const segs = item.relPath.split('/');
        const firstSeg = segs.length > 1 ? segs[0] : '';
        const secondSeg = segs.length > 2 ? segs[1] : '';
        const inferredSource = FOLDER_TO_SOURCE[firstSeg.toLowerCase()] || FOLDER_TO_SOURCE[dirHandle.name.toLowerCase()] || defaultSource || 'claude.ai';
        const inferredAcct = /^[0-9a-f]{8}$/i.test(firstSeg)
          ? firstSeg
          : (/^[0-9a-f]{8}$/i.test(secondSeg) ? secondSeg : null);
        const parsed = s.indexEntriesFromExportData(data, {
          source: inferredSource,
          account_id: inferredAcct,
          origin: 'folder',
          filename: `${dirHandle.name}/${item.relPath}`,
        });
        Object.assign(mergedEntries, parsed.entries);
        cache[item.relPath] = { size: file.size, lastModified: file.lastModified };
        parsedFiles++;
        chatCount += parsed.count;
      } catch (err) {
        errors.push({ file: item.relPath, error: err.message || String(err) });
      }
    }

    return {
      entries: mergedEntries,
      cache,
      totalFiles: found.length,
      parsedFiles,
      skippedFiles,
      chatCount,
      errors,
    };
  }

  async function writeJsonToFolder(dirHandle, relativePath, payload) {
    const parts = String(relativePath || '')
      .replace(/\\/g, '/')
      .split('/')
      .map(s => s.trim())
      .filter(s => s && s !== '.' && s !== '..');
    if (!parts.length) throw new Error('Invalid relative path for export file.');
    const fileName = parts.pop();
    let cur = dirHandle;
    for (const seg of parts) {
      cur = await cur.getDirectoryHandle(seg, { create: true });
    }
    const fileHandle = await cur.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    try {
      await writable.write(JSON.stringify(payload, null, 2) + '\n');
    } finally {
      await writable.close();
    }
    const rel = [...parts, fileName].join('/');
    return { relativePath: rel, displayPath: `${dirHandle.name}/${rel}` };
  }

  const api = {
    ROOT_KEY,
    FOLDER_TO_SOURCE,
    saveFolderHandle,
    getFolderHandle,
    listFolderHandles,
    deleteFolderHandle,
    saveRootFolderHandle,
    getRootFolderHandle,
    deleteRootFolderHandle,
    checkPermission,
    ensurePermission,
    findExportFiles,
    scanFolderForExports,
    writeJsonToFolder,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.__TV_FOLDERS__ = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
