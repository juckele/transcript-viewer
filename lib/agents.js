'use strict';
// Sessions from other coding agents, shown beside Claude Code's:
//
// - Codex (OpenAI): CODEX_DIRS lists Codex homes (~/.codex). Each thread is one append-only file,
//   <home>/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl. A subagent (such as auto-review) is a thread of
//   its own whose session_meta names its parent_thread_id. <home>/session_index.jsonl holds thread names.
// - Antigravity (Google): ANTIGRAVITY_DIRS lists Antigravity folders (~/.gemini/antigravity). Each conversation
//   has <dir>/brain/<id>/.system_generated/logs/transcript_full.jsonl, one line per step, and
//   <dir>/conversations/<id>.db, a SQLite file. The transcript has each model call's tokens but not its model; the
//   database's gen_metadata table has one row per model call, in the same order, with the model. A conversation
//   that started a subagent has <dir>/brain/<id>/.system_generated/subagents/<child id>.json.
//
// Each reader gives the server what it needs for Claude Code transcripts: which session a file belongs to
// (classify), a summary built line by line (ingest), and display items for the reader (build).
const fs = require('fs');
const path = require('path');
const { clip, resultText } = require('./text');
const { costOf } = require('./pricing');

let sqlite = null;
try { sqlite = require('node:sqlite'); } catch {} // Node 22.5+; without it Antigravity calls have no model

function readJson(abs) { try { return JSON.parse(fs.readFileSync(abs, 'utf8')); } catch { return null; } }
function mtime(abs) { try { return fs.statSync(abs).mtimeMs; } catch { return 0; } }
function readdir(dir) { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } }

// An assistant item for the reader, with its cost.
function call(id, ts, model, u, speed) {
  const it = { kind: 'assistant', ts, id, model, blocks: [], usage: null, cost: null, stop: null };
  if (u) setUsage(it, model, u, speed);
  return it;
}
function setUsage(it, model, u, speed) {
  it.model = model; it.usage = u; it.speed = speed;
  const k = costOf(model, u, speed, it.ts);
  it.cost = k && k.cost; it.assumed = k && k.assumed; it.planCost = k && k.plan ? k.cost : 0;
}

// ---------- Codex ----------
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ROLLOUT = new RegExp(`^rollout-.*-(${UUID})\\.jsonl$`);

// OpenAI counts cached input (and any input written to the cache) inside input_tokens, and reasoning inside
// output_tokens. Our buckets keep input, cache reads and cache writes apart, and count thinking inside output, as
// Claude's do.
function codexUsage(u) {
  const cr = u.cached_input_tokens || 0, cw = u.cache_write_input_tokens || 0;
  return { in: Math.max(0, (u.input_tokens || 0) - cr - cw), out: u.output_tokens || 0, cr, cw5: cw, cw1h: 0,
    think: u.reasoning_output_tokens || 0 };
}
// Fast mode costs more; Codex calls it the "fast" (once "priority") service tier.
const codexSpeed = tier => (tier === 'fast' || tier === 'priority' ? 'fast' : undefined);
const isPromptKind = k => /^user\./.test(k);
function codexUserText(content) {
  return (content || []).filter(b => b.type === 'input_text').map(b => b.text).join('\n');
}
function codexOutput(out) {
  if (typeof out === 'string') return out;
  if (Array.isArray(out)) return out.map(b => (b.type === 'input_text' || b.type === 'output_text' ? b.text : b.type === 'input_image' ? '[image]' : JSON.stringify(b))).join('\n');
  return resultText(out);
}

const firstLines = new Map(); // abs -> session_meta payload
function codexMeta(abs) {
  if (firstLines.has(abs)) return firstLines.get(abs);
  let meta = null;
  try {
    const fd = fs.openSync(abs, 'r');
    try {
      let text = '';
      const buf = Buffer.alloc(1 << 16);
      for (let pos = 0, n; !text.includes('\n') && (n = fs.readSync(fd, buf, 0, buf.length, pos)) > 0; pos += n) text += buf.toString('utf8', 0, n);
      const d = JSON.parse(text.split('\n')[0]);
      if (d.type === 'session_meta') meta = d.payload || {};
    } finally { fs.closeSync(fd); }
  } catch {}
  if (meta) firstLines.set(abs, meta); // a file still being written may not have its first line yet
  return meta;
}

const codexTitles = new Map(); // home -> { mtimeMs, names }
function codexNames(home) {
  const abs = path.join(home, 'session_index.jsonl');
  const m = mtime(abs);
  let c = codexTitles.get(home);
  if (!c || c.mtimeMs !== m) {
    const names = new Map();
    try {
      for (const l of fs.readFileSync(abs, 'utf8').split('\n')) {
        try { const d = JSON.parse(l); if (d.id && d.thread_name) names.set(d.id, d.thread_name); } catch {}
      }
    } catch {}
    codexTitles.set(home, c = { mtimeMs: m, names });
  }
  return c.names;
}

