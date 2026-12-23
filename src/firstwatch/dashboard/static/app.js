// FirstWatch dashboard. No build step: plain modules, hash routing, one SSE stream.

const $ = (sel, el = document) => el.querySelector(sel);
const view = $("#view");

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const pct = (x) => `${Math.round((x ?? 0) * 100)}%`;
const secs = (s) => (s >= 90 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.round(s)}s`);
const clock = (ts) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const day = (ts) => new Date(ts * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const norm = (s) => String(s || "").toLowerCase().trim().replace(/[\s_]+/g, "-").replace(/-?service$/, "");

const ACTIONS = {
  code_fix: "Fix the code", rollback: "Roll back the commit", config_fix: "Fix the config",
  query_or_index: "Improve the query or add an index", restart: "Restart the service",
  code_fix_and_restart: "Fix the code, restart for now", escalate: "Hand over to a human",
};
const SOURCES = { metrics: "Metrics", traces: "Traces", logs: "Logs", commits: "Commits", config: "Config", containers: "Containers", code: "Code" };
// which evidence source each tool reads, so steps share colours with the evidence list
const TOOL_SOURCE = {
  service_health: "metrics", error_rate_by_operation: "metrics", error_timeline: "metrics", query_metrics: "metrics",
  find_error_traces: "traces", get_trace: "traces", search_logs: "logs", container_logs: "logs",
  list_commits: "commits", get_diff: "commits", read_file: "code", search_code: "code",
  list_containers: "containers", get_service_config: "config",
};
const STATUS = { supported: "Supported", ruled_out: "Ruled out", uncertain: "Uncertain" };

// Static replay (GitHub Pages): no server, API responses are pre-exported JSON files.
const STATIC = document.documentElement.dataset.static === "1";

function staticPath(path) {
  const [p, q] = path.split("?");
  const qs = new URLSearchParams(q || "");
  if (p === "/api/error-rate") return `data/trace/${qs.get("run") || "latest"}.json`;
  if (p.startsWith("/api/runs/")) return `data/runs/${p.slice(10)}.json`;
  return `data${p.slice(4)}.json`;
}

async function api(path, opts = {}) {
  if (STATIC) {
    if (opts.method && opts.method !== "GET") throw new Error("This is a recorded replay. Run FirstWatch locally to break and fix the shop.");
    const r = await fetch(staticPath(path));
    if (!r.ok) throw new Error("Not part of this replay.");
    return r.json();
  }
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

// ---------------- day / night ----------------

function setThemeLabel() {
  const night = document.documentElement.dataset.theme === "night";
  $("#btn-theme").setAttribute("aria-label", night ? "Switch to day mode" : "Switch to night mode");
  $("#btn-theme").title = night ? "Day mode" : "Night mode";
}
$("#btn-theme").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "night" ? "day" : "night";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("fw-theme", next);
  setThemeLabel();
});
setThemeLabel();

// ---------------- shop state & controls ----------------

let state = { fault_active: false, investigating: false, busy: false };

async function refreshState() {
  try { state = await api("/api/state"); } catch { return state; }
  if (STATIC) return state;
  const s = $("#shop-state"), label = $("span", s);
  if (state.busy) { label.textContent = "Changing the shop"; s.className = "shop-state busy"; }
  else if (state.fault_active) { label.textContent = `Fault injected at ${clock(state.injected_at)}`; s.className = "shop-state down"; }
  else { label.textContent = "Shop running normally"; s.className = "shop-state"; }
  document.body.classList.toggle("alarm", state.fault_active || state.investigating);
  $("#btn-break").disabled = state.busy || state.fault_active;
  $("#btn-reset").disabled = state.busy || !state.fault_active;
  $("#btn-investigate").disabled = state.investigating || state.busy;
  return state;
}

$("#btn-break").addEventListener("click", async () => {
  $("#btn-break").disabled = true;
  toast("Breaking the shop. A hidden fault is being deployed.");
  const poll = setInterval(refreshState, 2000);
  try {
    await api("/api/break", { method: "POST", body: "{}" });
    toast("The shop is broken. Errors take a minute or two to show, then investigate.");
  } catch (e) { toast(e.message, true); }
  clearInterval(poll);
  await refreshState();
  route();
});

$("#btn-reset").addEventListener("click", async () => {
  $("#btn-reset").disabled = true;
  toast("Restoring the shop.");
  const poll = setInterval(refreshState, 2000);
  try { await api("/api/reset", { method: "POST", body: "{}" }); toast("The shop is restored."); }
  catch (e) { toast(e.message, true); }
  clearInterval(poll);
  await refreshState();
  route();
});

$("#btn-investigate").addEventListener("click", async () => {
  try {
    await api("/api/investigate", { method: "POST", body: "{}" });
    state.investigating = true;
    refreshState();
    if (location.hash === "#/" || location.hash === "") route(); else location.hash = "#/";
  } catch (e) { toast(e.message, true); }
});

// ---------------- the error-rate trace ----------------

const THRESHOLD = 0.05;
let lastTrace = null, resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => lastTrace?.el.isConnected && renderTrace(lastTrace.el, { ...lastTrace.opts, animate: false }), 150);
});

async function renderTrace(el, { end = null, markers = [], animate = true, run = null } = {}) {
  const q = (end ? `?minutes=30&end=${end}` : "?minutes=30") + (run ? `&run=${run}` : "");
  const data = await api(`/api/error-rate${q}`).catch(() => ({ points: [], ok: false }));
  if (!el.isConnected) return null;
  lastTrace = { el, opts: { end, markers, run } };
  const pts = data.points;
  const now = pts.length ? pts[pts.length - 1][1] : null;
  const W = Math.max(300, el.clientWidth), H = 140, padB = 18, padT = 16;
  let svg;
  if (!pts.length) {
    svg = `<text class="empty" x="0" y="${H / 2}">${data.ok ? "No storefront traffic recorded in this window yet." : "Metrics are unavailable. Is the shop running?"}</text>`;
  } else {
    const t0 = pts[0][0], t1 = Math.max(pts[pts.length - 1][0], t0 + 1);
    const x = (t) => ((t - t0) / (t1 - t0)) * W;
    // scale to the data (errors are often a few percent), never below twice the threshold
    const top = Math.min(1, Math.max(THRESHOLD * 2, ...pts.map((p) => p[1])) * 1.15);
    const y = (v) => padT + (1 - Math.min(1, v / top)) * (H - padT - padB);
    const P = (t, v) => `${x(t).toFixed(1)},${y(v).toFixed(1)}`;
    const path = pts.map(([t, v], i) => `${i ? "L" : "M"}${P(t, v)}`).join("");
    let hot = "";
    pts.forEach(([t, v], i) => {
      if (v >= THRESHOLD) hot += `${i && pts[i - 1][1] >= THRESHOLD ? "L" : "M"}${P(t, v)}`;
    });
    // shaded area under each stretch above the threshold
    let area = "", run = [];
    const flush = () => {
      if (run.length > 1) {
        const base = y(THRESHOLD).toFixed(1);
        area += `M${x(run[0][0]).toFixed(1)},${base}` + run.map(([t, v]) => `L${P(t, v)}`).join("") + `L${x(run[run.length - 1][0]).toFixed(1)},${base}Z`;
      }
      run = [];
    };
    pts.forEach((p) => (p[1] >= THRESHOLD ? run.push(p) : flush()));
    flush();
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => t0 + f * (t1 - t0));
    const marks = markers.filter((m) => m.t >= t0 && m.t <= t1).map((m) => {
      const flip = x(m.t) > W - 160;
      return `<line class="marker" x1="${x(m.t)}" x2="${x(m.t)}" y1="${padT - 4}" y2="${H - padB}"/>` +
        `<text class="marker-label" x="${x(m.t) + (flip ? -5 : 5)}" y="${padT - 6}" text-anchor="${flip ? "end" : "start"}">${esc(m.label)}</text>`;
    }).join("");
    const [lt, lv] = pts[pts.length - 1];
    const isHot = lv >= THRESHOLD;
    svg = `
      <defs><linearGradient id="hotfill" x1="0" x2="0" y1="0" y2="1">
        <stop offset="0" stop-color="var(--fault)" stop-opacity="0.22"/><stop offset="1" stop-color="var(--fault)" stop-opacity="0.02"/></linearGradient></defs>
      ${ticks.map((t) => `<line class="gridline" x1="${x(t)}" x2="${x(t)}" y1="${padT}" y2="${H - padB}"/>`).join("")}
      <line class="threshold" x1="0" x2="${W}" y1="${y(THRESHOLD)}" y2="${y(THRESHOLD)}"/>
      <text class="axis" x="${W}" y="${y(THRESHOLD) - 5}" text-anchor="end">alert at 5%</text>
      <path class="area" d="${area}"/>
      <path class="line ${animate ? "draw" : ""}" d="${path}"/>
      <path class="line hot ${animate ? "draw" : ""}" d="${hot}"/>
      ${marks}
      ${isHot ? `<circle class="head-ring" cx="${x(lt)}" cy="${y(lv)}" r="4"/>` : ""}
      <circle class="head ${isHot ? "hot" : ""}" cx="${x(lt)}" cy="${y(lv)}" r="3.5"/>
      ${[0, 2, 4].map((i) => `<text class="axis" x="${x(ticks[i])}" y="${H - 2}" text-anchor="${{ 0: "start", 2: "middle", 4: "end" }[i]}">${clock(ticks[i])}</text>`).join("")}`;
  }
  const nowText = now === null ? "" : `${(now * 100).toFixed(now > 0 && now < 0.1 ? 1 : 0)}%`;
  el.innerHTML = `
    <div class="trace-head">
      <h2>Storefront requests failing, last 30 minutes</h2>
      ${now === null ? "" : `<span class="trace-now ${now >= THRESHOLD ? "bad" : ""}">${nowText}</span>`}
    </div>
    <svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Storefront error rate over the last 30 minutes${now === null ? "" : `, now ${nowText}`}">${svg}</svg>`;
  el.querySelectorAll(".draw").forEach((p) => p.style.setProperty("--len", Math.ceil(p.getTotalLength() + 2)));
  return now;
}

