// minimini site: step-through compaction example with inline highlights & callouts

const STAGES = [
  {
    id: "original",
    label: "original",
    desc: "Uncompacted session before minimini runs.",
    tokens: 14180,
    rows: [
      { role: "user", parts: [{ t: "Fix the failing roundtrip test in src/parser." }], tok: 14 },
      { role: "thinking", parts: [{ t: "Let me inspect lexer.rs first, then re-run cargo test to see the exact mismatch." }], tok: 640 },
      { role: "tool read", parts: [{ t: "src/parser/lexer.rs (240 lines of source code…)" }], tok: 2850 },
      { role: "tool read", parts: [{ t: "src/parser/lexer.rs (same 240 lines read again later)" }], tok: 2850 },
      { role: "tool bash", parts: [{ t: "\\x1b[32mCompiling\\x1b[0m parser…\nBuilding [====] 40%\\rBuilding [==========] 100%\ntest result: ok (×41)\nerror[E0308]: mismatched types at src/parser/lexer.rs:142:17" }], tok: 4210 },
      { role: "tool bash", parts: [{ t: "cargo test --all (long log: 1,400 lines, 1 failure on line 880)" }], tok: 3590 },
      { role: "assistant", parts: [{ t: "Fixed the off-by-one span in lexer.rs. Re-running tests." }], tok: 26 },
    ],
  },
  {
    id: "normalize",
    label: "normalize",
    desc: "Lossless cleanup: strips ANSI codes, collapses \\r progress bars and repeated lines.",
    tokens: 12960,
    rows: [
      { role: "user", parts: [{ t: "Fix the failing roundtrip test in src/parser." }], tok: 14, state: "idle" },
      { role: "thinking", parts: [{ t: "Let me inspect lexer.rs first, then re-run cargo test to see the exact mismatch." }], tok: 640, state: "idle" },
      { role: "tool read", parts: [{ t: "src/parser/lexer.rs (240 lines of source code…)" }], tok: 2850, state: "idle" },
      { role: "tool read", parts: [{ t: "src/parser/lexer.rs (same 240 lines read again later)" }], tok: 2850, state: "idle" },
      {
        role: "tool bash",
        state: "changed",
        badge: { text: "−1,220 tok · Lossless cleanup: strips ANSI codes, \\r progress bar & repeated lines", kind: "accent" },
        parts: [
          { t: "Compiling parser…\n" },
          { t: "Building [==========] 100%", mark: "new" },
          { t: "\ntest result: ok\n" },
          { t: "[previous line repeated 40 more times]", mark: "new" },
          { t: "\nerror[E0308]: mismatched types at src/parser/lexer.rs:142:17" },
        ],
        tok: 2990,
      },
      { role: "tool bash", parts: [{ t: "cargo test --all (long log: 1,400 lines, 1 failure on line 880)" }], tok: 3590, state: "idle" },
      { role: "assistant", parts: [{ t: "Fixed the off-by-one span in lexer.rs. Re-running tests." }], tok: 26, state: "idle" },
    ],
  },
  {
    id: "dedup",
    label: "dedup",
    desc: "Stubs earlier results superseded by an identical later call or repeated output.",
    tokens: 10142,
    rows: [
      { role: "user", parts: [{ t: "Fix the failing roundtrip test in src/parser." }], tok: 14, state: "idle" },
      { role: "thinking", parts: [{ t: "Let me inspect lexer.rs first, then re-run cargo test to see the exact mismatch." }], tok: 640, state: "idle" },
      {
        role: "tool read",
        state: "changed",
        badge: { text: "−2,818 tok · Stubs results superseded by an identical later call", kind: "accent" },
        parts: [{ t: "[minimini: superseded: same call repeated later; re-read the file before editing it; was 240 lines, ~2850 tokens]", mark: "new" }],
        tok: 32,
      },
      {
        role: "tool read",
        state: "protected",
        badge: { text: "kept · newer read of same file", kind: "keep" },
        parts: [{ t: "src/parser/lexer.rs (latest read — kept verbatim for edits)" }],
        tok: 2850,
      },
      { role: "tool bash", parts: [{ t: "Compiling parser…\nBuilding [==========] 100%\ntest result: ok\n[previous line repeated 40 more times]\nerror[E0308]: mismatched types at src/parser/lexer.rs:142:17" }], tok: 2990, state: "idle" },
      { role: "tool bash", parts: [{ t: "cargo test --all (long log: 1,400 lines, 1 failure on line 880)" }], tok: 3590, state: "idle" },
      { role: "assistant", parts: [{ t: "Fixed the off-by-one span in lexer.rs. Re-running tests." }], tok: 26, state: "idle" },
    ],
  },
  {
    id: "thinking",
    label: "thinking",
    desc: "Drops old reasoning blocks while keeping the most recent one.",
    tokens: 9502,
    rows: [
      { role: "user", parts: [{ t: "Fix the failing roundtrip test in src/parser." }], tok: 14, state: "idle" },
      {
        role: "thinking",
        state: "removed",
        badge: { text: "−640 tok · Drops old reasoning blocks (keeps the most recent one)", kind: "muted" },
        parts: [{ t: "removed — stale reasoning block" }],
        tok: 0,
      },
      { role: "tool read", parts: [{ t: "[minimini: superseded: same call repeated later; re-read the file before editing it; was 240 lines, ~2850 tokens]" }], tok: 32, state: "idle" },
      { role: "tool read", parts: [{ t: "src/parser/lexer.rs (latest read — kept verbatim for edits)" }], tok: 2850, state: "idle" },
      { role: "tool bash", parts: [{ t: "Compiling parser…\nBuilding [==========] 100%\ntest result: ok\n[previous line repeated 40 more times]\nerror[E0308]: mismatched types at src/parser/lexer.rs:142:17" }], tok: 2990, state: "idle" },
      { role: "tool bash", parts: [{ t: "cargo test --all (long log: 1,400 lines, 1 failure on line 880)" }], tok: 3590, state: "idle" },
      { role: "assistant", parts: [{ t: "Fixed the off-by-one span in lexer.rs. Re-running tests." }], tok: 26, state: "idle" },
    ],
  },
  {
    id: "mask",
    label: "mask",
    desc: "Replaces old tool outputs with stubs preserving size, first error, and refs. Latest file read stays pinned.",
    tokens: 6554,
    rows: [
      { role: "user", parts: [{ t: "Fix the failing roundtrip test in src/parser." }], tok: 14, state: "idle" },
      { role: "thinking", parts: [{ t: "removed — stale reasoning block" }], tok: 0, state: "removed" },
      { role: "tool read", parts: [{ t: "[minimini: superseded: same call repeated later; re-read the file before editing it; was 240 lines, ~2850 tokens]" }], tok: 32, state: "idle" },
      {
        role: "tool read",
        state: "protected",
        badge: { text: "pinned · latest read kept so edits still match", kind: "keep" },
        parts: [{ t: "src/parser/lexer.rs (latest read — pinned verbatim)" }],
        tok: 2850,
      },
      {
        role: "tool bash",
        state: "changed",
        badge: { text: "−2,948 tok · Replaces old output with a stub keeping size, first error & refs", kind: "accent" },
        parts: [
          { t: "[minimini: output elided; was 180 lines, ~2990 tokens; " },
          { t: "first error: error[E0308]: mismatched types at src/parser/lexer.rs:142:17", mark: "keep" },
          { t: "; " },
          { t: "refs: E0308, src/parser/lexer.rs:142:17", mark: "keep" },
          { t: "]" },
        ],
        tok: 42,
      },
      { role: "tool bash", parts: [{ t: "cargo test --all (long log: 1,400 lines, 1 failure on line 880)" }], tok: 3590, state: "idle" },
      { role: "assistant", parts: [{ t: "Fixed the off-by-one span in lexer.rs. Re-running tests." }], tok: 26, state: "idle" },
    ],
  },
  {
    id: "truncate",
    label: "truncate",
    desc: "Cuts oversized outputs down to head + tail + error lines with surrounding context.",
    tokens: 3444,
    rows: [
      { role: "user", parts: [{ t: "Fix the failing roundtrip test in src/parser." }], tok: 14, state: "idle" },
      { role: "thinking", parts: [{ t: "removed — stale reasoning block" }], tok: 0, state: "removed" },
      { role: "tool read", parts: [{ t: "[minimini: superseded: same call repeated later; re-read the file before editing it; was 240 lines, ~2850 tokens]" }], tok: 32, state: "idle" },
      { role: "tool read", parts: [{ t: "src/parser/lexer.rs (latest read — pinned verbatim)" }], tok: 2850, state: "idle" },
      { role: "tool bash", parts: [{ t: "[minimini: output elided; was 180 lines, ~2990 tokens; first error: error[E0308]: mismatched types at src/parser/lexer.rs:142:17; refs: E0308, src/parser/lexer.rs:142:17]" }], tok: 42, state: "idle" },
      {
        role: "tool bash",
        state: "changed",
        badge: { text: "−3,110 tok · Cuts oversized output to head + tail + error lines", kind: "accent" },
        parts: [
          { t: "…first 40 lines…\n" },
          { t: "[minimini: 838 lines elided]", mark: "new" },
          { t: "\n" },
          { t: "thread 'tests::roundtrip' panicked at src/parser/mod.rs:88:5", mark: "keep" },
          { t: "\n" },
          { t: "[minimini: 458 lines elided]", mark: "new" },
          { t: "\n…last 60 lines…" },
        ],
        tok: 480,
      },
      { role: "assistant", parts: [{ t: "Fixed the off-by-one span in lexer.rs. Re-running tests." }], tok: 26, state: "idle" },
    ],
  },
  {
    id: "drop_oldest",
    label: "drop_oldest",
    desc: "Last resort: removes whole old steps. User/system messages stay; files and commands remain listed in the note.",
    tokens: 3438,
    rows: [
      {
        role: "user",
        state: "protected",
        badge: { text: "protected · user messages are never edited", kind: "keep" },
        parts: [{ t: "Fix the failing roundtrip test in src/parser." }],
        tok: 14,
      },
      {
        role: "thinking",
        state: "removed",
        badge: { text: "dropped with old step", kind: "muted" },
        parts: [{ t: "dropped with old step" }],
        tok: 0,
      },
      {
        role: "tool read",
        state: "removed",
        badge: { text: "−32 tok · dropped with old step", kind: "muted" },
        parts: [{ t: "dropped with old step (path kept in note below)" }],
        tok: 0,
      },
      { role: "tool read", parts: [{ t: "src/parser/lexer.rs (latest read — pinned verbatim)" }], tok: 2850, state: "idle" },
      {
        role: "tool bash",
        state: "changed",
        badge: { text: "Last resort: removes old steps; files & commands stay listed in this note", kind: "accent" },
        parts: [
          { t: "[minimini: output elided; …]\n" },
          { t: "[minimini note: earlier context was compacted; 2 tool outputs shortened; 1 earlier step removed; files read: src/parser/lexer.rs; commands run: `cargo test --all`]", mark: "keep" },
        ],
        tok: 68,
      },
      { role: "tool bash", parts: [{ t: "…first 40 lines…\n[minimini: 838 lines elided]\nthread 'tests::roundtrip' panicked at src/parser/mod.rs:88:5\n[minimini: 458 lines elided]\n…last 60 lines…" }], tok: 480, state: "idle" },
      { role: "assistant", parts: [{ t: "Fixed the off-by-one span in lexer.rs. Re-running tests." }], tok: 26, state: "idle" },
    ],
  },
];

