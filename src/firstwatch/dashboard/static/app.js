// FirstWatch dashboard. No build step: plain modules, hash routing, one SSE stream.

const $ = (sel, el = document) => el.querySelector(sel);
const view = $("#view");

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const pct = (x) => `${Math.round((x ?? 0) * 100)}%`;
const secs = (s) => (s >= 90 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.round(s)}s`);
const clock = (ts) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const day = (ts) => new Date(ts * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

const ACTIONS = {
  code_fix: "Fix the code", rollback: "Roll back the commit", config_fix: "Fix the config",
  query_or_index: "Improve the query or add an index", restart: "Restart the service",
  code_fix_and_restart: "Fix the code, restart for now", escalate: "Hand over to a human",
};
const SOURCES = { metrics: "Metrics", traces: "Traces", logs: "Logs", commits: "Commits", config: "Config", containers: "Containers", code: "Code" };
const STATUS = { supported: "Supported", ruled_out: "Ruled out", uncertain: "Uncertain" };

async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { "Content-Type": "application/json" }, ...opts });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `Request failed (${r.status}).`);
  return body;
}

let toastTimer;
function toast(text, bad = false) {
  const t = $("#toast");
  t.textContent = text;
  t.className = `toast show${bad ? " bad" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = "toast"), 4500);
}

// ---------------- shop state & controls ----------------

let state = { fault_active: false, investigating: false, busy: false };

async function refreshState() {
  try { state = await api("/api/state"); } catch { return; }
  const s = $("#shop-state");
  if (state.busy) { s.textContent = "Changing the shop..."; s.className = "shop-state"; }
  else if (state.fault_active) { s.textContent = `Fault injected at ${clock(state.injected_at)}`; s.className = "shop-state down"; }
  else { s.textContent = "Shop running normally"; s.className = "shop-state"; }
  $("#btn-break").disabled = state.busy || state.fault_active;
  $("#btn-reset").disabled = state.busy || !state.fault_active;
  $("#btn-investigate").disabled = state.investigating;
}

$("#btn-break").addEventListener("click", async () => {
  $("#btn-break").disabled = true;
  toast("Breaking the shop. A hidden fault is being deployed...");
  const poll = setInterval(refreshState, 2000);
  try {
    await api("/api/break", { method: "POST", body: "{}" });
    toast("The shop is broken. Give errors a minute or two to show, then investigate.");
  } catch (e) { toast(e.message, true); }
  clearInterval(poll);
  refreshState();
});

$("#btn-reset").addEventListener("click", async () => {
  $("#btn-reset").disabled = true;
  toast("Restoring the shop...");
  try { await api("/api/reset", { method: "POST", body: "{}" }); toast("The shop is restored."); }
  catch (e) { toast(e.message, true); }
  refreshState();
});

$("#btn-investigate").addEventListener("click", async () => {
  try {
    await api("/api/investigate", { method: "POST", body: "{}" });
    location.hash = "#/";
    state.investigating = true;
    refreshState();
    route();
  } catch (e) { toast(e.message, true); }
});

// ---------------- the error-rate trace ----------------

const THRESHOLD = 0.05;
let lastTrace = null, resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => lastTrace?.el.isConnected && renderTrace(lastTrace.el, lastTrace.opts), 150);
});

