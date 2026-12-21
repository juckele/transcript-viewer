#!/usr/bin/env node
// Claude Code transcript viewer: watches ~/.claude/projects (or several such folders), and optionally claude.ai
// chat exports, and serves live views.
// Zero dependencies. Run: node server.js  (then open http://127.0.0.1:4777)
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

// Transcript folders to read. CLAUDE_PROJECTS_DIRS lists several, separated like PATH (":", or ";" on
// Windows), each with an optional label before "=":
//   CLAUDE_PROJECTS_DIRS="🦀💻🌱=~/.claude/projects:🦀🖥️🌱=~/peers/desktop/projects"
// The label is shown next to each session. Without CLAUDE_PROJECTS_DIRS there is one folder:
// CLAUDE_PROJECTS_DIR, or ~/.claude/projects.
function expandHome(p) { return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p; }
//
// A label is up to three tags, one per dimension in DIMENSIONS order: "🦀💻🌱" is product 🦀, machine 💻 and
// account 🌱. The Sessions page filters by each dimension. A label made only of emoji splits into its emoji;
// any other label splits at spaces or commas ("claude laptop work"), so a one-word label is a single tag.
const DIMENSIONS = ['product', 'machine', 'account'];
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function labelTags(label) {
  if (!label) return [];
  if (/[\s,]/.test(label)) return label.split(/[\s,]+/).filter(Boolean);
  const g = [...graphemes.segment(label)].map(x => x.segment);
  return g.every(x => /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(x)) ? g : [label];
}
//
// CLAUDE_CHAT_EXPORTS lists folders of claude.ai chat exports the same way (see lib/chats.js). Their label
// defaults to 📱. CODEX_DIRS lists Codex homes (~/.codex, label 🌀) and ANTIGRAVITY_DIRS Antigravity folders
// (~/.gemini/antigravity, label ♊); see lib/agents.js.
function parseList(list, kind, defaultLabel) {
  return list.split(path.delimiter).map(s => s.trim()).filter(Boolean).map(s => {
    const eq = s.indexOf('=');
    const labelled = eq > 0 && !/[\\/]/.test(s.slice(0, eq)); // a "=" inside a path is not a label
    const label = labelled ? s.slice(0, eq).trim() : defaultLabel;
    return {
      kind,
      label,
      tags: labelTags(label).slice(0, DIMENSIONS.length),
      root: path.resolve(expandHome((labelled ? s.slice(eq + 1) : s).trim())),
    };
  });
}
function parseSources() {
  const code = process.env.CLAUDE_PROJECTS_DIRS
    ? parseList(process.env.CLAUDE_PROJECTS_DIRS, 'code', '')
    : [{ kind: 'code', label: '', tags: [], root:path.resolve(expandHome(process.env.CLAUDE_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects'))) }];
  // New kinds go at the end: links name a folder by its position.
  const list = [...code, ...parseList(process.env.CLAUDE_CHAT_EXPORTS || '', 'chat', '📱'),
    ...parseList(process.env.CODEX_DIRS || '', 'codex', '🌀'), ...parseList(process.env.ANTIGRAVITY_DIRS || '', 'antigravity', '♊'),
    ...parseList(process.env.WEB_CHAT_DIRS || '', 'chat', '📱')];
  return list.map((s, i) => ({ id: String(i), ...s }));
}
const SOURCES = parseSources();
const CODE_SOURCES = SOURCES.filter(s => s.kind === 'code');
const CHAT_SOURCES = SOURCES.filter(s => s.kind === 'chat');
const { readers: AGENTS } = require('./lib/agents');
const AGENT_SOURCES = SOURCES.filter(s => AGENTS[s.kind]);
const sourceById = id => SOURCES.find(s => s.id === id);
// Longest root first, so a folder nested inside another source's folder belongs to the inner one.
const BY_DEPTH = [...CODE_SOURCES, ...AGENT_SOURCES].sort((a, b) => b.root.length - a.root.length);
const sourceOf = abs => BY_DEPTH.find(s => abs.startsWith(s.root + path.sep));
const PORT = Number(process.env.PORT) || 4777;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC = path.join(__dirname, 'public');

// Only answer requests addressed to this server by a name we expect. Otherwise a web page could point its own
// domain at 127.0.0.1 (DNS rebinding) and read the transcripts. ALLOWED_HOSTS adds names, comma-separated.
const ALLOWED_HOSTS = new Set(
  ['localhost', '127.0.0.1', '[::1]', HOST, ...(process.env.ALLOWED_HOSTS || '').split(',')]
    .map(h => h.trim().toLowerCase())
    .filter(h => h && !['0.0.0.0', '::', '[::]'].includes(h)));
function hostAllowed(header) {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec((header || '').toLowerCase());
  return !!m && ALLOWED_HOSTS.has(m[1]) && Number(m[2] || 80) === PORT;
}

// ---------- pricing ----------
const { PRICING, costOf, codexDiscountedCost } = require('./lib/pricing');
const { normUsage, analysisPath } = require('./lib/usage');
const { clip, resultText } = require('./lib/text');
const chats = require('./lib/chats');

// The last result of sampler/analyze.js, if it has been run on this computer.
function usageAnalysis() {
  const file = analysisPath();
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { missing: true }; }
}

// ---------- file discovery ----------
// Main transcript: <source root>/<project>/<session>.jsonl
// Subagent:        <source root>/<project>/<session>/subagents/agent-<id>.jsonl
function classify(abs) {
  const src = sourceOf(abs);
  if (!src) return null;
  if (AGENTS[src.kind]) {
    const info = AGENTS[src.kind].classify(abs, src.root);
    return info && { ...info, src: src.id, fmt: src.kind };
  }
  const parts = path.relative(src.root, abs).split(path.sep);
  if (parts.length === 2 && parts[1].endsWith('.jsonl')) {
    return { kind: 'main', src: src.id, project: parts[0], session: parts[1].slice(0, -6) };
  }
  if (parts.length === 4 && parts[2] === 'subagents' && /^agent-.*\.jsonl$/.test(parts[3])) {
    return { kind: 'sub', src: src.id, project: parts[0], session: parts[1], agent: parts[3].slice(6, -6) };
  }
  return null;
}
function listFiles() {
  const out = [];
  for (const src of CODE_SOURCES) {
    let projects = [];
    try { projects = fs.readdirSync(src.root, { withFileTypes: true }); } catch { continue; }
    for (const p of projects) {
      if (!p.isDirectory()) continue;
      const pdir = path.join(src.root, p.name);
      let ents = [];
      try { ents = fs.readdirSync(pdir, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        if (e.isFile() && e.name.endsWith('.jsonl')) out.push(path.join(pdir, e.name));
        else if (e.isDirectory()) {
          const sdir = path.join(pdir, e.name, 'subagents');
          let subs = [];
          try { subs = fs.readdirSync(sdir); } catch { continue; }
          for (const s of subs) if (/^agent-.*\.jsonl$/.test(s)) out.push(path.join(sdir, s));
        }
      }
    }
  }
  for (const src of AGENT_SOURCES) out.push(...AGENTS[src.kind].list(src.root));
  return out;
}

// ---------- incremental summary index ----------
// Per file we keep a byte offset and only parse newly appended lines.
const files = new Map(); // abs -> state
function newState(info) {
  return {
    ...info, offset: 0, size: 0, mtimeMs: 0, partial: '',
    calls: new Map(), // message.id -> { ts, model, speed, u }
    customTitle: null, agentName: null, firstPrompt: null, lastPrompt: null,
    cwd: null, gitBranch: null, firstTs: null, lastTs: null, prompts: 0,
  };
}
function isRealPrompt(d) {
  if (d.type !== 'user' || d.isMeta || d.isSidechain && !d.agentId) return false;
  const c = d.message && d.message.content;
  if (typeof c === 'string') return !c.startsWith('<');
  if (Array.isArray(c)) return c.some(b => b.type === 'text' && b.text && !b.text.startsWith('<'));
  return false;
}
function promptText(d) {
  const c = d.message.content;
  if (typeof c === 'string') return c;
  return c.filter(b => b.type === 'text').map(b => b.text).join('\n');
}
function ingestLine(st, line) {
  let d;
  try { d = JSON.parse(line); } catch { return; }
  if (st.fmt) { AGENTS[st.fmt].ingest(st, d); d.timestamp = d.timestamp || d.created_at; }
  if (d.timestamp) {
    if (!st.firstTs || d.timestamp < st.firstTs) st.firstTs = d.timestamp;
    if (!st.lastTs || d.timestamp > st.lastTs) st.lastTs = d.timestamp;
  }
  if (st.fmt) return;
  if (d.cwd && !st.cwd) st.cwd = d.cwd;
  if (d.gitBranch) st.gitBranch = d.gitBranch;
  switch (d.type) {
    case 'custom-title': st.customTitle = d.customTitle; break;
    case 'agent-name': st.agentName = d.agentName; break;
    case 'user':
      if (isRealPrompt(d)) {
        st.prompts++;
        const t = promptText(d);
        if (!st.firstPrompt) st.firstPrompt = t.slice(0, 300);
        st.lastPrompt = t.slice(0, 300);
      }
      break;
    case 'assistant': {
      const m = d.message;
      if (!m || !m.id || !m.usage || m.model === '<synthetic>') break;
      // One API response is split across several lines that repeat the same usage; key by id.
      st.calls.set(m.id, { ts: d.timestamp, model: m.model, speed: m.usage.speed, u: normUsage(m.usage) });
      break;
    }
  }
}
function refreshFile(abs) {
  let stat;
  try { stat = fs.statSync(abs); } catch { return files.delete(abs); }
  let st = files.get(abs);
  if (!st) {
    const info = classify(abs);
    if (!info) return false;
    st = newState(info);
    files.set(abs, st);
  }
  // Another agent's file can depend on a second file (Antigravity's database), and a subagent can be found to
  // belong to another conversation after its own file was first read.
  const reader = st.fmt && AGENTS[st.fmt];
  const root = reader && sourceById(st.src).root;
  const stamp = reader && reader.stamp ? reader.stamp(abs, root) : 0;
  if (reader) {
    const info = classify(abs);
    if (info && (info.session !== st.session || info.kind !== st.kind)) { st = newState(info); files.set(abs, st); }
  }
  if (stat.size === st.size && stat.mtimeMs === st.mtimeMs && stamp === (st.stamp || 0)) return false;
  if (stat.size < st.offset) { // truncated or rewritten: start over
    const info = { kind: st.kind, src: st.src, project: st.project, session: st.session, agent: st.agent, fmt: st.fmt };
    st = newState(info);
    files.set(abs, st);
  }
  const fd = fs.openSync(abs, 'r');
  try {
    const len = stat.size - st.offset;
    if (len > 0) {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.offset);
      const text = st.partial + buf.toString('utf8');
      const lines = text.split('\n');
      st.partial = lines.pop();
      for (const l of lines) if (l.trim()) ingestLine(st, l);
      st.offset = stat.size;
    }
  } finally { fs.closeSync(fd); }
  st.size = stat.size;
  st.mtimeMs = stat.mtimeMs;
  st.stamp = stamp;
  if (reader && reader.after) reader.after(st, abs, root);
  return true;
}

function emptyTotals() {
  return { in: 0, out: 0, cr: 0, cw5: 0, cw1h: 0, think: 0, calls: 0, cost: 0, planCost: 0, codexDiscounted: 0, costParts: { in: 0, cw: 0, cr: 0, out: 0 }, unpriced: 0, assumed: false };
}
function addCall(t, c) {
  t.in += c.u.in; t.out += c.u.out; t.cr += c.u.cr; t.cw5 += c.u.cw5; t.cw1h += c.u.cw1h; t.think += c.u.think; t.calls++;
  const k = costOf(c.model, c.u, c.speed, c.ts);
  if (k) {
    t.cost += k.cost;
    if (k.plan) t.planCost += k.cost; // what the subscription covers (the Discounted cost column)
    if (c.codexPlan) t.codexDiscounted += codexDiscountedCost(c.model, c.ts, c.codexPlan, k.cost);
    for (const x in k.parts) t.costParts[x] += k.parts[x];
    if (k.assumed) t.assumed = true;
  } else t.unpriced++;
}

function sessionKey(src, project, session) { return src + '/' + project + '/' + session; }

// ---------- web chat exports ----------
// Chats sit under one project name per source. The same chat in several exports (say, a re-export a month
// later) is shown once, from the export where it was last active.
const CHAT_PROJECTS = {
  'claude.ai': 'claude.ai',
  'claude.ai/code': 'claude-code-web',
  'gemini.google.com': 'gemini',
  'chatgpt.com': 'chatgpt',
  'chatgpt.com/codex': 'codex-web',
};
function chatProject(source) {
  if (!source) return 'claude.ai';
  if (CHAT_PROJECTS[source]) return CHAT_PROJECTS[source];
  return String(source).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'chat';
}
const chatFiles = new Map(); // abs -> { src, size, mtimeMs, convs: [summary] }
function refreshChats() {
  const changed = new Set();
  const seen = new Set();
  for (const src of CHAT_SOURCES) {
    for (const abs of chats.findExports(src.root)) {
      seen.add(abs);
      let stat;
      try { stat = fs.statSync(abs); } catch { continue; }
      const old = chatFiles.get(abs);
      if (old && old.size === stat.size && old.mtimeMs === stat.mtimeMs) continue;
      let convs;
      try { convs = chats.readExport(abs).map(chats.summarize); } catch (e) { console.warn(`Can't read ${abs}:`, e.message); continue; }
      chatFiles.set(abs, { src: src.id, size: stat.size, mtimeMs: stat.mtimeMs, convs });
      for (const c of convs) changed.add(sessionKey(src.id, chatProject(c.source), c.uuid));
    }
  }
  for (const abs of [...chatFiles.keys()]) if (!seen.has(abs)) { chatFiles.delete(abs); changed.add(''); }
  return changed;
}
// uuid -> { file, conv } per source, newest copy of each chat.
function chatIndex(srcId) {
  const best = new Map();
  for (const [abs, f] of chatFiles) {
    if (f.src !== srcId) continue;
    for (const c of f.convs) {
      const b = best.get(c.uuid);
      if (!b || (c.lastTs || '') > (b.conv.lastTs || '') || (c.lastTs === b.conv.lastTs && f.mtimeMs > chatFiles.get(b.file).mtimeMs)) {
        best.set(c.uuid, { file: abs, conv: c });
      }
    }
  }
  return best;
}
function chatSummaries() {
  const out = [];
  for (const src of CHAT_SOURCES) {
    for (const { file, conv: c } of chatIndex(src.id).values()) {
      const project = chatProject(c.source);
      out.push({ key: sessionKey(src.id, project, c.uuid), src: src.id, project, session: c.uuid, chat: true,
        source: c.source, url: c.url, model: c.model,
        title: c.name, summary: c.summary, firstPrompt: c.firstPrompt, lastPrompt: c.lastPrompt, cwd: null, gitBranch: null,
        firstTs: c.firstTs, lastTs: c.lastTs, prompts: c.prompts, messages: c.messages, otherBranches: c.otherBranches,
        toolCalls: c.toolCalls, exportDir: path.dirname(file), subagents: 0, size: 0, main: emptyTotals(), sub: emptyTotals(), models: {} });
    }
  }
  return out;
}
// The reader needs a whole export parsed. Keep the last one a minute, for clicking between its chats.
let parsedExport = null;
function exportConversations(abs) {
  const mtimeMs = chatFiles.get(abs).mtimeMs;
  if (parsedExport && parsedExport.abs === abs && parsedExport.mtimeMs === mtimeMs) {
    clearTimeout(parsedExport.timer);
  } else {
    const byId = new Map(chats.readExport(abs).map(c => [c.uuid, c]));
    if (parsedExport) clearTimeout(parsedExport.timer);
    parsedExport = { abs, mtimeMs, byId };
  }
  parsedExport.timer = setTimeout(() => { parsedExport = null; }, 60000);
  return parsedExport.byId;
}
function chatDetail(src, project, uuid) {
  const hit = chatIndex(src.id).get(uuid);
  if (!hit || chatProject(hit.conv.source) !== project) return null;
  let c;
  try { c = exportConversations(hit.file).get(uuid); } catch { return null; }
  if (!c) return null;
  const summary = chatSummaries().find(s => s.key === sessionKey(src.id, project, uuid)) || null;
  return { summary, chat: true, ...chats.buildChat(c), subagents: [] };
}
function sessionSummaries(day, dayTotal) {
  const byKey = new Map();
  for (const st of files.values()) {
    const key = sessionKey(st.src, st.project, st.session);
    let s = byKey.get(key);
    if (!s) {
      s = { key, src: st.src, project: st.project, session: st.session, title: null, firstPrompt: null, lastPrompt: null,
        cwd: null, gitBranch: null, firstTs: null, lastTs: null, prompts: 0, subagents: 0, size: 0,
        main: emptyTotals(), sub: emptyTotals(), models: {} };
      byKey.set(key, s);
    }
    s.size += st.size;
    if (st.lastTs && (!s.lastTs || st.lastTs > s.lastTs)) s.lastTs = st.lastTs;
    if (st.firstTs && (!s.firstTs || st.firstTs < s.firstTs)) s.firstTs = st.firstTs;
    const tot = st.kind === 'main' ? s.main : s.sub;
    for (const c of st.calls.values()) {
      addCall(tot, c);
      s.models[c.model] = (s.models[c.model] || 0) + 1;
      if (day && c.ts && localDay(c.ts) === day) {
        addCall(s.today ||= emptyTotals(), c);
        addCall(dayTotal, c);
      }
    }
    if (st.kind === 'main') {
      s.title = st.customTitle || st.agentName || null;
      s.firstPrompt = st.firstPrompt; s.lastPrompt = st.lastPrompt;
      s.cwd = st.cwd; s.gitBranch = st.gitBranch; s.prompts = st.prompts;
    } else s.subagents++;
  }
  return [...byKey.values(), ...chatSummaries()].filter(s => s.lastTs).sort((a, b) => (b.lastTs > a.lastTs ? 1 : -1));
}

function localDay(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function usageDaily() {
  const days = new Map();
  const models = {};
  const sources = Object.fromEntries(SOURCES.map(s => [s.id, emptyTotals()]));
  for (const st of files.values()) {
    for (const c of st.calls.values()) {
      if (!c.ts) continue;
      const day = localDay(c.ts);
      if (!days.has(day)) days.set(day, { day, ...emptyTotals(), byModel: {} });
      const t = days.get(day);
      addCall(t, c);
      const k = costOf(c.model, c.u, c.speed, c.ts);
      t.byModel[c.model] = (t.byModel[c.model] || 0) + (k ? k.cost : 0);
      if (!models[c.model]) models[c.model] = emptyTotals();
      addCall(models[c.model], c);
      addCall(sources[st.src], c);
    }
  }
  const codexPlans = {};
  for (const st of files.values()) {
    if (st.codexPlan && (!codexPlans[st.src] || st.codexPlan.ts > codexPlans[st.src].ts)) codexPlans[st.src] = st.codexPlan;
  }
  const out = { codexPlans, days: [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1)), models, sources, window: null };
  // Optional: totals inside the current weekly limit window, anchored on a known reset time.
  const anchor = process.env.WEEKLY_RESET_AT && Date.parse(process.env.WEEKLY_RESET_AT);
  if (anchor) {
    const week = 7 * 24 * 3600e3;
    const now = Date.now();
    const end = anchor + Math.ceil((now - anchor) / week) * week;
    const start = end - week;
    const t = emptyTotals();
    for (const st of files.values()) for (const c of st.calls.values()) {
      const ms = Date.parse(c.ts);
      if (ms >= start && ms < end) addCall(t, c);
    }
    out.window = { start: new Date(start).toISOString(), end: new Date(end).toISOString(), ...t };
  }
  return out;
}

// ---------- full parse for the reader ----------
function readJsonl(abs) {
  const rows = [];
  let text;
  try { text = fs.readFileSync(abs, 'utf8'); } catch { return rows; }
  for (const l of text.split('\n')) { if (!l.trim()) continue; try { rows.push(JSON.parse(l)); } catch {} }
  return rows;
}
// Turns a transcript into display items: user prompts, assistant messages (blocks merged
// across lines), tool results keyed by tool_use id, and compaction markers.
function buildConversation(rows) {
  const items = [];
  const byMsgId = new Map();
  const results = {};
  for (const d of rows) {
    if (d.type === 'user') {
      const c = d.message && d.message.content;
      if (Array.isArray(c)) {
        for (const b of c) {
          if (b.type === 'tool_result') results[b.tool_use_id] = { text: clip(resultText(b.content)), isError: !!b.is_error };
        }
      }
      const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(b => b.type === 'text').map(b => b.text).join('\n') : '';
      const images = Array.isArray(c) ? c.filter(b => b.type === 'image').length : 0;
      if (text || images) {
        const meta = !!d.isMeta || text.startsWith('<');
        items.push({ kind: 'user', ts: d.timestamp, uuid: d.uuid, text: clip(text), images, meta });
      }
    } else if (d.type === 'assistant') {
      const m = d.message;
      if (!m) continue;
      let it = m.id && byMsgId.get(m.id);
      if (!it) {
        it = { kind: 'assistant', ts: d.timestamp, id: m.id, model: m.model, blocks: [], usage: null, cost: null, stop: null };
        if (m.usage && m.model !== '<synthetic>') {
          it.usage = normUsage(m.usage);
          const k = costOf(m.model, it.usage, m.usage.speed, d.timestamp);
          it.cost = k && k.cost; it.assumed = k && k.assumed; it.speed = m.usage.speed; it.planCost = k && k.plan ? k.cost : 0;
        }
        if (m.id) byMsgId.set(m.id, it);
        items.push(it);
      }
      it.stop = m.stop_reason || it.stop;
      for (const b of m.content || []) {
        if (b.type === 'text') it.blocks.push({ type: 'text', text: b.text });
        else if (b.type === 'thinking') it.blocks.push({ type: 'thinking', text: b.thinking || '' });
        else if (b.type === 'redacted_thinking') it.blocks.push({ type: 'thinking', text: '' });
        else if (b.type === 'tool_use' || b.type === 'server_tool_use') it.blocks.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input });
      }
    } else if (d.type === 'system' && d.subtype === 'compact_boundary') {
      items.push({ kind: 'marker', ts: d.timestamp, text: 'Context compacted' });
    }
  }
  return { items, results };
}
function sessionDetail(srcId, project, session) {
  const src = sourceById(srcId);
  if (!src || !/^[^/\\]+$/.test(project) || project === '..' || !/^[\w-]+$/.test(session)) return null;
  if (src.kind === 'chat') return chatDetail(src, project, session);
  if (AGENTS[src.kind]) return agentDetail(src, project, session);
  const mainPath = path.join(src.root, project, session + '.jsonl');
  if (!fs.existsSync(mainPath)) return null;
  const main = buildConversation(readJsonl(mainPath));
  const subagents = [];
  const sdir = path.join(src.root, project, session, 'subagents');
  let subs = [];
  try { subs = fs.readdirSync(sdir).filter(f => /^agent-.*\.jsonl$/.test(f)); } catch {}
  for (const f of subs) {
    const agentId = f.slice(6, -6);
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(sdir, `agent-${agentId}.meta.json`), 'utf8')); } catch {}
    subagents.push({ agentId, meta, ...buildConversation(readJsonl(path.join(sdir, f))) });
  }
  const summary = sessionSummaries().find(s => s.key === sessionKey(src.id, project, session)) || null;
  return { summary, ...main, subagents };
}

