'use strict';
// List-price cost of one API call, from pricing.json. Shared by server.js and sampler/analyze.js.
const fs = require('fs');
const path = require('path');

const PRICING = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'pricing.json'), 'utf8'));
// The provider whose calls the subscription covers (the Discounted cost column).
const PLAN_PROVIDER = (PRICING.subscription && PRICING.subscription.provider) || 'anthropic';

// A model id is priced by the longest entry it equals or starts with ("claude-opus-5-5-20261001" by
// "claude-opus-5-5"). Some agents log their own names for models; `aliases` maps those to an entry.
function priceFor(model) {
  if (!model) return null;
  const alias = (PRICING.aliases || {})[model];
  const id0 = alias ? alias.model : model;
  let best = null;
  for (const [id, p] of Object.entries(PRICING.models)) {
    if (id0 === id || id0.startsWith(id + '-')) {
      if (!best || id.length > best.id.length) best = { id, ...p };
    }
  }
  if (best && alias && alias.assumed) best.assumed = true;
  return best;
}

// The rates in force at `ts` (ISO time): an entry's `changes` list later prices, each from a UTC date.
function ratesAt(p, ts) {
  let r = p;
  for (const c of p.changes || []) if (ts && ts >= c.from) r = { ...r, ...c };
  return r;
}

// u is a normUsage() bucket set. Returns { cost, parts, assumed, plan } or null when the model has no known
// price; plan is true when the subscription covers the call. Cache writes cost `cacheWrite` (5-minute or
// 30-minute writes) and `cacheWrite1h` when an entry gives them, else the input price times the multipliers.
// Above `longContext.above` input tokens (cached or not), every token of the call costs the long-context rate.
function costOf(model, u, speed, ts) {
  const p = priceFor(model);
  if (!p) return null;
  let r = ratesAt(p, ts);
  const totalIn = u.in + u.cr + u.cw5 + u.cw1h;
  if (r.longContext && totalIn > r.longContext.above) r = { ...r, ...r.longContext };
  const m = speed === 'fast' ? (p.fastMultiplier || 2) : 1;
  const write5 = r.cacheWrite != null ? r.cacheWrite : r.input * PRICING.cacheWrite5mMultiplier;
  const write1h = r.cacheWrite1h != null ? r.cacheWrite1h : r.input * PRICING.cacheWrite1hMultiplier;
  const parts = {
    in: u.in * r.input * m / 1e6,
    cw: (u.cw5 * write5 + u.cw1h * write1h) * m / 1e6,
    cr: u.cr * r.cacheRead * m / 1e6,
    out: u.out * r.output * m / 1e6,
  };
  return { cost: parts.in + parts.cw + parts.cr + parts.out, parts, assumed: !!p.assumed, plan: (p.provider || 'anthropic') === PLAN_PROVIDER };
}

function codexDiscountedCost(model, ts, plan, cost) {
  const rates = PRICING.codexSubscription;
  if (!rates || !ts || !plan) return 0;
  const id = priceFor(model)?.id;
  const entry = rates.models && Object.hasOwn(rates.models, id) ? rates.models[id] : null;
  if (entry) {
    let r = entry;
    for (const c of entry.changes || []) if (ts >= c.from) r = { ...r, ...c };
    const from = r.from || rates.from;
    if (ts < from) return 0;
    const multiple = plan === 'Plus' ? (r.plus ?? rates.plus) : r.pro;
    return multiple > 0 ? cost / multiple : 0;
  }
  if (ts < rates.from || !Object.hasOwn(rates.pro, id)) return 0;
  const multiple = plan === 'Plus' ? rates.plus : rates.pro[id];
  return multiple > 0 ? cost / multiple : 0;
}

module.exports = { PRICING, priceFor, costOf, codexDiscountedCost };