async function renderTrace(el, { end = null, markers = [] } = {}) {
  const q = end ? `?minutes=30&end=${end}` : "?minutes=30";
  const data = await api(`/api/error-rate${q}`).catch(() => ({ points: [], ok: false }));
  const pts = data.points;
  const now = pts.length ? pts[pts.length - 1][1] : null;
  const W = Math.max(300, el.clientWidth - 2 * parseFloat(getComputedStyle(el).paddingLeft || 0)), H = 150, padB = 18, padT = 14;
  lastTrace = { el, opts: { end, markers } };
  let svg;
  if (!pts.length) {
    svg = `<text class="empty" x="0" y="${H / 2}">${data.ok ? "No storefront traffic recorded in this window." : "Metrics are unavailable. Is the shop running?"}</text>`;
  } else {
    const t0 = pts[0][0], t1 = pts[pts.length - 1][0];
    const x = (t) => ((t - t0) / Math.max(1, t1 - t0)) * W;
    // scale to the data (errors are often a few percent), never below twice the threshold
    const top = Math.min(1, Math.max(THRESHOLD * 2, ...pts.map((p) => p[1])) * 1.15);
    const y = (v) => padT + (1 - Math.min(1, v / top)) * (H - padT - padB);
    // split into runs above/below the alert threshold so the hot part reads red
    let path = "", hot = "";
    pts.forEach(([t, v], i) => {
      const seg = `${i ? "L" : "M"}${x(t).toFixed(1)},${y(v).toFixed(1)}`;
      path += seg;
      if (v >= THRESHOLD) {
        const prev = pts[i - 1];
        hot += prev && prev[1] >= THRESHOLD ? `L${x(t).toFixed(1)},${y(v).toFixed(1)}` : `M${x(t).toFixed(1)},${y(v).toFixed(1)}`;
      }
    });
    const ticks = [0, 0.5, 1].map((f) => t0 + f * (t1 - t0));
    const marks = markers.filter((m) => m.t >= t0 && m.t <= t1).map((m) =>
      `<line class="marker" x1="${x(m.t)}" x2="${x(m.t)}" y1="${padT}" y2="${H - padB}"/>` +
      `<text class="marker-label" x="${x(m.t) + (x(m.t) > W - 160 ? -5 : 5)}" y="${padT - 2}" text-anchor="${x(m.t) > W - 160 ? "end" : "start"}">${esc(m.label)}</text>`).join("");
    svg = `
      <line class="threshold" x1="0" x2="${W}" y1="${y(THRESHOLD)}" y2="${y(THRESHOLD)}"/>
      <text class="axis" x="${W}" y="${y(THRESHOLD) - 5}" text-anchor="end">alert at 5%</text>
      <path class="line" d="${path}"/>
      <path class="line hot" d="${hot}"/>
      ${marks}
      ${ticks.map((t, i) => `<text class="axis" x="${x(t)}" y="${H - 2}" text-anchor="${["start", "middle", "end"][i]}">${clock(t)}</text>`).join("")}`;
  }
  el.innerHTML = `
    <div class="trace-head">
      <h2>Storefront requests failing, last 30 minutes</h2>
      ${now === null ? "" : `<span class="trace-now ${now >= THRESHOLD ? "bad" : ""}">${pct(now)}</span>`}
    </div>
    <svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Storefront error rate over the last 30 minutes${now === null ? "" : `, now ${pct(now)}`}">${svg}</svg>`;
}

// ---------------- incident view ----------------

function firstSentence(s) {
  const m = String(s || "").match(/^.*?[.!?](\s|$)/);
  return m ? [m[0].trim(), s.slice(m[0].length).trim()] : [s, ""];
}

