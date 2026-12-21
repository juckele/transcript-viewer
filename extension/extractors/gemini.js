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

  const api = {
    provider: 'gemini',
    parseGeminiUrl,
    getAccountInfo,
    extractCurrent,
    extractBulk: null, // Gemini does not expose a stable JSON list API; use current-tab extraction.
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.__TV_EXTRACTOR__ = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