// ---------------- the service map ----------------

const NODES = {
  "load-generator": [40, 200], "frontend-proxy": [165, 200], frontend: [290, 200], "image-provider": [290, 330],
  ad: [430, 70], recommendation: [430, 150], checkout: [430, 290],
  "product-catalog": [580, 40], currency: [580, 108], cart: [580, 176], shipping: [580, 244], payment: [580, 312], email: [580, 380],
  "astronomy-db": [715, 40], "valkey-cart": [715, 176], quote: [715, 244],
};
const EDGES = [
  ["load-generator", "frontend-proxy"], ["frontend-proxy", "frontend"], ["frontend-proxy", "image-provider"],
  ["frontend", "ad"], ["frontend", "recommendation"], ["frontend", "checkout"], ["frontend", "product-catalog"],
  ["frontend", "currency"], ["frontend", "cart"], ["frontend", "shipping"], ["recommendation", "product-catalog"],
  ["checkout", "cart"], ["checkout", "currency"], ["checkout", "shipping"], ["checkout", "payment"],
  ["checkout", "email"], ["checkout", "product-catalog"], ["shipping", "quote"], ["cart", "valkey-cart"],
  ["product-catalog", "astronomy-db"],
];

function edgePath([a, b]) {
  const [x1, y1] = NODES[a], [x2, y2] = NODES[b];
  if (x1 === x2) return `M${x1},${y1 + 9} L${x2},${y2 - 9}`;
  const mx = (x1 + x2) / 2;
  return `M${x1 + 9},${y1} C${mx},${y1} ${mx},${y2} ${x2 - 9},${y2}`;
}