function verdictHtml(alert, d, stats) {
  if (!d) {
    return `<section class="verdict">
      <p class="alert-line"><strong>Alert</strong> ${esc(alert)}</p>
      <p class="statement pending">Investigating. Nothing is concluded until the evidence is in.</p>
    </section>`;
  }
  const [lead, rest] = firstSentence(d.summary);
  const low = d.confidence < 0.7;
  return `<section class="verdict">
    <p class="alert-line"><strong>Alert</strong> ${esc(alert)}</p>
    <h1 class="statement ${lead.length > 110 ? "small" : ""}">${esc(lead)}</h1>
    ${rest ? `<p class="summary">${esc(rest)}</p>` : ""}
    <dl class="facts">
      <div class="fact"><dt>Confidence</dt><dd>${pct(d.confidence)}
        <div class="confidence ${low ? "low" : ""}" aria-hidden="true"><span style="width:${pct(d.confidence)}"></span><i style="left:70%"></i></div>
        <div class="confidence-note">FirstWatch acts at 70% or more</div></dd></div>
      <div class="fact"><dt>Root cause</dt><dd>${esc(d.root_cause_service)}</dd></div>
      <div class="fact"><dt>Culprit</dt><dd>${d.culprit_commit ? `<code>${esc(d.culprit_commit)}</code>` : "No change"}</dd></div>
      <div class="fact"><dt>Proposed action</dt><dd>${esc(ACTIONS[d.recommended_action] || d.recommended_action)}</dd></div>
    </dl>
    ${d.culprit_detail ? `<p class="detail">At <code>${esc(d.culprit_detail)}</code></p>` : ""}
    ${d.escalate ? `<p class="escalated">FirstWatch is not confident enough to act on this. Its evidence is below for a human to take over.</p>` : ""}
    ${stats ? `<p class="costline">${stats.tool_calls} tool calls in ${secs(stats.seconds)}, ${(stats.input_tokens + stats.output_tokens).toLocaleString()} tokens, cost $0.00</p>` : ""}
  </section>`;
}

function argsText(input) {
  return Object.entries(input || {}).map(([k, v]) => `${k}=${typeof v === "string" ? `"${v}"` : v}`).join(", ");
}

// The one line of a tool result worth showing collapsed: skip titles ("...:") and table headers.
function gistOf(text) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const useful = lines.filter((l) => !/:$/.test(l) && !(/ \| /.test(l) && !/(^|[\s|])\d/.test(l)));
  return (useful[0] || lines[0] || "").replace(/^[-+]\s*/, "");
}

function stepsHtml(events, running) {
  const out = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.kind === "thought") {
      out.push(`<li class="step thought"><p>${esc(e.text.slice(0, 600))}</p></li>`);
    } else if (e.kind === "tool_call") {
      const res = events[i + 1]?.kind === "tool_result" ? events[++i] : null;
      const gist = res ? gistOf(res.text) : "Waiting for result...";
      out.push(`<li class="step ${res?.is_error ? "err" : ""}"><details>
        <summary><span class="call"><b>${esc(e.name)}</b>(${esc(argsText(e.input))})</span><span class="when">${secs(e.t)}</span></summary>
        ${res ? `<pre>${esc(res.text)}</pre>` : ""}
        </details><div></div><div class="gist">${esc(gist.slice(0, 180))}</div></li>`);
    } else if (e.kind === "budget" || e.kind === "error") {
      out.push(`<li class="step thought err"><p>${esc(e.text)}</p></li>`);
    }
  }
  if (running) out.push(`<li class="step working">Working...</li>`);
  return out.join("");
}

function reasoningHtml(d) {
  if (!d) return `<p class="alert-line">Hypotheses and evidence appear when the investigation ends.</p>`;
  const order = { supported: 0, uncertain: 1, ruled_out: 2 };
  const hyps = [...d.hypotheses].sort((a, b) => order[a.status] - order[b.status]).map((h) => `
    <div class="hyp ${h.status}">
      <div class="hyp-head"><span class="tag ${h.status}">${STATUS[h.status]}</span><p>${esc(h.cause)}</p></div>
      <ul>${h.evidence_for.map((x) => `<li>${esc(x)}</li>`).join("")}${h.evidence_against.map((x) => `<li class="against">Against: ${esc(x)}</li>`).join("")}</ul>
    </div>`).join("");
  const ev = d.evidence.map((e) => `<dt>${SOURCES[e.source] || esc(e.source)}</dt><dd>${esc(e.finding)}</dd>`).join("");
  return `${hyps}<h3 style="margin-top:2rem">Evidence</h3><dl class="evidence">${ev}</dl>`;
}