// Another agent's session: its main file and subagent files are found through the index.
function agentDetail(src, project, session) {
  const reader = AGENTS[src.kind];
  const mine = [...files].filter(([, st]) => st.src === src.id && st.project === project && st.session === session);
  const main = mine.find(([, st]) => st.kind === 'main');
  if (!main) return null;
  const conv = reader.build(readJsonl(main[0]), main[1], src.root);
  const subs = mine.filter(([, st]) => st.kind === 'sub').map(([abs, st]) => ({ agentId: st.agent, st, ...reader.build(readJsonl(abs), st, src.root) }));
  // A subagent sits under the tool call that started it when the main conversation's log says which one;
  // the rest (a subagent's own subagents, Codex's auto-review) are listed after the conversation.
  const subagents = subs.map(s => ({ agentId: s.agentId, meta: { ...reader.subMeta(s.st, src.root), toolUseId: (conv.spawned || {})[s.agentId] }, items: s.items, results: s.results }));
  const summary = sessionSummaries().find(s => s.key === sessionKey(src.id, project, session)) || null;
  return { summary, items: conv.items, results: conv.results, subagents };
}

// ---------- live updates ----------
const clients = new Set();
function broadcast(obj) {
  const msg = `data: ${JSON.stringify(obj)}\n\n`;
  for (const res of clients) res.write(msg);
}
let pending = new Set();
let timer = null;
function queue(abs) {
  pending.add(abs);
  if (!timer) timer = setTimeout(flush, 250);
}
function flush() {
  timer = null;
  const changed = new Set();
  for (const abs of pending) {
    if (refreshFile(abs)) {
      const st = files.get(abs);
      if (st) changed.add(sessionKey(st.src, st.project, st.session));
    }
  }
  pending = new Set();
  if (changed.size) broadcast({ type: 'changed', sessions: [...changed] });
}
function fullScan() {
  const seen = new Set(listFiles());
  for (const abs of seen) queue(abs);
  for (const abs of [...files.keys()]) if (!seen.has(abs)) { files.delete(abs); broadcast({ type: 'changed', sessions: [] }); }
  const changed = refreshChats();
  if (changed.size) broadcast({ type: 'changed', sessions: [...changed].filter(Boolean) });
}
let chatTimer = null;
function queueChats() {
  if (chatTimer) return;
  chatTimer = setTimeout(() => {
    chatTimer = null;
    const changed = refreshChats();
    if (changed.size) broadcast({ type: 'changed', sessions: [...changed].filter(Boolean) });
  }, 300);
}
function startWatching() {
  for (const src of CODE_SOURCES) {
    try {
      fs.watch(src.root, { recursive: true }, (_evt, name) => {
        if (!name || !name.endsWith('.jsonl')) return;
        queue(path.join(src.root, name));
      });
    } catch (e) {
      console.warn(`fs.watch unavailable for ${src.root}, relying on polling:`, e.message);
    }
  }
  for (const src of CHAT_SOURCES) {
    try {
      fs.watch(src.root, { recursive: true }, (_evt, name) => {
        if (!name || !name.endsWith('.json')) return;
        queueChats();
      });
    } catch (e) {
      console.warn(`fs.watch unavailable for ${src.root}, relying on polling:`, e.message);
    }
  }
  setInterval(fullScan, 5000); // safety net for missed events and new folders
}

