// FirstWatch dashboard. No build step: plain modules, hash routing, one SSE stream.

import { Signal } from "./signal.js?v=f498b64fba";
import { showGuide, question } from "./guide.js?v=f498b64fba";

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

const still = matchMedia("(prefers-reduced-motion: reduce)");

// ---------------- day / night ----------------

function setThemeLabel() {
  const night = document.documentElement.dataset.theme === "night";
  $("#btn-theme").setAttribute("aria-label", night ? "Switch to day mode" : "Switch to night mode");
  $("#btn-theme").title = night ? "Day mode" : "Night mode";
}
$("#btn-theme").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "night" ? "day" : "night";
  const flip = () => {
    document.documentElement.dataset.theme = next;
    localStorage.setItem("fw-theme", next);
    setThemeLabel();
    document.querySelectorAll("canvas").forEach((c) => c.signal?.kick());
  };
  if (!document.startViewTransition || still.matches) return flip();
  // the other theme opens as a circle from the button
  const b = $("#btn-theme").getBoundingClientRect(), x = b.left + b.width / 2, y = b.top + b.height / 2;
  const r = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  document.documentElement.classList.add("wiping");
  const vt = document.startViewTransition(flip);
  vt.ready.then(() => document.documentElement.animate(
    { clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${r}px at ${x}px ${y}px)`] },
    { duration: 700, easing: "cubic-bezier(.7,0,.2,1)", pseudoElement: "::view-transition-new(root)" })).catch(() => {});
  vt.finished.finally(() => document.documentElement.classList.remove("wiping"));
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
  $("#btn-break").hidden = state.fault_active;
  $("#btn-reset").hidden = !state.fault_active;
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

async function renderTrace(el, { end = null, markers = [], animate = true, run = null, since = 0 } = {}) {
  const q = (end ? `?minutes=30&end=${end}` : "?minutes=30") + (run ? `&run=${run}` : "");
  const data = await api(`/api/error-rate${q}`).catch(() => ({ points: [], ok: false }));
  if (!el.isConnected) return null;
  lastTrace = { el, opts: { end, markers, run, since } };
  // the shop is reset between failures, so anything older than 5 minutes belongs to the one before
  const pts = since ? data.points.filter((p) => p[0] >= since) : data.points;
  const now = pts.length ? pts[pts.length - 1][1] : null;
  const W = Math.max(260, el.clientWidth - pad(el)), H = innerWidth > 980 ? 350 : 220, padB = 26, padT = 24;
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
    const marks = markers.filter((m) => m.t >= t0 && m.t <= t1).map((m, i) => {
      const flip = x(m.t) > W - 160;
      return `<line class="marker" x1="${x(m.t)}" x2="${x(m.t)}" y1="${padT - 4}" y2="${H - padB}"/>` +
        `<text class="marker-label" x="${x(m.t) + (flip ? -5 : 5)}" y="${padT - 6 + (i % 2) * 17}" text-anchor="${flip ? "end" : "start"}">${esc(m.label)}</text>`;
    }).join("");
    const [lt, lv] = pts[pts.length - 1];
    const isHot = lv >= THRESHOLD;
    svg = `
      ${ticks.map((t) => `<line class="gridline" x1="${x(t)}" x2="${x(t)}" y1="${padT}" y2="${H - padB}"/>`).join("")}
      <line class="threshold" x1="0" x2="${W}" y1="${y(THRESHOLD)}" y2="${y(THRESHOLD)}"/>
      <text class="axis halo-text" x="${W}" y="${y(THRESHOLD) - 8}" text-anchor="end">Alert at 5%</text>
      <path class="area" d="${area}"/>
      <path class="line ${animate ? "draw" : ""}" d="${path}"/>
      <path class="line hot ${animate ? "draw" : ""}" d="${hot}"/>
      ${marks}
      ${isHot ? `<circle class="head-ring" cx="${x(lt)}" cy="${y(lv)}" r="4"/>` : ""}
      <circle class="head ${isHot ? "hot" : ""}" cx="${x(lt)}" cy="${y(lv)}" r="3.5"/>
      ${[0, 2, 4].map((i) => `<text class="axis" x="${x(ticks[i])}" y="${H - 2}" text-anchor="${{ 0: "start", 2: "middle", 4: "end" }[i]}">${clock(ticks[i])}</text>`).join("")}`;
  }
  const nowText = now === null ? "" : `${(now * 100).toFixed(now > 0 && now < 0.1 ? 1 : 0)}%`;
  el.innerHTML = `<h2 class="cap">Storefront requests failing${pts.length > 1 ? `, over ${Math.max(1, Math.round((pts[pts.length - 1][0] - pts[0][0]) / 60))} minutes` : ""}</h2>
    <div class="plot"><svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Storefront error rate${now === null ? "" : `, at the end ${nowText}`}">${svg}</svg><i class="hair"></i><output class="read"></output></div>`;
  wireRead(el, pts, W);
  setSignal(pts);
  el.querySelectorAll(".draw").forEach((p) => p.style.setProperty("--len", Math.ceil(p.getTotalLength() + 2)));
  return now;
}

const pad = (el) => { const c = getComputedStyle(el); return parseFloat(c.paddingLeft) + parseFloat(c.paddingRight); };

// move over the chart to read one moment of it
function wireRead(el, pts, W) {
  const plot = $(".plot", el), hair = $(".hair", el), read = $(".read", el);
  if (pts.length < 2) return;
  plot.addEventListener("pointermove", (e) => {
    const b = plot.getBoundingClientRect(), u = Math.min(1, Math.max(0, (e.clientX - b.left) / b.width));
    const t = pts[0][0] + u * (pts[pts.length - 1][0] - pts[0][0]);
    const p = pts.reduce((a, q) => (Math.abs(q[0] - t) < Math.abs(a[0] - t) ? q : a));
    hair.style.transform = `translateX(${u * b.width}px)`;
    read.textContent = `${clock(p[0])}  ${(p[1] * 100).toFixed(1)}%`;
    read.style.transform = `translateX(${Math.min(u * b.width + 10, b.width - 130)}px)`;
    plot.classList.add("on");
  });
  plot.addEventListener("pointerleave", () => plot.classList.remove("on"));
}

// ---------------- status: one word and one plain sentence ----------------

let story = null; // what a finished run has to say; null while watching the live shop
const per100 = (v) => (v > 0 && v < 0.01 ? "fewer than 1" : `${Math.round(v * 100)}`);

function runStory(r) {
  const svc = r.diagnosis.root_cause_service, st = r.fix?.status;
  const after = {
    recovered: ["Fixed", "The fix is live and requests work again."],
    proposed: ["Found", "A fix is ready and waiting for your approval."],
    not_recovered: ["Not fixed", "The fix went live, but errors did not go away."],
    rejected: ["Found", "The proposed fix was rejected."],
    failed: ["Found", "It needs a human to fix it."],
  }[st] || ["Found", st ? "The fix is on its way." : "No fix has been written yet."];
  return { word: after[0], bad: st === "not_recovered", text: (peak) =>
    `The cause was in ${svc}. ${peak >= THRESHOLD ? `At the worst point, ${per100(peak)} of every 100 requests to the shop failed.` : "Most of the shop kept working: fewer than 5 of every 100 requests failed overall."} ${after[1]}` };
}

function setSignal(pts) {
  const c = $("#signal canvas");
  if (!c) return;
  c.signal ||= new Signal(c);
  const now = pts.length ? pts[pts.length - 1][1] : null;
  let word, text, level = 0;
  if (story) {
    word = story.word; text = story.text(Math.max(0, ...pts.map((p) => p[1]))); level = story.bad ? 0.6 : 0;
  } else if (now === null) {
    word = "No data"; text = "The shop is not sending any numbers. Check that it is running.";
  } else if (now >= THRESHOLD) {
    word = "Failing"; level = Math.min(1, 0.45 + now);
    text = `Right now ${per100(now)} of every 100 requests from shoppers fail. The alert goes off at 5.`;
  } else if (state.fault_active) {
    word = "Broken"; level = 0.3; text = "A fault is in the shop, but shoppers are not seeing many errors yet.";
  } else {
    word = "Healthy"; text = now > 0.001 ? `Only ${per100(now)} of every 100 requests fail. The alert goes off at 5.` : "Shoppers can browse and buy. No requests are failing.";
  }
  c.signal.set(word, level);
  c.setAttribute("aria-label", word);
  $("#signal .say").textContent = text;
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
  return `<div class="tile inv map t-map" id="map">
    <div class="map-head"><h2 class="cap">${STATIC ? "The shop" : "The shop, live"}</h2>
      <div class="legend"><span><i class="l-ok"></i>Healthy</span><span><i class="l-bad"></i>Failing</span><span><i class="l-down"></i>Not running</span></div></div>
    <div class="map-scroll">
    <svg viewBox="-10 0 780 430" role="group" aria-label="Map of the shop's services and their health">
      ${EDGES.map((e) => `<path class="edge" d="${edgePath(e)}"/>`).join("")}
      ${EDGES.map((e) => `<path class="flow idle" data-from="${e[0]}" data-to="${e[1]}" d="${edgePath(e)}"/>`).join("")}
      ${Object.entries(NODES).map(([n, [x, y]]) => `
        <g class="node" data-node="${n}" tabindex="0" transform="translate(${x},${y})" role="img" aria-label="${n}">
          <circle class="halo" r="7"/><circle class="culprit" r="12"/><circle class="scan" r="13"/>
          <circle class="dot" r="6.5"/>
          <text y="25" text-anchor="middle">${n}</text>
          <text class="sub" y="40" text-anchor="middle"></text>
        </g>`).join("")}
    </svg></div>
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
  ["Break", "Something goes wrong"], ["Detect", "An alert goes off"], ["Investigate", "It looks for clues"],
  ["Decide", "It names the cause"], ["Fix", "It prepares a fix"], ["Hand over", "A person approves it"], ["Confirm", "Errors are gone"],
];

// the tile that shows each stage, so the list doubles as a menu
const STAGE_AT = ["trace", "trace", "steps-tile", "verdict", "fix", "fix", "trace"];

function railHtml(done, now) {
  return `<ol class="rail" aria-label="Incident progress">${STAGES.map(([b, s], i) => {
    const cls = i < done ? "done" : i === now ? "now" : "";
    return `<li class="${cls}"${i === now ? ' aria-current="step"' : ""}><button type="button" data-goto="${STAGE_AT[i]}"><b>${b}</b><span>${s}</span></button></li>`;
  }).join("")}</ol>`;
}

// ---------------- verdict, steps, reasoning ----------------

function firstSentence(s) {
  const m = String(s || "").match(/^.*?[.!?](\s|$)/);
  return m ? [m[0].trim(), s.slice(m[0].length).trim()] : [s, ""];
}

const sizeOf = (t) => (t.length > 120 ? "s" : t.length > 64 ? "m" : "l");

function verdictHtml(alert, d) {
  if (!d) {
    return `<p class="alert-line">${esc(alert || "Starting the investigation")}</p>
      <h1 class="statement l">Looking for the cause<span class="typing" aria-hidden="true"><i></i><i></i><i></i></span></h1>
      <p class="summary">Nothing is concluded until the evidence is in.</p>`;
  }
  const [lead, rest] = firstSentence(d.summary);
  return `<p class="alert-line">${esc(alert)}</p>
    <h1 class="statement ${sizeOf(lead)}">${esc(lead)}</h1>
    ${rest ? `<p class="summary">${esc(rest)}</p>` : ""}
    ${d.culprit_detail ? `<p class="detail"><code>${esc(d.culprit_detail)}</code></p>` : ""}
    ${d.escalate ? `<p class="escalated">FirstWatch is not confident enough to act on this. A human should take over from the evidence below.</p>` : ""}`;
}

const when = (t) => (Number.isNaN(Date.parse(t)) ? (t ? `Errors started ${esc(t)}` : "") : `Errors started at ${clock(Date.parse(t) / 1000)}`);

// the tiles beside the verdict
function factsHtml(d, stats) {
  if (!d) return "";
  const low = d.confidence < 0.7;
  return `<div class="tile level ${low ? "low" : ""}" style="--at:${Math.round(d.confidence * 100)}%">
      <i class="fill" aria-hidden="true"></i><i class="bar70" aria-hidden="true"><span>70% to act</span></i>
      <div class="level-text"><h2 class="cap">Confidence</h2><b class="huge">${pct(d.confidence)}</b></div>
      <div class="level-text over" aria-hidden="true"><h2 class="cap">Confidence</h2><b class="huge">${pct(d.confidence)}</b></div></div>
    <div class="tile inv"><h2 class="cap">Root cause</h2><b class="big fit">${esc(d.root_cause_service).replace(/-/g, "-<wbr>")}</b>
      <p>${d.culprit_commit ? `Commit <code>${esc(d.culprit_commit)}</code>` : "No commit to blame"}</p></div>
    <div class="tile"><h2 class="cap">What to do</h2><b class="big">${esc(ACTIONS[d.recommended_action] || d.recommended_action)}</b><p>${when(d.started_at)}</p></div>
    ${stats ? `<div class="tile"><h2 class="cap">Time to diagnose</h2><b class="huge">${secs(stats.seconds)}</b>
      <p>${stats.tool_calls} tool calls, ${(stats.input_tokens + stats.output_tokens).toLocaleString()} tokens, $0.00</p></div>` : ""}`;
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
      out.push({ key: `t${i}`, html: `<li class="step thought">${md(e.text.length > 900 ? `${e.text.slice(0, 900)}...` : e.text)}</li>` });
    } else if (e.kind === "tool_call") {
      const at = i;
      const res = events[i + 1]?.kind === "tool_result" ? events[++i] : null;
      const src = TOOL_SOURCE[e.name];
      const again = res && /^You already made this exact call/.test(res.text);
      const gist = again ? "Asked for this already, so the call was skipped" : res ? gistOf(res.text) : "Waiting for the result";
      out.push({ key: `c${at}${res ? "r" : ""}`, html: `<li class="step ${again ? "again" : res?.is_error ? "err" : ""}"><details>
        <summary><span class="call">${question(e.name) || src ? `<span class="src">${question(e.name) || SOURCES[src]}</span>` : ""}<b>${esc(e.name)}</b>(${esc(argsText(e.input))})</span><span class="when">${secs(e.t)}</span></summary>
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
  if (!d) return `<p class="muted">Hypotheses and evidence appear when the investigation ends.</p>`;
  const order = { supported: 0, uncertain: 1, ruled_out: 2 };
  const hyps = [...d.hypotheses].sort((a, b) => order[a.status] - order[b.status]).map((h) => `
    <div class="hyp ${h.status}">
      <div class="hyp-head"><p>${esc(h.cause)}</p><span class="tag ${h.status}">${STATUS[h.status]}</span></div>
      <ul>${h.evidence_for.map((x) => `<li>${esc(x)}</li>`).join("")}${h.evidence_against.map((x) => `<li class="against">Against: ${esc(x)}</li>`).join("")}</ul>
    </div>`).join("");
  const counts = {};
  d.evidence.forEach((e) => (counts[e.source] = (counts[e.source] || 0) + 1));
  const mix = Object.entries(counts).map(([s, n]) => `<span style="flex-grow:${n}"><b>${n}</b>${SOURCES[s] || esc(s)}</span>`).join("");
  const ev = d.evidence.map((e) => `<dt>${SOURCES[e.source] || esc(e.source)}</dt><dd>${esc(e.finding)}</dd>`).join("");
  const n = Object.keys(counts).length;
  return `${hyps}<h3 class="gap">Evidence<small>${d.evidence.length} findings from ${n} source${n === 1 ? "" : "s"}</small></h3>
    <div class="mix">${mix}</div><dl class="evidence">${ev}</dl>`;
}

// ---------------- incident page ----------------

let stream = null;
let traceTimer = null;
function stopLive() {
  if (stream) { stream.close(); stream = null; }
  clearInterval(traceTimer);
}

const DOCK = [["signal", "Status"], ["verdict", "Cause"], ["trace", "Errors and map"], ["fix", "Fix"], ["steps-tile", "Evidence"]];

function spy() {
  const dock = $(".dock-parts");
  if (!dock) return;
  const end = innerHeight + scrollY >= document.documentElement.scrollHeight - 4;
  const seen = DOCK.map(([id]) => $(`#${id}`)).filter((el) => el && el.offsetParent !== null);
  const at = end && scrollY > 0 ? seen[seen.length - 1] : seen.filter((el) => el.getBoundingClientRect().top < innerHeight * 0.4).pop() || seen[0];
  dock.querySelectorAll("button").forEach((b) => {
    const el = $(`#${b.dataset.goto}`), on = el === at;
    b.hidden = !el || el.hidden;
    if (on && !b.hasAttribute("aria-current")) dock.scrollTo?.({ left: b.offsetLeft - dock.clientWidth / 2 + b.offsetWidth / 2, behavior: "smooth" });
    if (on) b.setAttribute("aria-current", "true"); else b.removeAttribute("aria-current");
  });
}
addEventListener("scroll", () => requestAnimationFrame(spy), { passive: true });
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-goto]"), el = b && $(`#${b.dataset.goto}`);
  if (!el || el.hidden) return;
  if (b.dataset.goto === "signal") scrollTo({ top: 0, behavior: still.matches ? "auto" : "smooth" });
  else el.scrollIntoView({ behavior: still.matches ? "auto" : "smooth", block: "start" });
  // flash the edge of the tile you asked for
  if (!still.matches) el.animate({ transform: ["scale(1)", "scale(.985)", "scale(1)"] }, { duration: 500, delay: 250, easing: "ease-in-out" });
});