const tabsEl = document.getElementById("demoTabs");
const rowsEl = document.getElementById("demoRows");
const descEl = document.getElementById("demoDesc");
const tokEl = document.getElementById("demoTok");
const barFillEl = document.getElementById("demoBarFill");
const statusEl = document.getElementById("demoStatus");
const prevBtn = document.getElementById("demoPrev");
const nextBtn = document.getElementById("demoNext");

const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const startTok = STAGES[0].tokens;
const maxRowTok = Math.max(...STAGES[0].rows.map((r) => r.tok));

let current = 0;
let tokRaf = 0;
let displayedTok = startTok;

function fmt(n) {
  return Math.round(n).toLocaleString("en-US");
}

function setTokLabel(tok) {
  if (tok >= startTok) {
    tokEl.textContent = `${fmt(tok)} tok`;
  } else {
    const pct = Math.round((1 - tok / startTok) * 100);
    tokEl.textContent = `${fmt(tok)} tok (−${pct}%)`;
  }
}

function tweenTok(from, to) {
  if (tokRaf) cancelAnimationFrame(tokRaf);
  if (reduced || from === to) {
    displayedTok = to;
    setTokLabel(to);
    return;
  }
  const t0 = performance.now();
  const dur = 320;
  function tick(now) {
    const p = Math.min((now - t0) / dur, 1);
    const eased = 1 - Math.pow(1 - p, 3);
    displayedTok = from + (to - from) * eased;
    setTokLabel(displayedTok);
    if (p < 1) {
      tokRaf = requestAnimationFrame(tick);
    } else {
      tokRaf = 0;
      displayedTok = to;
    }
  }
  tokRaf = requestAnimationFrame(tick);
}