function mapHtml() {
  return `<div class="map" id="map">
    <div class="map-head"><h2>The shop, live</h2>
      <div class="legend"><span><i class="l-ok"></i>Healthy</span><span><i class="l-bad"></i>Failing</span><span><i class="l-down"></i>Not running</span></div></div>
    <svg viewBox="-10 0 780 430" role="group" aria-label="Map of the shop's services and their health">
      <defs><pattern id="dotgrid" width="16" height="16" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="1" class="dots"/></pattern></defs>
      <rect class="bg" x="-8" y="4" width="776" height="424" rx="10"/>
      <rect x="-8" y="4" width="776" height="424" rx="10" fill="url(#dotgrid)"/>
      ${EDGES.map((e) => `<path class="edge" d="${edgePath(e)}"/>`).join("")}
      ${EDGES.map((e) => `<path class="flow idle" data-from="${e[0]}" data-to="${e[1]}" d="${edgePath(e)}"/>`).join("")}
      ${Object.entries(NODES).map(([n, [x, y]]) => `
        <g class="node" data-node="${n}" tabindex="0" transform="translate(${x},${y})" role="img" aria-label="${n}">
          <circle class="halo" r="7"/><circle class="culprit" r="12"/><circle class="scan" r="13"/>
          <circle class="dot" r="6.5"/>
          <text y="25" text-anchor="middle">${n}</text>
          <text class="sub" y="40" text-anchor="middle"></text>
        </g>`).join("")}
    </svg>
    <div class="tip" id="map-tip"></div>
  </div>`;
}

let mapData = {};
let mapTimer = null;

function wireMap() {
  const map = $("#map");
  if (!map) return;
  const tip = $("#map-tip");
  const show = (g) => {
    const n = g.dataset.node, s = mapData[n] || {};
    const down = s.state && s.state !== "running";
    tip.innerHTML = `<b>${esc(n)}</b><span>${down ? `container ${esc(s.state)}` :
      s.rps ? `${s.rps.toFixed(2)} req/s, ${(s.error * 100).toFixed(1)}% errors${s.p95 ? `, p95 ${Math.round(s.p95)} ms` : ""}` : "no request metrics"}</span>`;
    const r = g.getBoundingClientRect(), m = map.getBoundingClientRect();
    tip.style.left = `${Math.max(0, Math.min(r.left - m.left - 10, m.width - 230))}px`;
    tip.style.top = `${r.top - m.top - 58}px`;
    tip.classList.add("show");
  };
  map.querySelectorAll(".node").forEach((g) => {
    g.addEventListener("mouseenter", () => show(g));
    g.addEventListener("focus", () => show(g));
    g.addEventListener("mouseleave", () => tip.classList.remove("show"));
    g.addEventListener("blur", () => tip.classList.remove("show"));
  });
}

async function refreshMap() {
  const map = $("#map");
  if (!map) return null;
  const res = await api("/api/services").catch(() => null);
  if (!res || !map.isConnected) return res;
  mapData = res.services;
  for (const g of map.querySelectorAll(".node")) {
    const s = mapData[g.dataset.node] || {};
    const down = s.state && s.state !== "running";
    const bad = !down && s.error >= THRESHOLD;
    g.classList.toggle("down", !!down);
    g.classList.toggle("bad", bad);
    $(".sub", g).textContent = down ? "not running" : bad ? `${Math.round(s.error * 100)}% errors` : s.rps ? `${s.rps.toFixed(1)} req/s` : "";
    g.setAttribute("aria-label", `${g.dataset.node}: ${down ? "not running" : bad ? `${pct(s.error)} errors` : "healthy"}`);
  }
  for (const f of map.querySelectorAll(".flow")) {
    const to = mapData[f.dataset.to] || {}, from = mapData[f.dataset.from] || {};
    const down = to.state && to.state !== "running";
    const rps = to.rps || from.rps || 0;
    f.classList.toggle("hot", !!down || to.error >= THRESHOLD);
    f.classList.toggle("idle", !rps && !down);
    // faster dashes for busier links
    f.style.animationDuration = `${Math.min(6, Math.max(0.9, 2.4 / Math.sqrt(rps + 0.05))).toFixed(2)}s`;
  }
  return res;
}

function startMap() {
  wireMap();
  clearInterval(mapTimer);
  mapTimer = setInterval(() => ($("#map") ? refreshMap() : clearInterval(mapTimer)), 10000);
  return refreshMap();
}

function markMap({ inspect = null, root = null } = {}) {
  const map = $("#map");
  if (!map) return;
  map.querySelectorAll(".node").forEach((g) => {
    g.classList.toggle("inspect", !!inspect && norm(g.dataset.node) === norm(inspect));
    g.classList.toggle("root", !!root && norm(g.dataset.node) === norm(root));
  });
}

// ---------------- incident timeline ----------------

const STAGES = [
  ["Break", "Fault deployed"], ["Detect", "Errors cross 5%"], ["Investigate", "Gathering evidence"],
  ["Decide", "Culprit named"], ["Fix", "Patch tested in a sandbox"], ["Hand over", "Waiting for your approval"], ["Confirm", "Errors back to normal"],
];

function railHtml(done, now) {
  return `<ol class="rail" aria-label="Incident progress">${STAGES.map(([b, s], i) => {
    const cls = i < done ? "done" : i === now ? "now" : "";
    return `<li class="${cls}"${i === now ? ' aria-current="step"' : ""}><b>${b}</b>${s}</li>`;
  }).join("")}</ol>`;
}

// ---------------- verdict, steps, reasoning ----------------

function firstSentence(s) {
  const m = String(s || "").match(/^.*?[.!?](\s|$)/);
  return m ? [m[0].trim(), s.slice(m[0].length).trim()] : [s, ""];
}

