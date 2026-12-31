import { Signal } from "./signal.js";

// "How it works": what FirstWatch is, then three real recorded failures told one step at a time.
// Every number below comes from the recorded run it links to.

const QUESTIONS = {
  service_health: "Which parts of the shop are failing?",
  list_containers: "Is anything switched off?",
  find_error_traces: "Where do the failed requests stop?",
  search_logs: "What do the error messages say?",
  container_logs: "What did that part write down before it failed?",
  list_commits: "What did the team change recently?",
  get_diff: "What exactly did that change do?",
  read_file: "What does the code say now?",
  search_code: "Where else is this used?",
  get_service_config: "Are its settings right?",
  error_timeline: "When did the errors start?",
  error_rate_by_operation: "Which action is failing?",
  query_metrics: "What do the numbers show?",
  get_trace: "What happened to this one request?",
  db_slow_queries: "Is the database slow?",
};
export const question = (tool) => QUESTIONS[tool] || null;

const STORIES = [
  {
    id: "20261230-145403", pick: "Good cards get refused", kind: "A bug in new code",
    before: 100, after: 0, dots: "card payments",
    broke: "Shoppers fill a basket, type in a valid card, and the shop tells them it has expired. At the worst point every card payment failed.",
    tools: [["service_health", 2.5], ["find_error_traces", 6.9], ["search_logs", 7.7], ["list_commits", 11.1], ["get_diff", 11.9], ["read_file", 12.8]],
    seconds: 17, sure: 100,
    clue: "The error message said a card had \u201cexpired on 5/39\u201d. That date is still in the future.",
    cause: "A developer had just changed how the shop reads a card\u2019s expiry year. It started treating 2039 as the year 39, so every card looked centuries out of date.",
    fixText: "It wrote a one-line correction, then tested it on a separate copy: pay with a card that is valid until 2039.",
    del: "const year = rawYear % 100;", add: "const year = rawYear;",
    test: ["Card refused as expired", "Card accepted"],
    approve: "Put the corrected code live", recover: "1m 46s",
  },
  {
    id: "20261230-212536", pick: "Nobody can get a shipping price", kind: "A wrong setting",
    before: 100, after: 0, dots: "shipping requests",
    broke: "The shop has to work out a delivery price before anyone can pay. That stopped working, and at the worst point every shipping request failed.",
    tools: [["service_health", 2.6], ["list_containers", 6.6], ["find_error_traces", 13.8], ["container_logs", 21.2], ["list_commits", 25.4], ["get_diff", 27.1], ["get_service_config", 30.3]],
    seconds: 36, sure: 100,
    clue: "Shipping kept calling a part of the shop named \u201cquotes\u201d. There isn\u2019t one. It is named \u201cquote\u201d.",
    cause: "Someone had edited the settings and added one extra letter to an address. Shipping was asking for prices at a place that does not exist.",
    fixText: "It corrected the address, then checked from inside the shop\u2019s own network that something answers there.",
    del: "QUOTE_ADDR=http://quotes:8090", add: "QUOTE_ADDR=http://quote:8090",
    test: ["No answer at that address", "The address answers"],
    approve: "Put the corrected setting live", recover: "1m 48s",
  },
  {
    id: "20261231-103910", pick: "Baskets stop working", kind: "Something switched off",
    before: 35, after: 0, dots: "requests to the shop",
    broke: "Shoppers could still look around, but adding to a basket gave an error. At the worst point 35 of every 100 requests failed.",
    tools: [["service_health", 1.3], ["list_containers", 1.9], ["find_error_traces", 4.7], ["container_logs", 5.9], ["search_logs", 6.5], ["list_commits", 7.9], ["get_service_config", 9.1]],
    seconds: 80, sure: 90,
    clue: "The part that remembers what is in each basket was not running at all.",
    cause: "The basket storage had shut down. Nobody had changed any code or settings around it, so there was no change to blame.",
    fixText: "Nothing in the code was wrong, so there was nothing to rewrite. The right fix is to start the basket storage again.",
    approve: "Start the basket storage again", recover: "1m 16s",
  },
];

const STEPS = [["Break", "The shop goes wrong"], ["Investigate", "It looks for clues"], ["Decide", "It names the cause"],
  ["Fix", "It prepares a fix"], ["Hand over", "A person says yes"], ["Confirm", "Errors are gone"]];
