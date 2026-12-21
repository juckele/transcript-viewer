'use strict';
// Extractor for claude.ai (chat + /code).
// Uses same-origin APIs when available (exact native export structure) and falls back to DOM extraction.
(function (root) {
  const schema = root.__TV_SCHEMA__ || (typeof require !== 'undefined' ? require('../lib/schema') : null);

  function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  async function fetchJson(url, retries) {
    const maxRetries = retries == null ? 3 : retries;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const res = await fetch(url, { credentials: 'include', headers: { accept: 'application/json' } });
      if (res.status === 429 && attempt < maxRetries) {
        const ra = Number(res.headers.get('retry-after')) || (attempt + 1) * 2;
        await sleep(Math.min(ra, 15) * 1000);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return res.json();
    }
    throw new Error(`Failed after retries: ${url}`);
  }

  function cookieOrgId() {
    if (typeof document === 'undefined') return null;
    const m = /(?:^|;\s*)lastActiveOrg=([^;]+)/.exec(document.cookie || '');
    return m ? decodeURIComponent(m[1]).trim() : null;
  }

  let cachedAccount = null;
  async function getAccountInfo() {
    if (cachedAccount) return cachedAccount;
    const fromCookie = cookieOrgId();
    let orgs = [];
    try {
      const res = await fetchJson('https://claude.ai/api/organizations', 1);
      if (Array.isArray(res)) orgs = res;
    } catch {}
    let org = null;
    if (fromCookie && orgs.length) {
      org = orgs.find(o => o.uuid === fromCookie) || null;
    }
    if (!org && orgs.length) {
      org = orgs.find(o => Array.isArray(o.capabilities) && o.capabilities.includes('chat')) || orgs[0];
    }
    const id = (org && org.uuid) || fromCookie || null;
    if (!id) throw new Error('No Claude organization found. Are you signed in?');
    const label = (org && (org.name || (Array.isArray(org.capabilities) ? org.capabilities.join(', ') : null))) || null;
    cachedAccount = { id, shortId: schema.shortAccountId(id), label };
    return cachedAccount;
  }

  async function getOrgId() {
    return (await getAccountInfo()).id;
  }

  function parseClaudeUrl(urlStr) {
    const u = new URL(urlStr);
    const chatMatch = /^\/chat\/([0-9a-f-]+)/i.exec(u.pathname);
    if (chatMatch) return { kind: 'chat', id: chatMatch[1], source: 'claude.ai' };
    const codeMatch = /^\/code\/([\w-]+)/i.exec(u.pathname);
    if (codeMatch) return { kind: 'code', id: codeMatch[1], source: 'claude.ai/code' };
    return { kind: 'other', id: null, source: 'claude.ai' };
  }

  // Convert a raw claude.ai conversation API response to Transcript Viewer schema.
  function convertClaudeConversation(raw, url, accountId) {
    const msgs = (raw.chat_messages || []).map(m => {
      const content = Array.isArray(m.content) && m.content.length
        ? m.content
        : (m.text ? [{ type: 'text', text: m.text }] : []);
      const out = {
        uuid: m.uuid,
        parent_message_uuid: m.parent_message_uuid || null,
        sender: m.sender === 'human' ? 'human' : 'assistant',
        text: m.text || '',
        content,
        created_at: m.created_at,
      };
      if (m.model) out.model = m.model;
      if (Array.isArray(m.attachments) && m.attachments.length) out.attachments = m.attachments;
      return out;
    });
    return schema.normalizeConversation({
      uuid: raw.uuid,
      source: 'claude.ai',
      url: url || (raw.uuid ? `https://claude.ai/chat/${raw.uuid}` : null),
      model: raw.model || null,
      account_id: accountId || null,
      name: raw.name || null,
      summary: raw.summary || null,
      created_at: raw.created_at,
      updated_at: raw.updated_at,
      chat_messages: msgs,
    });
  }

  // Convert a Claude Code web session payload (if API returns events/messages).
  function convertClaudeCodeSession(raw, id, url) {
    const title = raw.title || raw.name || (raw.session && raw.session.title) || null;
    const rawEvents = raw.events || raw.messages || raw.chat_messages || [];
    const msgs = [];
    for (let i = 0; i < rawEvents.length; i++) {
      const ev = rawEvents[i];
      if (!ev || typeof ev !== 'object') continue;
      if (ev.sender && (ev.content || ev.text)) {
        msgs.push(ev);
        continue;
      }
      const m = ev.message || ev;
      const role = m.role || ev.type;
      if (role !== 'user' && role !== 'assistant') continue;
      const c = m.content;
      const content = typeof c === 'string'
        ? [{ type: 'text', text: c }]
        : Array.isArray(c) ? c : [];
      if (!content.length) continue;
      msgs.push({
        uuid: ev.uuid || m.id || `${id}-e${i}`,
        sender: role === 'user' ? 'human' : 'assistant',
        content,
        model: m.model || null,
        created_at: ev.timestamp || ev.created_at || null,
      });
    }
    return schema.normalizeConversation({
      uuid: raw.id || raw.uuid || id,
      source: 'claude.ai/code',
      url,
      model: raw.model || null,
      name: title,
      created_at: raw.created_at,
      updated_at: raw.updated_at,
      chat_messages: msgs,
    });
  }

  // DOM fallback for both claude.ai/chat and claude.ai/code.
  function extractClaudeFromDom(urlInfo, url) {
    const title = (document.title || '').replace(/\s*[-–—|]\s*Claude\s*$/i, '').trim() || null;
    const msgs = [];
    const seen = new Set();

    // Match user and assistant containers in document order.
    const nodes = document.querySelectorAll(
      '[data-testid="user-message"], [data-testid="chat-message-text"], .font-claude-message, .font-claude-response, [data-is-streaming]'
    );
    for (const el of nodes) {
      if (seen.has(el)) continue;
      // Skip nested matches inside an already-captured element.
      let ancestor = el.parentElement;
      let nested = false;
      while (ancestor) {
        if (seen.has(ancestor)) { nested = true; break; }
        ancestor = ancestor.parentElement;
      }
      if (nested) continue;
      seen.add(el);

      const isUser = el.matches('[data-testid="user-message"]');
      const md = schema.domToMarkdown(el);
      if (!md) continue;
      msgs.push({
        uuid: `${urlInfo.id || 'dom'}-m${msgs.length}`,
        sender: isUser ? 'human' : 'assistant',
        text: md,
        content: [{ type: 'text', text: md }],
      });
    }

    if (!msgs.length) {
      throw new Error('Could not find messages on this Claude page. Make sure a conversation is open.');
    }
    return schema.normalizeConversation({
      uuid: urlInfo.id || schema.sanitizeId(title || 'claude-chat', 'claude'),
      source: urlInfo.source,
      url,
      name: title,
      chat_messages: msgs,
    });
  }

  async function extractCurrent() {
    const url = location.href;
    const info = parseClaudeUrl(url);

    if (info.kind === 'chat' && info.id) {
      try {
        const account = await getAccountInfo();
        const apiUrl = `https://claude.ai/api/organizations/${encodeURIComponent(account.id)}/chat_conversations/${encodeURIComponent(info.id)}?tree=True&rendering_mode=messages&render_all_tools=true`;
        const raw = await fetchJson(apiUrl);
        return convertClaudeConversation(raw, url, account.id);
      } catch (apiErr) {
        try {
          return extractClaudeFromDom(info, url);
        } catch {
          throw new Error(`Claude API failed (${apiErr.message}) and DOM fallback found no messages.`);
        }
      }
    }

    if (info.kind === 'code' && info.id) {
      try {
        const orgId = await getOrgId();
        const endpoints = [
          `https://claude.ai/api/organizations/${encodeURIComponent(orgId)}/code/sessions/${encodeURIComponent(info.id)}`,
          `https://claude.ai/v1/sessions/${encodeURIComponent(info.id)}/events`,
        ];
        for (const ep of endpoints) {
          try {
            const raw = await fetchJson(ep, 1);
            const conv = convertClaudeCodeSession(raw, info.id, url);
            if (conv.chat_messages.length) return conv;
          } catch {}
        }
      } catch {}
      return extractClaudeFromDom(info, url);
    }

    throw new Error('Open a claude.ai chat (/chat/...) or Claude Code web session (/code/...) first, or use Bulk Export.');
  }

  async function listChats(options) {
    const limit = options && options.limit ? Number(options.limit) : 0;
    const account = await getAccountInfo();
    const list = await fetchJson(`https://claude.ai/api/organizations/${encodeURIComponent(account.id)}/chat_conversations`);
    if (!Array.isArray(list)) throw new Error('Unexpected response when listing Claude conversations.');
    const sorted = [...list].sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    const slice = limit > 0 ? sorted.slice(0, limit) : sorted;
    return {
      source: 'claude.ai',
      account,
      items: slice.map(c => ({
        uuid: c.uuid,
        source: 'claude.ai',
        name: c.name || null,
        created_at: schema.toIso(c.created_at),
        updated_at: schema.toIso(c.updated_at || c.created_at),
        account_id: account.id,
      })),
    };
  }

  async function extractByIds(ids, options, onProgress) {
    const account = await getAccountInfo();
    const metaById = (options && options.metaById) || {};
    const targets = Array.isArray(ids) ? ids : [];
    const conversations = [];
    const errors = [];

    for (let i = 0; i < targets.length; i++) {
      if (root.__TV_CANCEL__) break;
      const id = targets[i];
      const name = (metaById[id] && metaById[id].name) || id.slice(0, 8);
      if (onProgress) {
        onProgress({
          phase: 'fetching',
          current: i + 1,
          total: targets.length,
          message: `Fetching ${i + 1}/${targets.length}: ${name}`,
        });
      }
      try {
        const apiUrl = `https://claude.ai/api/organizations/${encodeURIComponent(account.id)}/chat_conversations/${encodeURIComponent(id)}?tree=True&rendering_mode=messages&render_all_tools=true`;
        const raw = await fetchJson(apiUrl);
        conversations.push(convertClaudeConversation(raw, `https://claude.ai/chat/${id}`, account.id));
      } catch (e) {
        errors.push({ id, name, error: e.message });
      }
      if (i + 1 < targets.length) await sleep(220);
    }

    return { source: 'claude.ai', account, conversations, errors, cancelled: !!root.__TV_CANCEL__ };
  }

  async function extractBulk(options, onProgress) {
    if (onProgress) onProgress({ phase: 'listing', current: 0, total: 0, message: 'Fetching Claude chat list...' });
    const listed = await listChats(options);
    const ids = listed.items.map(i => i.uuid);
    const metaById = Object.fromEntries(listed.items.map(i => [i.uuid, i]));
    return extractByIds(ids, { metaById }, onProgress);
  }

  const api = {
    provider: 'claude',
    parseClaudeUrl,
    getAccountInfo,
    listChats,
    extractByIds,
    convertClaudeConversation,
    convertClaudeCodeSession,
    extractCurrent,
    extractBulk,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.__TV_EXTRACTOR__ = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
