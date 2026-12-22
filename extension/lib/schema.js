'use strict';
// Shared schema normalization, filename helpers, and HTML-to-Markdown conversion.
// Runs both in browser tabs (injected via chrome.scripting) and in Node.js tests.
(function (root) {
  const SCHEMA_FORMAT = 'transcript-viewer-chat';
  const SCHEMA_VERSION = 1;

  const PROVIDER_FOLDERS = {
    'claude.ai': 'claude',
    'claude.ai/code': 'claude-code',
    'gemini.google.com': 'gemini',
    'chatgpt.com': 'chatgpt',
    'chatgpt.com/codex': 'codex',
  };

  function toIso(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'number') {
      // Heuristic: Unix seconds (< 1e12) vs milliseconds.
      const ms = value < 1e12 ? value * 1000 : value;
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    const ms = Date.parse(String(value));
    return Number.isNaN(ms) ? null : new Date(ms).toISOString();
  }

  // server.js requires session IDs to match /^[\w-]+$/.
  function sanitizeId(raw, fallbackPrefix) {
    const cleaned = String(raw || '')
      .trim()
      .replace(/[^\w-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (cleaned) return cleaned.slice(0, 128);
    const rand = Math.random().toString(36).slice(2, 10);
    return `${fallbackPrefix || 'chat'}-${Date.now().toString(36)}-${rand}`;
  }

  function slugify(text, maxLen) {
    const s = String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return (s || 'chat').slice(0, maxLen || 48);
  }

  function sanitizeSubdir(dir) {
    return String(dir || '')
      .replace(/\\/g, '/')
      .split('/')
      .map(seg => seg.trim().replace(/[<>:"|?*\x00-\x1f]/g, ''))
      .filter(seg => seg && seg !== '.' && seg !== '..')
      .join('/');
  }

  function shortAccountId(accountId) {
    const cleaned = sanitizeId(accountId, '');
    if (!cleaned) return '';
    return cleaned.slice(0, 8);
  }

  function exportIndexKey(source, uuid) {
    return `${source || 'claude.ai'}:${sanitizeId(uuid, 'chat')}`;
  }

  // Classify remote chat summaries against the local exportedIndex.
  // Uses a 1s tolerance so microsecond-vs-millisecond ISO rounding never causes false "updated" flags.
  function classifyChats(remoteItems, exportedIndex) {
    const idx = exportedIndex || {};
    const out = [];
    let newCount = 0, updatedCount = 0, upToDateCount = 0;
    for (const item of remoteItems || []) {
      const uuid = sanitizeId(item.uuid || item.id, 'chat');
      const source = item.source || 'claude.ai';
      const key = exportIndexKey(source, uuid);
      const prev = idx[key] || null;
      const remoteTs = toIso(item.updated_at || item.created_at);
      const prevTs = prev ? toIso(prev.updated_at || prev.exported_at) : null;
      let status = 'new';
      if (prev) {
        const rMs = remoteTs ? Date.parse(remoteTs) : NaN;
        const pMs = prevTs ? Date.parse(prevTs) : NaN;
        if (!Number.isNaN(rMs) && !Number.isNaN(pMs) && rMs > pMs + 1000) {
          status = 'updated';
        } else {
          status = 'exported';
        }
      }
      if (status === 'new') newCount++;
      else if (status === 'updated') updatedCount++;
      else upToDateCount++;
      out.push({
        uuid,
        source,
        name: item.name || item.title || null,
        updated_at: remoteTs,
        created_at: toIso(item.created_at),
        account_id: item.account_id || (prev && prev.account_id) || null,
        status,
        last_exported_at: prev ? (prev.exported_at || prevTs) : null,
        last_updated_exported: prevTs,
        last_filename: prev ? (prev.filename || null) : null,
      });
    }
    return {
      items: out,
      counts: { total: out.length, new: newCount, updated: updatedCount, exported: upToDateCount },
    };
  }

  // Extract lightweight index entries from a parsed conversations.json or *.tv.json object.
  function indexEntriesFromExportData(data, fallbackMeta) {
    const fb = fallbackMeta || {};
    let list = [];
    let defaultSource = fb.source || null;
    let defaultAccount = fb.account_id || null;
    if (Array.isArray(data)) {
      list = data;
      if (!defaultSource) defaultSource = 'claude.ai';
    } else if (data && typeof data === 'object') {
      if (Array.isArray(data.conversations)) {
        list = data.conversations;
        defaultSource = data.source || defaultSource || 'claude.ai';
        defaultAccount = (data.account && data.account.id) || data.account_id || defaultAccount;
      } else if (data.uuid && Array.isArray(data.chat_messages)) {
        list = [data];
        defaultSource = data.source || defaultSource || 'claude.ai';
      }
    }
    const entries = {};
    let count = 0;
    for (const c of list) {
      if (!c || typeof c !== 'object' || !c.uuid) continue;
      const source = c.source || defaultSource || 'claude.ai';
      const uuid = sanitizeId(c.uuid, 'chat');
      const accountId = c.account_id || (c.account && c.account.uuid) || defaultAccount || null;
      const updated = toIso(c.updated_at) || toIso(c.created_at);
      const key = exportIndexKey(source, uuid);
      const prev = entries[key];
      if (prev && prev.updated_at && updated && updated < prev.updated_at) continue;
      entries[key] = {
        uuid,
        source,
        name: c.name ? String(c.name).trim() : null,
        updated_at: updated,
        exported_at: toIso(c.extracted_at || (data && data.exported_at)) || updated || new Date().toISOString(),
        account_id: accountId ? String(accountId) : null,
        origin: fb.origin || 'import',
        filename: fb.filename || null,
      };
      count++;
    }
    return { entries, count, source: defaultSource, account_id: defaultAccount };
  }

  // Merge new index entries into existing exportedIndex, keeping the newest updated_at per key.
  function mergeExportIndex(existing, incoming) {
    const out = { ...(existing || {}) };
    let added = 0, updated = 0;
    for (const [key, entry] of Object.entries(incoming || {})) {
      const prev = out[key];
      if (!prev) {
        out[key] = entry;
        added++;
      } else {
        const pMs = prev.updated_at ? Date.parse(prev.updated_at) : 0;
        const nMs = entry.updated_at ? Date.parse(entry.updated_at) : 0;
        if (nMs >= pMs) {
          out[key] = {
            ...prev,
            ...entry,
            name: entry.name || prev.name,
            account_id: entry.account_id || prev.account_id,
            filename: entry.filename || prev.filename,
          };
          if (nMs > pMs + 1000) updated++;
        }
      }
    }
    return { index: out, added, updated };
  }

  // Ensure every message has a uuid, parent_message_uuid (chained if absent), sender, content[], and text.
  function normalizeMessages(messages, convId) {
    const out = [];
    let prevId = null;
    for (let i = 0; i < (messages || []).length; i++) {
      const m = messages[i];
      if (!m || typeof m !== 'object') continue;
      const uuid = sanitizeId(m.uuid || m.id || `${convId}-m${i}`, 'msg');
      const sender = m.sender === 'human' || m.role === 'user' ? 'human' : 'assistant';
      let content = Array.isArray(m.content) ? m.content.filter(Boolean) : [];
      if (!content.length && typeof m.text === 'string' && m.text) {
        content = [{ type: 'text', text: m.text }];
      }
      const text = typeof m.text === 'string' && m.text
        ? m.text
        : content.filter(b => b.type === 'text' && b.text).map(b => b.text).join('\n');
      const norm = {
        uuid,
        parent_message_uuid: m.parent_message_uuid !== undefined ? m.parent_message_uuid : prevId,
        sender,
        text,
        content,
        created_at: toIso(m.created_at) || undefined,
      };
      if (m.model) norm.model = String(m.model);
      if (Array.isArray(m.attachments) && m.attachments.length) norm.attachments = m.attachments;
      out.push(norm);
      prevId = uuid;
    }
    return out;
  }

  // Normalize a conversation into the Transcript Viewer chat schema.
  function normalizeConversation(raw) {
    const now = new Date().toISOString();
    const uuid = sanitizeId(raw.uuid || raw.id, 'chat');
    const msgs = normalizeMessages(raw.chat_messages || raw.messages || [], uuid);
    const firstMsgTs = msgs.find(m => m.created_at)?.created_at || null;
    const lastMsgTs = [...msgs].reverse().find(m => m.created_at)?.created_at || null;
    const created_at = toIso(raw.created_at) || firstMsgTs || now;
    const updated_at = toIso(raw.updated_at) || lastMsgTs || created_at;
    const conv = {
      uuid,
      source: raw.source || 'claude.ai',
      name: raw.name ? String(raw.name).trim() : null,
      summary: raw.summary ? String(raw.summary).trim() : null,
      created_at,
      updated_at,
      extracted_at: now,
      chat_messages: msgs,
    };
    if (raw.url && /^https:\/\//.test(String(raw.url))) conv.url = String(raw.url);
    if (raw.model) conv.model = String(raw.model);
    if (raw.account_id) conv.account_id = String(raw.account_id);
    return conv;
  }

  function buildExportPayload(conversations, meta) {
    const list = (Array.isArray(conversations) ? conversations : [conversations]).map(normalizeConversation);
    const payload = {
      format: SCHEMA_FORMAT,
      version: SCHEMA_VERSION,
      source: (meta && meta.source) || (list[0] && list[0].source) || 'claude.ai',
      exported_at: new Date().toISOString(),
      conversations: list,
    };
    const acct = (meta && meta.account) || null;
    if (acct && (acct.id || acct.label)) {
      payload.account = {
        id: acct.id || null,
        short_id: acct.shortId || (acct.id ? shortAccountId(acct.id) : null),
        label: acct.label || null,
      };
    }
    return payload;
  }

  function buildFilename(convOrMeta, opts) {
    const o = opts || {};
    const baseDir = sanitizeSubdir(o.subdir != null ? o.subdir : 'transcript-viewer');
    const source = (convOrMeta && convOrMeta.source) || o.source || 'web';
    const providerDir = o.providerSubfolders === false ? '' : (PROVIDER_FOLDERS[source] || slugify(source, 24));
    const rawAcct = o.accountId || (convOrMeta && convOrMeta.account_id) || '';
    const acctDir = o.accountSubfolders && rawAcct ? shortAccountId(rawAcct) : '';
    const dateStr = (toIso(convOrMeta && (convOrMeta.updated_at || convOrMeta.created_at)) || new Date().toISOString()).slice(0, 10);
    let leaf;
    if (o.bulk) {
      leaf = `${PROVIDER_FOLDERS[source] || 'web'}-bulk-${dateStr}.tv.json`;
    } else {
      const slug = slugify(convOrMeta && convOrMeta.name, 40);
      const shortId = sanitizeId(convOrMeta && convOrMeta.uuid, 'chat').slice(0, 12);
      leaf = `${dateStr}-${slug}-${shortId}.tv.json`;
    }
    return [baseDir, providerDir, acctDir, leaf].filter(Boolean).join('/');
  }

  // Relative path inside a connected canonical folder (e.g. ~/transcript-viewer-web-exports).
  // Places exports under <provider>/<account-short-id>/<extensionSubdir>/<file>.tv.json so all
  // providers share one root folder while keeping per-provider and per-account tags clean for
  // Transcript Viewer. Omits duplicate segments if the user connected a provider or org subfolder directly.
  function buildCanonicalRelativePath(convOrMeta, opts) {
    const o = opts || {};
    const source = (convOrMeta && convOrMeta.source) || o.source || 'web';
    const rootName = o.rootFolderName ? String(o.rootFolderName).trim() : '';
    const rawProvider = o.providerSubfolders !== false ? (PROVIDER_FOLDERS[source] || slugify(source, 24)) : '';
    const rawAcct = o.accountId || (convOrMeta && convOrMeta.account_id) || '';
    const shortId = o.accountSubfolders !== false && rawAcct ? shortAccountId(rawAcct) : '';
    const providerDir = rawProvider && rootName.toLowerCase() !== rawProvider.toLowerCase() &&
      (!shortId || rootName.toLowerCase() !== shortId.toLowerCase()) ? rawProvider : '';
    const acctDir = shortId && rootName.toLowerCase() !== shortId.toLowerCase() ? shortId : '';
    const subDir = o.extensionSubdir === '' ? '' : sanitizeSubdir(o.extensionSubdir || 'extension');
    const dateStr = (toIso(convOrMeta && (convOrMeta.updated_at || convOrMeta.created_at)) || new Date().toISOString()).slice(0, 10);
    let leaf;
    if (o.bulk) {
      leaf = `${PROVIDER_FOLDERS[source] || 'web'}-bulk-${dateStr}.tv.json`;
    } else {
      const slug = slugify(convOrMeta && convOrMeta.name, 40);
      const shortUuid = sanitizeId(convOrMeta && convOrMeta.uuid, 'chat').slice(0, 12);
      leaf = `${dateStr}-${slug}-${shortUuid}.tv.json`;
    }
    return [providerDir, acctDir, subDir, leaf].filter(Boolean).join('/');
  }

  // Lightweight DOM-to-Markdown converter for browser extractors (and Node DOM mocks).
  function domToMarkdown(node) {
    if (!node) return '';
    const NodeType = { ELEMENT: 1, TEXT: 3 };
    function walk(el, ctx) {
      if (!el) return '';
      if (el.nodeType === NodeType.TEXT) {
        const t = el.nodeValue || '';
        return ctx.pre ? t : t.replace(/\s+/g, ' ');
      }
      if (el.nodeType !== NodeType.ELEMENT) return '';
      const tag = (el.tagName || '').toLowerCase();
      if (['script', 'style', 'noscript', 'svg', 'button'].includes(tag)) return '';
      if (el.getAttribute && el.getAttribute('aria-hidden') === 'true' && tag !== 'code' && tag !== 'pre') return '';

      const children = () => Array.from(el.childNodes || []).map(c => walk(c, ctx)).join('');

      if (tag === 'br') return '\n';
      if (tag === 'hr') return '\n\n---\n\n';
      if (tag === 'pre') {
        const codeEl = el.querySelector ? el.querySelector('code') : null;
        const target = codeEl || el;
        let lang = '';
        const cls = (target.className || '') + ' ' + (el.className || '');
        const m = /(?:language|lang)-([a-z0-9_+#.-]+)/i.exec(cls);
        if (m) lang = m[1].toLowerCase();
        const raw = (target.textContent || '').replace(/^\n+|\n+$/g, '');
        return `\n\n\`\`\`${lang}\n${raw}\n\`\`\`\n\n`;
      }
      if (tag === 'code') {
        const raw = (el.textContent || '').replace(/\n+/g, ' ');
        if (!raw) return '';
        const fence = raw.includes('`') ? '``' : '`';
        return `${fence}${raw}${fence}`;
      }
      if (/^h[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const inner = children().trim();
        return inner ? `\n\n${'#'.repeat(level)} ${inner}\n\n` : '';
      }
      if (tag === 'p') {
        const inner = children().trim();
        return inner ? `\n\n${inner}\n\n` : '';
      }
      if (tag === 'strong' || tag === 'b') {
        const inner = children().trim();
        return inner ? `**${inner}**` : '';
      }
      if (tag === 'em' || tag === 'i') {
        const inner = children().trim();
        return inner ? `*${inner}*` : '';
      }
      if (tag === 'del' || tag === 's') {
        const inner = children().trim();
        return inner ? `~~${inner}~~` : '';
      }
      if (tag === 'a') {
        const href = el.getAttribute ? el.getAttribute('href') : '';
        const inner = children().trim() || href;
        if (!href || href.startsWith('javascript:')) return inner;
        return inner === href ? href : `[${inner}](${href})`;
      }
      if (tag === 'blockquote') {
        const inner = children().trim();
        if (!inner) return '';
        return '\n\n' + inner.split('\n').map(l => `> ${l}`).join('\n') + '\n\n';
      }
      if (tag === 'ul' || tag === 'ol') {
        const items = Array.from(el.children || []).filter(c => (c.tagName || '').toLowerCase() === 'li');
        if (!items.length) return children();
        const lines = items.map((li, idx) => {
          const prefix = tag === 'ol' ? `${idx + 1}. ` : '- ';
          const body = walk(li, { ...ctx, listDepth: (ctx.listDepth || 0) + 1 }).trim().replace(/\n/g, '\n  ');
          return `${'  '.repeat(ctx.listDepth || 0)}${prefix}${body}`;
        });
        return `\n\n${lines.join('\n')}\n\n`;
      }
      if (tag === 'li') return children();
      if (tag === 'table') {
        const rows = Array.from(el.querySelectorAll ? el.querySelectorAll('tr') : []);
        if (!rows.length) return children();
        const grid = rows.map(tr =>
          Array.from(tr.children || []).map(cell => walk(cell, ctx).trim().replace(/\|/g, '\\|').replace(/\n+/g, ' '))
        );
        const cols = Math.max(...grid.map(r => r.length), 0);
        if (!cols) return '';
        const pad = r => Array.from({ length: cols }, (_, i) => r[i] || '');
        const head = `| ${pad(grid[0]).join(' | ')} |`;
        const sep = `| ${Array.from({ length: cols }, () => '---').join(' | ')} |`;
        const body = grid.slice(1).map(r => `| ${pad(r).join(' | ')} |`);
        return `\n\n${[head, sep, ...body].join('\n')}\n\n`;
      }
      if (tag === 'img') {
        const alt = (el.getAttribute && el.getAttribute('alt')) || 'image';
        return `[image: ${alt}]`;
      }
      if (['div', 'section', 'article', 'main', 'header', 'footer'].includes(tag)) {
        const inner = children();
        return inner.trim() ? `\n${inner}\n` : '';
      }
      return children();
    }

    return walk(node, { pre: false, listDepth: 0 })
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function countStats(conversations) {
    let messages = 0, prompts = 0, thinking = 0, toolCalls = 0;
    for (const c of conversations) {
      for (const m of c.chat_messages || []) {
        messages++;
        if (m.sender === 'human') prompts++;
        for (const b of m.content || []) {
          if (b.type === 'thinking') thinking++;
          if (b.type === 'tool_use') toolCalls++;
        }
      }
    }
    return { conversations: conversations.length, messages, prompts, thinking, toolCalls };
  }

  const api = {
    SCHEMA_FORMAT,
    SCHEMA_VERSION,
    PROVIDER_FOLDERS,
    toIso,
    sanitizeId,
    slugify,
    sanitizeSubdir,
    shortAccountId,
    exportIndexKey,
    classifyChats,
    indexEntriesFromExportData,
    mergeExportIndex,
    normalizeMessages,
    normalizeConversation,
    buildExportPayload,
    buildFilename,
    buildCanonicalRelativePath,
    domToMarkdown,
    countStats,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.__TV_SCHEMA__ = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