function verdictHtml(alert, d, stats) {
  if (!d) {
    return `<p class="alert-line"><strong>Alert</strong> ${esc(alert || "Starting the investigation")}</p>
      <p class="statement pending">Investigating. Nothing is concluded until the evidence is in.</p>`;
  }
  const [lead, rest] = firstSentence(d.summary);
  const low = d.confidence < 0.7;
  return `<p class="alert-line"><strong>Alert</strong> ${esc(alert)}</p>
    <h1 class="statement reveal ${lead.length > 100 ? "small" : ""}">${esc(lead)}</h1>
    ${rest ? `<p class="summary reveal" style="animation-delay:.1s">${esc(rest)}</p>` : ""}
    ${d.culprit_detail ? `<p class="detail">At <code>${esc(d.culprit_detail)}</code></p>` : ""}
    <dl class="facts">
      <div class="fact wide"><dt>Confidence</dt><dd>${pct(d.confidence)}
        <div class="confidence ${low ? "low" : ""}" aria-hidden="true"><span data-w="${pct(d.confidence)}"></span><i style="left:70%"></i></div>
        <div class="confidence-note">FirstWatch acts at 70% or more. Below that it hands over to a human.</div></dd></div>
      <div class="fact"><dt>Root cause</dt><dd>${esc(d.root_cause_service)}</dd></div>
      <div class="fact"><dt>Culprit</dt><dd>${d.culprit_commit ? `<code>${esc(d.culprit_commit)}</code>` : "No change"}</dd></div>
      <div class="fact"><dt>Proposed action</dt><dd>${esc(ACTIONS[d.recommended_action] || d.recommended_action)}</dd></div>
      <div class="fact"><dt>Errors started</dt><dd>${esc(d.started_at || "Unknown")}</dd></div>
    </dl>
    ${d.escalate ? `<p class="escalated">FirstWatch is not confident enough to act on this. Its evidence is below for a human to take over.</p>` : ""}
    ${stats ? `<p class="costline">${stats.tool_calls} tool calls in ${secs(stats.seconds)}, ${(stats.input_tokens + stats.output_tokens).toLocaleString()} tokens, cost $0.00</p>` : ""}`;
}

function fillBars(root = view) {
  requestAnimationFrame(() => requestAnimationFrame(() =>
    root.querySelectorAll("[data-w]").forEach((el) => (el.style.width = el.dataset.w))));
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

// events -> list items with stable keys, so live updates only touch what changed
function stepItems(events) {
  const out = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.kind === "thought") {
      out.push({ key: `t${i}`, html: `<li class="step thought"><p>${esc(e.text.slice(0, 600))}</p></li>` });
    } else if (e.kind === "tool_call") {
      const at = i;
      const res = events[i + 1]?.kind === "tool_result" ? events[++i] : null;
      const src = TOOL_SOURCE[e.name];
      const gist = res ? gistOf(res.text) : "Waiting for the result";
      out.push({ key: `c${at}${res ? "r" : ""}`, html: `<li class="step ${res?.is_error ? "err" : ""}"><details>
        <summary><span class="call">${src ? `<i class="src c-${src}" title="${SOURCES[src]}"></i>` : ""}<b>${esc(e.name)}</b>(${esc(argsText(e.input))})</span><span class="when">${secs(e.t)}</span></summary>
        ${res ? `<pre>${esc(res.text)}</pre>` : ""}
        </details><div class="gist">${esc(gist.slice(0, 180))}${res ? "" : '<span class="typing" aria-hidden="true"><i></i><i></i><i></i></span>'}</div></li>` });
    } else if (e.kind === "budget" || e.kind === "error") {
      out.push({ key: `b${i}`, html: `<li class="step thought err"><p>${esc(e.text)}</p></li>` });
    }
  }
  return out;
}

function renderSteps(ol, events, running, animate) {
  ol.querySelectorAll("li.working").forEach((li) => li.remove());
  const items = stepItems(events);
  items.forEach((it, idx) => {
    const existing = ol.children[idx];
    if (existing?.dataset.key === it.key) return;
    const tpl = document.createElement("template");
    tpl.innerHTML = it.html.trim();
    const li = tpl.content.firstElementChild;
    li.dataset.key = it.key;
    if (existing) {
      // same step, now with its result: swap in place, keep it open if it was
      if (existing.querySelector("details[open]")) li.querySelector("details")?.setAttribute("open", "");
      existing.replaceWith(li);
    } else {
      if (animate) li.classList.add("enter");
      ol.appendChild(li);
    }
  });
  while (ol.children.length > items.length) ol.lastElementChild.remove();
  const waitingOnTool = items.length && /^c\d+$/.test(items[items.length - 1].key);
  if (running && !waitingOnTool) {
    ol.insertAdjacentHTML("beforeend", `<li class="step working">Thinking<span class="typing" aria-hidden="true"><i></i><i></i><i></i></span></li>`);
  }
}

function reasoningHtml(d) {
  if (!d) return `<p class="alert-line">Hypotheses and evidence appear when the investigation ends.</p>`;
  const order = { supported: 0, uncertain: 1, ruled_out: 2 };
  const hyps = [...d.hypotheses].sort((a, b) => order[a.status] - order[b.status]).map((h, i) => `
    <div class="hyp ${h.status} reveal" style="animation-delay:${i * 0.08}s">
      <div class="hyp-head"><span class="tag ${h.status}">${STATUS[h.status]}</span><p>${esc(h.cause)}</p></div>
      <ul>${h.evidence_for.map((x) => `<li>${esc(x)}</li>`).join("")}${h.evidence_against.map((x) => `<li class="against">Against: ${esc(x)}</li>`).join("")}</ul>
    </div>`).join("");
  const counts = {};
  d.evidence.forEach((e) => (counts[e.source] = (counts[e.source] || 0) + 1));
  const mix = Object.entries(counts).map(([s, n]) => `<span class="c-${s}" style="flex-grow:${n}" title="${SOURCES[s] || s}: ${n}"></span>`).join("");
  const ev = d.evidence.map((e) => `<dt><i class="c-${e.source}"></i>${SOURCES[e.source] || esc(e.source)}</dt><dd>${esc(e.finding)}</dd>`).join("");
  const n = Object.keys(counts).length;
  return `${hyps}<h3 style="margin-top:2rem">Evidence<small>${d.evidence.length} findings from ${n} source${n === 1 ? "" : "s"}</small></h3>
    <div class="mix" aria-hidden="true">${mix}</div><dl class="evidence">${ev}</dl>`;
}

