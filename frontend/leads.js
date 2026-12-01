/* Buyer Lead Scorer front end. Parses CSV/Excel in the browser, sends rows to /api/leads/score. */
(() => {
  "use strict";
  const API = window.CBA_API_BASE || "/api";
  const $ = (id) => document.getElementById(id);
  const SEG = {
    hot: { label: "Hot", range: "0-30 days", cls: "bad" },
    warm: { label: "Warm", range: "31-90 days", cls: "warm" },
    nurture: { label: "Nurture", range: "90+ days", cls: "cool" },
  };
  const FIN = { cash: "Cash", preapproved: "Pre-approved", in_progress: "In progress", none: "Not approved", unknown: "Unknown" };

  let rows = [];
  let headers = [];
  let fields = [];
  let mapping = {};
  let result = null;
  let filter = { seg: "", q: "" };
  let chart = null;

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const money = (v, compact) => {
    if (v == null || isNaN(v)) return "n/a";
    return new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: compact && Math.abs(v) >= 10000 ? 1 : 0, notation: compact && Math.abs(v) >= 10000 ? "compact" : "standard" }).format(v);
  };
  const num = (v, d = 0) => (v == null ? "n/a" : Number(v).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d }));
  const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

  async function api(path, body) {
    const res = await fetch(API + path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {});
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  // ------------------------------------------------------------ file reading
  async function readFile(file) {
    $("fileInfo").textContent = "Reading " + file.name + "...";
    try {
      if (!window.XLSX) throw new Error("Spreadsheet reader did not load. Check your internet connection.");
      const wb = XLSX.read(await file.arrayBuffer(), { type: "array", cellDates: false });
      const sheet = wb.Sheets[wb.SheetNames[0]];
      const data = XLSX.utils.sheet_to_json(sheet, { defval: "", raw: false });
      if (!data.length) throw new Error("That file has no rows.");
      if (data.length > 5000) throw new Error("Up to 5,000 leads at a time. Split the file and try again.");
      await loadRows(data, file.name);
    } catch (err) {
      $("fileInfo").textContent = err.message;
    }
  }

  async function loadRows(data, label) {
    rows = data;
    headers = Object.keys(data[0]);
    const out = await api("/leads/fields", { headers });
    fields = out.fields;
    mapping = out.mapping;
    $("fileInfo").textContent = `${label}: ${rows.length.toLocaleString()} leads, ${headers.length} columns.`;
    renderMapping();
    $("mapCard").hidden = false;
    $("results").hidden = true;
    $("mapCard").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function loadSample() {
    const text = await (await fetch("samples/buyer-leads-sample.csv")).text();
    const wb = XLSX.read(text, { type: "string", raw: true });
    const data = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: "", raw: false });
    $("asOf").value = "2026-12-01"; // sample data is dated to this day
    await loadRows(data, "Sample leads");
  }

  // ------------------------------------------------------------ mapping
  function renderMapping() {
    const opts = (cur) => `<option value="">Not in my file</option>` + headers.map((h) => `<option ${h === cur ? "selected" : ""}>${esc(h)}</option>`).join("");
    const firstVal = (col) => {
      if (!col) return "";
      const r = rows.find((x) => x[col] !== "" && x[col] != null);
      return r ? r[col] : "";
    };
    $("mapTable").innerHTML = `<thead><tr><th>What we need</th><th>Your column</th><th>Example from your file</th></tr></thead><tbody>` +
      fields.map((f) => `<tr><td>${esc(f.label)}</td><td><select data-field="${f.key}" aria-label="${esc(f.label)}">${opts(mapping[f.key])}</select></td><td class="muted ex" data-ex="${f.key}">${esc(firstVal(mapping[f.key]))}</td></tr>`).join("") +
      `</tbody>`;
    $("mapTable").onchange = (e) => {
      const k = e.target.dataset.field;
      if (!k) return;
      mapping[k] = e.target.value || null;
      document.querySelector(`[data-ex="${k}"]`).textContent = firstVal(mapping[k]);
    };
  }

  function readSettings() {
    const s = {};
    document.querySelectorAll("#settingsGrid [data-s]").forEach((el) => {
      if (el.value === "") return;
      let v = +el.value;
      const key = el.dataset.s;
      if (/Rate|Pct|closeRate|conversionLift|commission/.test(key) && key !== "defaultPrice") v = v / 100;
      const [a, b] = key.split(".");
      if (b) (s[a] = s[a] || {})[b] = v;
      else s[a] = v;
    });
    return s;
  }

  // ------------------------------------------------------------ scoring
  async function score() {
    const btn = $("btnScore");
    btn.disabled = true;
    $("status").textContent = `Scoring ${rows.length.toLocaleString()} leads...`;
    try {
      result = await api("/leads/score", { rows, mapping, settings: readSettings(), asOf: $("asOf").value || undefined });
      $("status").textContent = "";
      renderResults();
      $("results").hidden = false;
      $("headline").scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (err) {
      $("status").textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  }

  function renderResults() {
    const p = result.pipeline, a = result.automation, c = a.cba, s = p.segments;
    $("headline").innerHTML = `
      <h2>${num(s.hot.count)} buyers are likely to buy in the next 30 days <span class="badge ${c.npv > 0 ? "good" : "bad"}">${esc(c.verdict)}</span></h2>
      <p>Your ${num(p.totalLeads)} leads hold about <strong>${money(p.totalExpectedCommission)}</strong> in expected commission (${num(p.expectedDeals, 1)} likely deals).
      ${num(s.hot.count)} hot leads make up ${money(s.hot.expectedCommission, true)} of that. Call them first.
      Automating follow-up adds about <strong>${num(a.totals.extraDealsPerYear, 1)} deals and ${money(a.totals.extraCommissionPerYear)} a year</strong>,
      and frees ${num(a.totals.hoursSavedPerYear)} hours. ${p.goneQuiet ? `${num(p.goneQuiet)} leads have gone quiet for 60+ days.` : ""}</p>`;

    $("segCards").innerHTML = ["hot", "warm", "nurture"].map((k) => {
      const g = s[k];
      return `<div class="card seg seg-${k}">
        <div class="seg-top"><span class="badge ${SEG[k].cls}">${SEG[k].label}</span><span class="muted small">Buys in ${SEG[k].range}</span></div>
        <div class="seg-count">${num(g.count)} <span class="muted small">buyers</span></div>
        <dl>
          <dt>Expected commission</dt><dd>${money(g.expectedCommission)}</dd>
          <dt>Likely deals</dt><dd>${num(g.expectedDeals, 1)}</dd>
          <dt>Avg readiness</dt><dd>${num(g.avgReadiness)}/100</dd>
          <dt>Price volume</dt><dd>${money(g.volume, true)}</dd>
        </dl>
        <p class="small"><strong>Do this:</strong> ${esc(g.nextAction)}</p>
      </div>`;
    }).join("");

    $("cbaKpis").innerHTML = [
      ["Net value (NPV)", money(c.npv, true), `Over ${result.settings.horizonYears} years, in today's money`],
      ["ROI", c.roiPct == null ? "n/a" : num(c.roiPct) + "%", "Return on the automation spend"],
      ["Payback", c.paybackYears == null ? "Not within horizon" : num(c.paybackYears * 12, 0) + " months", "Until it pays for itself"],
      ["Chance it pays", num(c.probPositiveNpv * 100) + "%", `Likely range ${money(c.p10Npv, true)} to ${money(c.p90Npv, true)}`],
    ].map(([k, v, sub]) => `<div class="kpi"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${esc(sub)}</div></div>`).join("");

    $("autoTable").innerHTML = `<thead><tr><th>Segment</th><th>Leads / yr</th><th>Manual follow-up cost / yr</th><th>Hours saved / yr</th><th>Extra deals / yr</th><th>Extra commission / yr</th><th>Year 1 ROI</th></tr></thead><tbody>` +
      a.segments.map((r) => `<tr><td><span class="badge ${SEG[r.segment].cls}">${SEG[r.segment].label}</span></td><td>${num(r.leadsPerYear)}</td><td>${money(r.manualCostPerYear)}</td><td>${num(r.hoursSavedPerYear)}</td><td>${num(r.extraDealsPerYear, 1)}</td><td>${money(r.extraCommissionPerYear)}</td><td>${r.firstYearRoiPct == null ? "n/a" : num(r.firstYearRoiPct) + "%"}</td></tr>`).join("") +
      `<tr><td><strong>Total</strong></td><td>${num(a.segments.reduce((x, r) => x + r.leadsPerYear, 0))}</td><td>${money(a.segments.reduce((x, r) => x + r.manualCostPerYear, 0))}</td><td>${num(a.totals.hoursSavedPerYear)}</td><td>${num(a.totals.extraDealsPerYear, 1)}</td><td><strong>${money(a.totals.extraCommissionPerYear)}</strong></td><td></td></tr></tbody>`;
    $("autoNote").textContent = `Costs: ${money(a.totals.setupCost)} setup + ${money(a.totals.yearlyToolCost)} a year in tools. The input that moves the result most: ${c.topDriver}. ${a.cbaPayload.assumptions}`;

    const commission = cssVar("--benefit"), muted = cssVar("--muted");
    Chart.defaults.color = muted;
    Chart.defaults.borderColor = cssVar("--border");
    if (chart) chart.destroy();
    chart = new Chart($("chSeg"), {
      type: "bar",
      data: {
        labels: ["Hot", "Warm", "Nurture"],
        datasets: [
          { label: "Expected commission now", data: ["hot", "warm", "nurture"].map((k) => s[k].expectedCommission), backgroundColor: cssVar("--line"), borderRadius: 4 },
          { label: "Extra per year with automation", data: a.segments.map((r) => r.extraCommissionPerYear), backgroundColor: commission, borderRadius: 4 },
        ],
      },
      options: { maintainAspectRatio: false, scales: { y: { ticks: { callback: (v) => money(v, true) } } }, plugins: { tooltip: { callbacks: { label: (x) => x.dataset.label + ": " + money(x.raw) } } } },
    });

    $("srcTable").innerHTML = `<thead><tr><th>Source</th><th>Leads</th><th>Hot</th><th>Expected commission</th></tr></thead><tbody>` +
      p.sources.slice(0, 8).map((x) => `<tr><td>${esc(x.source)}</td><td>${num(x.leads)}</td><td>${num(x.hot)}</td><td>${money(x.expectedCommission)}</td></tr>`).join("") + `</tbody>`;
    $("gaps").innerHTML = p.dataGaps.length ? `<h3 style="margin-top:14px">Data gaps</h3><ul class="small">${p.dataGaps.map((g) => `<li>${esc(g)}</li>`).join("")}</ul>` : "";

    renderLeads();
  }

  function visibleLeads() {
    const q = filter.q.toLowerCase();
    return result.leads.filter((l) => (!filter.seg || l.segment === filter.seg) &&
      (!q || [l.name, l.source, l.agent, l.email].some((v) => String(v || "").toLowerCase().includes(q))));
  }

  function renderLeads() {
    const list = visibleLeads();
    const shown = list.slice(0, 500);
    $("leadTable").innerHTML = `<thead><tr><th class="num">#</th><th>Buyer</th><th>Segment</th><th>Readiness</th><th class="num">Buys in</th><th class="num">Budget</th><th>Financing</th><th class="num">Last active</th><th class="num">Expected $</th><th>Why, and what to do</th></tr></thead><tbody>` +
      shown.map((l) => `<tr>
        <td class="num">${l.rank}</td>
        <td><strong>${esc(l.name)}</strong><div class="muted small">${esc(l.source)}${l.agent ? " · " + esc(l.agent) : ""}</div></td>
        <td><span class="badge ${SEG[l.segment].cls}">${SEG[l.segment].label}</span></td>
        <td><div class="score"><span>${l.readiness}</span><div class="bar"><span style="width:${l.readiness}%"></span></div></div></td>
        <td class="num">~${num(l.estDaysToBuy)} days</td>
        <td class="num">${l.budgetEstimated ? `<span class="muted" title="No budget in file, median used">~${money(l.budgetUsed, true)}</span>` : money(l.budgetUsed, true)}</td>
        <td>${FIN[l.financing]}</td>
        <td class="num">${l.daysSinceActivity == null ? "n/a" : l.daysSinceActivity === 0 ? "Today" : l.daysSinceActivity + "d ago"}</td>
        <td class="num">${money(l.expectedCommission)}</td>
        <td class="why">${l.reasons.map(esc).join("<br>")}${l.risks.length ? `<div class="risk">${l.risks.map(esc).join(", ")}</div>` : ""}<div class="next">${esc(l.nextAction)}</div></td>
      </tr>`).join("") + `</tbody>`;
    $("leadCount").textContent = `Showing ${shown.length.toLocaleString()} of ${list.length.toLocaleString()} leads.` + (list.length > 500 ? " Download the CSV to see all." : "");
  }

  function exportCsv() {
    const cols = ["rank", "name", "email", "phone", "source", "agent", "segment", "readiness", "estDaysToBuy", "budgetUsed", "financing", "timelineRaw", "moveReason", "daysSinceActivity", "showings", "closeProbability", "expectedCommission", "nextAction", "reasons"];
    const cell = (v) => {
      const s = Array.isArray(v) ? v.join("; ") : v == null ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = [cols.join(",")].concat(result.leads.map((l) => cols.map((c) => cell(l[c])).join(","))).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = "scored-buyer-leads.csv";
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function openCba() {
    try { sessionStorage.setItem("cba-import", JSON.stringify(result.automation.cbaPayload)); } catch { /* storage blocked */ }
    window.location.href = (window.CBA_PAGE || "index.html") + "#from-leads";
  }

  // ------------------------------------------------------------ wire up
  function init() {
    $("asOf").value = new Date().toISOString().slice(0, 10);
    $("btnPick").onclick = () => $("file").click();
    $("file").onchange = (e) => e.target.files[0] && readFile(e.target.files[0]);
    $("btnSample").onclick = () => loadSample().catch((err) => ($("fileInfo").textContent = err.message));
    const drop = $("drop");
    drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
    drop.addEventListener("dragleave", () => drop.classList.remove("over"));
    drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); e.dataTransfer.files[0] && readFile(e.dataTransfer.files[0]); });
    $("btnScore").onclick = score;
    $("btnExport").onclick = exportCsv;
    if (window.CBA_BROWSER_MODE) $("btnExport").hidden = true; // the demo page can't save files
    $("btnOpenCba").onclick = openCba;
    $("segFilter").onclick = (e) => {
      if (e.target.dataset.seg === undefined) return;
      filter.seg = e.target.dataset.seg;
      document.querySelectorAll("#segFilter .chip").forEach((b) => b.classList.toggle("active", b === e.target));
      renderLeads();
    };
    $("search").oninput = (e) => { filter.q = e.target.value; renderLeads(); };
    // Demo mode: open with the sample leads already scored.
    if (window.CBA_AUTO_SAMPLE) {
      loadSample().then(score).then(() => window.scrollTo(0, 0)).catch((err) => ($("fileInfo").textContent = err.message));
    }
  }
  document.addEventListener("DOMContentLoaded", init);
})();
