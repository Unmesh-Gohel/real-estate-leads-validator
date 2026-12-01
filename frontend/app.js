/* Cost Benefit Analyzer front end. Talks to the Azure Functions API at /api. */
(() => {
  "use strict";

  const API = window.CBA_API_BASE || "/api";
  const $ = (id) => document.getElementById(id);
  const CATS = ["financial", "operational", "market", "hr", "other"];
  const CAT_LABEL = { financial: "Financial", operational: "Operational", market: "Market", hr: "HR", other: "Other" };

  let state = blankState();
  let activeAlt = 0;
  let lastResult = null;
  let charts = {};
  let features = { storage: false, openai: false };

  // ---------------------------------------------------------------- state
  function blankItem(type) {
    return { label: "", type, category: type === "cost" ? "financial" : "operational", low: "", base: "", high: "", startYear: type === "cost" ? 0 : 1, endYear: type === "cost" ? 0 : 3, growth: 0, rampYears: 0, source: "" };
  }
  function blankAlt(n) {
    return { id: "alt" + Date.now().toString(36) + n, name: "Option " + n, items: [blankItem("cost"), blankItem("benefit")], qualitative: [], actuals: {} };
  }
  function blankState() {
    return {
      name: "", currency: "USD", horizonYears: 3, discountRate: 0.1, monteCarloRuns: 5000, assumptions: "",
      economicImpact: { enabled: true, indirectMultiplier: 0.4, inducedMultiplier: 0.25, localSpendShare: 0.5 },
      alternatives: [blankAlt(1)],
    };
  }

  // ---------------------------------------------------------------- formatting
  function money(v, compact) {
    if (v === null || v === undefined || isNaN(v)) return "n/a";
    const cur = (state.currency || "USD").toUpperCase();
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency", currency: cur, maximumFractionDigits: compact && Math.abs(v) >= 10000 ? 1 : 0,
        notation: compact && Math.abs(v) >= 10000 ? "compact" : "standard",
      }).format(v);
    } catch { return cur + " " + Math.round(v).toLocaleString(); }
  }
  const pct = (v, d = 0) => (v === null || v === undefined || isNaN(v) ? "n/a" : v.toFixed(d) + "%");
  const yrs = (v) => (v === null || v === undefined ? "Not within horizon" : v.toFixed(1) + " yrs");
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const verdictClass = (v) => (/^Strong|^Go/.test(v) ? "good" : /^Marginal/.test(v) ? "warn" : "bad");
  const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

  // ---------------------------------------------------------------- setup form <-> state
  function writeSetup() {
    $("name").value = state.name;
    $("currency").value = state.currency;
    $("horizon").value = state.horizonYears;
    $("rate").value = +(state.discountRate * 100).toFixed(2);
    $("runs").value = state.monteCarloRuns;
    $("assumptions").value = state.assumptions || "";
    const e = state.economicImpact;
    $("ecoOn").checked = !!e.enabled;
    $("ecoLocal").value = e.localSpendShare;
    $("ecoIndirect").value = e.indirectMultiplier;
    $("ecoInduced").value = e.inducedMultiplier;
  }
  function readSetup() {
    state.name = $("name").value;
    state.currency = ($("currency").value || "USD").toUpperCase();
    state.horizonYears = +$("horizon").value || 3;
    state.discountRate = (+$("rate").value || 0) / 100;
    state.monteCarloRuns = +$("runs").value || 5000;
    state.assumptions = $("assumptions").value;
    state.economicImpact = {
      enabled: $("ecoOn").checked,
      localSpendShare: +$("ecoLocal").value,
      indirectMultiplier: +$("ecoIndirect").value,
      inducedMultiplier: +$("ecoInduced").value,
    };
  }

  // ---------------------------------------------------------------- alternatives editor
  function renderTabs() {
    $("altTabs").innerHTML = state.alternatives
      .map((a, i) => `<button class="tab" role="tab" aria-selected="${i === activeAlt}" data-i="${i}">${esc(a.name || "Option " + (i + 1))}</button>`)
      .join("");
  }

  function itemRow(it, i) {
    const opt = (vals, cur, labels) => vals.map((v) => `<option value="${v}" ${v === cur ? "selected" : ""}>${labels ? labels[v] : v}</option>`).join("");
    return `<tr class="is-${it.type}" data-i="${i}">
      <td><input data-f="label" value="${esc(it.label)}" placeholder="e.g. Staff hours saved" aria-label="Label"></td>
      <td><select data-f="type" aria-label="Type">${opt(["cost", "benefit"], it.type, { cost: "Cost", benefit: "Benefit" })}</select></td>
      <td><select data-f="category" aria-label="Data type">${opt(CATS, it.category, CAT_LABEL)}</select></td>
      <td><input data-f="low" type="number" min="0" value="${it.low}" aria-label="Low"></td>
      <td><input data-f="base" type="number" min="0" value="${it.base}" aria-label="Likely"></td>
      <td><input data-f="high" type="number" min="0" value="${it.high}" aria-label="High"></td>
      <td><input data-f="startYear" type="number" min="0" value="${it.startYear}" aria-label="From year"></td>
      <td><input data-f="endYear" type="number" min="0" value="${it.endYear}" aria-label="To year"></td>
      <td><input data-f="growth" type="number" step="1" value="${+((it.growth || 0) * 100).toFixed(2)}" aria-label="Growth % per year"></td>
      <td><input data-f="rampYears" type="number" min="0" value="${it.rampYears || 0}" aria-label="Ramp-up years"></td>
      <td><input data-f="source" value="${esc(it.source)}" placeholder="Where is this from?" aria-label="Source"></td>
      <td><button class="icon ghost" data-del="${i}" title="Remove line" aria-label="Remove line">&times;</button></td>
    </tr>`;
  }

  function renderAltEditor() {
    const a = state.alternatives[activeAlt];
    const H = state.horizonYears;
    const qualRows = a.qualitative.map((q, i) => `<tr data-q="${i}">
        <td><input data-qf="factor" value="${esc(q.factor)}" aria-label="Factor"></td>
        <td><input data-qf="weight" type="number" min="0" max="5" value="${q.weight}" aria-label="Weight"></td>
        <td><input data-qf="score" type="number" min="0" max="5" value="${q.score}" aria-label="Score"></td>
        <td><button class="icon ghost" data-qdel="${i}" aria-label="Remove factor">&times;</button></td></tr>`).join("");
    const actualCells = Array.from({ length: H + 1 }, (_, y) =>
      `<label>Year ${y}<input data-actual="${y}" type="number" value="${a.actuals?.[y] ?? ""}" placeholder="actual net"></label>`).join("");

    $("altEditor").innerHTML = `
      <div class="alt-head">
        <label>Option name<input id="altName" value="${esc(a.name)}"></label>
        <button class="ghost" id="btnDupAlt">Duplicate</button>
        <button class="ghost" id="btnDelAlt" ${state.alternatives.length < 2 ? "disabled" : ""}>Delete option</button>
      </div>
      <div class="table-wrap">
        <table class="items">
          <thead><tr>
            <th class="w-label">Line item</th><th>Type</th><th>Data type</th>
            <th class="w-num">Low</th><th class="w-num">Likely</th><th class="w-num">High</th>
            <th class="w-yr">From yr</th><th class="w-yr">To yr</th><th class="w-yr">Growth %</th><th class="w-yr">Ramp yrs</th>
            <th class="w-src">Source</th><th></th>
          </tr></thead>
          <tbody id="itemsBody">${a.items.map(itemRow).join("")}</tbody>
        </table>
      </div>
      <div class="row-actions">
        <button class="ghost" id="btnAddCost">+ Cost</button>
        <button class="ghost" id="btnAddBenefit">+ Benefit</button>
        <span class="muted small">Amounts are per year. Year 0 is today (upfront). Ramp yrs phases benefits in for slow adoption.</span>
      </div>

      <h3 class="subhead">Things you can't price (qualitative)</h3>
      <p class="muted small">Weight 1 to 5 = how much it matters. Score 0 to 5 = how well this option does.</p>
      <div class="table-wrap"><table class="items" style="min-width:420px">
        <thead><tr><th>Factor</th><th class="w-num">Weight</th><th class="w-num">Score</th><th></th></tr></thead>
        <tbody id="qualBody">${qualRows}</tbody></table></div>
      <div class="row-actions"><button class="ghost" id="btnAddQual">+ Factor</button></div>

      <details ${Object.keys(a.actuals || {}).length ? "open" : ""}>
        <summary>Post-launch review: enter actual net results</summary>
        <p class="muted small">After launch, type what really happened (benefits minus costs) for each year. The tool compares it to the plan.</p>
        <div class="grid g4">${actualCells}</div>
      </details>`;
  }

  function onEditorInput(e) {
    const a = state.alternatives[activeAlt];
    const t = e.target;
    if (t.id === "altName") { a.name = t.value; renderTabs(); return; }
    const tr = t.closest("tr");
    if (t.dataset.f && tr) {
      const it = a.items[+tr.dataset.i];
      const f = t.dataset.f;
      if (f === "growth") it.growth = (+t.value || 0) / 100;
      else if (["low", "base", "high", "startYear", "endYear", "rampYears"].includes(f)) it[f] = t.value === "" ? "" : +t.value;
      else it[f] = t.value;
      if (f === "type") { tr.className = "is-" + t.value; }
      return;
    }
    if (t.dataset.qf && tr) {
      const q = a.qualitative[+tr.dataset.q];
      q[t.dataset.qf] = t.dataset.qf === "factor" ? t.value : +t.value;
      return;
    }
    if (t.dataset.actual !== undefined) {
      a.actuals = a.actuals || {};
      if (t.value === "") delete a.actuals[t.dataset.actual];
      else a.actuals[t.dataset.actual] = +t.value;
    }
  }

  function onEditorClick(e) {
    const a = state.alternatives[activeAlt];
    const t = e.target;
    if (t.dataset.del !== undefined) { a.items.splice(+t.dataset.del, 1); renderAltEditor(); }
    else if (t.dataset.qdel !== undefined) { a.qualitative.splice(+t.dataset.qdel, 1); renderAltEditor(); }
    else if (t.id === "btnAddCost") { a.items.push(blankItem("cost")); renderAltEditor(); }
    else if (t.id === "btnAddBenefit") { a.items.push(blankItem("benefit")); renderAltEditor(); }
    else if (t.id === "btnAddQual") { a.qualitative.push({ factor: "", weight: 3, score: 3 }); renderAltEditor(); }
    else if (t.id === "btnDupAlt") {
      const copy = JSON.parse(JSON.stringify(a));
      copy.id = "alt" + Date.now().toString(36);
      copy.name = a.name + " (copy)";
      copy.actuals = {};
      state.alternatives.push(copy);
      activeAlt = state.alternatives.length - 1;
      renderAll();
    } else if (t.id === "btnDelAlt" && state.alternatives.length > 1) {
      state.alternatives.splice(activeAlt, 1);
      activeAlt = Math.max(0, activeAlt - 1);
      renderAll();
    }
  }

  function renderAll() {
    writeSetup();
    renderTabs();
    renderAltEditor();
  }

  // ---------------------------------------------------------------- API
  async function api(path, opts = {}) {
    const res = await fetch(API + path, { headers: { "Content-Type": "application/json" }, ...opts });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  function payload() {
    readSetup();
    // Drop empty lines so a half-filled row doesn't block the run.
    const clean = JSON.parse(JSON.stringify(state));
    clean.alternatives.forEach((a) => {
      a.items = a.items.filter((it) => it.base !== "" && it.base !== null);
      a.qualitative = a.qualitative.filter((q) => q.factor);
    });
    return clean;
  }

  async function run() {
    const btn = $("btnRun");
    btn.disabled = true;
    $("status").textContent = "Running the numbers...";
    try {
      lastResult = await api("/analyze", { method: "POST", body: JSON.stringify(payload()) });
      renderResults();
      $("status").textContent = "";
      $("results").hidden = false;
      $("recommendation").scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (err) {
      $("status").textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  // ---------------------------------------------------------------- results
  function renderResults() {
    const r = lastResult;
    const rec = r.recommendation;
    const best = r.alternatives.find((a) => a.id === rec.bestId);
    $("recommendation").innerHTML = `
      <h2>Recommendation <span class="badge ${verdictClass(best.verdict)}">${esc(best.verdict)}</span></h2>
      <p>${esc(rec.summary)}</p>`;

    const rows = r.alternatives.map((a) => {
      const m = a.metrics, mc = a.monteCarlo;
      return `<tr class="${a.id === rec.bestId ? "best" : ""}">
        <td><strong>${esc(a.name)}</strong></td>
        <td>${money(m.npv)}</td>
        <td>${m.bcr == null ? "n/a" : m.bcr.toFixed(2)}</td>
        <td>${pct(m.roiPct)}</td>
        <td>${m.irr == null ? "n/a" : pct(m.irr * 100, 1)}</td>
        <td>${yrs(m.paybackYears)}</td>
        <td>${pct(mc.probPositiveNpv * 100)}</td>
        <td>${money(mc.p10Npv, true)} to ${money(mc.p90Npv, true)}</td>
        <td>${a.qualitative ? a.qualitative.score.toFixed(1) + " / 5" : "n/a"}</td>
        <td>${a.dataQuality.score}/100</td>
        <td><span class="badge ${verdictClass(a.verdict)}">${esc(a.verdict)}</span></td>
      </tr>`;
    }).join("");
    $("compareTable").innerHTML = `<thead><tr>
      <th>Option</th><th>NPV</th><th>Benefit-cost ratio</th><th>ROI</th><th>IRR</th><th>Payback</th>
      <th>Chance of profit</th><th>Likely range (P10 to P90)</th><th>Qualitative</th><th>Data quality</th><th>Verdict</th>
    </tr></thead><tbody>${rows}</tbody>`;

    $("detailPicker").innerHTML = r.alternatives.map((a) => `<option value="${a.id}" ${a.id === rec.bestId ? "selected" : ""}>${esc(a.name)}</option>`).join("");
    renderDetail(rec.bestId);
  }

  function chart(id, config) {
    if (charts[id]) charts[id].destroy();
    const text = cssVar("--muted"), grid = cssVar("--border");
    Chart.defaults.color = text;
    Chart.defaults.borderColor = grid;
    Chart.defaults.font.family = "Inter, system-ui, sans-serif";
    charts[id] = new Chart($(id), config);
  }

  function renderDetail(id) {
    const r = lastResult;
    const a = r.alternatives.find((x) => x.id === id);
    const m = a.metrics, mc = a.monteCarlo;
    const cost = cssVar("--cost"), benefit = cssVar("--benefit"), line = cssVar("--line"), muted = cssVar("--muted");

    $("kpis").innerHTML = [
      ["Net present value", money(m.npv, true), "Value in today's money"],
      ["ROI", pct(m.roiPct), "Simple (undiscounted): " + pct(m.simpleRoiPct)],
      ["Benefit-cost ratio", m.bcr == null ? "n/a" : m.bcr.toFixed(2), "Above 1.0 means it pays"],
      ["IRR", m.irr == null ? "n/a" : pct(m.irr * 100, 1), "Compare to your " + pct(r.discountRate * 100, 1) + " rate"],
      ["Payback", yrs(m.paybackYears), "Discounted: " + yrs(m.discountedPaybackYears)],
      ["Chance of profit", pct(mc.probPositiveNpv * 100), mc.runs.toLocaleString() + " simulations"],
    ].map(([k, v, s]) => `<div class="kpi"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${esc(s)}</div></div>`).join("");

    const tick = { callback: (v) => money(v, true) };

    chart("chCash", {
      data: {
        labels: a.yearly.map((y) => "Yr " + y.year),
        datasets: [
          { type: "bar", label: "Costs", data: a.yearly.map((y) => -y.costs), backgroundColor: cost, borderRadius: 4 },
          { type: "bar", label: "Benefits", data: a.yearly.map((y) => y.benefits), backgroundColor: benefit, borderRadius: 4 },
          { type: "line", label: "Cumulative (discounted)", data: a.yearly.map((y) => y.cumulativeDiscountedNet), borderColor: line, backgroundColor: line, tension: 0.25, pointRadius: 3 },
        ],
      },
      options: { maintainAspectRatio: false, scales: { x: { stacked: true }, y: { ticks: tick } }, plugins: { tooltip: { callbacks: { label: (c) => c.dataset.label + ": " + money(Math.abs(c.raw)) } } } },
    });

    const s = a.scenarios;
    chart("chScen", {
      type: "bar",
      data: {
        labels: ["Worst case", "Base case", "Best case"],
        datasets: [{ label: "NPV", data: [s.worst.npv, s.base.npv, s.best.npv], backgroundColor: [s.worst.npv < 0 ? cost : muted, line, benefit], borderRadius: 6 }],
      },
      options: { maintainAspectRatio: false, plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => money(c.raw) } } }, scales: { y: { ticks: tick } } },
    });

    const sens = a.sensitivity.slice(0, 8);
    chart("chTornado", {
      type: "bar",
      data: {
        labels: sens.map((x) => x.label),
        datasets: [{
          label: "NPV range",
          data: sens.map((x) => [Math.min(x.npvAtLow, x.npvAtHigh), Math.max(x.npvAtLow, x.npvAtHigh)]),
          backgroundColor: sens.map((x) => (x.type === "cost" ? cost : x.type === "benefit" ? benefit : muted)),
          borderRadius: 4,
        }],
      },
      options: {
        indexAxis: "y", maintainAspectRatio: false,
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => money(c.raw[0]) + " to " + money(c.raw[1]) } } },
        scales: { x: { ticks: tick } },
      },
    });

    $("mcCaption").textContent = `Monte Carlo: ${pct(mc.probPositiveNpv * 100)} of ${mc.runs.toLocaleString()} runs made money`;
    chart("chMC", {
      type: "bar",
      data: {
        labels: mc.histogram.map((h) => money((h.from + h.to) / 2, true)),
        datasets: [{ label: "Runs", data: mc.histogram.map((h) => h.count), backgroundColor: mc.histogram.map((h) => ((h.from + h.to) / 2 < 0 ? cost : benefit)), barPercentage: 1, categoryPercentage: 1 }],
      },
      options: { maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 6 } } } },
    });

    // Economic impact
    const e = a.economicImpact;
    $("ecoPanel").innerHTML = e ? `<h3>Economic impact</h3>
      <table class="data"><tbody>
        <tr><td>Direct (to your business, NPV)</td><td>${money(e.direct)}</td></tr>
        <tr><td>Indirect (suppliers and partners)</td><td>${money(e.indirect)}</td></tr>
        <tr><td>Induced (wider spending)</td><td>${money(e.induced)}</td></tr>
        <tr><td><strong>Total economic value</strong></td><td><strong>${money(e.total)}</strong></td></tr>
      </tbody></table>
      <p class="muted small">Indirect and induced use your multipliers. Treat them as rough estimates.</p>`
      : `<h3>Economic impact</h3><p class="muted">Turned off in setup.</p>`;

    // Data quality
    const dq = a.dataQuality;
    const catRows = Object.entries(dq.pvByCategory).map(([c, v]) =>
      `<tr><td>${CAT_LABEL[c] || c}</td><td>${money(v.cost, true)}</td><td>${money(v.benefit, true)}</td></tr>`).join("");
    $("dqPanel").innerHTML = `<h3>Data quality: ${dq.score}/100</h3>
      <div class="bar"><span style="width:${dq.score}%"></span></div>
      <p class="small muted">${dq.itemsWithSource} of ${dq.itemCount} lines have a source. ${dq.itemsWithRange} of ${dq.itemCount} use a range.</p>
      ${dq.warnings.length ? `<ul class="small">${dq.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>` : `<p class="small">No data gaps found.</p>`}
      <table class="data"><thead><tr><th>Data type</th><th>Costs (PV)</th><th>Benefits (PV)</th></tr></thead><tbody>${catRows}</tbody></table>`;

    // Qualitative
    const q = a.qualitative;
    $("qualPanel").innerHTML = q ? `<h3>Qualitative score: ${q.score.toFixed(1)} / 5</h3>
      <table class="data"><thead><tr><th>Factor</th><th>Weight</th><th>Score</th></tr></thead><tbody>
      ${q.factors.map((f) => `<tr><td>${esc(f.factor)}</td><td>${f.weight}</td><td>${f.score}</td></tr>`).join("")}</tbody></table>`
      : `<h3>Qualitative factors</h3><p class="muted small">None added. Add things like customer experience or team morale in step 2.</p>`;

    // Post review
    const pr = a.postReview;
    $("reviewPanel").innerHTML = pr ? `<h3>Post-launch review <span class="badge ${pr.onTrack ? "good" : "bad"}">${pr.onTrack ? "On track" : "Behind plan"}</span></h3>
      <table class="data"><thead><tr><th>Year</th><th>Planned net</th><th>Actual net</th><th>Gap</th></tr></thead><tbody>
      ${pr.years.map((y) => `<tr><td>${y.year}</td><td>${money(y.plannedNet)}</td><td>${money(y.actualNet)}</td><td>${money(y.variance)}</td></tr>`).join("")}
      <tr><td><strong>To date</strong></td><td>${money(pr.plannedToDate)}</td><td>${money(pr.actualToDate)}</td><td><strong>${money(pr.varianceToDate)}</strong></td></tr>
      </tbody></table>`
      : `<h3>Post-launch review</h3><p class="muted small">After launch, enter actual results in step 2 to see plan vs actual.</p>`;

    $("yearTable").innerHTML = `<thead><tr><th>Year</th><th>Costs</th><th>Benefits</th><th>Net</th><th>Discount factor</th><th>Discounted net</th><th>Cumulative (disc.)</th></tr></thead><tbody>
      ${a.yearly.map((y) => `<tr><td>${y.year}</td><td>${money(y.costs)}</td><td>${money(y.benefits)}</td><td>${money(y.net)}</td><td>${y.discountFactor.toFixed(3)}</td><td>${money(y.discountedNet)}</td><td>${money(y.cumulativeDiscountedNet)}</td></tr>`).join("")}</tbody>`;
  }

  async function writeSummary() {
    const btn = $("btnSummary");
    btn.disabled = true;
    $("summary").className = "summary muted";
    $("summary").textContent = "Writing...";
    try {
      const out = await api("/summary", { method: "POST", body: JSON.stringify(payload()) });
      $("summary").className = "summary";
      $("summary").textContent = out.summary + (out.source === "rules" ? "\n\n(Basic summary. Connect Azure OpenAI for a full written memo.)" : "");
    } catch (err) {
      $("summary").textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  // ---------------------------------------------------------------- templates, import/export, saving
  async function loadTemplate(name) {
    if (name === "blank") { state = blankState(); activeAlt = 0; renderAll(); $("results").hidden = true; return; }
    const res = await fetch("samples/" + name + ".json");
    state = await res.json();
    activeAlt = 0;
    renderAll();
    $("results").hidden = true;
  }

  function exportJson() {
    const blob = new Blob([JSON.stringify(payload(), null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = (state.name || "analysis").replace(/[^\w-]+/g, "-").toLowerCase() + ".json";
    a.click();
    URL.revokeObjectURL(a.href);
  }

  async function importJson(file) {
    try {
      state = JSON.parse(await file.text());
      activeAlt = 0;
      renderAll();
      $("status").textContent = "Imported. Click Run analysis.";
    } catch { $("status").textContent = "That file is not valid JSON."; }
  }

  async function save() {
    try {
      const out = await api("/analyses", { method: "POST", body: JSON.stringify(payload()) });
      state.id = out.id;
      $("status").textContent = "Saved.";
    } catch (err) { $("status").textContent = err.message; }
  }

  async function openSaved() {
    try {
      const list = await api("/analyses");
      $("savedList").innerHTML = list.length ? list.map((x) => `<li><span>${esc(x.name)}<br><small class="muted">${esc(x.verdict || "")} · ${new Date(x.updatedAt).toLocaleDateString()}</small></span><button class="ghost" data-open="${esc(x.id)}">Open</button></li>`).join("") : "<li>Nothing saved yet.</li>";
      $("savedDialog").showModal();
    } catch (err) { $("status").textContent = err.message; }
  }

  // ---------------------------------------------------------------- wire up
  function init() {
    renderAll();
    $("altTabs").addEventListener("click", (e) => { if (e.target.dataset.i !== undefined) { activeAlt = +e.target.dataset.i; renderTabs(); renderAltEditor(); } });
    $("altEditor").addEventListener("input", onEditorInput);
    $("altEditor").addEventListener("change", onEditorInput);
    $("altEditor").addEventListener("click", onEditorClick);
    $("horizon").addEventListener("change", () => { readSetup(); renderAltEditor(); });
    $("btnAddAlt").addEventListener("click", () => { state.alternatives.push(blankAlt(state.alternatives.length + 1)); activeAlt = state.alternatives.length - 1; renderTabs(); renderAltEditor(); });
    $("btnRun").addEventListener("click", run);
    $("detailPicker").addEventListener("change", (e) => renderDetail(e.target.value));
    $("btnSummary").addEventListener("click", writeSummary);
    $("btnPrint").addEventListener("click", () => window.print());
    if (window.CBA_BROWSER_MODE) { $("btnPrint").hidden = true; $("btnExport").hidden = true; } // the demo page can't print or save files
    $("templatePicker").addEventListener("change", (e) => { if (e.target.value) loadTemplate(e.target.value); e.target.value = ""; });
    $("btnExport").addEventListener("click", exportJson);
    $("fileImport").addEventListener("change", (e) => e.target.files[0] && importJson(e.target.files[0]));
    $("btnSave").addEventListener("click", save);
    $("btnSaved").addEventListener("click", openSaved);
    $("savedList").addEventListener("click", async (e) => {
      const id = e.target.dataset.open;
      if (!id) return;
      state = await api("/analyses/" + encodeURIComponent(id));
      activeAlt = 0;
      renderAll();
      $("savedDialog").close();
      run();
    });

    api("/health").then((h) => {
      features = h;
      $("btnSave").hidden = !h.storage;
      $("btnSaved").hidden = !h.storage;
    }).catch(() => {});

    // Coming from the Buyer Leads page with a ready-made dollar case?
    let imported = null;
    if (location.hash === "#from-leads" || new URLSearchParams(location.search).get("from") === "leads") {
      try { imported = JSON.parse(sessionStorage.getItem("cba-import") || "null"); } catch { imported = null; }
    }
    if (imported) {
      state = imported;
      activeAlt = 0;
      renderAll();
      run();
    } else {
      loadTemplate("automation-roi").catch(() => {});
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
