// minimini site: scroll reveals + compaction demo

const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ---------- scroll reveal ---------- */

const revealEls = document.querySelectorAll(".reveal");
if (reduced || !("IntersectionObserver" in window)) {
  revealEls.forEach((el) => el.classList.add("visible"));
} else {
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) {
          e.target.classList.add("visible");
          io.unobserve(e.target);
        }
      }
    },
    { threshold: 0.15, rootMargin: "0px 0px -40px 0px" }
  );
  revealEls.forEach((el) => io.observe(el));
}

/* ---------- compaction demo ---------- */

const START = 48214;
const FINAL = 12640;

// steps: chip to light, bars to affect, counter target
const STEPS = [
  { stage: "normalize", bars: [], tokens: 47980 },
  {
    stage: "dedup",
    bars: [{ id: "m4", cls: "stub", text: "stub: read_file src/session.rs (superseded)" }],
    tokens: 31240,
  },
  {
    stage: "thinking",
    bars: [
      { id: "m1", cls: "stub", text: "stub: old reasoning dropped" },
      { id: "m6", cls: "stub", text: "stub: old reasoning dropped" },
    ],
    tokens: 24610,
  },
  {
    stage: "mask",
    bars: [
      { id: "m2", cls: "stub", text: "stub: read_file src/auth.rs → re-read first" },
      { id: "m5", cls: "stub", text: "stub: bash cargo test auth (exit 101, 2 errors)" },
    ],
    tokens: 17480,
  },
  {
    stage: "truncate",
    bars: [{ id: "m8", cls: "trunc", text: "head + tail + error lines" }],
    tokens: 14120,
  },
  {
    stage: "drop_oldest",
    bars: [
      { id: "m0", cls: "gone" },
      { id: "m1", cls: "gone" },
    ],
    tokens: FINAL,
  },
];

const el = (id) => document.getElementById(id);
const tokNow = el("tokNow");
const tokAfter = el("tokAfter");
const fill = el("demoFill");
const result = el("demoResult");
const replayBtn = el("demoReplay");

function fmt(n) {
  return Math.round(n).toLocaleString("en-US");
}

function tweenCounter(from, to, ms) {
  const t0 = performance.now();
  function frame(t) {
    const p = Math.min((t - t0) / ms, 1);
    const eased = 1 - Math.pow(1 - p, 3);
    tokNow.textContent = fmt(from + (to - from) * eased);
    if (p < 1) requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

function setWidths() {
  document.querySelectorAll("#demoMsgs .msg").forEach((m) => {
    if (!m.classList.contains("gone")) m.style.width = m.dataset.w + "%";
  });
}

function resetDemo() {
  document.querySelectorAll("#demoMsgs .msg").forEach((m) => {
    m.classList.remove("stub", "trunc", "gone");
    m.textContent = m.dataset.orig;
  });
  document.querySelectorAll(".chip").forEach((c) => c.classList.remove("lit"));
  fill.style.width = "100%";
  tokNow.textContent = fmt(START);
  tokAfter.textContent = "…";
  result.classList.remove("show");
  replayBtn.hidden = true;
  setWidths();
}

// remember original labels
document.querySelectorAll("#demoMsgs .msg").forEach((m) => {
  m.dataset.orig = m.textContent;
});

let played = false;
let timers = [];

function play() {
  resetDemo();
  if (reduced) {
    // jump straight to the end state
    STEPS.forEach((s) => {
      s.bars.forEach((b) => {
        const m = el(b.id);
        m.classList.add(b.cls);
        if (b.text) m.textContent = b.text;
        if (b.cls === "gone") m.style.width = "0%";
      });
      document
        .querySelector(`.chip[data-stage="${s.stage}"]`)
        .classList.add("lit");
    });
    fill.style.width = ((FINAL / START) * 100).toFixed(1) + "%";
    tokNow.textContent = fmt(FINAL);
    tokAfter.textContent = fmt(FINAL);
    result.classList.add("show");
    replayBtn.hidden = false;
    return;
  }

  let delay = 500;
  let prev = START;

  STEPS.forEach((step) => {
    timers.push(
      setTimeout(() => {
        document
          .querySelector(`.chip[data-stage="${step.stage}"]`)
          .classList.add("lit");

        step.bars.forEach((b) => {
          const m = el(b.id);
          m.classList.add(b.cls);
          if (b.text) m.textContent = b.text;
          if (b.cls === "stub") m.style.width = "24%";
          if (b.cls === "gone") m.style.width = "0%";
        });

        tweenCounter(prev, step.tokens, 700);
        prev = step.tokens;
        fill.style.width = ((step.tokens / START) * 100).toFixed(1) + "%";

        if (step.stage === "drop_oldest") {
          setTimeout(() => {
            tokAfter.textContent = fmt(FINAL);
            result.classList.add("show");
            replayBtn.hidden = false;
          }, 800);
        }
      }, delay)
    );
    delay += 1100;
  });
}

replayBtn.addEventListener("click", () => {
  timers.forEach(clearTimeout);
  timers = [];
  play();
});

const demo = el("demo");
const demoIO = new IntersectionObserver(
  (entries) => {
    if (entries[0].isIntersecting && !played) {
      played = true;
      play();
      demoIO.disconnect();
    }
  },
  { threshold: 0.3 }
);
demoIO.observe(demo);