const codex = {
  project: 'codex',
  list(home) {
    const out = [];
    (function walk(dir, depth) {
      for (const e of readdir(dir)) {
        const p = path.join(dir, e.name);
        if (e.isDirectory() && depth < 3) walk(p, depth + 1);
        else if (e.isFile() && depth === 3 && ROLLOUT.test(e.name)) out.push(p);
      }
    })(path.join(home, 'sessions'), 0);
    return out;
  },
  classify(abs) {
    const m = ROLLOUT.exec(path.basename(abs));
    const meta = m && codexMeta(abs);
    if (!meta) return null;
    const parent = meta.parent_thread_id;
    return parent ? { kind: 'sub', project: 'codex', session: parent, agent: m[1] } : { kind: 'main', project: 'codex', session: m[1] };
  },
  ingest(st, d) {
    const p = d.payload || {};
    if (d.type === 'session_meta') { if (p.cwd) st.cwd = p.cwd; }
    else if (d.type === 'turn_context') { st.model = p.model; if (p.cwd && !st.cwd) st.cwd = p.cwd; }
    else if (d.type === 'event_msg' && p.type === 'thread_settings_applied') st.speed = codexSpeed((p.thread_settings || {}).service_tier);
    else if (d.type === 'response_item' && p.type === 'message' && p.role === 'user') {
      const kinds = ((p.internal_chat_message_metadata_passthrough || {}).content_item_kinds) || [];
      if (kinds.length && kinds.every(isPromptKind)) {
        const t = codexUserText(p.content);
        st.prompts++;
        if (!st.firstPrompt) st.firstPrompt = t.slice(0, 300);
        st.lastPrompt = t.slice(0, 300);
      }
    } else if (d.type === 'token_usage_record' && p.usage) {
      const usage = { ts: d.timestamp, model: st.model, speed: st.speed, u: codexUsage(p.usage) };
      st.calls.set(p.response_id || `${d.ordinal}`, usage);
      st.pendingCodexUsage = usage;
    } else if (d.type === 'event_msg' && p.type === 'token_count' && p.rate_limits?.plan_type) {
      const tier = p.rate_limits.plan_type;
      const plan = tier === 'plus' ? 'Plus' : ['pro', 'prolite'].includes(tier) ? 'Pro' : null;
      st.codexPlan = { plan, ts: d.timestamp };
      // The meter snapshot follows the token usage record for the completed response.
      if (st.pendingCodexUsage) st.pendingCodexUsage.codexPlan = plan;
      st.pendingCodexUsage = null;
    }
  },
  after(st, abs, home) {
    const id = st.kind === 'main' ? st.session : st.agent;
    st.customTitle = codexNames(home).get(id) || null;
  },
  build(rows) {
    const items = [], results = {};
    let cur = null, model = null, speed;
    const reply = d => cur || (items.push(cur = call(`r${items.length}`, d.timestamp, model)), cur);
    for (const d of rows) {
      const p = d.payload || {};
      if (d.type === 'turn_context') model = p.model;
      else if (d.type === 'event_msg' && p.type === 'thread_settings_applied') speed = codexSpeed((p.thread_settings || {}).service_tier);
      else if (d.type === 'token_usage_record' && p.usage) {
        const it = reply(d);
        it.id = p.response_id || it.id;
        setUsage(it, model, codexUsage(p.usage), speed);
        cur = null;
      } else if (d.type === 'response_item') {
        if (p.type === 'message' && (p.role === 'user' || p.role === 'developer')) {
          const kinds = ((p.internal_chat_message_metadata_passthrough || {}).content_item_kinds) || [];
          const text = codexUserText(p.content);
          const images = (p.content || []).filter(b => b.type === 'input_image').length;
          if (p.role === 'user' && kinds.length && kinds.every(isPromptKind)) {
            cur = null;
            items.push({ kind: 'user', ts: d.timestamp, uuid: p.id, text: clip(text), images, meta: false });
          } else if (text) {
            items.push({ kind: 'user', ts: d.timestamp, uuid: p.id, meta: true, label: `Added by Codex${kinds.length ? ` (${[...new Set(kinds)].join(', ')})` : ''}`, text: clip(text) });
          }
        } else if (p.type === 'message' && p.role === 'assistant') {
          for (const b of p.content || []) if (b.type === 'output_text') reply(d).blocks.push({ type: 'text', text: b.text });
        } else if (p.type === 'reasoning') {
          const sum = (p.summary || []).map(s => s.text).filter(Boolean);
          reply(d).blocks.push({ type: 'thinking', text: sum.join('\n\n') });
        } else if (/_call$/.test(p.type || '')) {
          let input = p.arguments != null ? p.arguments : p.input != null ? p.input : p.action || {};
          if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = { input }; } }
          const name = [p.namespace, p.name || p.type].filter(Boolean).join('.');
          reply(d).blocks.push({ type: 'tool_use', id: p.call_id || p.id, name, input });
        } else if (/_call_output$/.test(p.type || '')) {
          results[p.call_id] = { text: clip(codexOutput(p.output)), isError: false };
        }
      } else if (d.type === 'event_msg' && p.type === 'context_compacted') {
        items.push({ kind: 'marker', ts: d.timestamp, text: 'Context compacted' });
      }
    }
    return { items, results };
  },
  subMeta(st) { return { description: st.customTitle || 'Subagent' }; },
};

