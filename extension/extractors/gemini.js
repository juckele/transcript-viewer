'use strict';
// Extractor for gemini.google.com.
// Uses structured DOM extraction (Gemini's Angular custom elements + fallbacks),
// optionally expanding collapsed thinking sections to capture reasoning text.
(function (root) {
  const schema = root.__TV_SCHEMA__ || (typeof require !== 'undefined' ? require('../lib/schema') : null);

  function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
  }

  function parseGeminiUrl(urlStr) {
    const u = new URL(urlStr);
    const uMatch = /^\/u\/(\d+)\//.exec(u.pathname);
    const accountIndex = uMatch ? `u${uMatch[1]}` : 'u0';
    const appMatch = /\/(?:u\/\d+\/)?app\/([\w-]+)/i.exec(u.pathname);
    if (appMatch) return { kind: 'chat', id: appMatch[1], source: 'gemini.google.com', accountIndex };
    const gemMatch = /\/(?:u\/\d+\/)?gem\/[\w-]+\/([\w-]+)/i.exec(u.pathname);
    if (gemMatch) return { kind: 'chat', id: gemMatch[1], source: 'gemini.google.com', accountIndex };
    return { kind: 'other', id: null, source: 'gemini.google.com', accountIndex };
  }

  async function getAccountInfo() {
    const info = parseGeminiUrl(location.href);
    return { id: info.accountIndex, shortId: info.accountIndex, label: `Google ${info.accountIndex}` };
  }

  function detectTitle() {
    const active = document.querySelector(
      '.conversation.selected .conversation-title, [aria-current="page"] .conversation-title, [data-test-id="conversation-title"]'
    );
    if (active && active.textContent.trim()) return active.textContent.trim();
    const docTitle = (document.title || '')
      .replace(/^Google\s+Gemini\s*[-–—|]?\s*/i, '')
      .replace(/\s*[-–—|]\s*(Google\s+)?Gemini\s*$/i, '')
      .trim();
    return docTitle || null;
  }

  function detectModel() {
    const selectors = [
      '[data-test-id="bard-mode-menu-button"]',
      'bard-mode-switcher button',
      '.logo-pill-label-container',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const t = el && el.textContent && el.textContent.replace(/\s+/g, ' ').trim();
      if (t && t.length < 48) return t;
    }
    return null;
  }

  // Convert Gemini <code-block> custom elements cleanly by annotating their <pre> with the language header.
  function extractMarkdownWithCodeBlocks(container) {
    if (!container) return '';
    const clone = container.cloneNode(true);
    // Remove UI chrome buttons (copy, edit, feedback, TTS, etc.)
    for (const junk of clone.querySelectorAll(
      'button, .code-block-decoration, .buttons-container, message-actions, .response-footer, .feedback-actions'
    )) {
      // Preserve language label before removing code-block decoration
      if (junk.classList && junk.classList.contains('code-block-decoration')) {
        const lang = (junk.textContent || '').replace(/copy code/i, '').trim().split(/\s+/)[0];
        const pre = junk.parentElement && junk.parentElement.querySelector('pre');
        if (lang && pre && !/language-/.test(pre.className || '')) {
          pre.className = `${pre.className || ''} language-${lang.toLowerCase()}`.trim();
        }
      }
      junk.remove();
    }
    return schema.domToMarkdown(clone);
  }

  async function expandCollapsedThoughts() {
    const toggles = document.querySelectorAll(
      'model-thoughts button[aria-expanded="false"], [data-test-id="thoughts-header-button"][aria-expanded="false"]'
    );
    if (!toggles.length) return;
    for (const btn of toggles) {
      try { btn.click(); } catch {}
    }
    await sleep(250);
  }

  function extractUserQuery(el) {
    const textEl = el.querySelector('.query-text, [data-test-id="user-query-text"], .user-query-bubble-with-background') || el;
    const lines = Array.from(textEl.querySelectorAll('.query-text-line')).map(n => n.textContent || '');
    const text = lines.length ? lines.join('\n').trim() : (textEl.textContent || '').trim();
    const blocks = [];
    if (text) blocks.push({ type: 'text', text });

    const attachments = [];
    for (const chip of el.querySelectorAll('uploader-file-preview, [data-test-id="file-preview"], .file-preview-name')) {
      const name = (chip.textContent || '').trim();
      if (name) attachments.push({ file_name: name });
    }
    const imgs = el.querySelectorAll('img[src^="blob:"], img[src^="https://lh3."], .uploaded-image img');
    for (let i = 0; i < imgs.length; i++) blocks.push({ type: 'image' });

    return { text, blocks, attachments };
  }

  function extractModelResponse(el) {
    const blocks = [];

    // Capture thinking / thoughts block if present
    const thoughtsEl = el.querySelector('model-thoughts, [data-test-id="model-thoughts"]');
    if (thoughtsEl) {
      const thoughtBody = thoughtsEl.querySelector('.thoughts-content, .markdown, [data-test-id="thoughts-content"]') || thoughtsEl;
      const thoughtMd = extractMarkdownWithCodeBlocks(thoughtBody);
      if (thoughtMd) blocks.push({ type: 'thinking', thinking: thoughtMd });
    }

    // Capture main markdown response (excluding model-thoughts)
    const bodyEl = el.querySelector('message-content .markdown, message-content, .model-response-text, .response-content') || el;
    const clone = bodyEl.cloneNode(true);
    for (const t of clone.querySelectorAll('model-thoughts, [data-test-id="model-thoughts"]')) t.remove();
    const textMd = extractMarkdownWithCodeBlocks(clone);
    if (textMd) blocks.push({ type: 'text', text: textMd });

    return {
      text: blocks.filter(b => b.type === 'text').map(b => b.text).join('\n'),
      blocks,
    };
  }

  async function extractCurrent(options) {
    const url = location.href;
    const info = parseGeminiUrl(url);
    if (!options || options.expandThoughts !== false) {
      await expandCollapsedThoughts();
    }

    const title = detectTitle();
    const model = detectModel();
    const msgs = [];

    // Primary strategy: walk user-query and model-response elements in DOM order.
    const turns = document.querySelectorAll('user-query, model-response');
    if (turns.length) {
      for (const el of turns) {
        const tag = el.tagName.toLowerCase();
        if (tag === 'user-query') {
          const u = extractUserQuery(el);
          if (!u.blocks.length && !u.attachments.length) continue;
          msgs.push({
            uuid: `${info.id || 'gemini'}-m${msgs.length}`,
            sender: 'human',
            text: u.text,
            content: u.blocks,
            attachments: u.attachments,
          });
        } else if (tag === 'model-response') {
          const r = extractModelResponse(el);
          if (!r.blocks.length) continue;
          msgs.push({
            uuid: `${info.id || 'gemini'}-m${msgs.length}`,
            sender: 'assistant',
            text: r.text,
            content: r.blocks,
            model,
          });
        }
      }
    } else {
      // Fallback: generic class/role selectors if Gemini renames custom elements.
      const fallbackNodes = document.querySelectorAll('[data-turn-role], .user-query, .model-response');
      for (const el of fallbackNodes) {
        const role = el.getAttribute('data-turn-role') || (el.classList.contains('user-query') ? 'user' : 'model');
        const md = extractMarkdownWithCodeBlocks(el);
        if (!md) continue;
        msgs.push({
          uuid: `${info.id || 'gemini'}-m${msgs.length}`,
          sender: role === 'user' ? 'human' : 'assistant',
          text: md,
          content: [{ type: 'text', text: md }],
          model: role === 'user' ? undefined : model,
        });
      }
    }

    if (!msgs.length) {
      throw new Error('Could not find messages on this Gemini page. Open a Gemini conversation first.');
    }

    return schema.normalizeConversation({
      uuid: info.id || schema.sanitizeId(title || 'gemini-chat', 'gemini'),
      source: 'gemini.google.com',
      url,
      model,
      account_id: info.accountIndex || null,
      name: title,
      chat_messages: msgs,
    });
  }

  function collectSidebarChats() {
    const info = parseGeminiUrl(location.href);
    const links = document.querySelectorAll('a[href*="/app/"], a[href*="/gem/"]');
    const byId = new Map();
    for (const a of links) {
      const href = a.getAttribute('href') || '';
      let parsed;
      try {
        parsed = parseGeminiUrl(new URL(href, location.origin).href);
      } catch {
        continue;
      }
      if (!parsed.id || byId.has(parsed.id)) continue;
      const titleEl = a.querySelector('.conversation-title, [data-test-id="conversation-title"]') || a;
      const rawTitle = (titleEl.textContent || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      byId.set(parsed.id, {
        uuid: parsed.id,
        source: 'gemini.google.com',
        name: rawTitle || null,
        url: new URL(href, location.origin).href,
        account_id: parsed.accountIndex || info.accountIndex || 'u0',
        created_at: null,
        updated_at: null,
        _el: a,
      });
    }
    return byId;
  }

  function findSidebarScroller() {
    const explicit = document.querySelector('infinite-scroller, conversations-list, .conversations-container');
    if (explicit && explicit.scrollHeight > explicit.clientHeight + 20) return explicit;
    const first = document.querySelector('a[href*="/app/"], a[href*="/gem/"]');
    let el = first && first.parentElement;
    while (el && el !== document.body) {
      if (el.scrollHeight > el.clientHeight + 20) {
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
        if (!style || /(auto|scroll)/.test(style.overflowY || '')) return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  async function ensureSidebarOpen() {
    if (document.querySelector('a[href*="/app/"], a[href*="/gem/"]')) return;
    const toggle = document.querySelector(
      'button[data-test-id="side-nav-menu-button"], button[aria-label*="Main menu" i], button[aria-label*="Show sidebar" i]'
    );
    if (toggle) {
      try { toggle.click(); } catch {}
      await sleep(350);
    }
  }

  // List Gemini chats by scanning the left sidebar (scrolling to load more if present).
  async function listChats(options) {
    const limit = options && options.limit ? Number(options.limit) : 0;
    const maxScrolls = options && options.maxScrolls != null ? Number(options.maxScrolls) : 8;
    const account = await getAccountInfo();
    await ensureSidebarOpen();

    let byId = collectSidebarChats();
    if (!byId.size) {
      throw new Error('Could not find any chats in the Gemini sidebar. Make sure the sidebar is open.');
    }

    const scroller = findSidebarScroller();
    if (scroller && maxScrolls > 0 && (!limit || byId.size < limit)) {
      let prevCount = byId.size;
      let stagnant = 0;
      for (let i = 0; i < maxScrolls; i++) {
        if (root.__TV_CANCEL__) break;
        if (limit > 0 && byId.size >= limit) break;
        scroller.scrollTop = scroller.scrollHeight;
        await sleep(600);
        byId = collectSidebarChats();
        if (byId.size === prevCount) {
          stagnant++;
          if (stagnant >= 2) break;
        } else {
          prevCount = byId.size;
          stagnant = 0;
        }
      }
      try { scroller.scrollTop = 0; } catch {}
    }

    const items = [...byId.values()].map(({ _el, ...rest }) => rest);
    const sliced = limit > 0 ? items.slice(0, limit) : items;
    return {
      source: 'gemini.google.com',
      account,
      items: sliced,
    };
  }

  function turnNodes() {
    const primary = document.querySelectorAll('user-query, model-response');
    if (primary.length) return primary;
    return document.querySelectorAll('[data-turn-role], .user-query, .model-response, message-content');
  }

  function currentTurnsSignature() {
    const turns = turnNodes();
    if (!turns.length) return '';
    const first = (turns[0].textContent || '').slice(0, 120);
    const last = (turns[turns.length - 1].textContent || '').slice(-120);
    return `${turns.length}:${first}:${last}`;
  }

  function domDiagnostics(targetId) {
    const cur = parseGeminiUrl(location.href);
    const primary = document.querySelectorAll('user-query, model-response').length;
    const mc = document.querySelectorAll('message-content').length;
    const role = document.querySelectorAll('[data-turn-role]').length;
    const cls = document.querySelectorAll('.user-query, .model-response').length;
    return `urlId=${cur.id || 'none'} targetId=${targetId} turns=${primary} mc=${mc} role=${role} cls=${cls}`;
  }

  async function waitForChatReady(targetId, prevSig, timeoutMs) {
    const deadline = Date.now() + (timeoutMs || 7000);
    let sawUrl = parseGeminiUrl(location.href).id === targetId;
    let lastSig = '';
    let stableCount = 0;
    while (Date.now() < deadline) {
      if (root.__TV_CANCEL__) return false;
      const curId = parseGeminiUrl(location.href).id;
      if (curId === targetId) sawUrl = true;
      const sig = currentTurnsSignature();
      if (sawUrl && sig && (sig !== prevSig || !prevSig)) {
        if (sig === lastSig) {
          stableCount++;
          if (stableCount >= 1) return true;
        } else {
          lastSig = sig;
          stableCount = 0;
        }
      }
      await sleep(250);
    }
    return sawUrl && !!currentTurnsSignature();
  }

  function triggerLinkClick(link, useSynthetic) {
    try { link.scrollIntoView({ block: 'nearest' }); } catch {}
    if (useSynthetic && typeof MouseEvent === 'function') {
      try {
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        return;
      } catch {}
    }
    try { link.click(); } catch {}
  }

  async function findChatLink(targetId) {
    let byId = collectSidebarChats();
    if (byId.has(targetId)) return byId.get(targetId)._el;
    const scroller = findSidebarScroller();
    if (!scroller) return null;
    scroller.scrollTop = 0;
    await sleep(200);
    for (let i = 0; i < 12; i++) {
      byId = collectSidebarChats();
      if (byId.has(targetId)) return byId.get(targetId)._el;
      const prevTop = scroller.scrollTop;
      scroller.scrollTop = Math.min(scroller.scrollHeight, prevTop + scroller.clientHeight * 0.85);
      await sleep(400);
      if (scroller.scrollTop === prevTop) break;
    }
    return null;
  }

  // Extract selected Gemini chats sequentially by clicking their sidebar links (SPA navigation).
  async function extractByIds(ids, options, onProgress) {
    const account = await getAccountInfo();
    const metaById = (options && options.metaById) || {};
    const targets = Array.isArray(ids) ? ids : [];
    const conversations = [];
    const errors = [];
    let consecutiveFailures = 0;
    await ensureSidebarOpen();

    for (let i = 0; i < targets.length; i++) {
      if (root.__TV_CANCEL__) break;
      const id = targets[i];
      const name = (metaById[id] && metaById[id].name) || id.slice(0, 8);
      if (onProgress) {
        onProgress({
          phase: 'fetching',
          current: i + 1,
          total: targets.length,
          message: `Extracting ${i + 1}/${targets.length}: ${name} (keep popup open)`,
        });
      }
      try {
        const curId = parseGeminiUrl(location.href).id;
        if (curId !== id) {
          const link = await findChatLink(id);
          if (!link) throw new Error('Chat link not found in sidebar.');
          const prevSig = currentTurnsSignature();
          triggerLinkClick(link, false);
          await sleep(600);
          // If Angular didn't handle clicking the <a> directly, try a bubbling click on its parent row.
          if (parseGeminiUrl(location.href).id !== id && link.parentElement) {
            triggerLinkClick(link.parentElement, true);
          }
          const ready = await waitForChatReady(id, prevSig, 7000);
          if (!ready) {
            throw new Error(`Timed out waiting for chat to load (${domDiagnostics(id)}).`);
          }
        }
        const conv = await extractCurrent({ expandThoughts: true });
        if (!conv.name && metaById[id] && metaById[id].name) conv.name = metaById[id].name;
        conversations.push(conv);
        consecutiveFailures = 0;
      } catch (e) {
        errors.push({ id, name, error: e.message || String(e) });
        consecutiveFailures++;
        if (conversations.length === 0 && consecutiveFailures >= 2) {
          errors.push({ id: 'aborted', name: 'Stopped early', error: 'Stopped after 2 consecutive failures to avoid waiting on the remaining chats.' });
          break;
        }
      }
      if (i + 1 < targets.length) await sleep(250);
    }

    return { source: 'gemini.google.com', account, conversations, errors, cancelled: !!root.__TV_CANCEL__ };
  }

  async function extractBulk(options, onProgress) {
    if (onProgress) onProgress({ phase: 'listing', current: 0, total: 0, message: 'Scanning Gemini sidebar…' });
    const listed = await listChats(options);
    const ids = listed.items.map(i => i.uuid);
    const metaById = Object.fromEntries(listed.items.map(i => [i.uuid, i]));
    return extractByIds(ids, { metaById }, onProgress);
  }

  const api = {
    provider: 'gemini',
    parseGeminiUrl,
    getAccountInfo,
    collectSidebarChats,
    listChats,
    extractByIds,
    extractCurrent,
    extractBulk,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.__TV_EXTRACTOR__ = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