// ---------------- incident page ----------------

let stream = null;
let traceTimer = null;
function stopLive() {
  if (stream) { stream.close(); stream = null; }
  clearInterval(traceTimer);
}

function incidentShell() {
  view.innerHTML = `
    <div id="rail"></div>
    <section class="trace" id="trace"></section>
    <section class="stage"><div class="verdict" id="verdict"></div>${mapHtml()}</section>
    <section class="fixsec" id="fix" hidden></section>
    <section class="columns" id="columns" hidden>
      <div><h3 id="steps-head">Investigation</h3><ol class="steps" id="steps"></ol></div>
      <div><h3>Hypotheses</h3><div id="reasoning"></div></div>
    </section>`;
  return startMap();
}

const setRail = (done, now) => ($("#rail").innerHTML = railHtml(done, now));

function liveTrace(markers) {
  renderTrace($("#trace"), { markers: markers() });
  clearInterval(traceTimer);
  traceTimer = setInterval(() => $("#trace") && renderTrace($("#trace"), { markers: markers(), animate: false }), 15000);
}

function showLive() {
  incidentShell();
  $("#columns").hidden = false;
  const live = { alert: "", diagnosis: null, stats: null, events: [], fixEvents: [], running: true, started: Date.now() / 1000 };
  const markers = () => [
    ...(state.injected_at ? [{ t: state.injected_at, label: "Fault injected" }] : []),
    { t: live.started, label: "Investigation started" }];
  const draw = (animate) => {
    const lastCall = live.diagnosis ? null : [...live.events].reverse().find((e) => e.kind === "tool_call");
    setRail(live.diagnosis ? 4 : 2, live.diagnosis ? 4 : 2);
    if (live.diagnosis) { $("#fix").hidden = false; $("#fix").innerHTML = fixProgressHtml(live.fixEvents, "Writing a fix"); }
    const hadVerdict = !!$("#verdict .facts");
    if (live.diagnosis ? !hadVerdict : !$("#verdict .statement")) $("#verdict").innerHTML = verdictHtml(live.alert, live.diagnosis, live.stats);
    else if (!live.diagnosis) $("#verdict .alert-line").innerHTML = `<strong>Alert</strong> ${esc(live.alert || "Starting the investigation")}`;
    const n = live.events.filter((e) => e.kind === "tool_call").length;
    $("#steps-head").innerHTML = `Investigation<small>${n} step${n === 1 ? "" : "s"}${live.running ? ", in progress" : ""}</small>`;
    renderSteps($("#steps"), live.events, live.running, animate);
    if (live.diagnosis && !$("#reasoning .hyp")) $("#reasoning").innerHTML = reasoningHtml(live.diagnosis);
    else if (!live.diagnosis) $("#reasoning").innerHTML = reasoningHtml(null);
    markMap({ inspect: live.running ? lastCall?.input?.service : null, root: live.diagnosis?.root_cause_service });
    fillBars();
  };
  stopLive();
  liveTrace(markers);
  stream = new EventSource("/api/live");
  stream.onmessage = (m) => {
    const e = JSON.parse(m.data);
    if (e.kind === "start") { live.alert = e.alert; live.started = Date.now() / 1000 - e.t; }
    else if (e.kind === "done") { live.diagnosis = e.diagnosis; live.stats = e.stats; live.id = e.run_id; }
    else if (e.kind === "end") {
      live.running = false; stopLive();
      refreshState().then(() => {
        const id = live.id || e.run_id;
        if (id) { history.replaceState(null, "", `#/runs/${id}`); showRun(id, { keepScroll: true }); }
      });
      return;
    } else if (e.job !== "investigate") live.fixEvents.push(e);
    else live.events.push(e);
    draw(true);
  };
  draw(false);
}

async function showRun(id, { keepScroll = false } = {}) {
  const r = await api(`/api/runs/${encodeURIComponent(id)}`).catch((e) => ({ error: e.message }));
  if (r.error) { view.innerHTML = emptyHtml("That investigation could not be found", r.error); return; }
  const y = window.scrollY;
  incidentShell();
  $("#columns").hidden = false;
  const st = r.fix?.status;
  const rail = { proposing: [4, 4], proposed: [5, 5], approved: [6, 6], deploying: [6, 6], confirming: [6, 6],
                 recovered: [7, -1], not_recovered: [6, 6] }[st] || [4, -1];
  setRail(...rail);
  renderFix(r, id);
  $("#verdict").innerHTML = verdictHtml(r.alert, r.diagnosis, r.stats);
  const n = (r.events || []).filter((e) => e.kind === "tool_call").length;
  $("#steps-head").innerHTML = `Investigation<small>${n} step${n === 1 ? "" : "s"}</small>`;
  renderSteps($("#steps"), r.events || [], false, false);
  $("#reasoning").innerHTML = reasoningHtml(r.diagnosis);
  markMap({ root: r.diagnosis.root_cause_service });
  fillBars();
  const fixDone = r.fix?.updated_at && ["recovered", "not_recovered"].includes(st) ? r.fix.updated_at : 0;
  const end = Math.min(Math.max(r.started_at + r.stats.seconds + 300, fixDone + 60), Date.now() / 1000);
  const markers = [{ t: r.started_at, label: "Investigation started" }];
  if (fixDone) markers.push({ t: fixDone - (r.fix.confirm?.seconds || 0), label: "Fix deployed" });
  renderTrace($("#trace"), { end, markers, run: id });
  if (keepScroll) window.scrollTo(0, y);
  if (state.investigating && state.job_run === id) followJob(id);
}

// ---------------- the fix ----------------

const FIX_STATUS = {
  proposing: "Writing a fix", proposed: "Waiting for your approval", failed: "Handed over to a human",
  approved: "Approved", deploying: "Deploying", confirming: "Checking errors are back to normal",
  recovered: "Fixed: errors are back to normal", not_recovered: "Deployed, but errors did not recover",
  rejected: "Rejected",
};
const PLAN = { code_fix: "Code fix", config_fix: "Config fix", rollback: "Rollback", restart: "Restart", escalate: "No change" };

