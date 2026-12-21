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

  // Scan a connected canonical folder for existing exports and return lightweight index entries.
  // Uses fileCache ({ [relPath]: { size, lastModified } }) to skip unchanged files like large exports.
  async function scanFolderForExports(dirHandle, source, fileCache, schema) {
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
        // Infer account/org folder prefix if the file sits under <8-hex-chars>/...
        const topSeg = item.relPath.includes('/') ? item.relPath.split('/')[0] : '';
        const inferredAcct = /^[0-9a-f]{8}$/i.test(topSeg) ? topSeg : null;
        const parsed = s.indexEntriesFromExportData(data, {
          source,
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
    saveFolderHandle,
    getFolderHandle,
    listFolderHandles,
    deleteFolderHandle,
    checkPermission,
    ensurePermission,
    findExportFiles,
    scanFolderForExports,
    writeJsonToFolder,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.__TV_FOLDERS__ = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