function incidentHtml({ alert, diagnosis, stats, events, running }) {
  const n = events.filter((e) => e.kind === "tool_call").length;
  return `
    <section class="trace" id="trace"></section>
    ${verdictHtml(alert, diagnosis, stats)}
    <section class="columns">
      <div><h3>Investigation<small>${n} step${n === 1 ? "" : "s"}${running ? ", in progress" : ""}</small></h3><ol class="steps">${stepsHtml(events, running)}</ol></div>
      <div><h3>Hypotheses</h3>${reasoningHtml(diagnosis)}</div>
    </section>`;
}

let stream = null;
function closeStream() { if (stream) { stream.close(); stream = null; } }

async function showLive() {
  const live = { alert: "", diagnosis: null, stats: null, events: [], running: true };
  const draw = () => {
    const open = [...view.querySelectorAll("details[open]")].map((d) => d.closest("li") && [...d.closest("ol").children].indexOf(d.closest("li")));
    view.innerHTML = incidentHtml(live);
    open.forEach((i) => view.querySelectorAll(".steps > li")[i]?.querySelector("details")?.setAttribute("open", ""));
    renderTrace($("#trace"), { markers: [{ t: live.started, label: "Investigation started" }] });
  };
  closeStream();
  stream = new EventSource("/api/live");
  stream.onmessage = (m) => {
    const e = JSON.parse(m.data);
    if (e.kind === "start") { live.alert = e.alert; live.started = Date.now() / 1000 - e.t; }
    else if (e.kind === "done") { live.diagnosis = e.diagnosis; live.stats = e.stats; live.id = e.run_id; }
    else if (e.kind === "end") {
      live.running = false; closeStream(); refreshState();
      if (live.id) { location.hash = `#/runs/${live.id}`; return; }
    } else live.events.push(e);
    draw();
  };
  draw();
}

async function showRun(id) {
  const r = await api(`/api/runs/${encodeURIComponent(id)}`).catch((e) => ({ error: e.message }));
  if (r.error) { view.innerHTML = emptyHtml("That investigation could not be found", r.error); return; }
  view.innerHTML = incidentHtml({ alert: r.alert, diagnosis: r.diagnosis, stats: r.stats, events: r.events || [], running: false });
  const end = r.started_at + r.stats.seconds + 300;
  renderTrace($("#trace"), { end: Math.min(end, Date.now() / 1000), markers: [{ t: r.started_at, label: "Investigation started" }] });
}

function emptyHtml(title, text) {
  return `<section class="empty-state"><h1>${esc(title)}</h1><p>${esc(text)}</p></section>`;
}

async function showIncident() {
  await refreshState();
  if (state.investigating) return showLive();
  const runs = await api("/api/runs").catch(() => []);
  if (runs.length) return showRun(runs[0].id);
  view.innerHTML = `<section class="trace" id="trace"></section>` + emptyHtml(
    "No investigations yet",
    "Break the shop to deploy a hidden fault, wait a minute for errors to show, then choose Investigate now.");
  renderTrace($("#trace"), { markers: state.fault_active ? [{ t: state.injected_at, label: "Fault injected" }] : [] });
}

// ---------------- history ----------------

async function showHistory() {
  const runs = await api("/api/runs").catch(() => []);
  if (!runs.length) { view.innerHTML = emptyHtml("No investigations yet", "Every investigation FirstWatch runs is kept here, with its steps and evidence."); return; }
  view.innerHTML = `
    <section class="page-head"><h1>Past investigations</h1><p>Open one to replay its steps, hypotheses and evidence.</p></section>
    <div class="table-wrap"><table>
      <thead><tr><th>Started</th><th>Diagnosis</th><th>Root cause</th><th>Action</th><th class="num">Confidence</th><th class="num">Steps</th><th class="num">Time</th></tr></thead>
      <tbody>${runs.map((r) => `
        <tr class="link" data-id="${esc(r.id)}" tabindex="0">
          <td>${day(r.started_at)}</td><td class="clip">${esc(firstSentence(r.summary)[0])}</td><td>${esc(r.service)}</td>
          <td>${esc(ACTIONS[r.action] || r.action)}</td><td class="num ${r.escalate ? "no" : ""}">${pct(r.confidence)}</td>
          <td class="num">${r.tool_calls}</td><td class="num">${secs(r.seconds)}</td></tr>`).join("")}
      </tbody></table></div>`;
  view.querySelectorAll("tr.link").forEach((tr) => {
    const go = () => (location.hash = `#/runs/${tr.dataset.id}`);
    tr.addEventListener("click", go);
    tr.addEventListener("keydown", (e) => e.key === "Enter" && go());
  });
}