// the word at the top, and how hard its lines shake while things are failing
const MOOD = [["Broken", 0.8], ["Looking", 0.35], ["Found", 0.2], ["Ready", 0.12], ["Your call", 0.12], ["Fixed", 0]];

const WORDS = [
  ["Service", "One part of the shop with one job, such as payments or shipping. This shop has 16."],
  ["Error rate", "How many of every 100 requests fail. Above 5, something is wrong."],
  ["Logs", "The notes each service writes about what it is doing."],
  ["Commit", "One saved change to the code or settings, with the name of who made it."],
  ["Roll back", "Undo a change and go back to the version that worked."],
  ["Sandbox", "A separate copy where a fix can be tried without touching the real shop."],
  ["Decoys", "Harmless changes added on purpose just before the real fault, to see if FirstWatch blames the wrong one."],
  ["Confidence", "How sure FirstWatch says it is. Below 70% it does not act on its own."],
];

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function dots(n, label, s) {
  // spread the failed ones out instead of filling row by row (37 and 100 share no factor)
  const bad = new Set(Array.from({ length: n }, (_, i) => (i * 37) % 100));
  return `<h2 class="cap">${label}</h2><div class="hundred" role="img" aria-label="${n} of every 100 ${esc(s.dots)} fail">${
    Array.from({ length: 100 }, (_, i) => `<i class="${bad.has(i) ? "bad" : ""}" style="--i:${(i % 20) + Math.floor(i / 20)}"></i>`).join("")}</div>`;
}

const now = (s, step) => [
  `${s.before} of every 100 ${s.dots} fail.`, "Still failing, while FirstWatch looks for the reason.", `Cause found in ${s.seconds} seconds.`,
  s.del ? "The fix is written and has passed its test." : "The fix is chosen.", "Nothing changes until a person approves it.", `Errors gone ${s.recover} after the fix went live.`][step];

// what happened, in words
function words(s, step) {
  return [
    ["Something breaks, and shoppers notice.", s.broke, "An alert goes off. Normally this is when an engineer gets woken up."],
    ["FirstWatch starts asking questions.", "It is told only that errors are high. It has to look inside the shop for the reason, the way an engineer would."],
    ["It works out what went wrong.", s.cause],
    [s.del ? "It writes the fix and tests it." : "It picks the right fix.", s.fixText],
    ["Nothing changes until a person says yes.", "FirstWatch explains what broke, shows its fix, and waits. You are the engineer now.",
      "In the recorded test the yes was automatic, so all 50 failures could run on their own."],
    ["It checks that the fix really worked.", `After the fix went live it kept watching until the errors were gone. That took ${s.recover}.`, "Then it wrote a short report for the team."],
  ][step];
}

// what happened, to look at
function picture(s, step) {
  switch (step) {
    case 0: return dots(s.before, `100 ${esc(s.dots)}. Red ones failed.`, s);
    case 1: return `<h2 class="cap">What it asked, and when</h2><ol class="g-asks">${s.tools.map(([t, at]) => `<li><b>${QUESTIONS[t]}</b><time>${Math.round(at)}s</time></li>`).join("")}</ol>`;
    case 2: return `<h2 class="cap">The clue that gave it away</h2><p class="statement s g-push">${s.clue}</p><p class="g-note">FirstWatch was ${s.sure}% sure. Below 70% it hands over to a person instead.</p>`;
    case 3: return s.del
      ? `<h2 class="cap">The change</h2><div class="g-push"><p class="g-note">Before</p><pre class="was">${esc(s.del)}</pre><p class="g-test bad">Test: ${s.test[0]}</p>
          <p class="g-note">After</p><pre class="now">${esc(s.add)}</pre><p class="g-test">Test: ${s.test[1]}</p></div>`
      : `<h2 class="cap">The plan</h2><p class="statement s g-push">Restart the basket storage. Change nothing else.</p>`;
    case 4: return `<h2 class="cap">Waiting for your approval</h2><p class="statement s g-push">${s.approve}?</p><button class="btn solid giant" type="button" data-step="5">Approve the fix</button>`;
    default: return `${dots(s.after, `The same ${esc(s.dots)}, after the fix`, s)}<a class="btn" href="#/runs/${s.id}">Open the full record</a>`;
  }
}