// tiny markdown: headings, bold, code, bullets, paragraphs (input is escaped first)
function md(src) {
  const inline = (t) => esc(t).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
  const out = []; let list = false;
  for (const line of String(src || "").split("\n")) {
    const l = line.trimEnd();
    if (/^\s*[-*] /.test(l)) { if (!list) { out.push("<ul>"); list = true; } out.push(`<li>${inline(l.replace(/^\s*[-*] /, ""))}</li>`); continue; }
    if (list) { out.push("</ul>"); list = false; }
    if (/^#{1,4} /.test(l)) out.push(`<h4>${inline(l.replace(/^#+ /, ""))}</h4>`);
    else if (l.trim()) out.push(`<p>${inline(l)}</p>`);
  }
  if (list) out.push("</ul>");
  return out.join("");
}

function diffHtml(diff) {
  return `<pre class="diff">${String(diff || "").split("\n").map((l) => {
    const c = l.startsWith("+++") || l.startsWith("---") ? "meta" : l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : l.startsWith("@@") ? "hunk" : l.startsWith("diff ") || l.startsWith("index ") || l.startsWith("new file") ? "meta" : "";
    return `<span class="${c}">${esc(l)}</span>`;
  }).join("\n")}</pre>`;
}

function attemptsHtml(attempts) {
  if (!attempts?.length) return "";
  return `<ol class="attempts">${attempts.map((a, i) => `
    <li class="${a.ok ? "ok" : "bad"}"><details>
      <summary><span>Attempt ${i + 1}</span><span class="verdicts">
        ${a.error ? `<em class="no">Rejected</em>` : `<em class="${a.reproduces ? "ok" : "no"}">${a.reproduces ? "✓" : "✗"} reproduces the bug</em>
        <em class="${a.fixes ? "ok" : "no"}">${a.fixes ? "✓" : "✗"} passes after the patch</em>`}</span></summary>
      <p>${esc(a.explanation)}</p>
      ${a.error ? `<p class="no">${esc(a.error)}</p>` : ""}
      ${a.test_code ? `<h5>Regression test</h5><pre>${esc(a.test_code)}</pre>` : ""}
      ${a.before ? `<h5>Before the patch</h5><pre>${esc(a.before)}</pre>` : ""}
      ${a.after ? `<h5>After the patch</h5><pre>${esc(a.after)}</pre>` : ""}
    </details></li>`).join("")}</ol>`;
}

function confirmHtml(samples) {
  if (!samples?.length) return "";
  const W = 260, H = 44, max = Math.max(0.1, ...samples.map((s) => Math.max(s.frontend || 0, s.service || 0)));
  const x = (i) => (samples.length === 1 ? W : (i / (samples.length - 1)) * W);
  const y = (v) => H - 4 - (Math.min(v || 0, max) / max) * (H - 8);
  const line = (k) => samples.map((s, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(s[k]).toFixed(1)}`).join("");
  const last = samples[samples.length - 1];
  return `<div class="confirm"><svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true">
      <line x1="0" x2="${W}" y1="${y(0.05)}" y2="${y(0.05)}" class="thr"/><path d="${line("service")}" class="svc"/><path d="${line("frontend")}" class="fe"/></svg>
    <span>Storefront errors <b>${pct(last.frontend)}</b>, service errors <b>${pct(last.service)}</b>, ${last.running ? "running" : "not running"}, checked ${samples.length} time${samples.length === 1 ? "" : "s"}</span></div>`;
}

function renderFix(r, id) {
  const el = $("#fix");
  const f = r.fix;
  if (!f) {
    el.hidden = false;
    el.innerHTML = `<div class="fix-head"><h2>Fix</h2></div><p class="muted">No fix has been proposed for this incident.</p>
      <button class="btn" type="button" data-act="propose">Propose a fix</button>`;
  } else {
    el.hidden = false;
    const waiting = f.status === "proposed";
    el.innerHTML = `
      <div class="fix-head"><h2>Proposed fix</h2><span class="fix-status s-${f.status}">${FIX_STATUS[f.status] || f.status}</span></div>
      <p class="fix-summary">${esc(f.summary || "Working on it.")}</p>
      <p class="muted">${PLAN[f.plan] || f.plan} for <b>${esc(f.service)}</b>${f.branch ? `, branch <code>${esc(f.branch)}</code>` : ""}${f.commit ? ` at <code>${esc(f.commit)}</code>` : ""}${f.attempts?.length ? `, ${f.attempts.length} sandbox attempt${f.attempts.length === 1 ? "" : "s"}` : ""}</p>
      ${waiting && !STATIC ? `<div class="approve"><button class="btn primary big" type="button" data-act="approve">Approve and deploy</button>
        <button class="btn quiet" type="button" data-act="reject">Reject</button>
        <span class="muted">Nothing changes in the shop until you approve.</span></div>` : ""}
      <div id="fix-live"></div>
      ${f.confirm?.samples ? confirmHtml(f.confirm.samples) : ""}
      <div class="fix-grid">
        <div>${f.diff ? `<h3>Change</h3>${diffHtml(f.diff)}` : ""}${attemptsHtml(f.attempts)}</div>
        <div>${f.report ? `<h3>Incident report</h3><div class="prose">${md(f.report)}</div>` : ""}
             ${f.pr ? `<details class="pr" ${f.report ? "" : "open"}><summary>Pull request description</summary><div class="prose">${md(f.pr)}</div></details>` : ""}</div>
      </div>`;
  }
  el.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", async () => {
    const act = b.dataset.act;
    if (act === "approve") b.textContent = "Deploying...";
    el.querySelectorAll("[data-act]").forEach((x) => (x.disabled = true));
    try {
      await api(`/api/runs/${encodeURIComponent(id)}/fix/${act}`, { method: "POST", body: "{}" });
      if (act === "reject") { toast("Fix rejected. The branch was deleted."); return showRun(id, { keepScroll: true }); }
      toast(act === "approve" ? "Approved. Deploying the fix and watching the error rate." : "Writing a fix.");
      await refreshState();
      followJob(id);
    } catch (e) { toast(e.message, true); el.querySelectorAll("[data-act]").forEach((x) => (x.disabled = false)); }
  }));
}

function fixProgressHtml(events, title) {
  const last = events[events.length - 1];
  const attempts = events.filter((e) => e.kind === "attempt");
  const lines = events.map((e) => {
    if (e.kind === "fix_start") return `Plan: ${PLAN[e.plan] || e.plan} for ${esc(e.service)}`;
    if (e.kind === "tool_call") return `Reading: <code>${esc(e.name)}(${esc(argsText(e.input))})</code>`;
    if (e.kind === "attempt_start") return `Attempt ${e.n}: ${esc(e.explanation)} Running the test in the sandbox.`;
    if (e.kind === "attempt") return `<span class="${e.ok ? "ok" : "no"}">Attempt ${e.n} ${e.ok ? "verified" : "failed"}</span>`;
    if (e.kind === "fallback" || e.kind === "error") return `<span class="no">${esc(e.text)}</span>`;
    if (e.kind === "deploy_start") return "Merging the change and redeploying";
    if (e.kind === "deployed") return "Deployed. Watching the error rate";
    if (e.kind === "confirmed") return e.recovered ? `<span class="ok">Errors are back to normal</span>` : `<span class="no">Errors did not recover</span>`;
    return null;
  }).filter(Boolean);
  const samples = events.filter((e) => e.kind === "confirm_sample");
  void attempts; void last;
  return `<div class="fix-head"><h2>${esc(title)}</h2><span class="fix-status s-proposing">Working<span class="typing" aria-hidden="true"><i></i><i></i><i></i></span></span></div>
    <ol class="fix-log">${lines.map((l) => `<li class="enter">${l}</li>`).join("")}</ol>${confirmHtml(samples)}`;
}

function followJob(id) {
  stopLive();
  const events = [];
  const el = $("#fix-live") || $("#fix");
  $(".approve")?.remove();
  const title = state.job === "approve" ? "Deploying the fix" : "Writing a fix";
  stream = new EventSource("/api/live");
  stream.onmessage = (m) => {
    const e = JSON.parse(m.data);
    if (e.kind === "end") { stopLive(); refreshState().then(() => showRun(id, { keepScroll: true })); return; }
    events.push(e);
    if (el.isConnected) el.innerHTML = fixProgressHtml(events, title);
  };
}

function emptyHtml(title, text) {
  return `<section class="empty-state"><h1>${esc(title)}</h1><p>${esc(text)}</p></section>`;
}

// Nothing to show yet: the shop's current health, and what to do next.
async function showQuiet() {
  const mapReady = incidentShell();
  liveTrace(() => (state.fault_active ? [{ t: state.injected_at, label: "Fault injected" }] : []));
  const res = (await mapReady) || { services: {} };
  const svcs = Object.entries(res.services || {});
  const running = svcs.filter(([, s]) => s.state === "running").length;
  const withState = svcs.filter(([, s]) => s.state).length;
  const rps = res.services?.frontend?.rps || 0;
  const worst = svcs.filter(([, s]) => s.rps).sort((a, b) => b[1].error - a[1].error)[0];
  const down = svcs.some(([, s]) => s.state && s.state !== "running");
  const hot = down || (worst && worst[1].error >= THRESHOLD);
  const broken = state.fault_active;
  setRail(broken ? (hot ? 2 : 1) : 0, broken ? (hot ? 2 : 1) : -1);
  $("#verdict").innerHTML = `
    <p class="alert-line">${broken ? `<strong>Fault active</strong> injected at ${clock(state.injected_at)}` : "No alerts"}</p>
    <h1 class="statement calm reveal">${broken ? (hot ? "Something in the shop is failing." : "A fault is in. Waiting for errors to show.") : hot ? "Part of the shop is unhealthy." : "The shop is running normally."}</h1>
    <div class="vitals">
      <span><b>${rps.toFixed(1)}</b> storefront req/s</span>
      <span><b>${running}/${withState}</b> containers running</span>
      ${worst ? `<span>Highest error rate <b>${(worst[1].error * 100).toFixed(1)}%</b> in ${esc(worst[0])}</span>` : ""}
    </div>
    <ol class="howto">
      ${broken
        ? `<li>Watch the chart: the alert fires once storefront errors cross 5%.</li><li>Choose Investigate now. FirstWatch reads metrics, traces, logs, commits and config.</li><li>Check its verdict, then restore the shop.</li>`
        : `<li>Break the shop. A random hidden fault is deployed, and FirstWatch never sees which.</li><li>Wait a minute or two for errors to show on the chart and the map.</li><li>Choose Investigate now and watch it work.</li>`}
    </ol>`;
}

async function showIncident() {
  await refreshState();
  if (state.investigating) return showLive();
  const runs = await api("/api/runs").catch(() => []);
  const latest = runs[0];
  if (state.fault_active && (!latest || latest.started_at < state.injected_at)) return showQuiet();
  if (latest) return showRun(latest.id);
  return showQuiet();
}

// ---------------- history ----------------

const confCell = (c, low) => `<div class="bar-cell ${low ? "low" : ""}"><i style="width:${Math.round(c * 60)}px"></i>${pct(c)}</div>`;

function linkRows() {
  view.querySelectorAll("tr.link").forEach((tr) => {
    const go = () => (location.hash = `#/runs/${tr.dataset.id}`);
    tr.addEventListener("click", go);
    tr.addEventListener("keydown", (e) => e.key === "Enter" && go());
  });
}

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
          <td>${esc(ACTIONS[r.action] || r.action)}</td><td class="num">${confCell(r.confidence, r.escalate)}</td>
          <td class="num">${r.tool_calls}</td><td class="num">${secs(r.seconds)}</td></tr>`).join("")}
      </tbody></table></div>`;
  linkRows();
}