function partsKey(parts) {
  return parts.map((p) => (p.mark ? `<${p.mark}>${p.t}` : p.t)).join("");
}

function setBodyParts(el, parts) {
  el.replaceChildren();
  for (const p of parts) {
    if (p.mark) {
      const m = document.createElement("mark");
      m.className = p.mark === "keep" ? "hl-keep" : "hl-new";
      m.textContent = p.t;
      el.appendChild(m);
    } else {
      el.appendChild(document.createTextNode(p.t));
    }
  }
}

if (tabsEl && rowsEl) {
  STAGES.forEach((s, i) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "demo-tab";
    btn.setAttribute("role", "tab");
    btn.textContent = s.label;
    btn.addEventListener("click", () => render(i, true));
    tabsEl.appendChild(btn);
  });

  const rowNodes = STAGES[0].rows.map((r) => {
    const row = document.createElement("div");
    row.className = "demo-row";

    const role = document.createElement("span");
    role.className = "demo-role";
    role.textContent = r.role;

    const cell = document.createElement("div");
    cell.className = "demo-cell";

    const popup = document.createElement("span");
    popup.className = "demo-popup";
    popup.hidden = true;

    const body = document.createElement("pre");
    body.className = "demo-body";
    setBodyParts(body, r.parts);

    const bar = document.createElement("div");
    bar.className = "demo-row-bar";
    bar.setAttribute("aria-hidden", "true");
    const barFill = document.createElement("div");
    barFill.className = "demo-row-bar-fill";
    barFill.style.transform = `scaleX(${Math.max(r.tok / maxRowTok, r.tok > 0 ? 0.015 : 0).toFixed(4)})`;
    bar.appendChild(barFill);

    cell.append(popup, body, bar);

    const tok = document.createElement("span");
    tok.className = "demo-row-tok";
    tok.textContent = fmt(r.tok);

    row.append(role, cell, tok);
    rowsEl.appendChild(row);
    return { row, role, popup, body, barFill, tok };
  });

  function render(idx, animate) {
    const nextIdx = Math.max(0, Math.min(STAGES.length - 1, idx));
    const s = STAGES[nextIdx];
    const prevRows = STAGES[current].rows;
    current = nextIdx;

    rowsEl.classList.toggle("active", current > 0);
    Array.from(tabsEl.children).forEach((btn, i) => {
      const selected = i === current;
      btn.setAttribute("aria-selected", selected ? "true" : "false");
      if (selected && animate && tabsEl.scrollWidth > tabsEl.clientWidth) {
        btn.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "nearest", inline: "center" });
      }
    });

    descEl.textContent =
      current === 0
        ? "Uncompacted session — use tabs, buttons, or arrow keys to step through."
        : `Stage: ${s.label}`;
    if (barFillEl) {
      barFillEl.style.transform = `scaleX(${(s.tokens / startTok).toFixed(4)})`;
    }
    if (animate) {
      tweenTok(displayedTok, s.tokens);
    } else {
      if (tokRaf) cancelAnimationFrame(tokRaf);
      tokRaf = 0;
      displayedTok = s.tokens;
      setTokLabel(s.tokens);
    }

    s.rows.forEach((r, i) => {
      const node = rowNodes[i];
      const prev = prevRows[i];
      const contentChanged = partsKey(r.parts) !== partsKey(prev.parts) || r.tok !== prev.tok;
      const badgeChanged = (r.badge?.text ?? "") !== (prev.badge?.text ?? "");

      node.row.className = r.state ? `demo-row ${r.state}` : "demo-row";
      node.role.textContent = r.role;
      setBodyParts(node.body, r.parts);
      node.tok.textContent = r.tok === 0 ? "0" : fmt(r.tok);
      node.barFill.style.transform = `scaleX(${Math.max(r.tok / maxRowTok, r.tok > 0 ? 0.015 : 0).toFixed(4)})`;

      if (r.badge) {
        node.popup.replaceChildren();
        const sep = r.badge.text.indexOf(" · ");
        if (sep !== -1 && r.badge.text.startsWith("−")) {
          const delta = document.createElement("span");
          delta.className = "demo-delta";
          delta.textContent = r.badge.text.slice(0, sep);
          node.popup.append(delta, document.createTextNode(r.badge.text.slice(sep + 3)));
        } else {
          node.popup.textContent = r.badge.text;
        }
        node.popup.className = `demo-popup ${r.badge.kind}`;
        node.popup.hidden = false;
      } else {
        node.popup.hidden = true;
      }

      if (animate && (contentChanged || badgeChanged) && !reduced) {
        node.row.classList.remove("pulse");
        void node.row.offsetWidth;
        node.row.classList.add("pulse");
        node.row.addEventListener(
          "animationend",
          () => node.row.classList.remove("pulse"),
          { once: true },
        );
      }
    });

    statusEl.textContent = `Stage ${current} of ${STAGES.length - 1}`;
    prevBtn.disabled = current === 0;
    nextBtn.disabled = current === STAGES.length - 1;
  }

  prevBtn.addEventListener("click", () => render(current - 1, true));
  nextBtn.addEventListener("click", () => render(current + 1, true));

  document.addEventListener("keydown", (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.target?.isContentEditable) {
      return;
    }
    if (e.key === "ArrowLeft" && current > 0) {
      e.preventDefault();
      render(current - 1, true);
    } else if (e.key === "ArrowRight" && current < STAGES.length - 1) {
      e.preventDefault();
      render(current + 1, true);
    }
  });

  function lockHeight() {
    const summaryEl = descEl.parentElement;
    if (window.matchMedia("(max-width: 600px)").matches) {
      rowsEl.style.minHeight = "";
      summaryEl.style.minHeight = "";
      return;
    }
    const saved = current;
    const prevRowsMin = rowsEl.style.minHeight;
    const prevSumMin = summaryEl.style.minHeight;
    rowsEl.style.minHeight = "";
    summaryEl.style.minHeight = "";
    let maxRows = 0;
    let maxSum = 0;
    for (let i = 0; i < STAGES.length; i++) {
      render(i, false);
      maxRows = Math.max(maxRows, rowsEl.offsetHeight);
      maxSum = Math.max(maxSum, summaryEl.offsetHeight);
    }
    rowsEl.style.minHeight = `${maxRows}px` || prevRowsMin;
    summaryEl.style.minHeight = `${maxSum}px` || prevSumMin;
    render(saved, false);
  }

  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(lockHeight, 120);
  });

  render(0, false);
  lockHeight();
}

// Plain-text copy buttons on code blocks
document.querySelectorAll(".codeblock .copy-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const code = btn.closest(".codeblock")?.querySelector("pre code");
    if (!code || !navigator.clipboard) return;
    const raw = code.textContent
      .split("\n")
      .map((l) => l.replace(/^\$\s+/, ""))
      .join("\n");
    navigator.clipboard.writeText(raw).then(() => {
      const orig = btn.textContent;
      btn.textContent = "copied";
      setTimeout(() => {
        btn.textContent = orig;
      }, 1200);
    });
  });
});