export function showGuide(view, { isStatic }) {
  let story = 0, step = 0;
  const row = ([q, a]) => `<div class="g-row"><dt>${q}</dt><dd>${a}</dd></div>`;
  view.innerHTML = `<div class="bento guide">
    <section class="tile inv t-signal" id="signal"><canvas role="img"></canvas><p class="say" aria-live="polite"></p></section>
    <section class="tile g-intro"><h1 class="statement s">When an online shop breaks, FirstWatch finds out why and fixes it.</h1>
      <p>Usually an engineer gets woken up to dig through code and error messages. This AI does the digging, writes the fix, and asks a person before changing anything.</p></section>

    ${STORIES.map((s, i) => `<button class="tile g-story" type="button" data-story="${i}"><b class="big">${s.pick}</b><span>${s.kind}</span></button>`).join("")}

    <section class="tile g-rail"><ol class="rail" aria-label="Steps">${STEPS.map(([b, t], i) => `<li><button type="button" data-step="${i}"><b>${b}</b><span>${t}</span></button></li>`).join("")}</ol></section>
    <section class="tile g-words" id="g-words"><div id="g-text"></div>
      <div class="g-move"><button class="btn" type="button" data-move="-1">Back</button><button class="btn solid" type="button" data-move="1">Next step</button></div></section>
    <section class="tile inv g-pic" id="g-pic"></section>

    <section class="tile t-n"><h2 class="cap">Practice failures it was tested on</h2><b class="huge">50</b></section>
    <section class="tile inv t-n"><h2 class="cap">Real cause found</h2><b class="huge">46</b></section>
    <section class="tile t-n"><h2 class="cap">Fixed</h2><b class="huge">43</b></section>
    <section class="tile inv t-n"><h2 class="cap">Typical time to find the cause</h2><b class="huge">37s</b></section>

    <section class="tile g-half"><h3>Good questions</h3><dl>${[
      ["Is this happening live?", isStatic ? "No. Everything here is a recording of real test runs. The shop needs about 25 programs running at once, so the live version runs on a computer, not on this page." : "The three stories above are recordings. Use Break the shop at the top to start a real one."],
      ["Can it check my website?", "Not from here. To find a cause it has to see inside: the code, the error messages and the servers. From the outside you can only tell that a site is down, not why."],
      ["Is it better than a simple rule?", "Not at naming the cause. The rule \u201crestart what is off, or blame the newest change\u201d also gets 46. But the rule cannot write a fix, test it or check that it worked."],
      ["Did all 43 fixes really work?", "In 38 the errors clearly dropped. The other 5 got the right fix, but those faults never caused enough errors to measure."],
      ["What if it is not sure?", "It says so and hands what it found to a person. That happened twice."],
    ].map(row).join("")}</dl></section>
    <section class="tile g-half"><h3>Words you will see</h3><dl>${WORDS.map(row).join("")}</dl></section>
  </div>`;

  const root = view.querySelector(".guide"), canvas = root.querySelector("canvas"), $ = (q) => root.querySelector(q);
  canvas.signal = new Signal(canvas);
  const draw = (focus) => {
    const s = STORIES[story], [title, ...text] = words(s, step);
    canvas.signal.set(...MOOD[step]);
    canvas.setAttribute("aria-label", MOOD[step][0]);
    $(".say").textContent = now(s, step);
    $("#g-text").innerHTML = `<h2 class="statement s" tabindex="-1">${title}</h2>${text.map((p) => `<p>${p}</p>`).join("")}`;
    $("#g-pic").innerHTML = picture(s, step);
    root.querySelectorAll("[data-story]").forEach((b) => { const on = +b.dataset.story === story; b.setAttribute("aria-pressed", on); b.classList.toggle("inv", on); });
    root.querySelectorAll(".rail li").forEach((li, i) => {
      li.className = i < step ? "done" : i === step ? "now" : "";
      if (i === step) li.setAttribute("aria-current", "step"); else li.removeAttribute("aria-current");
    });
    $('[data-move="-1"]').disabled = step === 0;
    $('[data-move="1"]').textContent = step === STEPS.length - 1 ? "Next failure" : "Next step";
    if (focus) $("#g-text h2").focus({ preventScroll: true });
  };
  root.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    const inPic = $("#g-pic").contains(b);
    if (b.dataset.story) { story = +b.dataset.story; step = 0; }
    else if (b.dataset.step) step = +b.dataset.step;
    else { step += +b.dataset.move; if (step >= STEPS.length) { story = (story + 1) % STORIES.length; step = 0; } }
    draw(inPic);
  });
  draw(false);
}