// ---------------- results ----------------

const mark = (b) => (b ? `<span class="ok" aria-label="yes">✓</span>` : `<span class="no" aria-label="no">✗</span>`);

const CATEGORY = {
  crashed_service: "Crashed or unreachable service", bad_config: "Wrong config", bad_commit: "Bug in a recent commit",
  memory_leak: "Memory leak", slow_query: "Slow database query",
};

function compareBar(label, agent, base, n) {
  const w = (x) => `${Math.round((x ?? 0) * 100)}%`;
  return `<div class="cmp">
    <div class="cmp-label"><b>${esc(label)}</b>${n != null ? `<span>${n} failure${n === 1 ? "" : "s"}</span>` : ""}</div>
    <div class="cmp-bars">
      <div class="cmp-row"><span>FirstWatch</span><div class="track"><i class="agent" data-w="${w(agent)}"></i></div><em>${agent == null ? "-" : pct(agent)}</em></div>
      <div class="cmp-row"><span>Baseline</span><div class="track"><i class="base" data-w="${w(base)}"></i></div><em>${base == null ? "-" : pct(base)}</em></div>
    </div></div>`;
}

async function showResults() {
  const d = await api("/api/results").catch(() => null);
  if (!d || !d.scored) {
    view.innerHTML = emptyHtml("No scored runs yet", `${d?.library_size || 50} failures are ready. Run uv run firstwatch eval: each failure is injected, investigated, fixed and marked against the answer the agent never sees, next to a rule-based baseline.`);
    return;
  }
  const C = 2 * Math.PI * 62;
  const correct = d.rows.filter((r) => r.correct).length;
  view.innerHTML = `
    <section class="score">
      <svg viewBox="0 0 150 150" role="img" aria-label="${correct} of ${d.scored} correct">
        <circle class="track" cx="75" cy="75" r="62"/>
        <circle class="arc" cx="75" cy="75" r="62" stroke-dasharray="${C}" stroke-dashoffset="${C}" data-off="${C * (1 - (d.agent || 0))}"/>
        <text class="big" x="75" y="80" text-anchor="middle">${pct(d.agent)}</text>
        <text class="of" x="75" y="100" text-anchor="middle">diagnosed</text>
      </svg>
      <div>
        <h1>FirstWatch diagnosed ${correct} of ${d.scored} failures correctly. The baseline got ${d.rows.filter((r) => r.baseline_correct).length}.</h1>
        <p>Each failure is injected into the running shop with a hidden answer. Correct means the right service, the right culprit commit (or none) and an acceptable fix. The baseline is a simple on-call rule: restart what is down, otherwise blame the latest commit.</p>
        <div class="vitals">
          <span><b>${d.fixed == null ? "-" : pct(d.fixed)}</b> fixed and recovered</span>
          <span><b>${d.median_seconds ? secs(d.median_seconds) : "-"}</b> median time to diagnose</span>
          <span><b>$0.00</b> spent</span>
          <span><b>${d.escalated}</b> handed to a human</span>
          <span><b>${d.scored}/${d.library_size}</b> failures scored</span>
        </div>
      </div>
    </section>
    <section class="compare">
      <h2>By failure type</h2>
      ${compareBar("All failures", d.agent, d.baseline, d.scored)}
      ${d.hard.agent != null ? compareBar("Hard: decoy commits land just before the fault", d.hard.agent, d.hard.baseline, d.rows.filter((r) => r.difficulty === "hard").length) : ""}
      ${Object.entries(d.categories).map(([c, v]) => compareBar(CATEGORY[c] || c, v.agent, v.baseline, v.n)).join("")}
    </section>
    <section class="eval">
      <h2>Every failure</h2>
      <p class="meta">Latest result for each failure. Open one to replay the investigation and the fix.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>Failure</th><th>Type</th><th>FirstWatch</th><th>Baseline</th><th>Fixed</th><th>Proposed</th><th class="num">Confidence</th><th class="num">Time</th></tr></thead>
        <tbody>${d.rows.map((r) => `
          <tr ${r.run_id ? `class="link" data-id="${esc(r.run_id)}" tabindex="0"` : ""}>
            <td>${esc(r.scenario)}${r.difficulty === "hard" ? ' <span class="tag uncertain">hard</span>' : ""}</td>
            <td>${esc(CATEGORY[r.category] || r.category || "")}</td>
            <td>${mark(r.correct)}${r.error ? ` <span class="no">${esc(r.error.slice(0, 60))}</span>` : ""}</td>
            <td>${mark(r.baseline_correct)}</td>
            <td>${r.fixed == null ? "-" : mark(r.fixed)}</td>
            <td>${esc(ACTIONS[r.got?.action] || r.got?.action || "")}</td>
            <td class="num">${r.confidence == null ? "-" : confCell(r.confidence, r.escalated)}</td>
            <td class="num">${r.seconds ? secs(r.seconds) : "-"}</td></tr>`).join("")}
        </tbody></table></div>
    </section>`;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const arc = $(".score .arc");
    if (arc) arc.style.strokeDashoffset = arc.dataset.off;
  }));
  fillBars();
  linkRows();
}

// ---------------- router ----------------

async function route() {
  const h = location.hash || "#/";
  const page = h.startsWith("#/history") ? "history" : h.startsWith("#/results") ? "results" : "incident";
  document.querySelectorAll("[data-nav]").forEach((a) => a.removeAttribute("aria-current"));
  document.querySelector(`[data-nav="${page}"]`)?.setAttribute("aria-current", "page");
  stopLive();
  clearInterval(mapTimer);
  if (h.startsWith("#/runs/")) return showRun(h.slice(7));
  if (page === "history") return showHistory();
  if (page === "results") return showResults();
  return showIncident();
}

window.addEventListener("hashchange", route);
if (STATIC) {
  document.querySelectorAll("#btn-reset, #btn-break, #btn-investigate").forEach((b) => b.remove());
  $("#shop-state span").textContent = "Recorded replay of real incidents";
}
refreshState().then(route);
if (!STATIC) setInterval(refreshState, 10000);