// ---------- http ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
function sendJson(res, obj) {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}
const server = http.createServer((req, res) => {
  if (!hostAllowed(req.headers.host)) { res.writeHead(403); return res.end('forbidden host\n'); }
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (p === '/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clients.delete(res); clearInterval(ping); });
    return;
  }
  if (p === '/api/sessions') {
    const today = emptyTotals();
    const sessions = sessionSummaries(localDay(Date.now()), today);
    return sendJson(res, { sources: SOURCES, dimensions: DIMENSIONS, sessions, today });
  }
  if (p === '/api/usage') return sendJson(res, usageDaily());
  if (p === '/api/pricing') return sendJson(res, PRICING);
  if (p === '/api/usage-analysis') return sendJson(res, usageAnalysis());
  if (p === '/api/session') {
    const d = sessionDetail(url.searchParams.get('src') || SOURCES[0].id, url.searchParams.get('p') || '', url.searchParams.get('s') || '');
    if (!d) { res.writeHead(404); return res.end('not found'); }
    return sendJson(res, d);
  }
  const file = p === '/' ? 'index.html' : p.slice(1);
  const abs = path.join(PUBLIC, file);
  if (!abs.startsWith(PUBLIC + path.sep) || !fs.existsSync(abs)) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'content-type': MIME[path.extname(abs)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(abs).pipe(res);
});

const t0 = Date.now();
for (const abs of listFiles()) refreshFile(abs);
refreshChats();
const nChats = chatSummaries().length;
console.log(`Indexed ${files.size} transcript files${CHAT_SOURCES.length ? ` and ${nChats} chats from ${chatFiles.size} exports` : ''} from ${SOURCES.map(s => (s.label ? s.label + ' ' : '') + s.root).join(', ')} in ${Date.now() - t0} ms`);
startWatching();
server.listen(PORT, HOST, () => console.log(`Transcript viewer: http://${HOST}:${PORT}`));