function wireDock() { spy(); }

// walk through past incidents without going back to the list
async function wireRuns(id) {
  const runs = await api("/api/runs").catch(() => []), i = runs.findIndex((r) => r.id === id);
  for (const [el, r] of [[$("#older"), runs[i + 1]], [$("#newer"), runs[i - 1]]]) {
    if (!el || i < 0 || !r) continue;
    el.hidden = false; el.href = `#/runs/${r.id}`; el.title = firstSentence(r.summary)[0];
  }
}

function incidentShell() {
  story = null;
  view.innerHTML = `<div class="bento incident">
      <section class="tile inv t-signal" id="signal"><canvas role="img" aria-label="Shop status"></canvas><p class="say"></p></section>
      <section class="tile t-rail" id="rail"></section>
      <section class="tile t-verdict" id="verdict"></section>
      <div class="t-facts" id="facts"></div>
      <section class="tile t-trace trace" id="trace"></section>
      ${mapHtml()}
      <section class="t-fix" id="fix" hidden></section>
      <section class="tile t-steps" id="steps-tile" data-late hidden><h3 id="steps-head">What it checked</h3><p class="lead">Each question FirstWatch asked, in order. Open one to see the full answer it got back.</p><ol class="steps" id="steps"></ol></section>
      <section class="tile t-why" data-late hidden><h3>What it suspected</h3><p class="lead">Every possible cause it considered, and why it kept or dropped each one.</p><div id="reasoning"></div></section>
    </div>
    <nav class="dock" aria-label="Parts of this incident"><a class="step-run" id="older" hidden>Older</a><div class="dock-parts">${DOCK.map(([id, t]) =>
      `<button type="button" data-goto="${id}">${t}</button>`).join("")}</div><a class="step-run" id="newer" hidden>Newer</a></nav>`;
  opening();
  wireDock();
  return startMap();
}

