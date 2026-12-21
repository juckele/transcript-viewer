'use strict';
// Extractor for chatgpt.com (ChatGPT conversations + Codex web tasks at /codex/...).
// Uses same-origin /api/auth/session + /backend-api/... with DOM fallback.
(function (root) {
  const schema = root.__TV_SCHEMA__ || (typeof require !== 'undefined' ? require('../lib/schema') : null);

  function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  let cachedSession = null;
  async function getSession() {
    if (cachedSession) return cachedSession;
    const res = await fetch('https://chatgpt.com/api/auth/session', { credentials: 'include' });
    if (!res.ok) throw new Error(`Session check failed (HTTP ${res.status}). Are you signed in?`);
    const data = await res.json();
    if (!data || !data.accessToken) throw new Error('No ChatGPT access token found. Are you signed in?');
    cachedSession = data;
    return cachedSession;
  }

  async function getAccessToken() {
    return (await getSession()).accessToken;
  }

  async function getAccountInfo() {
    const data = await getSession();
    const id = (data.account && data.account.id) || (data.user && data.user.id) || null;
    const label = (data.user && (data.user.email || data.user.name)) || null;
    return { id, shortId: id ? schema.shortAccountId(id) : '', label };
  }

  async function fetchApi(path, retries) {
    const maxRetries = retries == null ? 3 : retries;
    const token = await getAccessToken();
    const url = path.startsWith('http') ? path : `https://chatgpt.com${path}`;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const res = await fetch(url, {
        credentials: 'include',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
        },
      });
      if (res.status === 429 && attempt < maxRetries) {
        const ra = Number(res.headers.get('retry-after')) || (attempt + 1) * 2;
        await sleep(Math.min(ra, 15) * 1000);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
      return res.json();
    }
    throw new Error(`Failed after retries: ${path}`);
  }

  function parseChatGptUrl(urlStr) {
    const u = new URL(urlStr);
    const codexTask = /^\/codex\/tasks\/([\w-]+)/i.exec(u.pathname);
    if (codexTask) return { kind: 'codex', id: codexTask[1], source: 'chatgpt.com/codex' };
    if (/^\/codex(?:\/|$)/i.test(u.pathname)) return { kind: 'codex-list', id: null, source: 'chatgpt.com/codex' };
    const chatMatch = /\/c\/([0-9a-f-]+)/i.exec(u.pathname);
    if (chatMatch) return { kind: 'chat', id: chatMatch[1], source: 'chatgpt.com' };
    return { kind: 'other', id: null, source: 'chatgpt.com' };
  }

  function extractPartsText(content) {
    if (!content) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content.parts)) {
      return content.parts.map(p => {
        if (typeof p === 'string') return p;
        if (!p || typeof p !== 'object') return '';
        if (typeof p.text === 'string') return p.text;
        if (p.content_type === 'image_asset_pointer') return '[image]';
        if (p.content_type === 'audio_transcription' && p.text) return p.text;
        return '';
      }).filter(Boolean).join('\n');
    }
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
    return '';
  }

  // Convert ChatGPT /backend-api/conversation/<id> payload into Transcript Viewer schema.
  // Preserves the full message tree (parent_message_uuid) so Transcript Viewer shows the active branch
  // and counts any alternate branches.
  function convertChatGptConversation(raw, url) {
    const mapping = raw.mapping || {};
    const convId = raw.conversation_id || raw.id || 'chatgpt';
    const rawNodes = Object.values(mapping);

    // Map each node to its nearest visible ancestor so skipped system/empty nodes don't break chains.
    const visibleById = new Map();
    const skippedParent = new Map();
    for (const node of rawNodes) {
      if (!node || !node.id) continue;
      skippedParent.set(node.id, node.parent || null);
      const m = node.message;
      if (!m || !m.author) continue;
      const role = m.author.role;
      if (role === 'system' || m.metadata?.is_visually_hidden_from_conversation) continue;
      const c = m.content || {};
      const ctype = c.content_type || 'text';
      const blocks = [];
      let attachments = [];

      if (role === 'user') {
        const text = extractPartsText(c);
        const images = Array.isArray(c.parts)
          ? c.parts.filter(p => p && typeof p === 'object' && p.content_type === 'image_asset_pointer').length
          : 0;
        if (text) blocks.push({ type: 'text', text });
        for (let k = 0; k < images; k++) blocks.push({ type: 'image' });
        if (Array.isArray(m.metadata?.attachments)) {
          attachments = m.metadata.attachments.map(a => ({
            file_name: a.name || a.id || 'attachment',
            extracted_content: a.extracted_content || undefined,
          }));
        }
        if (!blocks.length && !attachments.length) continue;
        visibleById.set(node.id, {
          uuid: node.id,
          rawParent: node.parent || null,
          sender: 'human',
          text,
          content: blocks,
          attachments,
          created_at: schema.toIso(m.create_time),
        });
      } else if (role === 'assistant') {
        if (ctype === 'thoughts' && Array.isArray(c.thoughts)) {
          const thoughtText = c.thoughts
            .map(t => [t.summary ? `**${t.summary}**` : '', t.content || ''].filter(Boolean).join('\n'))
            .filter(Boolean)
            .join('\n\n');
          if (thoughtText) blocks.push({ type: 'thinking', thinking: thoughtText });
        } else if (ctype === 'reasoning_recap' && c.content) {
          blocks.push({ type: 'thinking', thinking: c.content });
        } else if (ctype === 'code' || (m.recipient && m.recipient !== 'all')) {
          const toolName = m.recipient && m.recipient !== 'all' ? m.recipient : 'code';
          const codeText = c.text || extractPartsText(c);
          blocks.push({
            type: 'tool_use',
            id: node.id,
            name: toolName,
            input: codeText ? { input: codeText } : {},
          });
        } else {
          const text = extractPartsText(c);
          if (text) blocks.push({ type: 'text', text });
        }
        if (!blocks.length) continue;
        visibleById.set(node.id, {
          uuid: node.id,
          rawParent: node.parent || null,
          sender: 'assistant',
          text: blocks.filter(b => b.type === 'text').map(b => b.text).join('\n'),
          content: blocks,
          model: m.metadata?.model_slug || m.metadata?.default_model_slug || null,
          created_at: schema.toIso(m.create_time),
        });
      } else if (role === 'tool') {
        const text = extractPartsText(c);
        if (!text) continue;
        visibleById.set(node.id, {
          uuid: node.id,
          rawParent: node.parent || null,
          sender: 'assistant',
          isToolResult: true,
          text: '',
          content: [{ type: 'tool_result', tool_use_id: node.parent || node.id, content: text, is_error: false }],
          created_at: schema.toIso(m.create_time),
        });
      }
    }

    function resolveParent(id) {
      let cur = skippedParent.get(id);
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        if (visibleById.has(cur)) return cur;
        seen.add(cur);
        cur = skippedParent.get(cur);
      }
      return null;
    }

    // Order by walking from root via children (BFS/DFS) so array order is chronological.
    const ordered = [];
    const visited = new Set();
    function dfs(id) {
      if (!id || visited.has(id)) return;
      visited.add(id);
      const vis = visibleById.get(id);
      if (vis) {
        const parentId = resolveParent(id);
        ordered.push({ ...vis, parent_message_uuid: parentId });
      }
      const node = mapping[id];
      for (const childId of (node && node.children) || []) dfs(childId);
    }
    const roots = rawNodes.filter(n => n && !n.parent).map(n => n.id);
    for (const r of roots) dfs(r);
    for (const id of visibleById.keys()) if (!visited.has(id)) dfs(id);

    // Pair tool_result nodes with their parent tool_use id if the parent was a tool_use message.
    for (const m of ordered) {
      if (m.isToolResult && m.parent_message_uuid) {
        const p = visibleById.get(m.parent_message_uuid);
        const tu = p && p.content.find(b => b.type === 'tool_use');
        if (tu) m.content[0].tool_use_id = tu.id;
      }
      delete m.rawParent;
      delete m.isToolResult;
    }

    let model = raw.default_model_slug || null;
    if (!model) {
      const lastModelMsg = [...ordered].reverse().find(m => m.model);
      if (lastModelMsg) model = lastModelMsg.model;
    }

    return schema.normalizeConversation({
      uuid: convId,
      source: 'chatgpt.com',
      url: url || `https://chatgpt.com/c/${convId}`,
      model,
      name: raw.title || null,
      created_at: schema.toIso(raw.create_time),
      updated_at: schema.toIso(raw.update_time),
      chat_messages: ordered,
    });
  }

  // Convert Codex web (/backend-api/wham/tasks/<id>) payload into Transcript Viewer schema.
  function convertCodexTask(raw, fallbackId, url) {
    const task = raw.task || raw;
    const id = task.id || raw.id || fallbackId || 'codex-task';
    const title = task.title || task.task_status_display?.title || raw.title || null;
    const msgs = [];
    let model = task.model || raw.model || null;

    // Collect turns from whichever structure the Codex web API returned.
    const turns = [];
    if (Array.isArray(raw.turns)) {
      turns.push(...raw.turns);
    } else if (raw.turn_mapping && typeof raw.turn_mapping === 'object') {
      const all = Object.values(raw.turn_mapping);
      all.sort((a, b) => (a.turn?.created_at || a.created_at || 0) - (b.turn?.created_at || b.created_at || 0));
      for (const entry of all) turns.push(entry.turn || entry);
    } else if (raw.current_assistant_turn) {
      if (raw.initial_user_turn) turns.push(raw.initial_user_turn);
      turns.push(raw.current_assistant_turn);
    }

    // Also handle top-level prompt if no user turn was listed.
    const initialPrompt = task.prompt || task.input_items?.map(i => i.text || extractPartsText(i.content)).filter(Boolean).join('\n');

    let hasUserMsg = false;
    for (let ti = 0; ti < turns.length; ti++) {
      const turn = turns[ti];
      if (!turn || typeof turn !== 'object') continue;
      if (!model && turn.model) model = turn.model;
      const ts = schema.toIso(turn.created_at || turn.updated_at);

      // User input items on the turn
      const inputs = turn.input_items || (turn.role === 'user' ? [turn] : []);
      for (let ii = 0; ii < inputs.length; ii++) {
        const item = inputs[ii];
        const text = typeof item === 'string' ? item : (item.text || extractPartsText(item.content) || '');
        if (!text.trim()) continue;
        hasUserMsg = true;
        msgs.push({
          uuid: item.id || `${id}-t${ti}-u${ii}`,
          sender: 'human',
          text,
          content: [{ type: 'text', text }],
          created_at: schema.toIso(item.created_at) || ts,
        });
      }

      // Assistant output items / worklog items
      const outputs = turn.output_items || turn.worklog?.messages || (turn.role === 'assistant' ? [turn] : []);
      const blocks = [];
      for (let oi = 0; oi < outputs.length; oi++) {
        const item = outputs[oi];
        if (!item || typeof item !== 'object') continue;
        const type = item.type || '';
        if (type === 'reasoning' || type === 'thought') {
          const sum = Array.isArray(item.summary)
            ? item.summary.map(s => s.text || s).filter(Boolean).join('\n\n')
            : (item.text || item.content || '');
          if (sum) blocks.push({ type: 'thinking', thinking: sum });
        } else if (type === 'pr' || type === 'diff' || item.output_diff) {
          const diff = item.output_diff?.diff || item.diff || '';
          const summary = item.summary || item.pr_title || 'Generated diff';
          blocks.push({ type: 'text', text: diff ? `${summary}\n\n\`\`\`diff\n${diff}\n\`\`\`` : summary });
        } else if (/_call$/.test(type) || type === 'tool_use' || item.command) {
          const callId = item.call_id || item.id || `${id}-t${ti}-c${oi}`;
          const name = item.name || (item.command ? 'shell' : type || 'tool');
          let input = item.arguments || item.input || (item.command ? { command: item.command } : {});
          if (typeof input === 'string') {
            try { input = JSON.parse(input); } catch { input = { input }; }
          }
          blocks.push({ type: 'tool_use', id: callId, name, input });
          if (item.output != null) {
            blocks.push({
              type: 'tool_result',
              tool_use_id: callId,
              content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output),
              is_error: !!item.is_error,
            });
          }
        } else if (/_call_output$/.test(type) || type === 'tool_result') {
          blocks.push({
            type: 'tool_result',
            tool_use_id: item.call_id || item.tool_use_id || `${id}-t${ti}-c${oi}`,
            content: typeof item.output === 'string' ? item.output : extractPartsText(item.content || item.output),
            is_error: !!item.is_error,
          });
        } else {
          const text = extractPartsText(item.content) || item.text || '';
          if (text.trim()) blocks.push({ type: 'text', text });
        }
      }

      if (blocks.length) {
        msgs.push({
          uuid: turn.id || `${id}-t${ti}-a`,
          sender: 'assistant',
          content: blocks,
          model: turn.model || model,
          created_at: ts,
        });
      }
    }

    if (!hasUserMsg && initialPrompt) {
      msgs.unshift({
        uuid: `${id}-prompt`,
        sender: 'human',
        text: initialPrompt,
        content: [{ type: 'text', text: initialPrompt }],
        created_at: schema.toIso(task.created_at),
      });
    }

    return schema.normalizeConversation({
      uuid: id,
      source: 'chatgpt.com/codex',
      url: url || `https://chatgpt.com/codex/tasks/${id}`,
      model,
      name: title,
      created_at: schema.toIso(task.created_at || raw.created_at),
      updated_at: schema.toIso(task.updated_at || raw.updated_at),
      chat_messages: msgs,
    });
  }

  function extractChatGptFromDom(info, url) {
    const title = (document.title || '').replace(/\s*[-–—|]\s*(ChatGPT|Codex)\s*$/i, '').trim() || null;
    const msgs = [];
    const roleNodes = document.querySelectorAll('[data-message-author-role]');
    if (roleNodes.length) {
      for (const el of roleNodes) {
        const role = el.getAttribute('data-message-author-role');
        if (role !== 'user' && role !== 'assistant') continue;
        const md = schema.domToMarkdown(el);
        if (!md) continue;
        msgs.push({
          uuid: el.getAttribute('data-message-id') || `${info.id || 'dom'}-m${msgs.length}`,
          sender: role === 'user' ? 'human' : 'assistant',
          text: md,
          content: [{ type: 'text', text: md }],
        });
      }
    } else {
      // Fallback for Codex web task DOM when API shape differs.
      const main = document.querySelector('main') || document.body;
      const md = schema.domToMarkdown(main);
      if (md) {
        msgs.push({
          uuid: `${info.id || 'dom'}-m0`,
          sender: 'assistant',
          text: md,
          content: [{ type: 'text', text: md }],
        });
      }
    }
    if (!msgs.length) throw new Error('No messages found in DOM on this ChatGPT/Codex page.');
    return schema.normalizeConversation({
      uuid: info.id || schema.sanitizeId(title || 'chatgpt', 'chatgpt'),
      source: info.source,
      url,
      name: title,
      chat_messages: msgs,
    });
  }

  async function extractCurrent() {
    const url = location.href;
    const info = parseChatGptUrl(url);

    if (info.kind === 'codex' && info.id) {
      try {
        const account = await getAccountInfo().catch(() => null);
        const raw = await fetchApi(`/backend-api/wham/tasks/${encodeURIComponent(info.id)}`);
        const conv = convertCodexTask(raw, info.id, url);
        if (account && account.id) conv.account_id = account.id;
        if (conv.chat_messages.length) return conv;
      } catch (apiErr) {
        try {
          return extractChatGptFromDom(info, url);
        } catch {
          throw new Error(`Codex API failed (${apiErr.message}) and DOM fallback found no messages.`);
        }
      }
      return extractChatGptFromDom(info, url);
    }

    if (info.kind === 'chat' && info.id) {
      try {
        const account = await getAccountInfo().catch(() => null);
        const raw = await fetchApi(`/backend-api/conversation/${encodeURIComponent(info.id)}`);
        const conv = convertChatGptConversation(raw, url);
        if (account && account.id) conv.account_id = account.id;
        return conv;
      } catch (apiErr) {
        try {
          return extractChatGptFromDom(info, url);
        } catch {
          throw new Error(`ChatGPT API failed (${apiErr.message}) and DOM fallback found no messages.`);
        }
      }
    }

    throw new Error('Open a ChatGPT conversation (/c/...) or Codex task (/codex/tasks/...) first, or use Scan / Bulk Export.');
  }

  async function listChats(options) {
    const limit = options && options.limit ? Number(options.limit) : 0;
    const info = parseChatGptUrl(location.href);
    const isCodex = info.kind === 'codex' || info.kind === 'codex-list';
    const account = await getAccountInfo().catch(() => ({ id: null, shortId: '', label: null }));

    if (isCodex) {
      const pageLimit = limit > 0 ? Math.min(limit, 100) : 100;
      const data = await fetchApi(`/backend-api/wham/tasks/list?limit=${pageLimit}&task_filter=all`);
      const items = Array.isArray(data) ? data : (data.items || data.tasks || []);
      const slice = limit > 0 ? items.slice(0, limit) : items;
      return {
        source: 'chatgpt.com/codex',
        account,
        items: slice.filter(t => t.id || t.task_id).map(t => ({
          uuid: t.id || t.task_id,
          source: 'chatgpt.com/codex',
          name: t.title || null,
          created_at: schema.toIso(t.created_at),
          updated_at: schema.toIso(t.updated_at || t.created_at),
          account_id: account.id,
        })),
      };
    }

    const items = [];
    let offset = 0;
    const pageSize = 50;
    while (true) {
      if (root.__TV_CANCEL__) break;
      const batchSize = limit > 0 ? Math.min(pageSize, limit - items.length) : pageSize;
      if (batchSize <= 0) break;
      const page = await fetchApi(`/backend-api/conversations?offset=${offset}&limit=${batchSize}&order=updated`);
      const batch = page.items || [];
      items.push(...batch);
      if (batch.length < batchSize || (page.total && items.length >= page.total)) break;
      offset += batch.length;
      await sleep(150);
    }
    return {
      source: 'chatgpt.com',
      account,
      items: items.map(c => ({
        uuid: c.id,
        source: 'chatgpt.com',
        name: c.title || null,
        created_at: schema.toIso(c.create_time),
        updated_at: schema.toIso(c.update_time || c.create_time),
        account_id: account.id,
      })),
    };
  }

  async function extractByIds(ids, options, onProgress) {
    const info = parseChatGptUrl(location.href);
    const isCodex = (options && options.source === 'chatgpt.com/codex') || info.kind === 'codex' || info.kind === 'codex-list';
    const source = isCodex ? 'chatgpt.com/codex' : 'chatgpt.com';
    const account = await getAccountInfo().catch(() => ({ id: null, shortId: '', label: null }));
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
        if (isCodex) {
          const raw = await fetchApi(`/backend-api/wham/tasks/${encodeURIComponent(id)}`);
          const conv = convertCodexTask(raw, id, `https://chatgpt.com/codex/tasks/${id}`);
          if (account.id) conv.account_id = account.id;
          conversations.push(conv);
        } else {
          const raw = await fetchApi(`/backend-api/conversation/${encodeURIComponent(id)}`);
          const conv = convertChatGptConversation(raw, `https://chatgpt.com/c/${id}`);
          if (account.id) conv.account_id = account.id;
          conversations.push(conv);
        }
      } catch (e) {
        errors.push({ id, name, error: e.message });
      }
      if (i + 1 < targets.length) await sleep(220);
    }

    return { source, account, conversations, errors, cancelled: !!root.__TV_CANCEL__ };
  }

  async function extractBulk(options, onProgress) {
    if (onProgress) onProgress({ phase: 'listing', current: 0, total: 0, message: 'Fetching chat list...' });
    const listed = await listChats(options);
    const ids = listed.items.map(i => i.uuid);
    const metaById = Object.fromEntries(listed.items.map(i => [i.uuid, i]));
    return extractByIds(ids, { source: listed.source, metaById }, onProgress);
  }

  const api = {
    provider: 'chatgpt',
    parseChatGptUrl,
    getAccountInfo,
    listChats,
    extractByIds,
    convertChatGptConversation,
    convertCodexTask,
    extractCurrent,
    extractBulk,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.__TV_EXTRACTOR__ = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
