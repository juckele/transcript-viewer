'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const chats = require('../lib/chats');
const schema = require('../extension/lib/schema');
const folders = require('../extension/lib/folders');
const claudeExt = require('../extension/extractors/claude');
const chatgptExt = require('../extension/extractors/chatgpt');
const geminiExt = require('../extension/extractors/gemini');

describe('extension/lib/schema.js', () => {
  it('sanitizes session IDs to match server.js /^[\\w-]+$/', () => {
    const id = schema.sanitizeId('  abc/def:123?foo=bar  ');
    assert.match(id, /^[\w-]+$/);
    assert.equal(id, 'abc-def-123-foo-bar');
  });

  it('chains parent_message_uuid when messages are flat', () => {
    const conv = schema.normalizeConversation({
      uuid: 'conv-1',
      source: 'gemini.google.com',
      name: 'Test Gemini Chat',
      chat_messages: [
        { sender: 'human', text: 'Hello' },
        { sender: 'assistant', text: 'Hi there', model: 'Gemini 2.5 Pro' },
      ],
    });
    assert.equal(conv.chat_messages.length, 2);
    assert.equal(conv.chat_messages[0].parent_message_uuid, null);
    assert.equal(conv.chat_messages[1].parent_message_uuid, conv.chat_messages[0].uuid);
    assert.equal(conv.chat_messages[1].model, 'Gemini 2.5 Pro');
  });

  it('builds clean filenames for single and bulk exports', () => {
    const single = schema.buildFilename(
      { uuid: 'abcdef1234567890', source: 'chatgpt.com/codex', name: 'Fix auth bug!', updated_at: '2026-12-21T12:00:00Z' },
      { subdir: 'transcript-viewer', providerSubfolders: true }
    );
    assert.equal(single, 'transcript-viewer/codex/2026-12-21-fix-auth-bug-abcdef123456.tv.json');

    const bulk = schema.buildFilename(
      { source: 'claude.ai', updated_at: '2026-12-21T12:00:00Z' },
      { subdir: 'transcript-viewer', providerSubfolders: true, bulk: true }
    );
    assert.equal(bulk, 'transcript-viewer/claude/claude-bulk-2026-12-21.tv.json');

    const withAcct = schema.buildFilename(
      { uuid: 'abcdef1234567890', source: 'claude.ai', account_id: '12345678-aaaa-bbbb-cccc-ddddeeeeffff', name: 'Hello', updated_at: '2026-12-21T12:00:00Z' },
      { subdir: 'transcript-viewer', providerSubfolders: true, accountSubfolders: true }
    );
    assert.equal(withAcct, 'transcript-viewer/claude/12345678/2026-12-21-hello-abcdef123456.tv.json');

    const canonicalRoot = schema.buildCanonicalRelativePath(
      { uuid: 'abcdef1234567890', source: 'claude.ai', account_id: '12345678-aaaa-bbbb-cccc-ddddeeeeffff', name: 'Hello', updated_at: '2026-12-21T12:00:00Z' },
      { rootFolderName: 'transcript-viewer-web-exports', providerSubfolders: true, accountSubfolders: true, extensionSubdir: 'extension' }
    );
    assert.equal(canonicalRoot, 'claude/12345678/extension/2026-12-21-hello-abcdef123456.tv.json');

    const canonicalGemini = schema.buildCanonicalRelativePath(
      { uuid: 'gem99', source: 'gemini.google.com', account_id: 'u0', name: 'Trip Plan', updated_at: '2026-12-21T12:00:00Z' },
      { rootFolderName: 'transcript-viewer-web-exports', providerSubfolders: true, accountSubfolders: true, extensionSubdir: 'extension' }
    );
    assert.equal(canonicalGemini, 'gemini/u0/extension/2026-12-21-trip-plan-gem99.tv.json');

    // If user connected the provider folder directly, don't duplicate the provider prefix.
    const canonicalProvider = schema.buildCanonicalRelativePath(
      { uuid: 'abcdef1234567890', source: 'claude.ai', account_id: '12345678-aaaa-bbbb-cccc-ddddeeeeffff', name: 'Hello', updated_at: '2026-12-21T12:00:00Z' },
      { rootFolderName: 'claude', providerSubfolders: true, accountSubfolders: true, extensionSubdir: 'extension' }
    );
    assert.equal(canonicalProvider, '12345678/extension/2026-12-21-hello-abcdef123456.tv.json');

    // If user connected the org folder directly, don't duplicate either prefix.
    const canonicalOrg = schema.buildCanonicalRelativePath(
      { uuid: 'abcdef1234567890', source: 'claude.ai', account_id: '12345678-aaaa-bbbb-cccc-ddddeeeeffff', name: 'Hello', updated_at: '2026-12-21T12:00:00Z' },
      { rootFolderName: '12345678', providerSubfolders: true, accountSubfolders: true, extensionSubdir: 'extension' }
    );
    assert.equal(canonicalOrg, 'extension/2026-12-21-hello-abcdef123456.tv.json');

    const canonicalBulk = schema.buildCanonicalRelativePath(
      { source: 'claude.ai', updated_at: '2026-12-21T12:00:00Z' },
      { rootFolderName: 'transcript-viewer-web-exports', accountId: '12345678-aaaa', providerSubfolders: true, accountSubfolders: true, extensionSubdir: '', bulk: true }
    );
    assert.equal(canonicalBulk, 'claude/12345678/claude-bulk-2026-12-21.tv.json');
  });

  it('classifies remote chats as new, updated, or exported with 1s rounding tolerance', () => {
    const index = {
      'claude.ai:same-chat': {
        uuid: 'same-chat',
        source: 'claude.ai',
        updated_at: '2026-11-20T20:43:06.458Z',
        exported_at: '2026-11-20T21:00:00.000Z',
        account_id: 'org-11112222',
      },
      'claude.ai:edited-chat': {
        uuid: 'edited-chat',
        source: 'claude.ai',
        updated_at: '2026-11-20T20:43:06.000Z',
        exported_at: '2026-11-20T21:00:00.000Z',
        account_id: 'org-11112222',
      },
    };
    const result = schema.classifyChats([
      { uuid: 'same-chat', source: 'claude.ai', name: 'Unchanged', updated_at: '2026-11-20T20:43:06.458662Z' },
      { uuid: 'edited-chat', source: 'claude.ai', name: 'Edited', updated_at: '2026-12-21T10:00:00.000Z' },
      { uuid: 'brand-new', source: 'claude.ai', name: 'New chat', updated_at: '2026-12-21T12:00:00.000Z' },
    ], index);
    assert.deepEqual(result.counts, { total: 3, new: 1, updated: 1, exported: 1 });
    assert.equal(result.items[0].status, 'exported');
    assert.equal(result.items[1].status, 'updated');
    assert.equal(result.items[2].status, 'new');
  });

  it('indexes both official conversations.json arrays and .tv.json payloads and merges newest timestamps', () => {
    const official = [
      { uuid: 'c1', name: 'Old copy', updated_at: '2026-11-20T10:00:00.123456Z', account: { uuid: 'acct-99998888' }, chat_messages: [] },
      { uuid: 'c2', name: 'Second', updated_at: '2026-11-20T11:00:00Z', account: { uuid: 'acct-99998888' }, chat_messages: [] },
    ];
    const p1 = schema.indexEntriesFromExportData(official, { source: 'claude.ai', origin: 'import', filename: 'conversations.json' });
    assert.equal(p1.count, 2);
    assert.equal(p1.entries['claude.ai:c1'].account_id, 'acct-99998888');

    const tvPayload = schema.buildExportPayload([
      { uuid: 'c1', source: 'claude.ai', name: 'Newer copy', updated_at: '2026-12-21T10:00:00Z', chat_messages: [] },
    ], { source: 'claude.ai', account: { id: 'org-12345678-xxxx', shortId: 'org-1234' } });
    const p2 = schema.indexEntriesFromExportData(tvPayload, { origin: 'extension' });
    const merged = schema.mergeExportIndex(p1.entries, p2.entries);
    assert.equal(merged.added, 0);
    assert.equal(merged.updated, 1);
    assert.equal(merged.index['claude.ai:c1'].name, 'Newer copy');
    assert.equal(merged.index['claude.ai:c1'].updated_at, '2026-12-21T10:00:00.000Z');
  });

  it('scans and writes directly to a canonical FileSystemDirectoryHandle with caching and dotfile skipping', async () => {
    function makeDir(name) {
      const children = new Map();
      return {
        kind: 'directory',
        name,
        async *entries() { yield* children.entries(); },
        async getDirectoryHandle(sub, opts) {
          if (!children.has(sub) && opts && opts.create) children.set(sub, makeDir(sub));
          return children.get(sub);
        },
        async getFileHandle(fname, opts) {
          if (!children.has(fname) && opts && opts.create) {
            let content = '';
            let lastModified = 1000;
            children.set(fname, {
              kind: 'file',
              name: fname,
              async getFile() {
                return { size: content.length, lastModified, async text() { return content; } };
              },
              async createWritable() {
                return {
                  async write(chunk) { content = String(chunk); lastModified++; },
                  async close() {},
                };
              },
            });
          }
          return children.get(fname);
        },
        _setFile(fname, content, lastModified) {
          children.set(fname, {
            kind: 'file',
            name: fname,
            async getFile() {
              return { size: content.length, lastModified, async text() { return content; } };
            },
          });
        },
      };
    }

    const root = makeDir('transcript-viewer-web-exports');
    const stFolder = await root.getDirectoryHandle('.stfolder', { create: true });
    stFolder._setFile('conversations.json', '[]', 1);
    const claudeDir = await root.getDirectoryHandle('claude', { create: true });
    const orgDir = await claudeDir.getDirectoryHandle('1a2b3c4d', { create: true });
    const dated = await orgDir.getDirectoryHandle('2026-11-20', { create: true });
    dated._setFile('conversations.json', JSON.stringify([
      { uuid: 'chat-old', name: 'Old', updated_at: '2026-11-20T10:00:00Z', chat_messages: [] },
    ]), 500);

    const first = await folders.scanFolderForExports(root, 'claude.ai', {}, schema);
    assert.equal(first.totalFiles, 1);
    assert.equal(first.parsedFiles, 1);
    assert.equal(first.skippedFiles, 0);
    assert.equal(first.entries['claude.ai:chat-old'].account_id, '1a2b3c4d');

    // Second scan skips unchanged file via cache.
    const second = await folders.scanFolderForExports(root, 'claude.ai', first.cache, schema);
    assert.equal(second.parsedFiles, 0);
    assert.equal(second.skippedFiles, 1);

    // Direct write creates claude/1a2b3c4d/extension/<file>.tv.json and is picked up on rescan.
    const payload = schema.buildExportPayload([
      { uuid: 'chat-new', source: 'claude.ai', account_id: '1a2b3c4d-xxxx', name: 'New', updated_at: '2026-12-21T12:00:00Z', chat_messages: [] },
    ]);
    const rel = schema.buildCanonicalRelativePath(payload.conversations[0], {
      rootFolderName: root.name,
      providerSubfolders: true,
      accountSubfolders: true,
      extensionSubdir: 'extension',
    });
    const written = await folders.writeJsonToFolder(root, rel, payload);
    assert.equal(written.displayPath, 'transcript-viewer-web-exports/claude/1a2b3c4d/extension/2026-12-21-new-chat-new.tv.json');

    const third = await folders.scanFolderForExports(root, 'claude.ai', second.cache, schema);
    assert.equal(third.totalFiles, 2);
    assert.equal(third.parsedFiles, 1);
    assert.equal(third.skippedFiles, 1);
    assert.ok(third.entries['claude.ai:chat-new']);
  });

  it('converts DOM tree to Markdown including code blocks and lists', () => {
    const text = v => ({ nodeType: 3, nodeValue: v });
    const el = (tag, attrs, children) => ({
      nodeType: 1,
      tagName: tag.toUpperCase(),
      className: (attrs && attrs.class) || '',
      getAttribute: k => (attrs && attrs[k]) || null,
      childNodes: children || [],
      children: (children || []).filter(c => c.nodeType === 1),
      querySelector: sel => (children || []).find(c => c.nodeType === 1 && c.tagName.toLowerCase() === sel) || null,
      querySelectorAll: () => [],
      get textContent() {
        return (children || []).map(c => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
      },
    });

    const root = el('div', {}, [
      el('h2', {}, [text('Summary')]),
      el('p', {}, [text('Use '), el('code', {}, [text('node server.js')]), text(' to run.')]),
      el('pre', {}, [el('code', { class: 'language-js' }, [text('console.log(1);')])]),
      el('ul', {}, [
        el('li', {}, [text('First item')]),
        el('li', {}, [text('Second item')]),
      ]),
    ]);
    const md = schema.domToMarkdown(root);
    assert.match(md, /## Summary/);
    assert.match(md, /`node server\.js`/);
    assert.match(md, /```js\nconsole\.log\(1\);\n```/);
    assert.match(md, /- First item\n- Second item/);
  });
});

describe('extractors', () => {
  it('parses Claude, ChatGPT, Codex, and Gemini URLs', () => {
    assert.deepEqual(claudeExt.parseClaudeUrl('https://claude.ai/chat/11111111-2222-3333-4444-555555555555'), {
      kind: 'chat', id: '11111111-2222-3333-4444-555555555555', source: 'claude.ai',
    });
    assert.deepEqual(claudeExt.parseClaudeUrl('https://claude.ai/code/session_abc123'), {
      kind: 'code', id: 'session_abc123', source: 'claude.ai/code',
    });
    assert.deepEqual(chatgptExt.parseChatGptUrl('https://chatgpt.com/c/aaaa-bbbb'), {
      kind: 'chat', id: 'aaaa-bbbb', source: 'chatgpt.com',
    });
    assert.deepEqual(chatgptExt.parseChatGptUrl('https://chatgpt.com/codex/tasks/task_99'), {
      kind: 'codex', id: 'task_99', source: 'chatgpt.com/codex',
    });
    assert.deepEqual(geminiExt.parseGeminiUrl('https://gemini.google.com/u/1/app/deadbeef1234'), {
      kind: 'chat', id: 'deadbeef1234', source: 'gemini.google.com', accountIndex: 'u1',
    });
  });

  it('converts ChatGPT mapping tree with branches, thinking, and tools', () => {
    const raw = {
      conversation_id: 'gpt-conv-1',
      title: 'Debug test',
      default_model_slug: 'o3',
      create_time: 1766320000,
      update_time: 1766320100,
      mapping: {
        root: { id: 'root', parent: null, children: ['sys'], message: null },
        sys: { id: 'sys', parent: 'root', children: ['u1'], message: { author: { role: 'system' }, content: { content_type: 'text', parts: ['hidden'] } } },
        u1: { id: 'u1', parent: 'sys', children: ['th1', 'a_old'], message: { author: { role: 'user' }, create_time: 1766320010, content: { content_type: 'text', parts: ['Why did it fail?'] } } },
        a_old: { id: 'a_old', parent: 'u1', children: [], message: { author: { role: 'assistant' }, create_time: 1766320020, content: { content_type: 'text', parts: ['Old branch reply'] } } },
        th1: { id: 'th1', parent: 'u1', children: ['tc1'], message: { author: { role: 'assistant' }, create_time: 1766320030, content: { content_type: 'thoughts', thoughts: [{ summary: 'Checking', content: 'Let me inspect.' }] } } },
        tc1: { id: 'tc1', parent: 'th1', children: ['tr1'], message: { author: { role: 'assistant' }, recipient: 'python', create_time: 1766320040, content: { content_type: 'code', text: 'print(42)' } } },
        tr1: { id: 'tr1', parent: 'tc1', children: ['a1'], message: { author: { role: 'tool' }, create_time: 1766320050, content: { content_type: 'text', parts: ['42'] } } },
        a1: { id: 'a1', parent: 'tr1', children: [], message: { author: { role: 'assistant' }, create_time: 1766320060, metadata: { model_slug: 'o3' }, content: { content_type: 'text', parts: ['The answer is 42.'] } } },
      },
    };
    const conv = chatgptExt.convertChatGptConversation(raw);
    assert.equal(conv.source, 'chatgpt.com');
    assert.equal(conv.model, 'o3');
    const summary = chats.summarize(conv);
    assert.equal(summary.prompts, 1);
    assert.equal(summary.otherBranches, 1);
    assert.equal(summary.toolCalls, 1);
    const built = chats.buildChat(conv);
    assert.equal(built.results.tc1.text, '42');
    assert.ok(built.items.some(it => it.blocks && it.blocks.some(b => b.type === 'thinking')));
  });

  it('collects Gemini sidebar chats and skips duplicate or non-chat links', () => {
    const origDoc = globalThis.document;
    const origLoc = globalThis.location;
    try {
      globalThis.location = { href: 'https://gemini.google.com/u/1/app/chatA', origin: 'https://gemini.google.com' };
      const links = [
        {
          getAttribute: k => (k === 'href' ? '/u/1/app' : null),
          querySelector: () => null,
          textContent: 'New chat',
        },
        {
          getAttribute: k => (k === 'href' ? '/u/1/app/chatA' : null),
          querySelector: () => ({ textContent: '  Alpha Chat  ' }),
          textContent: 'Alpha Chat',
        },
        {
          getAttribute: k => (k === 'href' ? '/u/1/app/chatA' : null),
          querySelector: () => ({ textContent: 'Alpha Chat dup' }),
          textContent: 'Alpha Chat dup',
        },
        {
          getAttribute: k => (k === 'href' ? '/u/1/app/chatB' : null),
          querySelector: () => ({ textContent: 'Beta Chat' }),
          textContent: 'Beta Chat',
        },
      ];
      globalThis.document = {
        querySelectorAll: sel => (sel.includes('a[href') ? links : []),
      };
      const found = geminiExt.collectSidebarChats();
      assert.equal(found.size, 2);
      assert.equal(found.get('chatA').name, 'Alpha Chat');
      assert.equal(found.get('chatA').account_id, 'u1');
      assert.equal(found.get('chatB').name, 'Beta Chat');
      assert.equal(found.get('chatB').url, 'https://gemini.google.com/u/1/app/chatB');
    } finally {
      globalThis.document = origDoc;
      globalThis.location = origLoc;
    }
  });

  it('converts Codex web task payload with reasoning, shell call, and diff', () => {
    const raw = {
      id: 'task_42',
      title: 'Add unit tests',
      model: 'gpt-5-codex',
      created_at: 1766320000,
      updated_at: 1766320200,
      turns: [
        {
          id: 'turn-1',
          created_at: 1766320010,
          input_items: [{ id: 'in-1', text: 'Write tests for parser' }],
          output_items: [
            { type: 'reasoning', summary: [{ text: 'Inspecting parser.js' }] },
            { type: 'shell_call', call_id: 'call-1', name: 'shell', command: 'npm test', output: 'All passed' },
            { type: 'message', content: [{ text: 'Added unit tests.' }] },
          ],
        },
      ],
    };
    const conv = chatgptExt.convertCodexTask(raw, 'task_42');
    assert.equal(conv.source, 'chatgpt.com/codex');
    assert.equal(conv.model, 'gpt-5-codex');
    const built = chats.buildChat(conv);
    assert.equal(built.items.length, 2);
    assert.equal(built.items[0].kind, 'user');
    assert.equal(built.items[1].kind, 'assistant');
    assert.equal(built.results['call-1'].text, 'All passed');
  });
});

describe('lib/chats.js + server.js integration', () => {
  it('discovers .tv.json and conversations.json, ignores unrelated json, and serves via HTTP', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-ext-test-'));
    try {
      const claudeDir = path.join(tmp, 'claude');
      const geminiDir = path.join(tmp, 'gemini');
      const codexDir = path.join(tmp, 'codex');
      fs.mkdirSync(claudeDir, { recursive: true });
      fs.mkdirSync(geminiDir, { recursive: true });
      fs.mkdirSync(codexDir, { recursive: true });

      // Unrelated JSON should be ignored
      fs.writeFileSync(path.join(claudeDir, 'memories.json'), JSON.stringify([{ foo: 'bar' }]));

      // Single Gemini .tv.json
      const geminiPayload = schema.buildExportPayload([
        {
          uuid: 'gem-123',
          source: 'gemini.google.com',
          url: 'https://gemini.google.com/app/gem-123',
          name: 'Gemini Planning',
          model: '2.5 Pro',
          created_at: '2026-12-21T10:00:00Z',
          chat_messages: [
            { sender: 'human', text: 'Plan the trip', created_at: '2026-12-21T10:00:00Z' },
            {
              sender: 'assistant',
              text: 'Here is a 3-day itinerary.',
              content: [
                { type: 'thinking', thinking: 'Considering weather and transit.' },
                { type: 'text', text: 'Here is a 3-day itinerary.' },
              ],
              created_at: '2026-12-21T10:00:12Z',
            },
          ],
        },
      ]);
      fs.writeFileSync(path.join(geminiDir, '2026-12-21-gemini-planning-gem-123.tv.json'), JSON.stringify(geminiPayload));

      // Codex .tv.json
      const codexConv = chatgptExt.convertCodexTask({
        id: 'codex-7',
        title: 'Refactor router',
        created_at: '2026-12-21T11:00:00Z',
        turns: [{ input_items: [{ text: 'Clean up router' }], output_items: [{ type: 'message', text: 'Done.' }] }],
      });
      fs.writeFileSync(path.join(codexDir, '2026-12-21-refactor-router-codex-7.tv.json'), JSON.stringify(schema.buildExportPayload([codexConv])));

      const found = chats.findExports(tmp);
      assert.equal(found.length, 2);

      // Start server.js on an ephemeral port with WEB_CHAT_DIRS
      const port = 49000 + Math.floor(Math.random() * 1000);
      const emptyProjects = path.join(tmp, 'empty-projects');
      fs.mkdirSync(emptyProjects);
      const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
        env: {
          ...process.env,
          PORT: String(port),
          HOST: '127.0.0.1',
          CLAUDE_PROJECTS_DIR: emptyProjects,
          WEB_CHAT_DIRS: `♊📱=${geminiDir}${path.delimiter}🌀📱=${codexDir}`,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('server start timeout')), 5000);
        child.stdout.on('data', d => {
          if (String(d).includes('Transcript viewer:')) { clearTimeout(timer); resolve(); }
        });
        child.on('exit', code => { clearTimeout(timer); reject(new Error(`server exited ${code}`)); });
      });

      try {
        const getJson = urlPath => new Promise((resolve, reject) => {
          http.get({ host: '127.0.0.1', port, path: urlPath }, res => {
            let body = '';
            res.on('data', c => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
          }).on('error', reject);
        });

        const list = await getJson('/api/sessions');
        assert.equal(list.status, 200);
        assert.equal(list.body.sessions.length, 2);
        const gem = list.body.sessions.find(s => s.session === 'gem-123');
        assert.equal(gem.project, 'gemini');
        assert.equal(gem.source, 'gemini.google.com');
        assert.equal(gem.model, '2.5 Pro');

        const detail = await getJson(`/api/session?src=${gem.src}&p=${gem.project}&s=${gem.session}`);
        assert.equal(detail.status, 200);
        assert.equal(detail.body.chat, true);
        assert.equal(detail.body.items.length, 2);
        assert.equal(detail.body.items[1].blocks[0].type, 'thinking');
      } finally {
        child.kill();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