const showLate = () => view.querySelectorAll("[data-late]").forEach((x) => (x.hidden = false));

// one entrance per page: the tiles open in reading order
function opening() {
  if (still.matches) return;
  [...view.querySelectorAll(".tile")].slice(0, 14).forEach((t, i) => t.animate(
    { clipPath: ["inset(0 0 100% 0 round 24px)", "inset(0 0 0% 0 round 24px)"] },
    { duration: 650, delay: i * 45, easing: "cubic-bezier(.7,0,.15,1)", fill: "backwards" }));
}

const setRail = (done, now) => ($("#rail").innerHTML = railHtml(done, now));

function liveTrace(markers) {
  renderTrace($("#trace"), { markers: markers() });
  clearInterval(traceTimer);
  traceTimer = setInterval(() => $("#trace") && renderTrace($("#trace"), { markers: markers(), animate: false }), 15000);
}

function showLive() {
  incidentShell();
  showLate();
  const live = { alert: "", diagnosis: null, stats: null, events: [], fixEvents: [], running: true, started: Date.now() / 1000 };
  const markers = () => [
    ...(state.injected_at ? [{ t: state.injected_at, label: "Fault injected" }] : []),
    { t: live.started, label: "Investigation started" }];
  const draw = (animate) => {
    const lastCall = live.diagnosis ? null : [...live.events].reverse().find((e) => e.kind === "tool_call");
    setRail(live.diagnosis ? 4 : 2, live.diagnosis ? 4 : 2);
    if (live.diagnosis) { $("#fix").hidden = false; $("#fix").innerHTML = `<div class="tile inv wide">${fixProgressHtml(live.fixEvents, "Writing a fix")}</div>`; }
    const hadVerdict = !!$("#facts .level");
    if (live.diagnosis ? !hadVerdict : !$("#verdict .statement")) {
      $("#verdict").innerHTML = verdictHtml(live.alert, live.diagnosis);
      $("#facts").innerHTML = factsHtml(live.diagnosis, live.stats);
    }
    else if (!live.diagnosis) $("#verdict .alert-line").textContent = live.alert || "Starting the investigation";
    const n = live.events.filter((e) => e.kind === "tool_call").length;
    $("#steps-head").innerHTML = `What it checked<small>${n} step${n === 1 ? "" : "s"}${live.running ? ", in progress" : ""}</small>`;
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

// a finished run shows its first steps; the rest open on request
function foldSteps(keep = 7) {
  const ol = $("#steps"), extra = [...ol.children].slice(keep);
  if (extra.length < 3) return;
  extra.forEach((li) => (li.hidden = true));
  ol.insertAdjacentHTML("afterend", `<button class="btn more" type="button">Show all ${ol.children.length} steps</button>`);
  ol.nextElementSibling.addEventListener("click", (e) => { extra.forEach((li) => (li.hidden = false)); e.target.remove(); });
}

async function showRun(id, { keepScroll = false } = {}) {
  const r = await api(`/api/runs/${encodeURIComponent(id)}`).catch((e) => ({ error: e.message }));
  if (r.error) { view.innerHTML = emptyHtml("That investigation could not be found", r.error); return; }
  const y = window.scrollY;
  incidentShell();
  showLate();
  story = runStory(r);
  wireRuns(id);
  const st = r.fix?.status;
  const rail = { proposing: [4, 4], proposed: [5, 5], approved: [6, 6], deploying: [6, 6], confirming: [6, 6],
                 recovered: [7, -1], not_recovered: [6, 6] }[st] || [4, -1];
  setRail(...rail);
  renderFix(r, id);
  $("#verdict").innerHTML = verdictHtml(r.alert, r.diagnosis);
  $("#facts").innerHTML = factsHtml(r.diagnosis, r.stats);
  const n = (r.events || []).filter((e) => e.kind === "tool_call").length;
  $("#steps-head").innerHTML = `What it checked<small>${n} step${n === 1 ? "" : "s"}</small>`;
  renderSteps($("#steps"), r.events || [], false, false);
  foldSteps();
  $("#reasoning").innerHTML = reasoningHtml(r.diagnosis);
  markMap({ root: r.diagnosis.root_cause_service });
  fillBars();
  const fixDone = r.fix?.updated_at && ["recovered", "not_recovered"].includes(st) ? r.fix.updated_at : 0;
  const end = Math.min(Math.max(r.started_at + r.stats.seconds + 300, fixDone + 60), Date.now() / 1000);
  const markers = [{ t: r.started_at, label: "Investigation started" }];
  if (fixDone) markers.push({ t: fixDone - (r.fix.confirm?.seconds || 0), label: "Fix deployed" });
  renderTrace($("#trace"), { end, markers, run: id, since: r.started_at - 300 });
  if (keepScroll) window.scrollTo(0, y);
  spy();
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
  const W = 420, H = 90, max = Math.max(0.1, ...samples.map((s) => Math.max(s.frontend || 0, s.service || 0)));
  const x = (i) => (samples.length === 1 ? W : (i / (samples.length - 1)) * W);
  const y = (v) => H - 4 - (Math.min(v || 0, max) / max) * (H - 8);
  const line = (k) => samples.map((s, i) => (s[k] == null ? "" : `${i && samples[i - 1][k] != null ? "L" : "M"}${x(i).toFixed(1)},${y(s[k]).toFixed(1)}`)).join("");
  const last = samples[samples.length - 1];
  return `<div class="confirm"><svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true">
      <line x1="0" x2="${W}" y1="${y(0.05)}" y2="${y(0.05)}" class="thr"/><path d="${line("service")}" class="svc"/><path d="${line("frontend")}" class="fe"/></svg>
    <span>Storefront errors <b>${pct(last.frontend)}</b>, service errors <b>${last.service == null ? "no traffic yet" : pct(last.service)}</b>, ${last.running ? "running" : "not running"}, checked ${samples.length} time${samples.length === 1 ? "" : "s"}</span></div>`;
}

function renderFix(r, id) {
  const el = $("#fix");
  const f = r.fix;
  if (!f) {
    el.hidden = false;
    el.innerHTML = `<div class="tile inv wide"><div class="fix-head"><h2>No fix proposed yet</h2></div>
      ${STATIC ? "" : `<div class="approve"><button class="btn solid giant" type="button" data-act="propose">Propose a fix</button></div>`}<div id="fix-live"></div></div>`;
  } else {
    el.hidden = false;
    const waiting = f.status === "proposed";
    el.innerHTML = `
      <div class="tile inv wide">
        <div class="fix-head"><p class="cap">${PLAN[f.plan] || f.plan} for ${esc(f.service)}</p><span class="fix-status s-${f.status}">${FIX_STATUS[f.status] || f.status}</span></div>
        <h2 class="statement ${sizeOf(f.summary || "")}">${esc(f.summary || "Working on it.")}</h2>
        ${f.branch || f.commit ? `<p class="muted">${f.branch ? `Branch <code>${esc(f.branch)}</code>` : ""}${f.commit ? ` at <code>${esc(f.commit)}</code>` : ""}${f.attempts?.length ? `, ${f.attempts.length} sandbox attempt${f.attempts.length === 1 ? "" : "s"}` : ""}</p>` : ""}
        ${waiting && !STATIC ? `<div class="approve"><button class="btn solid giant" type="button" data-act="approve">Approve and deploy</button>
          <button class="btn giant" type="button" data-act="reject">Reject</button>
          <span class="muted">Nothing changes in the shop until you approve.</span></div>` : ""}
        <div id="fix-live"></div>
        ${f.confirm?.samples ? confirmHtml(f.confirm.samples) : ""}
      </div>
      ${f.diff || f.attempts?.length ? `<div class="tile t-diff ${f.report || f.pr ? "" : "wide"}">${f.diff ? `<h3>The change</h3>${diffHtml(f.diff)}` : ""}${attemptsHtml(f.attempts)}</div>` : ""}
      ${f.report || f.pr ? `<div class="tile t-report ${f.diff || f.attempts?.length ? "" : "wide"}">${f.report ? `<h3>Incident report</h3><div class="prose">${md(f.report)}</div>` : ""}
        ${f.pr ? `<details class="pr" ${f.report ? "" : "open"}><summary>Pull request description</summary><div class="prose">${md(f.pr)}</div></details>` : ""}</div>` : ""}`;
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
  return `<div class="fix-head"><h2>${esc(title)}</h2><span class="fix-status">Working<span class="typing" aria-hidden="true"><i></i><i></i><i></i></span></span></div>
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
  return `<div class="bento"><section class="tile inv wide empty-state"><h1 class="statement l">${esc(title)}</h1><p class="summary">${esc(text)}</p></section></div>`;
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
  setRail(broken && hot ? 1 : 0, broken ? (hot ? 1 : 0) : -1);
  $("#verdict").innerHTML = `
    <p class="alert-line">${broken ? `Fault put in at ${clock(state.injected_at)}` : "No alerts"}</p>
    <h1 class="statement l">${broken ? (hot ? "Ready to investigate." : "Waiting for errors to show.") : "Break something to begin."}</h1>
    <p class="summary">${broken
      ? "FirstWatch reads metrics, traces, logs, commits and config, names the cause, and writes a fix for you to approve."
      : "A random hidden fault goes into the shop, and FirstWatch is never told which. Give it a minute or two to show, then investigate."}</p>
    ${STATIC ? "" : `<button class="btn solid" type="button" data-press="${broken ? "btn-investigate" : "btn-break"}">${broken ? "Investigate now" : "Break the shop"}</button>`}`;
  $("[data-press]")?.addEventListener("click", (e) => $(`#${e.target.dataset.press}`).click());
  $("#facts").innerHTML = `
    <div class="tile"><h2 class="cap">Storefront traffic</h2><b class="huge">${rps.toFixed(1)}</b><p>requests a second</p></div>
    <div class="tile inv"><h2 class="cap">Containers running</h2><b class="huge">${running}<small>/${withState}</small></b></div>
    <div class="tile span2"><h2 class="cap">Worst service right now</h2>${worst && worst[1].error > 0.001
      ? `<b class="huge ${worst[1].error >= THRESHOLD ? "bad" : ""}">${(worst[1].error * 100).toFixed(1)}%</b><p>of requests failing in ${esc(worst[0])}</p>`
      : `<b class="big">${svcs.length ? "None are failing" : "No data"}</b>`}</div>`;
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

function linkRows() {
  view.querySelectorAll("[data-id]").forEach((tr) => {
    const go = () => (location.hash = `#/runs/${tr.dataset.id}`);
    tr.addEventListener("click", go);
    tr.addEventListener("keydown", (e) => e.key === "Enter" && go());
  });
}

async function showHistory() {
  const [runs, scored] = await Promise.all([api("/api/runs").catch(() => []), api("/api/results").catch(() => null)]);
  const named = Object.fromEntries((scored?.rows || []).map((r) => [r.run_id, failureName(r.scenario)]));
  if (!runs.length) { view.innerHTML = emptyHtml("No investigations yet", "Every investigation FirstWatch runs is kept here, with its steps and evidence."); return; }
  view.innerHTML = `
    <h1 class="page-title">${runs.length} failure${runs.length === 1 ? "" : "s"}</h1>
    <p class="page-lead">Each row is one time the practice shop was broken. Open it to see what FirstWatch checked, what it decided and whether the fix worked.</p>
    <ol class="log">${runs.map((r) => `
      <li data-id="${esc(r.id)}" tabindex="0" role="link">
        <time>${day(r.started_at)}</time><b>${esc(named[r.id] || r.service)}</b><p>${esc(firstSentence(r.summary)[0])}</p>
        <span class="act">${esc(r.fix_status ? FIX_STATUS[r.fix_status] || r.fix_status : ACTIONS[r.action] || r.action)}</span>
        <span class="n">${pct(r.confidence)}<small>sure</small></span><span class="n">${secs(r.seconds)}<small>${r.tool_calls} steps</small></span></li>`).join("")}</ol>`;
  linkRows();
}

// ---------------- results ----------------

const mark = (b) => (b ? "Yes" : `<span class="miss">No</span>`);

// scenario ids are for the command line; people get a sentence
const PART = { ad: "adverts", "astronomy-db": "the product database", cart: "the basket", catalog: "the product list", "product-catalog": "the product list",
  checkout: "checkout", currency: "currency conversion", email: "order emails", payment: "payments", postgres: "the product database", quote: "shipping prices",
  recommendation: "recommendations", shipping: "shipping", "valkey-cart": "basket storage", "cart-valkey": "basket storage" };
const NAMED = {
  "payment-expiry-year": "Card expiry year read wrongly", "card-number-truncated": "Card number cut short", "card-type-allowlist": "Accepted card types changed",
  "cvv-length": "Security code length check wrong", "expiry-compare-flipped": "Expiry date check reversed", "loyalty-off-by-one": "Loyalty points off by one",
  "valid-field-renamed": "Card check reads a renamed field", "validator-wrong-arg": "Card check given the wrong value",
  "leak-audit-trail": "Payments run out of memory: audit trail", "leak-idempotency-cache": "Payments run out of memory: saved receipts", "leak-timer": "Payments run out of memory: timers",
  "slow-popularity-view": "Slow database: popularity", "slow-price-history": "Slow database: price history",
};
function failureName(id) {
  const base = id.replace(/^m\d+-/, "").replace(/-decoys$/, ""), extra = /-decoys$/.test(id) ? ", with decoys" : "";
  if (NAMED[base]) return NAMED[base] + extra;
  const m = base.match(/^(.*?)-(down|addr-host|addr-port|host|addr)$/);
  if (!m) return id;
  const part = PART[m[1]] || m[1];
  const text = m[2] === "down" ? `${part} switched off` : m[2] === "addr-port" ? `Wrong port for ${part}` : `Wrong address for ${part}`;
  return text[0].toUpperCase() + text.slice(1) + extra;
}

const CATEGORY = {
  crashed_service: "Crashed or unreachable service", bad_config: "Wrong config", bad_commit: "Bug in a recent commit",
  memory_leak: "Memory leak", slow_query: "Slow database query",
};

function compareBar(label, agent, base, n) {
  const row = (name, v, cls) => `<div class="cmp-row"><span>${name}</span><div class="track"><i class="${cls}" data-w="${v == null ? "0%" : pct(v)}"></i></div><em>${v == null ? "-" : pct(v)}</em></div>`;
  return `<div class="cmp"><div class="cmp-label"><b>${esc(label)}</b><span>${n} failure${n === 1 ? "" : "s"}</span></div>
    <div>${row("FirstWatch", agent, "agent")}${row("Simple rule", base, "base")}</div></div>`;
}

const verdictWord = (r) => (r.error ? "crashed" : r.correct ? (r.fixed ? "diagnosed and fixed" : "diagnosed") : "missed");

function matrixHtml(d) {
  const cells = d.rows.map((r) => `<li class="${r.error || !r.correct ? "no" : r.fixed ? "yes" : "half"}" ${r.run_id ? `data-id="${esc(r.run_id)}" tabindex="0" role="link"` : ""}
    data-name="${esc(failureName(r.scenario))}: ${verdictWord(r)}" aria-label="${esc(failureName(r.scenario))}: ${verdictWord(r)}"></li>`).join("");
  return `<ol class="matrix">${cells}${`<li class="wait" aria-hidden="true"></li>`.repeat(Math.max(0, d.library_size - d.rows.length))}</ol>`;
}

async function showResults() {
  const d = await api("/api/results").catch(() => null);
  if (!d) { view.innerHTML = emptyHtml("Results could not be loaded", "Check that the dashboard is still running, then reload."); return; }
  const correct = d.rows.filter((r) => r.correct).length, base = d.rows.filter((r) => r.baseline_correct).length;
  const none = !d.scored;
  view.innerHTML = `<div class="bento results">
    <section class="tile inv t-score" id="score"><canvas role="img" aria-label="${none ? "Nothing scored yet" : `${pct(d.agent)} diagnosed correctly`}"></canvas>
      <p class="say">${none ? `${d.library_size} failures are ready to test. None has been scored yet.` : `FirstWatch found the real cause of ${correct} out of ${d.scored} failures. That is ${pct(d.agent)}.`}</p></section>
    <section class="tile t-base"><h2 class="cap">${none ? "What it is up against" : "A simple on-call rule gets"}</h2>${none ? "" : `<b class="huge">${pct(d.baseline)}</b>`}
      <p>${none ? "" : `${base} of ${d.scored}. `}The rule restarts whatever is down, and otherwise blames the latest commit.</p></section>
    <section class="tile t-matrix"><h2 class="cap" id="cell-name">Every failure</h2>${matrixHtml(d)}
      <div class="keys"><span><i class="yes"></i>Diagnosed and fixed</span><span><i class="half"></i>Diagnosed</span><span><i class="no"></i>Missed</span><span><i class="wait"></i>Not run yet</span></div></section>
    ${none ? `<section class="tile inv t-how"><h2 class="cap">To score them</h2><p class="cmd"><code>uv run firstwatch eval</code></p><p>Each failure is put into the running shop, investigated, fixed, and marked against an answer FirstWatch never sees.</p></section>` : `
    <section class="tile inv t-n"><h2 class="cap">Fixed, with the shop healthy after</h2><b class="huge">${d.fixed == null ? "-" : pct(d.fixed)}</b></section>
    <section class="tile t-n"><h2 class="cap">Typical time to find the cause</h2><b class="huge">${d.median_seconds ? secs(d.median_seconds) : "-"}</b></section>
    <section class="tile t-n"><h2 class="cap">Handed to a human</h2><b class="huge">${d.escalated}</b></section>
    <section class="tile inv t-n"><h2 class="cap">Spent on AI</h2><b class="huge">$0</b></section>
    <section class="tile wide"><h3>By kind of failure</h3><p class="lead">How often each one named the real cause. On this test they tie overall: the broken change was always the newest one, which suits the simple rule. The rule cannot fix anything.</p>
      ${d.hard.agent != null ? compareBar("Hard, with decoy commits", d.hard.agent, d.hard.baseline, d.rows.filter((r) => r.difficulty === "hard").length) : ""}
      ${Object.entries(d.categories).map(([c, v]) => compareBar(CATEGORY[c] || c, v.agent, v.baseline, v.n)).join("")}</section>
    <section class="tile wide"><h3>All results</h3><p class="lead">Every failure, one row each. Open a row to see how FirstWatch worked through it.</p><div class="table-wrap"><table>
      <thead><tr><th>Failure</th><th>Kind</th><th>FirstWatch right</th><th>Rule right</th><th>Fixed</th><th>Proposed</th><th class="num">Confidence</th><th class="num">Time</th></tr></thead>
      <tbody>${d.rows.map((r) => `
        <tr ${r.run_id ? `class="link" data-id="${esc(r.run_id)}" tabindex="0"` : ""}>
          <td>${esc(failureName(r.scenario))}<small>${esc(r.scenario)}</small></td><td>${esc(CATEGORY[r.category] || r.category || "")}</td>
          <td>${mark(r.correct)}${r.error ? `<br><small>${esc(r.error.slice(0, 80))}</small>` : ""}</td><td>${mark(r.baseline_correct)}</td>
          <td>${r.fixed == null ? "-" : mark(r.fixed)}</td><td>${esc(ACTIONS[r.got?.action] || r.got?.action || "")}</td>
          <td class="num">${r.confidence == null ? "-" : pct(r.confidence)}</td><td class="num">${r.seconds ? secs(r.seconds) : "-"}</td></tr>`).join("")}
      </tbody></table></div></section>`}
  </div>`;
  opening();
  const c = $("#score canvas");
  c.signal = new Signal(c);
  c.signal.set(none ? "Not run" : `${correct} of ${d.scored}`);
  const name = $("#cell-name");
  view.querySelectorAll(".matrix [data-name]").forEach((li) => {
    const on = () => (name.textContent = li.dataset.name), off = () => (name.textContent = "Every failure");
    li.addEventListener("mouseenter", on); li.addEventListener("focus", on);
    li.addEventListener("mouseleave", off); li.addEventListener("blur", off);
  });
  fillBars();
  linkRows();
}

// ---------------- router ----------------

async function route() {
  const h = location.hash || "#/";
  const guide = h.startsWith("#/guide") || (STATIC && h === "#/");
  const page = guide ? "guide" : h.startsWith("#/history") || (STATIC && h.startsWith("#/runs/")) ? "history" : h.startsWith("#/results") ? "results" : "incident";
  document.querySelectorAll("[data-nav]").forEach((a) => a.removeAttribute("aria-current"));
  document.querySelector(`[data-nav="${page}"]`)?.setAttribute("aria-current", "page");
  stopLive();
  clearInterval(mapTimer);
  if (guide) return showGuide(view, { isStatic: STATIC });
  if (h.startsWith("#/runs/")) return showRun(h.slice(7));
  if (page === "history") return showHistory();
  if (page === "results") return showResults();
  return showIncident();
}

window.addEventListener("hashchange", () => { scrollTo(0, 0); route(); });
if (STATIC) {
  document.querySelectorAll('#btn-reset, #btn-break, #btn-investigate, [data-nav="incident"]').forEach((b) => b.remove());
  $("#shop-state span").textContent = "Recorded replay";
  document.body.classList.add("replay");
}
refreshState().then(route);
if (!STATIC) setInterval(refreshState, 10000);
