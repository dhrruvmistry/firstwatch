import { Signal } from "./signal.js?v=f498b64fba";

// "How it works": one real recorded failure, told top to bottom in six tiles. Nothing to click through.
// Every number in the story comes from the run it links to.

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

const RUN = "20261230-145403";
const CLUES = ["service_health", "find_error_traces", "search_logs", "list_commits", "get_diff"];

const dots = (bad, label) => `<div class="hundred" role="img" aria-label="${label}">${
  Array.from({ length: 100 }, (_, i) => `<i class="${bad ? "bad" : ""}" style="--i:${(i % 20) + Math.floor(i / 20)}"></i>`).join("")}</div>`;

const steps = [
  ["The shop breaks", "Shoppers pay with a good card and get told it has expired. Every card payment fails.",
    dots(true, "100 of every 100 card payments fail")],
  ["FirstWatch looks for clues", "An alert wakes it up. It checks the shop the way an engineer would, one question at a time.",
    `<ul class="g-asks">${CLUES.map((t) => `<li>${QUESTIONS[t]}</li>`).join("")}</ul>`],
  ["It finds the cause", "A developer had just changed how the shop reads expiry dates. The year 2039 was read as 39, so good cards looked expired.",
    `<div><b class="huge">17s</b><p class="g-under">to find it</p></div>`],
  ["It writes the fix", "It corrects the one broken line, then tests it on a separate copy of the payment code.",
    `<div class="g-code"><p>Before</p><pre>const year = rawYear % 100;</pre><p>After</p><pre class="now">const year = rawYear;</pre></div>`],
  ["A person says yes", "FirstWatch shows what broke and how it would fix it, then waits. Nothing in the shop changes until someone approves.",
    `<div><b class="huge">Yes</b><p class="g-under">Automatic in this test run, so all 50 failures could run on their own.</p></div>`],
  ["The shop works again", "It keeps watching until payments go through. The errors were gone 1m 46s after the fix went live.",
    dots(false, "No card payments fail")],
];

const questions = (isStatic) => [
  ["Is this happening live?", isStatic
    ? "No, these are recordings of real test runs. The live version needs the whole shop running on a computer."
    : "This story is a recording. Open Incident and press Break the shop to start a real one."],
  ["Can it check my website?", "Not from here. To find out why something broke, it has to see the code, the error messages and the servers."],
  ["How good is it?", "The shop was broken on purpose 50 times. It found the real cause 46 times and fixed 43 of them.", ["#/results", "See the results"]],
];

export function showGuide(view, { isStatic }) {
  const files = isStatic ? "static/" : "/static/";
  view.innerHTML = `<div class="bento guide">
    <section class="tile inv t-signal" id="signal"><canvas role="img" aria-label="Fixed"></canvas><p class="say">When an online shop breaks, FirstWatch finds out why and fixes it.</p></section>
    <section class="tile g-intro"><h1 class="statement s">An AI that does the first job of an on-call engineer.</h1>
      <div><p>Here is one real failure from our tests, from start to finish.</p><button class="btn solid" type="button" id="g-watch">Watch the film</button></div></section>
    ${steps.map(([title, text, pic], i) => `<section class="tile g-step${i === 0 || i === 5 ? " inv" : ""}"><h2 class="statement s">${i + 1}. ${title}</h2><p>${text}</p>${pic}</section>`).join("")}
    <section class="tile inv g-film" id="film"><h2 class="statement s">Watch it happen</h2><p>A real break and a real fix, filmed on the live version. The waiting is sped up.</p>
      <video controls playsinline preload="none" poster="${files}film.jpg" src="${files}film.mp4" aria-label="Film of FirstWatch finding and fixing a failure. All the words are on screen."></video></section>
    ${questions(isStatic).map(([q, a, link]) => `<section class="tile g-q"><h2>${q}</h2><p>${a}</p>${link ? `<a class="btn" href="${link[0]}">${link[1]}</a>` : ""}</section>`).join("")}
  </div>`;
  view.querySelectorAll(".g-step")[5].insertAdjacentHTML("beforeend", `<a class="btn" href="#/runs/${RUN}">See the full record</a>`);

  view.querySelector("#g-watch").addEventListener("click", () => {
    const film = view.querySelector("video");
    film.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    film.focus({ preventScroll: true });
    film.play().catch(() => {}); // the browser may want a second press
  });

  // the page opens broken, then settles on fixed, once
  const canvas = view.querySelector("canvas"), signal = canvas.signal = new Signal(canvas);
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return void signal.set("Fixed", 0);
  signal.set("Broken", 0.8);
  setTimeout(() => canvas.isConnected && signal.set("Fixed", 0), 2600);
}