// ---------- Antigravity ----------
// child conversation id -> { parent, description }, per Antigravity folder.
const agParents = new Map();
function antigravityParents(dir) {
  const map = new Map();
  for (const e of readdir(path.join(dir, 'brain'))) {
    if (!e.isDirectory()) continue;
    const sdir = path.join(dir, 'brain', e.name, '.system_generated', 'subagents');
    for (const f of readdir(sdir)) {
      if (!f.name.endsWith('.json')) continue;
      const j = readJson(path.join(sdir, f.name)) || {};
      const d = j.subagentDescriptor || {};
      map.set(f.name.slice(0, -5), { parent: e.name, description: [d.role, d.typeName].filter(Boolean).join(' · ') });
    }
  }
  agParents.set(dir, map);
  return map;
}
function agRoot(dir, id) {
  const map = agParents.get(dir) || antigravityParents(dir);
  const seen = new Set();
  while (map.has(id) && !seen.has(id)) { seen.add(id); id = map.get(id).parent; }
  return id;
}

// Protocol buffers, just enough to read gen_metadata rows: field number -> list of values.
function varint(b, i) {
  let r = 0, s = 1;
  for (;;) { const x = b[i++]; r += (x & 0x7f) * s; s *= 128; if (x < 0x80) return [r, i]; }
}
function pbFields(b) {
  const out = {};
  let i = 0;
  while (i < b.length) {
    let k, v; [k, i] = varint(b, i);
    const t = k % 8;
    if (t === 0) [v, i] = varint(b, i);
    else if (t === 2) { let n; [n, i] = varint(b, i); v = b.subarray(i, i + n); i += n; }
    else if (t === 1) { v = null; i += 8; } else if (t === 5) { v = null; i += 4; } else break;
    (out[Math.floor(k / 8)] ||= []).push(v);
  }
  return out;
}
// One { model, think } per model call. Field 1 is the call; in it, 19 is the model and 4 the token counts
// (2 input, 3 output, 5 cache read, 9 thinking). The transcript's own counts match 2, 3 and 5 exactly.
function genCall(data) {
  try {
    const call = pbFields(pbFields(Buffer.from(data))[1][0]);
    const usage = call[4] ? pbFields(call[4][0]) : {};
    return { model: call[19] ? Buffer.from(call[19][0]).toString('utf8') : null, think: (usage[9] || [0])[0] };
  } catch { return { model: null, think: 0 }; }
}
const agDbs = new Map(); // db path -> { mtimeMs, calls, cwd }
function antigravityDb(dir, id) {
  const abs = path.join(dir, 'conversations', id + '.db');
  const m = mtime(abs);
  let c = agDbs.get(abs);
  if (c && c.mtimeMs === m) return c;
  c = { mtimeMs: m, calls: [], cwd: null };
  if (m && sqlite) {
    let db;
    try {
      db = new sqlite.DatabaseSync(abs, { readOnly: true });
      c.calls = db.prepare('SELECT data FROM gen_metadata ORDER BY idx').all().map(r => genCall(r.data));
      const meta = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").get();
      const uri = meta && /file:\/\/[^\x00-\x1f"$]+/.exec(Buffer.from(meta.data).toString('latin1'));
      if (uri) c.cwd = decodeURIComponent(uri[0].slice(7));
    } catch {} finally { try { db && db.close(); } catch {} }
  }
  agDbs.set(abs, c);
  return c;
}
const UNKNOWN_AG_MODEL = 'antigravity (model unknown)';
function agUsage(d, think) {
  return { in: d.input_tokens || 0, out: d.output_tokens || 0, cr: d.cache_read_tokens || 0, cw5: 0, cw1h: 0, think: think || 0 };
}
// A prompt is "<USER_REQUEST>…</USER_REQUEST>" followed by what Antigravity adds (the time, uploads).
function splitRequest(text) {
  const m = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>\s*([\s\S]*)/.exec(text || '');
  return m ? [m[1], m[2].trim()] : [text || '', ''];
}
// Tool results start with "Created At:" and "Completed At:" lines.
const resultBody = t => (t || '').replace(/^(?:(?:Created|Completed) At: .*\n)+/, '');
const conversationId = new RegExp(`"conversationId":\\s*"(${UUID})"`);

const antigravity = {
  project: 'antigravity',
  list(dir) {
    antigravityParents(dir);
    const out = [];
    for (const e of readdir(path.join(dir, 'brain'))) {
      const p = path.join(dir, 'brain', e.name, '.system_generated', 'logs', 'transcript_full.jsonl');
      if (e.isDirectory() && fs.existsSync(p)) out.push(p);
    }
    return out;
  },
  classify(abs, dir) {
    const parts = path.relative(dir, abs).split(path.sep);
    if (parts.length !== 5 || parts[0] !== 'brain') return null;
    const id = parts[1], root = agRoot(dir, id);
    return root === id ? { kind: 'main', project: 'antigravity', session: id } : { kind: 'sub', project: 'antigravity', session: root, agent: id };
  },
  ingest(st, d) {
    if (d.created_at) d.timestamp = d.created_at;
    if (d.type === 'USER_INPUT') {
      const t = splitRequest(d.content)[0];
      st.prompts++;
      if (!st.firstPrompt) st.firstPrompt = t.slice(0, 300);
      st.lastPrompt = t.slice(0, 300);
    } else if (d.type === 'PLANNER_RESPONSE') {
      st.nCalls = (st.nCalls || 0) + 1;
      st.calls.set(`${d.step_index}`, { ts: d.created_at, n: st.nCalls - 1, model: null, u: agUsage(d) });
    }
  },
  // The database is written beside the transcript, so it's read again whenever it changes.
  stamp(abs, dir) { return mtime(path.join(dir, 'conversations', path.relative(dir, abs).split(path.sep)[1] + '.db')); },
  after(st, abs, dir) {
    const db = antigravityDb(dir, st.kind === 'main' ? st.session : st.agent);
    for (const c of st.calls.values()) {
      const g = db.calls[c.n];
      c.model = (g && g.model) || UNKNOWN_AG_MODEL;
      c.u.think = (g && g.think) || 0;
    }
    if (db.cwd) st.cwd = db.cwd;
  },
  build(rows, st, dir) {
    const db = antigravityDb(dir, st.kind === 'main' ? st.session : st.agent);
    const items = [], results = {}, spawned = {};
    const pending = [];
    let n = 0;
    for (const d of rows) {
      const ts = d.created_at;
      if (d.type === 'USER_INPUT') {
        const [req, extra] = splitRequest(d.content);
        items.push({ kind: 'user', ts, uuid: `s${d.step_index}`, text: clip(req), images: (d.media || []).length, meta: false });
        if (extra) items.push({ kind: 'user', ts, uuid: `s${d.step_index}:extra`, meta: true, label: 'Added by Antigravity', text: clip(extra) });
      } else if (d.type === 'PLANNER_RESPONSE') {
        const g = db.calls[n++] || {};
        const it = call(`s${d.step_index}`, ts, null, null);
        if (d.thinking) it.blocks.push({ type: 'thinking', text: d.thinking });
        if (d.content) it.blocks.push({ type: 'text', text: d.content });
        (d.tool_calls || []).forEach((t, i) => {
          const id = `s${d.step_index}:${i}`;
          it.blocks.push({ type: 'tool_use', id, name: t.name, input: t.args || {} });
          pending.push(id);
        });
        setUsage(it, g.model || UNKNOWN_AG_MODEL, agUsage(d, g.think));
        items.push(it);
      } else if (d.type === 'GENERIC') {
        // Results come in the order of the calls that asked for them.
        const id = pending.shift();
        if (!id) continue;
        const text = [resultBody(d.content), d.error && `Error: ${d.error}`, (d.media || []).length && `[${d.media.length} image${d.media.length > 1 ? 's' : ''}]`].filter(Boolean).join('\n');
        results[id] = { text: clip(text), isError: d.status === 'ERROR' };
        const m = conversationId.exec(d.content || '');
        if (m) spawned[m[1]] = id;
      } else if (d.type === 'SYSTEM_MESSAGE' || d.type === 'ERROR_MESSAGE') {
        items.push({ kind: 'user', ts, uuid: `s${d.step_index}`, meta: true, label: d.type === 'ERROR_MESSAGE' ? 'Antigravity error' : 'Antigravity system message', text: clip(d.content || '') });
      }
    }
    return { items, results, spawned };
  },
  subMeta(st, dir) {
    const p = (agParents.get(dir) || antigravityParents(dir)).get(st.agent);
    return { description: (p && p.description) || 'Subagent' };
  },
};

module.exports = { readers: { codex, antigravity } };