// ---------------- results ----------------

const mark = (b) => (b ? `<span class="ok" aria-label="yes">✓</span>` : `<span class="no" aria-label="no">✗</span>`);

async function showResults() {
  const evals = await api("/api/evals").catch(() => []);
  if (!evals.length) {
    view.innerHTML = emptyHtml("No scored runs yet", "Run uv run firstwatch eval. Each failure is injected, investigated and marked against the answer the agent never sees.");
    return;
  }
  const latest = evals[0].rows;
  const correct = latest.filter((r) => r.correct).length;
  view.innerHTML = `
    <section class="page-head">
      <h1>${correct} of ${latest.length} failures diagnosed correctly</h1>
      <p>A diagnosis counts as correct when it names the right service, the right culprit commit (or none, if nothing changed) and an acceptable fix. Latest run first.</p>
    </section>
    ${evals.map((ev) => {
      const ok = ev.rows.filter((r) => r.correct).length;
      const done = ev.rows.filter((r) => !r.error);
      const avg = (k) => done.length ? done.reduce((a, r) => a + (r[k] || 0), 0) / done.length : 0;
      return `<section class="eval">
        <h2>${day(ev.at)}</h2>
        <p class="meta">${ok}/${ev.rows.length} correct, average ${secs(avg("seconds"))} and ${Math.round(avg("tool_calls"))} tool calls per failure, cost $0.00</p>
        <div class="table-wrap"><table>
          <thead><tr><th>Failure</th><th>Correct</th><th>Service</th><th>Culprit</th><th>Action</th><th>Category</th><th class="num">Confidence</th><th class="num">Time</th></tr></thead>
          <tbody>${ev.rows.map((r) => r.error
            ? `<tr><td>${esc(r.scenario)}</td><td>${mark(false)}</td><td colspan="6" class="no">${esc(r.error)}</td></tr>`
            : `<tr><td>${esc(r.scenario)}</td><td>${mark(r.correct)}</td><td>${mark(r.service)} ${esc(r.got?.service)}</td>
               <td>${mark(r.culprit)} ${r.got?.commit ? `<code>${esc(r.got.commit)}</code>` : "none"}</td><td>${mark(r.action)} ${esc(ACTIONS[r.got?.action] || r.got?.action)}</td>
               <td>${mark(r.category)}</td><td class="num">${pct(r.confidence)}</td><td class="num">${secs(r.seconds)}</td></tr>`).join("")}
          </tbody></table></div></section>`;
    }).join("")}`;
}

// ---------------- router ----------------

async function route() {
  const h = location.hash || "#/";
  const page = h.startsWith("#/history") ? "history" : h.startsWith("#/results") ? "results" : "incident";
  document.querySelectorAll("[data-nav]").forEach((a) => a.toggleAttribute("aria-current", false));
  document.querySelector(`[data-nav="${page}"]`)?.setAttribute("aria-current", "page");
  if (!h.startsWith("#/") || page !== "incident" || !state.investigating) closeStream();
  if (h.startsWith("#/runs/")) return showRun(h.slice(7));
  if (page === "history") return showHistory();
  if (page === "results") return showResults();
  return showIncident();
}

window.addEventListener("hashchange", route);
refreshState().then(route);
setInterval(refreshState, 10000);
