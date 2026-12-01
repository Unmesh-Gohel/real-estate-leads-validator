/*
 * In-browser copy of the API (api/cba_engine.py + api/leads_engine.py).
 * Used by the no-server demo: it answers /api/* calls inside the page.
 * The Python files stay the source of truth for the Azure deployment.
 */
(function (root) {
  "use strict";

  class ValidationError extends Error {}
  const CATEGORIES = ["financial", "operational", "market", "hr", "other"];

  // ------------------------------------------------------------------ helpers
  function num(value, field, dflt) {
    if (value === null || value === undefined || value === "") {
      if (dflt === undefined) throw new ValidationError(`'${field}' is required`);
      return Number(dflt);
    }
    const out = Number(value);
    if (!isFinite(out)) throw new ValidationError(`'${field}' must be a number`);
    return out;
  }
  function roundHalfEven(x) { const r = Math.round(x); return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r; }
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ------------------------------------------------------------------ CBA: normalize
  function normalizeItem(raw, horizon, idx) {
    const label = String(raw.label || `Item ${idx + 1}`).trim().slice(0, 120);
    const kind = String(raw.type || "").toLowerCase();
    if (kind !== "cost" && kind !== "benefit") throw new ValidationError(`'${label}': type must be 'cost' or 'benefit'`);
    const base = num(raw.base, `${label}.base`);
    let low = num(raw.low, `${label}.low`, base);
    let high = num(raw.high, `${label}.high`, base);
    if (base < 0 || low < 0 || high < 0) throw new ValidationError(`'${label}': amounts must be zero or positive (use type to set direction)`);
    low = Math.min(low, base); high = Math.max(high, base);
    let start = Math.trunc(num(raw.startYear, `${label}.startYear`, 0));
    let end = Math.trunc(num(raw.endYear, `${label}.endYear`, start));
    start = clamp(start, 0, horizon);
    end = Math.max(start, Math.min(end, horizon));
    let category = String(raw.category || "financial").toLowerCase();
    if (!CATEGORIES.includes(category)) category = "other";
    return {
      label, type: kind, category, low, base, high, startYear: start, endYear: end,
      growth: num(raw.growth, `${label}.growth`, 0),
      rampYears: Math.max(0, Math.trunc(num(raw.rampYears, `${label}.rampYears`, 0))),
      source: String(raw.source || "").trim().slice(0, 200),
    };
  }

  function normalize(p) {
    if (!p || typeof p !== "object") throw new ValidationError("Body must be a JSON object");
    const horizon = Math.trunc(num(p.horizonYears, "horizonYears", 5));
    if (horizon < 1 || horizon > 30) throw new ValidationError("horizonYears must be between 1 and 30");
    let rate = num(p.discountRate, "discountRate", 0.08);
    if (rate > 1) rate /= 100;
    if (!(rate > -0.5 && rate < 1)) throw new ValidationError("discountRate must be between -50% and 100%");
    const runs = clamp(Math.trunc(num(p.monteCarloRuns, "monteCarloRuns", 5000)), 100, 20000);
    const eco = p.economicImpact || {};
    const economic = {
      enabled: eco.enabled === undefined ? true : !!eco.enabled,
      indirectMultiplier: num(eco.indirectMultiplier, "indirectMultiplier", 0.4),
      inducedMultiplier: num(eco.inducedMultiplier, "inducedMultiplier", 0.25),
      localSpendShare: clamp(num(eco.localSpendShare, "localSpendShare", 0.5), 0, 1),
    };
    const altsRaw = p.alternatives;
    if (!Array.isArray(altsRaw) || !altsRaw.length) throw new ValidationError("Add at least one alternative");
    if (altsRaw.length > 10) throw new ValidationError("Up to 10 alternatives per analysis");
    const alternatives = altsRaw.map((alt, ai) => {
      const itemsRaw = alt.items || [];
      if (!itemsRaw.length) throw new ValidationError(`Alternative ${ai + 1} has no costs or benefits`);
      const items = itemsRaw.map((it, i) => normalizeItem(it, horizon, i));
      const qualitative = (alt.qualitative || []).map((q) => ({
        factor: String(q.factor || "Factor").trim().slice(0, 120),
        weight: Math.max(0, num(q.weight, "weight", 1)),
        score: clamp(num(q.score, "score", 3), 0, 5),
      }));
      const actuals = {};
      Object.entries(alt.actuals || {}).forEach(([k, v]) => {
        const y = parseInt(k, 10);
        if (!isNaN(y) && v !== null && v !== "" && y >= 0 && y <= horizon) actuals[y] = num(v, `actuals[${k}]`);
      });
      return { id: String(alt.id || `alt${ai + 1}`).slice(0, 40), name: String(alt.name || `Option ${ai + 1}`).trim().slice(0, 120), items, qualitative, actuals };
    });
    return {
      name: String(p.name || "Untitled analysis").trim().slice(0, 160),
      currency: String(p.currency || "USD").slice(0, 3).toUpperCase(),
      horizonYears: horizon, discountRate: rate, monteCarloRuns: runs, seed: p.seed,
      economicImpact: economic, assumptions: String(p.assumptions || "").slice(0, 4000), alternatives,
    };
  }

  // ------------------------------------------------------------------ CBA: math
  function itemFlows(item, amount, horizon) {
    const flows = new Array(horizon + 1).fill(0);
    for (let y = item.startYear; y <= item.endYear; y++) {
      const n = y - item.startYear;
      let v = amount * Math.pow(1 + item.growth, n);
      if (item.rampYears > 0 && item.type === "benefit") v *= Math.min(1, (n + 1) / (item.rampYears + 1));
      flows[y] = v;
    }
    return flows;
  }
  function buildFlows(items, horizon, amounts) {
    const costs = new Array(horizon + 1).fill(0), benefits = new Array(horizon + 1).fill(0);
    items.forEach((it, i) => {
      const t = it.type === "cost" ? costs : benefits;
      itemFlows(it, amounts[i], horizon).forEach((v, y) => { t[y] += v; });
    });
    return [costs, benefits];
  }
  const discountFactors = (rate, h) => Array.from({ length: h + 1 }, (_, y) => 1 / Math.pow(1 + rate, y));
  const npv = (net, rate) => net.reduce((s, v, y) => s + v / Math.pow(1 + rate, y), 0);
  function irr(net) {
    if (!net.some((v) => v < 0) || !net.some((v) => v > 0)) return null;
    let lo = -0.99, hi = 10, fLo = npv(net, lo), fHi = npv(net, hi);
    if (fLo * fHi > 0) return null;
    for (let i = 0; i < 200; i++) {
      const mid = (lo + hi) / 2, fMid = npv(net, mid);
      if (Math.abs(fMid) < 1e-7) return mid;
      if (fLo * fMid < 0) { hi = mid; fHi = fMid; } else { lo = mid; fLo = fMid; }
    }
    return (lo + hi) / 2;
  }
  function payback(net) {
    let cum = 0;
    for (let y = 0; y < net.length; y++) {
      const prev = cum; cum += net[y];
      if (cum >= 0 && (prev < 0 || y === 0)) {
        if (y === 0 || net[y] === 0) return y;
        return Math.round((y - 1 + -prev / net[y]) * 100) / 100;
      }
    }
    return null;
  }
  function metrics(costs, benefits, rate) {
    const df = discountFactors(rate, costs.length - 1);
    const net = benefits.map((b, i) => b - costs[i]);
    const discNet = net.map((v, i) => v * df[i]);
    const pvC = sum(costs.map((c, i) => c * df[i])), pvB = sum(benefits.map((b, i) => b * df[i]));
    const tc = sum(costs), tb = sum(benefits);
    return {
      pvCosts: pvC, pvBenefits: pvB, npv: pvB - pvC,
      bcr: pvC ? pvB / pvC : null, roiPct: pvC ? (pvB - pvC) / pvC * 100 : null,
      simpleRoiPct: tc ? (tb - tc) / tc * 100 : null, irr: irr(net),
      paybackYears: payback(net), discountedPaybackYears: payback(discNet), totalCosts: tc, totalBenefits: tb,
    };
  }
  function scenarioAmounts(items, c) {
    return items.map((it) => c === "base" ? it.base : c === "worst" ? (it.type === "cost" ? it.high : it.low) : (it.type === "cost" ? it.low : it.high));
  }
  function sensitivity(items, h, r) {
    const base = items.map((i) => i.base);
    const baseNpv = metrics(...buildFlows(items, h, base), r).npv;
    const rows = items.map((it, i) => {
      const res = {};
      ["low", "high"].forEach((w) => { const a = base.slice(); a[i] = it[w]; res[w] = metrics(...buildFlows(items, h, a), r).npv; });
      return { label: it.label, type: it.type, npvAtLow: res.low, npvAtHigh: res.high, swing: Math.abs(res.high - res.low), baseNpv };
    });
    const [c, b] = buildFlows(items, h, base);
    const lo = metrics(c, b, r - 0.02).npv, hi = metrics(c, b, r + 0.02).npv;
    rows.push({ label: `Discount rate (${((r - 0.02) * 100).toFixed(0)}% to ${((r + 0.02) * 100).toFixed(0)}%)`, type: "assumption", npvAtLow: lo, npvAtHigh: hi, swing: Math.abs(hi - lo), baseNpv });
    rows.sort((a, b2) => b2.swing - a.swing);
    return rows;
  }
  function triangular(rand, low, mode, high) {
    if (high <= low) return mode;
    const u = rand(), c = (mode - low) / (high - low);
    return u < c ? low + Math.sqrt(u * (high - low) * (mode - low)) : high - Math.sqrt((1 - u) * (high - low) * (high - mode));
  }
  function pctile(s, p) {
    if (!s.length) return 0;
    const k = (s.length - 1) * p, f = Math.floor(k), c = Math.ceil(k);
    return f === c ? s[k] : s[f] + (s[c] - s[f]) * (k - f);
  }
  function monteCarlo(items, h, r, runs, seed) {
    const rand = mulberry32(seed === undefined || seed === null ? 42 : Number(seed) || 42);
    const df = discountFactors(r, h);
    const unitPv = items.map((it) => sum(itemFlows(it, 1, h).map((f, i) => f * df[i])));
    const npvs = [], rois = [];
    for (let k = 0; k < runs; k++) {
      let pc = 0, pb = 0;
      items.forEach((it, i) => { const a = triangular(rand, it.low, it.base, it.high); if (it.type === "cost") pc += a * unitPv[i]; else pb += a * unitPv[i]; });
      npvs.push(pb - pc);
      if (pc) rois.push((pb - pc) / pc * 100);
    }
    npvs.sort((a, b) => a - b); rois.sort((a, b) => a - b);
    const mean = sum(npvs) / npvs.length;
    const sd = Math.sqrt(sum(npvs.map((x) => (x - mean) ** 2)) / npvs.length);
    const lo = npvs[0], hi = npvs[npvs.length - 1], bins = 20, width = hi > lo ? (hi - lo) / bins : 1;
    const counts = new Array(bins).fill(0);
    npvs.forEach((x) => { counts[hi > lo ? Math.min(bins - 1, Math.floor((x - lo) / width)) : 0]++; });
    return {
      runs, meanNpv: mean, stdDevNpv: sd, p10Npv: pctile(npvs, 0.1), p50Npv: pctile(npvs, 0.5), p90Npv: pctile(npvs, 0.9),
      probPositiveNpv: npvs.filter((x) => x > 0).length / npvs.length,
      p10RoiPct: rois.length ? pctile(rois, 0.1) : null, p50RoiPct: rois.length ? pctile(rois, 0.5) : null, p90RoiPct: rois.length ? pctile(rois, 0.9) : null,
      histogram: counts.map((c, i) => ({ from: lo + i * width, to: lo + (i + 1) * width, count: c })),
    };
  }
  function economicImpact(m, eco) {
    if (!eco.enabled) return null;
    const supplier = m.pvCosts * eco.localSpendShare, indirect = supplier * eco.indirectMultiplier;
    const induced = (Math.max(m.pvBenefits, 0) + indirect) * eco.inducedMultiplier;
    return { direct: m.npv, supplierSpend: supplier, indirect, induced, total: m.npv + indirect + induced };
  }
  function qualitativeScore(f) {
    if (!f.length) return null;
    const tw = sum(f.map((x) => x.weight));
    if (tw <= 0) return null;
    return { score: Math.round(sum(f.map((x) => x.weight * x.score)) / tw * 100) / 100, outOf: 5, factors: f };
  }
  function dataQuality(items, h, r) {
    const df = discountFactors(r, h), byCat = {};
    let sourced = 0, ranged = 0;
    items.forEach((it) => {
      const pv = sum(itemFlows(it, it.base, h).map((f, i) => f * df[i]));
      byCat[it.category] = byCat[it.category] || { cost: 0, benefit: 0 };
      byCat[it.category][it.type] += pv;
      if (it.source) sourced++;
      if (it.high > it.low) ranged++;
    });
    const n = items.length, warnings = [];
    if (sourced < n) warnings.push(`${n - sourced} of ${n} items have no data source noted.`);
    if (ranged < n) warnings.push(`${n - ranged} of ${n} items use a single guess instead of a low/high range.`);
    if (Object.values(byCat).filter((v) => v.benefit > 0).length === 1 && n > 2) warnings.push("All benefits come from one data category. Check for missed impacts.");
    return { score: n ? Math.round(100 * (0.5 * sourced / n + 0.5 * ranged / n)) : 0, itemsWithSource: sourced, itemsWithRange: ranged, itemCount: n, pvByCategory: byCat, warnings };
  }
  function postReview(net, actuals) {
    const years = Object.keys(actuals).map(Number).sort((a, b) => a - b);
    if (!years.length) return null;
    const rows = years.map((y) => { const v = actuals[y] - net[y]; return { year: y, plannedNet: net[y], actualNet: actuals[y], variance: v, variancePct: net[y] ? v / Math.abs(net[y]) * 100 : null }; });
    const tp = sum(rows.map((r) => r.plannedNet)), ta = sum(rows.map((r) => r.actualNet));
    return { years: rows, plannedToDate: tp, actualToDate: ta, varianceToDate: ta - tp, onTrack: tp > 0 ? ta >= tp * 0.9 : ta >= tp };
  }
  function analyzeAlternative(alt, cfg) {
    const h = cfg.horizonYears, r = cfg.discountRate, items = alt.items, scenarios = {};
    ["worst", "base", "best"].forEach((c) => { scenarios[c] = metrics(...buildFlows(items, h, scenarioAmounts(items, c)), r); });
    const [c, b] = buildFlows(items, h, scenarioAmounts(items, "base"));
    const df = discountFactors(r, h), net = b.map((x, i) => x - c[i]);
    let cum = 0, cumD = 0;
    const yearly = net.map((v, y) => { cum += v; cumD += v * df[y]; return { year: y, costs: c[y], benefits: b[y], net: v, discountFactor: df[y], discountedNet: v * df[y], cumulativeNet: cum, cumulativeDiscountedNet: cumD }; });
    return {
      id: alt.id, name: alt.name, metrics: scenarios.base, yearly, scenarios,
      sensitivity: sensitivity(items, h, r), monteCarlo: monteCarlo(items, h, r, cfg.monteCarloRuns, cfg.seed),
      economicImpact: economicImpact(scenarios.base, cfg.economicImpact), qualitative: qualitativeScore(alt.qualitative),
      dataQuality: dataQuality(items, h, r), postReview: postReview(net, alt.actuals), items,
    };
  }
  function verdict(res) {
    const n = res.metrics.npv, p = res.monteCarlo.probPositiveNpv;
    if (n > 0 && p >= 0.8) return "Strong go";
    if (n > 0 && p >= 0.6) return "Go, with risk controls";
    if (n > 0) return "Marginal. Reduce uncertainty first";
    if (p >= 0.4) return "Unlikely to pay off. Rework the plan";
    return "No go";
  }
  const fmt = (v) => Math.round(v).toLocaleString("en-US");
  function recommend(results, cur) {
    const key = (x) => [x.metrics.npv > 0 ? 1 : 0, x.monteCarlo.probPositiveNpv >= 0.6 ? 1 : 0, x.metrics.npv];
    const ranked = results.slice().sort((a, b) => { const ka = key(a), kb = key(b); for (let i = 0; i < 3; i++) if (ka[i] !== kb[i]) return kb[i] - ka[i]; return 0; });
    const top = ranked[0], m = top.metrics, mc = top.monteCarlo, lines = [];
    if (m.npv <= 0) lines.push(`None of the options pays back at this discount rate. Best is '${top.name}' with NPV ${cur} ${fmt(m.npv)}.`);
    else lines.push(`Pick '${top.name}'. It returns ${cur} ${fmt(m.npv)} in today's money (ROI ${m.roiPct.toFixed(0)}%, BCR ${m.bcr.toFixed(2)}).`);
    lines.push(`There is a ${(mc.probPositiveNpv * 100).toFixed(0)}% chance it makes money, based on ${mc.runs.toLocaleString("en-US")} simulations.`);
    if (top.sensitivity.length) lines.push(`The input that matters most is '${top.sensitivity[0].label}'. Nail that number down before you commit.`);
    if (m.paybackYears !== null) lines.push(`Payback in about ${m.paybackYears.toFixed(1)} years.`);
    return { bestId: top.id, ranking: ranked.map((r) => ({ id: r.id, name: r.name, npv: r.metrics.npv, verdict: verdict(r) })), summary: lines.join(" ") };
  }
  function analyze(payload) {
    const cfg = normalize(payload);
    const results = cfg.alternatives.map((a) => analyzeAlternative(a, cfg));
    results.forEach((r) => { r.verdict = verdict(r); });
    return { name: cfg.name, currency: cfg.currency, horizonYears: cfg.horizonYears, discountRate: cfg.discountRate, assumptions: cfg.assumptions, economicImpactSettings: cfg.economicImpact, alternatives: results, recommendation: recommend(results, cfg.currency) };
  }
  function ruleSummary(result) {
    const cur = result.currency, lines = [result.recommendation.summary, ""];
    result.alternatives.forEach((a) => {
      const m = a.metrics, mc = a.monteCarlo, s = a.scenarios;
      lines.push(`${a.name}: ${a.verdict}. NPV ${cur} ${fmt(m.npv)}, worst case ${cur} ${fmt(s.worst.npv)}, best case ${cur} ${fmt(s.best.npv)}. 80% of simulations land between ${cur} ${fmt(mc.p10Npv)} and ${cur} ${fmt(mc.p90Npv)}.`);
      a.dataQuality.warnings.forEach((w) => lines.push(`  Data check: ${w}`));
    });
    return lines.join("\n");
  }

  // ------------------------------------------------------------------ Leads: fields + parsing
  const FIELDS = {
    name: ["Buyer name", ["name", "full name", "contact", "contact name", "buyer", "lead name", "client"]],
    firstName: ["First name", ["first name", "firstname", "first", "fname", "given name"]],
    lastName: ["Last name", ["last name", "lastname", "last", "lname", "surname", "family name"]],
    email: ["Email", ["email", "e-mail", "email address", "primary email"]],
    phone: ["Phone", ["phone", "mobile", "cell", "phone number", "primary phone", "telephone"]],
    source: ["Lead source", ["source", "lead source", "channel", "origin", "how did you hear"]],
    financing: ["Pre-approval / financing", ["pre-approval", "preapproval", "pre approved", "preapproved", "pre-approved", "mortgage status", "financing", "finance status", "loan status", "lender status", "mortgage"]],
    budget: ["Budget / price", ["budget", "price range", "max price", "price", "price max", "purchase price", "target price", "budget max"]],
    timeline: ["Timeline to buy", ["timeline", "timeframe", "time frame", "move date", "when", "buying timeline", "purchase timeframe", "move timeline", "target move"]],
    moveReason: ["Reason for moving", ["reason", "reason for moving", "move reason", "motivation", "why moving", "buying reason"]],
    lastActivity: ["Last activity date", ["last activity", "last contact", "last touch", "last contacted", "last engagement", "last active", "last seen", "last login", "updated"]],
    showings: ["Showings attended", ["showings", "showings attended", "tours", "homes toured", "home tours", "visits attended", "appointments"]],
    savedHomes: ["Saved / favorited homes", ["saved homes", "favorites", "favorited", "saved listings", "saved properties", "likes"]],
    siteVisits: ["Website visits / email opens", ["site visits", "website visits", "visits", "sessions", "email opens", "opens", "engagement", "page views", "property views"]],
    homeToSell: ["Has a home to sell", ["home to sell", "needs to sell", "selling home", "contingent", "current home", "has home to sell"]],
    firstTimeBuyer: ["First-time buyer", ["first time buyer", "first-time buyer", "first time", "ftb"]],
    created: ["Lead created date", ["created", "created date", "date created", "lead date", "registered", "sign up date", "date added"]],
    agent: ["Assigned agent", ["agent", "assigned agent", "assigned to", "owner", "lead owner", "realtor"]],
  };
  const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

  function guessMapping(headers) {
    const normed = headers.map((h) => [h, norm(h)]);
    const used = new Set(), mapping = {};
    const pairs = [];
    Object.entries(FIELDS).forEach(([f, [, syns]]) => syns.forEach((s) => pairs.push([f, norm(s)])));
    pairs.sort((a, b) => b[1].length - a[1].length);
    [true, false].forEach((exact) => {
      pairs.forEach(([field, s]) => {
        if (mapping[field]) return;
        for (const [h, n] of normed) {
          if (used.has(h)) continue;
          const hit = exact ? n === s : s.length > 3 && ` ${n} `.includes(` ${s} `);
          if (hit) { mapping[field] = h; used.add(h); break; }
        }
      });
    });
    const out = {};
    Object.keys(FIELDS).forEach((f) => { out[f] = mapping[f] || null; });
    return out;
  }

  function parseMoney(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === "number") return v > 0 ? v : null;
    const s = String(v).toLowerCase().replace(/,/g, "").replace(/\$/g, "").trim();
    if (!s) return null;
    const suffixAll = /m\s*$/.test(s) ? "m" : /k\s*$/.test(s) ? "k" : "";
    const vals = [];
    for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*([km]?)/g)) {
      let x = parseFloat(m[1]);
      const suf = m[2] || suffixAll;
      if (suf === "k") x *= 1000; else if (suf === "m") x *= 1e6; else if (x < 10000 && suffixAll === "") x *= x >= 50 ? 1000 : 1;
      vals.push(x);
    }
    const ok = vals.filter((x) => x >= 10000).slice(0, 2);
    return ok.length ? sum(ok) / ok.length : null;
  }
  function parseInt0(v) {
    if (v === null || v === undefined || v === "") return 0;
    const n = Number(String(v).replace(/,/g, "").trim());
    if (isFinite(n)) return Math.max(0, Math.trunc(n));
    const m = String(v).match(/\d+/);
    return m ? parseInt(m[0], 10) : 0;
  }
  // Dates as {y,m,d} day numbers (UTC) so time zones never shift them.
  const dayNum = (y, m, d) => Math.floor(Date.UTC(y, m - 1, d) / 86400000);
  const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  function valid(y, m, d) { return m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 1900 && y <= 2100; }
  function parseDate(v) {
    if (v === null || v === undefined || v === "") return null;
    if (typeof v === "number") return v > 20000 && v < 80000 ? dayNum(1899, 12, 30) + Math.trunc(v) : null;
    let s = String(v).trim();
    if (/^\d{5}(\.\d+)?$/.test(s)) return parseDate(parseFloat(s));
    s = s.replace(/(\.\d+)?(Z|[+-]\d\d:?\d\d)$/, "");
    let m;
    if ((m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ]\d{1,2}:\d{2}(?::\d{2})?)?$/))) { if (valid(+m[1], +m[2], +m[3])) return dayNum(+m[1], +m[2], +m[3]); }
    if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(?: \d{1,2}:\d{2})?$/))) { let y = +m[3]; if (y < 100) y += y < 69 ? 2000 : 1900; if (valid(y, +m[1], +m[2])) return dayNum(y, +m[1], +m[2]); }
    if ((m = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/))) { if (valid(+m[3], +m[1], +m[2])) return dayNum(+m[3], +m[1], +m[2]); if (valid(+m[3], +m[2], +m[1])) return dayNum(+m[3], +m[2], +m[1]); }
    if ((m = s.match(/^([A-Za-z]{3})[a-z]*\.? (\d{1,2}),? (\d{4})$/)) && MONTHS[m[1].toLowerCase()]) return dayNum(+m[3], MONTHS[m[1].toLowerCase()], +m[2]);
    if ((m = s.match(/^(\d{1,2}) ([A-Za-z]{3})[a-z]* (\d{4})$/)) && MONTHS[m[2].toLowerCase()]) return dayNum(+m[3], MONTHS[m[2].toLowerCase()], +m[1]);
    return null;
  }
  const isoDay = (n) => (n === null ? null : new Date(n * 86400000).toISOString().slice(0, 10));
  function parseYes(v) {
    if (v === null || v === undefined || v === "") return null;
    const s = norm(v);
    if (["y", "yes", "true", "1", "contingent", "needs to sell", "must sell"].includes(s)) return true;
    if (["n", "no", "false", "0", "none", "already sold", "sold", "renting", "renter"].includes(s)) return false;
    return null;
  }
  function parseFinancing(v) {
    const s = norm(v);
    if (!s) return "unknown";
    if (s.includes("cash")) return "cash";
    if (["no", "n", "none", "false", "not started"].includes(s) || /\b(not|no|needs?|haven t|hasn t|without)\b/.test(s)) return "none";
    if (["progress", "pending", "applied", "process", "working", "submitted", "review", "started"].some((k) => s.includes(k))) return "in_progress";
    if (["approved", "approval", "yes", "qualified", "letter"].some((k) => s.includes(k)) || s === "y" || s === "true") return "preapproved";
    return "unknown";
  }
  function parseTimelineDays(v) {
    if (v === null || v === undefined || v === "") return null;
    if (typeof v === "number") return Math.trunc(v);
    const s = norm(v);
    if (!s) return null;
    if (["asap", "immediately", "now", "urgent", "this month", "right away"].some((k) => s.includes(k))) return 14;
    if (["just looking", "browsing", "curious", "not sure", "unsure", "someday", "no rush", "unknown"].some((k) => s.includes(k))) return 365;
    const d = parseDate(v);
    if (d !== null) return { date: d };
    const nums = (s.match(/\d+(?:\.\d+)?/g) || []).map(Number);
    if (!nums.length) return s.includes("year") ? 365 : s.includes("month") ? 30 : null;
    const n = nums.length === 1 ? nums[0] : (nums[0] + nums[1]) / 2;
    if (s.includes("day")) return Math.trunc(n);
    if (s.includes("week") || /\bwk/.test(s)) return Math.trunc(n * 7);
    if (s.includes("year") || /\byr/.test(s)) return Math.trunc(n * 365);
    return Math.trunc(n * 30);
  }
  const STRONG = ["relocat", "job", "transfer", "lease", "rent end", "divorce", "baby", "sold", "closing", "estate", "military", "pcs", "school year", "new job", "retire"];
  const MODERATE = ["family", "upsiz", "downsiz", "bigger", "smaller", "invest", "first home", "first time", "school", "commute", "married", "wedding"];
  const WEAK = ["just looking", "browsing", "curious", "someday", "dream", "not sure"];
  function reasonStrength(v) {
    const s = norm(v);
    if (!s) return "unknown";
    if (WEAK.some((k) => s.includes(k))) return "weak";
    if (STRONG.some((k) => s.includes(k))) return "strong";
    return "moderate";
  }

  function mapRows(rows, mapping) {
    if (!Array.isArray(rows)) throw new ValidationError("rows must be a list");
    if (rows.length > 5000) throw new ValidationError("Up to 5000 leads per run");
    if (!rows.length) return [];
    mapping = mapping && Object.values(mapping).some(Boolean) ? mapping : guessMapping(Object.keys(rows[0]));
    const get = (row, f) => { const c = mapping[f]; let v = c ? row[c] : null; return typeof v === "string" ? v.trim() : v; };
    return rows.map((row, i) => {
      const name = get(row, "name") || [get(row, "firstName"), get(row, "lastName")].filter(Boolean).join(" ") || get(row, "email") || `Lead ${i + 1}`;
      const tl = get(row, "timeline");
      return {
        row: i + 1, name: String(name).slice(0, 120), email: String(get(row, "email") || "").slice(0, 160), phone: String(get(row, "phone") || "").slice(0, 40),
        source: String(get(row, "source") || "Unknown").slice(0, 60) || "Unknown", agent: String(get(row, "agent") || "").slice(0, 60),
        financingRaw: String(get(row, "financing") || "").slice(0, 60), financing: parseFinancing(get(row, "financing")),
        budget: parseMoney(get(row, "budget")), timelineRaw: String(tl || "").slice(0, 60), timelineDays: parseTimelineDays(tl),
        moveReason: String(get(row, "moveReason") || "").slice(0, 120), reasonStrength: reasonStrength(get(row, "moveReason")),
        lastActivity: parseDate(get(row, "lastActivity")), created: parseDate(get(row, "created")),
        showings: parseInt0(get(row, "showings")), savedHomes: parseInt0(get(row, "savedHomes")), siteVisits: parseInt0(get(row, "siteVisits")),
        homeToSell: parseYes(get(row, "homeToSell")), firstTimeBuyer: parseYes(get(row, "firstTimeBuyer")),
      };
    });
  }

  // ------------------------------------------------------------------ Leads: scoring
  const DEFAULTS = {
    commissionRate: 0.025, defaultPrice: 400000, closeRate: { hot: 0.3, warm: 0.12, nurture: 0.04 }, listMonths: 3,
    manualHoursPerLeadMonth: { hot: 2, warm: 1, nurture: 0.5 }, followUpCoverage: { hot: 0.9, warm: 0.5, nurture: 0.2 }, hourlyValue: 50,
    setupCost: 5000, monthlyToolCost: 300, hoursSavedPct: 0.6, conversionLift: { hot: 0.05, warm: 0.15, nurture: 0.3 }, horizonYears: 3, discountRate: 0.1,
  };
  const SEGMENTS = ["hot", "warm", "nurture"];
  const SEG_LABEL = { hot: "Hot (0-30 days)", warm: "Warm (31-90 days)", nurture: "Nurture (90+ days)" };
  const NEXT = { hot: "Call today. Book a showing this week.", warm: "Check in weekly. Send new listings that match.", nurture: "Monthly drip: market updates and a pre-approval nudge." };

  function mergeSettings(s) {
    const out = JSON.parse(JSON.stringify(DEFAULTS));
    Object.entries(s || {}).forEach(([k, v]) => {
      if (!(k in out)) return;
      if (typeof out[k] === "object" && v && typeof v === "object") SEGMENTS.forEach((g) => { if (v[g] !== undefined && v[g] !== "" && v[g] !== null) out[k][g] = Number(v[g]); });
      else if (v !== null && v !== "" && v !== undefined) out[k] = Number(v);
    });
    if (out.commissionRate > 1) out.commissionRate /= 100;
    if (out.discountRate > 1) out.discountRate /= 100;
    out.horizonYears = Math.trunc(clamp(out.horizonYears, 1, 10));
    out.listMonths = Math.max(0.25, out.listMonths);
    return out;
  }

  function scoreLead(lead, asOf) {
    const pts = [];
    pts.push({ cash: ["Cash buyer", 25], preapproved: ["Pre-approved", 25], in_progress: ["Pre-approval in progress", 12], none: ["Not pre-approved", 0], unknown: ["Financing unknown", 4] }[lead.financing]);
    if (lead.budget) pts.push(["Has a budget", 8]);
    let t = lead.timelineDays;
    if (t && typeof t === "object") { t = Math.max(0, t.date - asOf); lead.timelineDays = t; }
    if (t === null) pts.push(["No timeline given", 4]);
    else if (t <= 30) pts.push([`Timeline: ${lead.timelineRaw || t + " days"}`, 22]);
    else if (t <= 90) pts.push(["Wants to buy in 1-3 months", 16]);
    else if (t <= 180) pts.push(["Wants to buy in 3-6 months", 9]);
    else if (t <= 365) pts.push(["Buying in 6-12 months", 4]);
    else pts.push(["Buying in 12+ months", 0]);
    pts.push({ strong: [`Strong reason to move (${lead.moveReason})`, 15], moderate: ["Moderate reason to move", 8], weak: ["Just looking", 1], unknown: ["Reason to move unknown", 4] }[lead.reasonStrength]);
    const sh = lead.showings;
    if (sh) pts.push([`${sh} showing${sh !== 1 ? "s" : ""} attended`, sh >= 3 ? 12 : sh === 2 ? 9 : 6]);
    const idle = lead.lastActivity === null ? null : asOf - lead.lastActivity;
    lead.daysSinceActivity = idle;
    if (idle === null) pts.push(["No activity date", 3]);
    else if (idle <= 3) pts.push(["Active in the last 3 days", 13]);
    else if (idle <= 7) pts.push(["Active this week", 10]);
    else if (idle <= 14) pts.push(["Active in the last 2 weeks", 7]);
    else if (idle <= 30) pts.push(["Active this month", 4]);
    else if (idle <= 60) pts.push(["Quiet for 1-2 months", 1]);
    else pts.push([`Gone quiet (${idle} days)`, 0]);
    const online = lead.savedHomes + lead.siteVisits / 3;
    if (online) pts.push(["Saving homes / visiting site", Math.min(5, Math.round(online))]);
    if (lead.homeToSell === true) pts.push(["Must sell a home first", -6]);
    const score = clamp(sum(pts.map((p) => p[1])), 0, 100);
    let days = t !== null ? t : 180;
    if (score >= 75) days *= 0.5; else if (score >= 60) days *= 0.75; else if (score < 35) days = days * 1.5 + 60;
    if ((lead.financing === "none" || lead.financing === "unknown") && days < 45) days = 45;
    if (idle !== null && idle > 60) days += 90;
    if (lead.homeToSell === true) days += 30;
    days = roundHalfEven(days); // same rounding as Python's round()
    const segment = days <= 30 ? "hot" : days <= 90 ? "warm" : "nurture";
    const reasons = pts.slice().sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).filter((p) => p[1] !== 0).slice(0, 4).map((p) => p[0]);
    const risks = pts.filter((p) => p[1] <= 1 && p[0] !== "Has a budget").map((p) => p[0]).slice(0, 3);
    return Object.assign({}, lead, { readiness: score, estDaysToBuy: days, segment, reasons, risks, nextAction: idle && idle > 60 ? "Re-engage: they went quiet. Send a short personal check-in." : NEXT[segment] });
  }

  function median(a) { const s = a.slice().sort((x, y) => x - y), m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }

  function summarize(scored) {
    const segs = {};
    SEGMENTS.forEach((g) => {
      const grp = scored.filter((s) => s.segment === g), n = grp.length;
      segs[g] = {
        label: SEG_LABEL[g], count: n, volume: sum(grp.map((s) => s.budgetUsed)),
        avgReadiness: n ? Math.round(sum(grp.map((s) => s.readiness)) / n * 10) / 10 : 0,
        avgCloseProbability: n ? sum(grp.map((s) => s.closeProbability)) / n : 0,
        expectedDeals: sum(grp.map((s) => s.closeProbability)), expectedCommission: sum(grp.map((s) => s.expectedCommission)),
        avgCommissionIfClosed: n ? sum(grp.map((s) => s.commissionIfClosed)) / n : 0, nextAction: NEXT[g],
      };
    });
    const src = {};
    scored.forEach((s) => { const x = src[s.source] = src[s.source] || { leads: 0, hot: 0, expectedCommission: 0 }; x.leads++; if (s.segment === "hot") x.hot++; x.expectedCommission += s.expectedCommission; });
    const n = scored.length, pct = (f) => (n ? Math.round(100 * scored.filter(f).length / n) : 0);
    const comp = {
      financing: pct((s) => s.financing !== "unknown"), budget: pct((s) => !s.budgetEstimated), timeline: pct((s) => s.timelineDays !== null),
      moveReason: pct((s) => s.reasonStrength !== "unknown"), lastActivity: pct((s) => s.lastActivity !== null),
    };
    const labels = { financing: "financing status", budget: "budget (median price used)", timeline: "timeline", moveReason: "reason for moving", lastActivity: "activity date" };
    return {
      totalLeads: n, segments: segs, totalVolume: sum(scored.map((s) => s.budgetUsed)), totalExpectedCommission: sum(scored.map((s) => s.expectedCommission)),
      expectedDeals: sum(scored.map((s) => s.closeProbability)), goneQuiet: scored.filter((s) => (s.daysSinceActivity || 0) > 60).length,
      notPreapproved: scored.filter((s) => s.financing === "none" || s.financing === "unknown").length,
      sources: Object.entries(src).map(([k, v]) => Object.assign({ source: k }, v)).sort((a, b) => b.expectedCommission - a.expectedCommission),
      dataCompleteness: comp, dataGaps: Object.entries(comp).filter(([, v]) => v < 80).map(([k, v]) => `${100 - v}% of leads have no ${labels[k]}.`),
    };
  }

  function automationRoi(p, st) {
    const annualize = 12 / st.listMonths, monthsWorked = { hot: 1, warm: 3, nurture: 6 };
    const rows = SEGMENTS.map((g) => {
      const s = p.segments[g], leadsYear = s.count * annualize;
      const manualHours = leadsYear * st.manualHoursPerLeadMonth[g] * monthsWorked[g] * st.followUpCoverage[g];
      const hoursSaved = manualHours * st.hoursSavedPct, baseDeals = s.expectedDeals * annualize, extraDeals = baseDeals * st.conversionLift[g];
      const extraComm = extraDeals * s.avgCommissionIfClosed;
      return { segment: g, label: SEG_LABEL[g], leadsPerYear: leadsYear, manualHoursPerYear: manualHours, manualCostPerYear: manualHours * st.hourlyValue, hoursSavedPerYear: hoursSaved,
        timeValueSavedPerYear: hoursSaved * st.hourlyValue, baseDealsPerYear: baseDeals, extraDealsPerYear: extraDeals, extraCommissionPerYear: extraComm, totalGainPerYear: extraComm + hoursSaved * st.hourlyValue };
    });
    const tools = st.monthlyToolCost * 12, total = sum(rows.map((r) => r.leadsPerYear)) || 1;
    rows.forEach((r) => {
      const share = r.leadsPerYear / total;
      r.costSharePerYear = tools * share; r.setupShare = st.setupCost * share;
      const fy = r.costSharePerYear + r.setupShare;
      r.firstYearRoiPct = fy ? (r.totalGainPerYear - fy) / fy * 100 : null;
    });
    const H = st.horizonYears;
    const items = [
      { label: "Automation setup", type: "cost", category: "financial", low: st.setupCost, base: st.setupCost, high: st.setupCost * 1.3, startYear: 0, endYear: 0, source: "Agency package price, +30% buffer" },
      { label: "CRM / texting / AI tools", type: "cost", category: "financial", low: tools * 0.8, base: tools, high: tools * 1.4, startYear: 1, endYear: H, source: "Monthly tool cost x 12" },
    ];
    rows.forEach((r) => {
      if (r.extraCommissionPerYear > 0) {
        const v = r.extraCommissionPerYear;
        items.push({ label: `Extra commission: ${r.label}`, type: "benefit", category: "market", low: v * 0.3, base: v, high: v * 1.5, startYear: 1, endYear: H, rampYears: r.segment === "nurture" ? 1 : 0, source: `${r.extraDealsPerYear.toFixed(1)} extra deals/yr from lead scores` });
      }
    });
    const tv = sum(rows.map((r) => r.timeValueSavedPerYear));
    if (tv > 0) items.push({ label: "Agent time saved", type: "benefit", category: "operational", low: tv * 0.6, base: tv, high: tv * 1.2, startYear: 1, endYear: H, source: `${fmt(sum(rows.map((r) => r.hoursSavedPerYear)))} hrs/yr x $${st.hourlyValue.toFixed(0)}` });
    const pc = (x) => (x * 100).toFixed(0);
    const payload = {
      name: "Automate buyer lead follow-up", currency: "USD", horizonYears: H, discountRate: st.discountRate, monteCarloRuns: 5000,
      assumptions: `Lead list covers ${st.listMonths} months, scaled to a year. Commission ${(st.commissionRate * 100).toFixed(2)}%. Automation lifts close rates by ${pc(st.conversionLift.hot)}% (hot), ${pc(st.conversionLift.warm)}% (warm), ${pc(st.conversionLift.nurture)}% (nurture) and saves ${pc(st.hoursSavedPct)}% of manual follow-up time valued at $${st.hourlyValue.toFixed(0)}/hr.`,
      economicImpact: { enabled: false, indirectMultiplier: 0.4, inducedMultiplier: 0.25, localSpendShare: 0.5 },
      alternatives: [{ id: "alt1", name: "Automate follow-up", items, qualitative: [{ factor: "Speed to lead", weight: 3, score: 5 }, { factor: "Agent burnout", weight: 2, score: 4 }] }],
    };
    const alt = analyze(payload).alternatives[0];
    return {
      segments: rows,
      totals: { extraDealsPerYear: sum(rows.map((r) => r.extraDealsPerYear)), extraCommissionPerYear: sum(rows.map((r) => r.extraCommissionPerYear)), hoursSavedPerYear: sum(rows.map((r) => r.hoursSavedPerYear)), timeValueSavedPerYear: tv, yearlyToolCost: tools, setupCost: st.setupCost },
      cba: { npv: alt.metrics.npv, roiPct: alt.metrics.roiPct, bcr: alt.metrics.bcr, paybackYears: alt.metrics.paybackYears, probPositiveNpv: alt.monteCarlo.probPositiveNpv, p10Npv: alt.monteCarlo.p10Npv, p90Npv: alt.monteCarlo.p90Npv, verdict: alt.verdict, topDriver: alt.sensitivity.length ? alt.sensitivity[0].label : null },
      cbaPayload: payload,
    };
  }

  function scoreAll(payload) {
    const rows = payload.rows || payload.leads;
    if (!Array.isArray(rows) || !rows.length) throw new ValidationError("Send at least one lead in 'rows'");
    const today = new Date();
    const asOf = parseDate(payload.asOf) ?? dayNum(today.getFullYear(), today.getMonth() + 1, today.getDate());
    const st = mergeSettings(payload.settings);
    const leads = mapRows(rows, payload.mapping);
    const budgets = leads.map((l) => l.budget).filter(Boolean);
    const fallback = budgets.length ? median(budgets) : st.defaultPrice;
    const scored = leads.map((l) => {
      const s = scoreLead(l, asOf), price = s.budget || fallback;
      s.closeProbability = Math.round(Math.min(0.95, st.closeRate[s.segment] * (0.5 + s.readiness / 100)) * 10000) / 10000;
      s.commissionIfClosed = price * st.commissionRate;
      s.expectedCommission = s.commissionIfClosed * s.closeProbability;
      s.budgetUsed = price; s.budgetEstimated = s.budget === null;
      return s;
    });
    scored.sort((a, b) => SEGMENTS.indexOf(a.segment) - SEGMENTS.indexOf(b.segment) || b.readiness - a.readiness || a.estDaysToBuy - b.estDaysToBuy);
    scored.forEach((s, i) => { s.rank = i + 1; s.lastActivity = isoDay(s.lastActivity); s.created = isoDay(s.created); });
    const pipeline = summarize(scored);
    return { asOf: isoDay(asOf), settings: st, leads: scored, pipeline, automation: automationRoi(pipeline, st) };
  }

  // ------------------------------------------------------------------ local API router
  function handle(path, method, body) {
    const fields = Object.entries(FIELDS).map(([key, [label]]) => ({ key, label }));
    if (path.startsWith("/api/health")) return [200, { status: "ok", storage: false, openai: false, mode: "browser" }];
    if (path.startsWith("/api/leads/fields")) return [200, method === "GET" ? { fields } : { fields, mapping: guessMapping((body.headers || []).map(String)) }];
    try {
      if (path.startsWith("/api/leads/score")) return [200, scoreAll(body)];
      if (path.startsWith("/api/analyze")) return [200, analyze(body)];
      if (path.startsWith("/api/summary")) return [200, { summary: ruleSummary(analyze(body)), source: "rules" }];
    } catch (e) {
      if (e instanceof ValidationError) return [400, { error: e.message }];
      throw e;
    }
    return [501, { error: "Saving is off in the demo." }];
  }

  const api = { analyze, scoreAll, guessMapping, parseMoney, parseDate, parseFinancing, parseTimelineDays, handle, ValidationError };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.CBAEngine = api;

  // In a browser demo, answer /api/* calls in-page instead of going to a server.
  if (typeof window !== "undefined" && window.CBA_BROWSER_MODE) {
    const realFetch = window.fetch.bind(window);
    window.fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.url;
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      if (!path.startsWith("/api/")) return realFetch(input, init);
      let body = {};
      try { body = init.body ? JSON.parse(init.body) : {}; } catch { body = {}; }
      const [status, data] = handle(path, (init.method || "GET").toUpperCase(), body);
      return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    };
  }
})(typeof window !== "undefined" ? window : globalThis);
