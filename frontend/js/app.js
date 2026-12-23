/* PyRevise Studio — Main SPA Controller (Figma Design Implementation) */

import { api } from "./api.js";
import { escapeHtml, renderPythonSnippet, renderSimpleMarkdown, safeSetHTML } from "./sanitize.js?v=3";
import { createPythonEditor } from "../vendor/py-editor.bundle.js";
import { createRpgController } from "./rpg_battle.js?v=4";

let rpg = null;

const state = {
  settings: null,
  decks: [],
  activeDeckId: null,
  chapters: [],
  activeView: "chapters",
  previousView: "chapters",

  // Chapters view
  chapterSearch: "",
  chapterFilter: "all",
  chapterPage: 1,

  // Chapter Practice view
  activeChapterId: null,
  activeChapterDetail: null,
  chapterSubTab: "mcqs",
  chapterQuestionIndex: 0,
  chapterSessionAnswers: {}, // mcqId -> { selected_index, correct_index, is_correct, explanation }

  // Edge Cases & Gotchas view
  gotchaChapterId: "",
  gotchaDifficulty: "",
  gotchaTag: "",
  gotchaItems: [],
  gotchaTags: [],
  gotchaTagCounts: {},
  gotchaIndex: 0,
  gotchaSessionAnswers: {},

  // Coding Lab view
  codingList: [],
  activeProblem: null,
  activeEvalResult: null,
  activeEvalLayer: null,
  aiAnalysisExpanded: false,
  hintsShown: 0,
  editor: null,
  codingResultTab: "output",

  // Mistake Review view
  mistakeMcqs: [],
  mistakeCoding: [],
  mistakeIndex: 0,
  mistakeSessionAnswers: {},

  // Mock Exam view
  examMode: "setup", // setup | active | results
  examQuestions: [],
  examIndex: 0,
  examAnswers: {},
  examTimerId: null,
  examSecondsLeft: 0,
  examTimerMinutes: 15,
  examChapterCount: 0,
  examLastResult: null,
  examBreakdownFilter: "missed", // missed | all
  examHistory: [],

  // Settings / OpenCode Go
  models: [],

  // AI Generate modal
  genKind: "mcq",

  // PDF Import flow
  pdfFile: null,
  pdfAnalyzed: null,
  pdfEditedPages: [],
  pdfPageIndex: 0,
  pdfProgressTimer: null,
};

const Q_TYPE_LABELS = {
  conceptual: "Conceptual",
  output_tracing: "Output tracing",
  bug_spotting: "Bug spotting",
  edge_case_trap: "Edge-case trap",
};

const RUNNER_LABELS = {
  function: "Function",
  stdin_stdout: "stdin/stdout",
  numpy_function: "NumPy",
  file_csv: "File/CSV",
};

const TOPIC_ICON_POOL = [
  { icon: "math", tone: "tone-info" },
  { icon: "type", tone: "tone-rose" },
  { icon: "braces", tone: "tone-brand" },
  { icon: "flow", tone: "tone-warning" },
  { icon: "grid", tone: "tone-success" },
];

const CHAPTER_FILTER_LABELS = {
  all: "Filter",
  mastered: "Mastered",
  in_progress: "In progress",
  not_started: "Not started",
  has_coding: "Has coding",
  has_gotchas: "Has gotchas",
};

const $ = (id) => document.getElementById(id);

function ico(name, size = 16, extraClass = "") {
  return `<span class="ico ico-${size} ico-${name} ${extraClass}" aria-hidden="true"></span>`;
}

function showToast(msg, tone = "") {
  const host = $("toast-container");
  const el = document.createElement("div");
  el.className = `toast ${tone}`.trim();
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

/* =========================================================================
   APP FULLSCREEN (native PyWebView window, browser Fullscreen API fallback)
   ========================================================================= */
const appFullscreenState = { active: false, usingBridge: false };

function syncAppFullscreenUI() {
  const active = appFullscreenState.active;
  for (const btn of document.querySelectorAll("[data-app-fullscreen]")) {
    const glyph = btn.querySelector(".fs-glyph");
    const label = btn.querySelector(".fs-label");
    if (glyph) glyph.textContent = active ? "🗗" : "⛶";
    if (label) label.textContent = active ? "Exit Fullscreen" : "Fullscreen";
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", String(active));
    const desc = active ? "Exit fullscreen" : "Enter fullscreen";
    btn.setAttribute("aria-label", desc);
    btn.title = `${desc} (F11)`;
  }
}

async function toggleAppFullscreen() {
  const bridge = window.pywebview?.api;
  if (bridge && typeof bridge.toggle_fullscreen === "function") {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen().catch(() => {});
      }
      const res = await bridge.toggle_fullscreen();
      if (res && res.ok) {
        appFullscreenState.active = Boolean(res.fullscreen);
        appFullscreenState.usingBridge = true;
        syncAppFullscreenUI();
        return;
      }
    } catch (err) {
      console.warn("Native fullscreen toggle failed; trying browser fullscreen.", err);
    }
  }

  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
      appFullscreenState.active = false;
    } else if (typeof document.documentElement.requestFullscreen === "function") {
      await document.documentElement.requestFullscreen();
      appFullscreenState.active = Boolean(document.fullscreenElement);
    } else {
      showToast("Fullscreen is not available here. Try pressing F11.", "fail");
      return;
    }
  } catch (err) {
    showToast("Fullscreen is blocked here. Try F11 or maximize the window.", "fail");
    return;
  }
  appFullscreenState.usingBridge = false;
  syncAppFullscreenUI();
}

function formatDeckParts(deck) {
  if (!deck) return { title: "Study Deck", sub: "" };
  const raw = String(deck.title || "");
  const m = raw.match(/^(.+?)\s*\((.+)\)\s*$/);
  if (m) {
    return {
      title: m[1].replace(/\s*Revision$/i, "").trim(),
      sub: m[2].trim(),
    };
  }
  return {
    title: raw,
    sub: deck.source_pdf || `${deck.chapter_count || 0} chapters`,
  };
}

function getLastChapterStorageKey(deckId) {
  return `pyrevise_last_ch_${deckId || "default"}`;
}

function saveLastChapter(deckId, chapterId) {
  if (!deckId || !chapterId) return;
  try {
    localStorage.setItem(getLastChapterStorageKey(deckId), chapterId);
  } catch {
    // Ignore storage quota errors
  }
}

function loadLastChapter(deckId) {
  if (!deckId) return null;
  try {
    return localStorage.getItem(getLastChapterStorageKey(deckId));
  } catch {
    return null;
  }
}

function getTopicIcon(ch) {
  const t = String(ch?.title || "").toLowerCase();
  if (t.includes("operator") || t.includes("math") || t.includes("bool")) return { icon: "math", tone: "tone-info" };
  if (t.includes("string") || t.includes("slic")) return { icon: "type", tone: "tone-rose" };
  if (t.includes("collection") || t.includes("list") || t.includes("dict")) return { icon: "braces", tone: "tone-brand" };
  if (t.includes("flowchart") || t.includes("algorithm")) return { icon: "flow", tone: "tone-warning" };
  if (t.includes("numpy") || t.includes("matrix") || t.includes("array")) return { icon: "grid", tone: "tone-success" };
  if (t.includes("function") || t.includes("scope") || t.includes("lambda")) return { icon: "code", tone: "tone-brand" };
  if (t.includes("condition") || t.includes("if")) return { icon: "zap", tone: "tone-warning" };
  if (t.includes("loop") || t.includes("for") || t.includes("while")) return { icon: "retry", tone: "tone-info" };
  if (t.includes("file") || t.includes("csv")) return { icon: "pages", tone: "tone-success" };
  if (t.includes("exception") || t.includes("try")) return { icon: "zap", tone: "tone-rose" };
  return TOPIC_ICON_POOL[(Math.max(1, ch?.order_index || 1) - 1) % TOPIC_ICON_POOL.length];
}

function chapterPageSize() {
  return window.innerHeight <= 740 ? 4 : 5;
}

function formatShortDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function verdictBadgeHtml(verdict) {
  if (verdict === "true") return `<span class="badge badge-success">${ico("check", 14)} True</span>`;
  if (verdict === "pending_ai") return `<span class="badge badge-warning">${ico("retry", 14)} Pending AI</span>`;
  if (verdict === "false") return `<span class="badge badge-error">False</span>`;
  return `<span class="badge">New</span>`;
}

/* =========================================================================
   POPOVERS & DIALOGS
   ========================================================================= */
function closeAllPopovers(exceptId = null) {
  for (const menu of document.querySelectorAll(".popover-menu")) {
    if (menu.id !== exceptId) menu.classList.add("hidden");
  }
  const triggers = [
    ["btn-deck-switcher", "deck-menu"],
    ["btn-chapters-filter", "chapter-filter-menu"],
    ["btn-problem-picker", "problem-picker-menu"],
  ];
  for (const [btnId, menuId] of triggers) {
    const btn = $(btnId);
    const menu = $(menuId);
    if (btn && menu) {
      btn.setAttribute("aria-expanded", String(!menu.classList.contains("hidden")));
    }
  }
}

function togglePopover(btnId, menuId) {
  const menu = $(menuId);
  const willOpen = menu.classList.contains("hidden");
  closeAllPopovers(willOpen ? menuId : null);
  menu.classList.toggle("hidden", !willOpen);
  $(btnId).setAttribute("aria-expanded", String(willOpen));
}

function initDialogBehaviors() {
  for (const dlg of document.querySelectorAll("dialog")) {
    dlg.addEventListener("close", () => {
      dlg.returnValue = "";
    });
  }
  if (!("closedBy" in HTMLDialogElement.prototype)) {
    const isOutside = (e, dlg) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dlg of document.querySelectorAll('dialog[closedby="any"]')) {
      let downOutside = false;
      dlg.addEventListener("pointerdown", (e) => { downOutside = isOutside(e, dlg); });
      dlg.addEventListener("pointerup", (e) => {
        if (downOutside && isOutside(e, dlg)) dlg.close();
      });
    }
  }
  // Light-dismiss slide-over drawer
  const notesDlg = $("dlg-notes");
  let notesDownOutside = false;
  notesDlg.addEventListener("pointerdown", (e) => {
    const r = notesDlg.getBoundingClientRect();
    notesDownOutside = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  });
  notesDlg.addEventListener("pointerup", (e) => {
    const r = notesDlg.getBoundingClientRect();
    const upOutside = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    if (notesDownOutside && upOutside) notesDlg.close();
  });

  // Close popovers on outside click / Escape
  document.addEventListener("click", (e) => {
    if (
      !e.target.closest(".deck-switcher-wrap") &&
      !e.target.closest(".filter-wrap") &&
      !e.target.closest(".coding-picker-wrap")
    ) {
      closeAllPopovers();
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeAllPopovers();
  });
}

/* =========================================================================
   THEME & SIDEBAR STATUS
   ========================================================================= */
function applyTheme(theme) {
  const mode = theme === "light" ? "light" : theme === "dark" ? "dark" : "rpg";
  document.documentElement.dataset.theme = mode;
  document.documentElement.style.colorScheme = mode === "light" ? "light" : "dark";
  const rpgBtn = $("btn-theme-rpg");
  const lightBtn = $("btn-theme-light");
  const darkBtn = $("btn-theme-dark");
  if (rpgBtn) {
    rpgBtn.classList.toggle("active", mode === "rpg");
    rpgBtn.setAttribute("aria-pressed", String(mode === "rpg"));
  }
  lightBtn.classList.toggle("active", mode === "light");
  darkBtn.classList.toggle("active", mode === "dark");
  lightBtn.setAttribute("aria-pressed", String(mode === "light"));
  darkBtn.setAttribute("aria-pressed", String(mode === "dark"));
  const setTheme = $("set-theme");
  if (setTheme) setTheme.value = mode;
  if (state.editor) state.editor.setTheme(mode === "light" ? "light" : "dark");
  const heroImg = document.querySelector("#chapters-hero .hero-bg-img");
  if (heroImg) {
    heroImg.src = mode === "rpg" ? "/static/assets/rpg/bg_town_banner.png" : "/static/assets/hero-sunset.png";
  }
  rpg?.onThemeChanged();
}

function updateSidebarApiStatus() {
  const s = state.settings;
  const dot = $("sidebar-api-dot");
  const sub = $("sidebar-api-sub");
  if (s && s.has_api_key) {
    dot.classList.add("ready");
    const model = s.effective_analysis_model || s.default_model || "Ready";
    sub.textContent = `Ready · ${model}`;
  } else {
    dot.classList.remove("ready");
    sub.textContent = "Offline · Add key";
  }
}

function updateNavCounts() {
  const deck = state.decks.find((d) => d.id === state.activeDeckId);
  $("nav-count-chapters").textContent = deck ? deck.chapter_count : "0";
  $("nav-count-gotchas").textContent = deck ? deck.gotcha_total : "0";
  $("nav-count-coding").textContent = deck ? deck.coding_total : "0";
  $("nav-count-mistakes").textContent = deck ? deck.mistake_count : "0";
}

function renderTopbar(viewName) {
  const titleArea = $("topbar-title-area");
  const actions = $("topbar-actions");
  const examPill = $("topbar-exam-pill");

  const isExamActive = viewName === "exam" && state.examMode === "active";
  examPill.classList.toggle("hidden", !isExamActive);
  actions.classList.toggle("hidden", viewName === "settings" || isExamActive);

  if (viewName === "chapter-practice" && state.activeChapterDetail) {
    safeSetHTML(
      titleArea,
      `<button type="button" class="breadcrumb-back" id="btn-crumb-chapters">${ico("back", 18)} <span>Chapters</span></button>
       <span class="breadcrumb-sep">${ico("chev", 15)}</span>
       <h1 class="page-title">Chapter ${pad2(state.activeChapterDetail.order_index)}</h1>`
    );
    $("btn-crumb-chapters").addEventListener("click", async () => {
      await refreshDecksAndChapters(true);
      switchView("chapters");
    });
    return;
  }

  if (viewName === "pdf-review") {
    safeSetHTML(
      titleArea,
      `<button type="button" class="breadcrumb-back" id="btn-crumb-pdf-back">${ico("back", 18)} <span>Chapters</span></button>
       <span class="breadcrumb-sep">${ico("chev", 15)}</span>
       <h1 class="page-title">Import PDF</h1>`
    );
    $("btn-crumb-pdf-back").addEventListener("click", () => switchView("chapters"));
    return;
  }

  const titles = {
    "rpg-world": "Pythoria World",
    chapters: "Chapters",
    gotchas: "Edge Cases & Gotchas",
    coding: "Coding Lab",
    mistakes: "Mistake Review",
    exam: "Mock Exam",
    settings: "Settings",
  };
  safeSetHTML(titleArea, `<h1 class="page-title" id="page-title">${escapeHtml(titles[viewName] || "PyRevise Studio")}</h1>`);
}

function switchView(viewName, { rememberPrev = true } = {}) {
  if (rememberPrev && viewName === "settings" && state.activeView !== "settings") {
    state.previousView = state.activeView;
  }
  state.activeView = viewName;
  closeAllPopovers();

  const navHighlight = viewName === "chapter-practice" || viewName === "pdf-review" ? "chapters" : viewName;
  for (const btn of document.querySelectorAll(".nav-item")) {
    btn.classList.toggle("active", btn.dataset.view === navHighlight);
  }
  for (const sec of document.querySelectorAll(".view")) {
    sec.classList.toggle("active", sec.id === `view-${viewName}`);
  }
  renderTopbar(viewName);

  if (viewName === "chapters") {
    renderChaptersView();
  } else if (viewName === "chapter-practice") {
    renderChapterPracticeView();
  } else if (viewName === "gotchas") {
    loadGotchasView();
  } else if (viewName === "coding") {
    ensureEditor();
    loadCodingView();
  } else if (viewName === "mistakes") {
    loadMistakesView();
  } else if (viewName === "exam") {
    renderExamView();
  } else if (viewName === "settings") {
    openSettingsView();
  } else if (viewName === "pdf-review") {
    renderPdfReviewView();
  }
  rpg?.onViewChanged(viewName);
}

/* =========================================================================
   DATA LOADING & DECK SWITCHER
   ========================================================================= */
async function refreshDecksAndChapters(keepActive = true) {
  const data = await api.getDecks();
  state.decks = data.decks || [];
  if (!keepActive || !state.activeDeckId || !state.decks.some((d) => d.id === state.activeDeckId)) {
    state.activeDeckId = state.decks[0]?.id || null;
  }

  const activeDeck = state.decks.find((d) => d.id === state.activeDeckId);
  const parts = formatDeckParts(activeDeck);
  $("active-deck-name").textContent = parts.title;
  $("active-deck-sub").textContent = parts.sub;
  renderDeckMenu();

  if (state.activeDeckId) {
    const chData = await api.getChapters(state.activeDeckId);
    state.chapters = chData.chapters || [];
  } else {
    state.chapters = [];
  }
  updateNavCounts();
  populateChapterSelects();
}

function renderDeckMenu() {
  const menu = $("deck-menu");
  menu.replaceChildren();
  for (const d of state.decks) {
    const parts = formatDeckParts(d);
    const row = document.createElement("div");
    row.className = `popover-item ${d.id === state.activeDeckId ? "active" : ""}`;
    row.setAttribute("role", "menuitem");
    row.style.cursor = "pointer";

    const main = document.createElement("div");
    main.className = "popover-item-main";
    safeSetHTML(
      main,
      `<span class="popover-item-title">${escapeHtml(parts.title)}</span>
       <span class="popover-item-sub">${escapeHtml(parts.sub)} · ${d.chapter_count} ch</span>`
    );
    main.addEventListener("click", async () => {
      if (d.id === state.activeDeckId) {
        closeAllPopovers();
        return;
      }
      state.activeDeckId = d.id;
      state.activeProblem = null;
      state.activeChapterDetail = null;
      state.chapterPage = 1;
      state.gotchaChapterId = "";
      state.gotchaTag = "";
      closeAllPopovers();
      await refreshDecksAndChapters(true);
      rpg?.onDeckChanged();
      switchView(state.activeView === "chapter-practice" ? "chapters" : state.activeView);
    });
    row.appendChild(main);

    if (!d.is_seed) {
      const del = document.createElement("button");
      del.type = "button";
      del.className = "popover-del-btn";
      del.title = "Delete custom deck";
      del.textContent = "×";
      del.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (!confirm(`Delete custom deck "${d.title}" and all its questions?`)) return;
        await api.deleteDeck(d.id);
        await refreshDecksAndChapters(false);
        closeAllPopovers();
        switchView("chapters");
        showToast("Custom deck deleted.");
      });
      row.appendChild(del);
    }
    menu.appendChild(row);
  }
}

function populateChapterSelects() {
  const fills = [
    ["coding-filter-chapter", "All chapters"],
    ["gotcha-filter-chapter", "All chapters"],
  ];
  for (const [id, allLabel] of fills) {
    const el = $(id);
    if (!el) continue;
    const prev = el.value;
    el.replaceChildren(new Option(allLabel, ""));
    for (const ch of state.chapters) {
      el.appendChild(new Option(`${pad2(ch.order_index)}. ${ch.title}`, ch.id));
    }
    if (prev && state.chapters.some((c) => c.id === prev)) el.value = prev;
  }

  const genSel = $("gen-chapter");
  if (genSel) {
    const prev = genSel.value;
    genSel.replaceChildren();
    for (const ch of state.chapters) {
      genSel.appendChild(new Option(`${pad2(ch.order_index)}  ${ch.title}`, ch.id));
    }
    if (prev && state.chapters.some((c) => c.id === prev)) genSel.value = prev;
  }
}

/* =========================================================================
   VIEW 1: CHAPTERS
   ========================================================================= */
function pickResumeChapter() {
  if (!state.chapters.length) return null;
  const savedId = loadLastChapter(state.activeDeckId);
  if (savedId) {
    const found = state.chapters.find((c) => c.id === savedId);
    if (found) return found;
  }
  const incomplete = state.chapters.find((c) => c.mastery_pct < 100 && c.mcq_attempted > 0);
  if (incomplete) return incomplete;
  const unmastered = state.chapters.find((c) => c.mastery_pct < 100);
  return unmastered || state.chapters[0];
}

function renderChaptersView() {
  const deck = state.decks.find((d) => d.id === state.activeDeckId);
  const heroCh = pickResumeChapter();

  if (heroCh) {
    $("chapters-hero").classList.remove("hidden");
    const pagePart = heroCh.page_range ? `  /  ${heroCh.page_range.toUpperCase()}` : "";
    $("hero-eyebrow-text").textContent = `CHAPTER ${pad2(heroCh.order_index)}${pagePart}`;
    $("hero-title").textContent = heroCh.title;
    $("hero-sub").textContent = heroCh.subtitle_vi || deck?.description || "";
    $("btn-hero-resume").onclick = () => openChapterPractice(heroCh.id);
    $("btn-hero-notes").onclick = () => openNotesDrawer(heroCh);
  } else {
    $("chapters-hero").classList.add("hidden");
  }

  // Deck summary bar
  const strip = $("deck-overview-strip");
  if (deck) {
    const attempted = deck.mcq_attempted || 0;
    const accuracy = attempted ? Math.round((deck.mcq_correct / attempted) * 100) : 0;
    safeSetHTML(
      strip,
      `<div class="summary-metric">
         <div class="summary-label">${ico("check", 17)} <span>MCQs mastered</span></div>
         <div class="summary-val"><strong>${deck.mcq_correct}</strong><span>/ ${deck.mcq_total}</span></div>
       </div>
       <div class="summary-metric">
         <div class="summary-label">${ico("goal", 17)} <span>Accuracy</span></div>
         <div class="summary-val"><strong>${accuracy}%</strong></div>
       </div>
       <div class="summary-metric">
         <div class="summary-label">${ico("zap", 17)} <span>Gotchas</span></div>
         <div class="summary-val"><strong>${deck.gotcha_total}</strong></div>
       </div>
       <div class="summary-metric">
         <div class="summary-label">${ico("code", 17)} <span>Coding verified</span></div>
         <div class="summary-val"><strong>${deck.coding_passed}</strong><span>/ ${deck.coding_total}</span></div>
       </div>
       <div class="summary-metric">
         <div class="summary-label">${ico("retry", 17)} <span>Active mistakes</span></div>
         <div class="summary-val"><strong>${deck.mistake_count}</strong></div>
       </div>`
    );
  } else {
    safeSetHTML(strip, "");
  }

  // Filter & search
  const q = state.chapterSearch.trim().toLowerCase();
  const filtered = state.chapters.filter((ch) => {
    if (q) {
      const hay = `${ch.order_index} ${ch.title} ${ch.subtitle_vi || ""} ${ch.page_range || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (state.chapterFilter === "mastered") return ch.mastery_pct >= 100;
    if (state.chapterFilter === "in_progress") return ch.mastery_pct > 0 && ch.mastery_pct < 100;
    if (state.chapterFilter === "not_started") return ch.mastery_pct === 0;
    if (state.chapterFilter === "has_coding") return ch.coding_total > 0;
    if (state.chapterFilter === "has_gotchas") return ch.gotcha_total > 0;
    return true;
  });

  $("chapters-filter-label").textContent = CHAPTER_FILTER_LABELS[state.chapterFilter] || "Filter";
  for (const item of document.querySelectorAll("#chapter-filter-menu .popover-item")) {
    item.classList.toggle("active", item.dataset.filter === state.chapterFilter);
  }

  const perPage = chapterPageSize();
  const totalPages = Math.max(1, Math.ceil(filtered.length / perPage));
  if (state.chapterPage > totalPages) state.chapterPage = totalPages;
  const start = (state.chapterPage - 1) * perPage;
  const pageRows = filtered.slice(start, start + perPage);

  const tbody = $("chapters-table-body");
  tbody.replaceChildren();
  if (!pageRows.length) {
    safeSetHTML(tbody, '<div class="chapter-table-empty">No chapters match your search or filter.</div>');
  } else {
    for (const ch of pageRows) {
      const { icon, tone } = getTopicIcon(ch);
      const pct = Math.round(ch.mastery_pct || 0);
      const isComplete = pct >= 100;
      const row = document.createElement("div");
      row.className = "chapter-row";
      row.setAttribute("role", "button");
      row.tabIndex = 0;
      const subParts = [];
      if (ch.page_range) subParts.push(escapeHtml(ch.page_range));
      if (ch.subtitle_vi) subParts.push(escapeHtml(ch.subtitle_vi));
      const codingText = ch.coding_total > 0 ? `${ch.coding_passed}/${ch.coding_total}` : "—";

      safeSetHTML(
        row,
        `<div class="chapter-cell-main">
           <div class="topic-icon ${tone}">${ico(icon, 20)}</div>
           <div class="chapter-cell-text">
             <div class="chapter-row-title">${pad2(ch.order_index)}. &nbsp;${escapeHtml(ch.title)}</div>
             <div class="chapter-row-sub">${subParts.join(" &nbsp;·&nbsp; ")}</div>
           </div>
         </div>
         <div class="mastery-cell">
           <div class="progress-track"><div class="progress-fill ${isComplete ? "is-success" : ""}" style="width:${pct}%;"></div></div>
           <span class="mastery-pct ${isComplete ? "is-complete" : ""}">${pct}%</span>
         </div>
         <div class="chapter-stat-cell">${ch.mcq_correct}/${ch.mcq_total}</div>
         <div class="chapter-stat-cell">${ch.gotcha_total}</div>
         <div class="chapter-stat-cell">${codingText}</div>
         <div class="chapter-actions-cell">
           <button type="button" class="btn-icon btn-row-dungeon rpg-only-inline" title="Enter Chapter Dungeon" aria-label="Dungeon for ${escapeHtml(ch.title)}" style="font-size:15px;">⚔️</button>
           <button type="button" class="btn-icon btn-row-notes" title="Notes &amp; Gotchas" aria-label="Notes for ${escapeHtml(ch.title)}">${ico("pages", 17)}</button>
           <button type="button" class="btn-icon btn-row-open" title="Practice chapter" aria-label="Open ${escapeHtml(ch.title)}">${ico("chev", 17)}</button>
         </div>`
      );
      row.querySelector(".btn-row-dungeon")?.addEventListener("click", (e) => {
        e.stopPropagation();
        rpg?.enterChapterDungeon(ch.id);
      });
      row.querySelector(".btn-row-notes").addEventListener("click", (e) => {
        e.stopPropagation();
        openNotesDrawer(ch);
      });
      row.addEventListener("click", () => openChapterPractice(ch.id));
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openChapterPractice(ch.id);
        }
      });
      tbody.appendChild(row);
    }
  }

  // Pagination bar
  const pag = $("chapters-pagination");
  pag.replaceChildren();
  const info = document.createElement("span");
  info.className = "pagination-info";
  info.textContent = filtered.length
    ? `Showing ${start + 1}–${Math.min(start + pageRows.length, filtered.length)} of ${filtered.length} chapters`
    : "Showing 0 chapters";
  pag.appendChild(info);

  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "page-btn";
  prevBtn.disabled = state.chapterPage <= 1;
  safeSetHTML(prevBtn, ico("left", 16));
  prevBtn.setAttribute("aria-label", "Previous page");
  prevBtn.addEventListener("click", () => {
    state.chapterPage -= 1;
    renderChaptersView();
  });
  pag.appendChild(prevBtn);

  for (let p = 1; p <= totalPages; p += 1) {
    const pb = document.createElement("button");
    pb.type = "button";
    pb.className = `page-btn ${p === state.chapterPage ? "active" : ""}`;
    pb.textContent = String(p);
    pb.setAttribute("aria-label", `Page ${p}`);
    pb.addEventListener("click", () => {
      state.chapterPage = p;
      renderChaptersView();
    });
    pag.appendChild(pb);
  }

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "page-btn";
  nextBtn.disabled = state.chapterPage >= totalPages;
  safeSetHTML(nextBtn, ico("chev", 16));
  nextBtn.setAttribute("aria-label", "Next page");
  nextBtn.addEventListener("click", () => {
    state.chapterPage += 1;
    renderChaptersView();
  });
  pag.appendChild(nextBtn);
}

/* =========================================================================
   SHARED FOCUSED QUESTION CARD BUILDER
   ========================================================================= */
function buildFocusedMcqCard(mcq, {
  index,
  total,
  eyebrow = "",
  answerState = null,
  examMode = false,
  examSelectedIdx = -1,
  helperText = "",
  nextLabel = "Next question",
  onPick = null,
  onPrev = null,
  onNext = null,
  onDeleted = null,
}) {
  const card = document.createElement("article");
  card.className = "question-card";
  const keys = ["A", "B", "C", "D"];

  const metaLeft = `<span class="question-counter">${pad2(index + 1)} / ${pad2(total)}</span>`;
  const badges =
    `<div class="badge-row">` +
    `<span class="badge badge-brand">${escapeHtml(Q_TYPE_LABELS[mcq.question_type] || mcq.question_type)}</span>` +
    (mcq.is_gotcha && mcq.question_type !== "edge_case_trap" ? `<span class="badge badge-warning">Gotcha</span>` : "") +
    `<span class="badge badge-warning">${escapeHtml(capitalize(mcq.difficulty || "medium"))}</span>` +
    `<span class="badge">${mcq.source === "ai_generated" ? "AI Generated" : "PDF Original"}</span>` +
    (!examMode && mcq.source === "ai_generated"
      ? `<button type="button" class="btn-icon btn-del-mcq" title="Delete AI-generated question" aria-label="Delete question">×</button>`
      : "") +
    `</div>`;

  const eyebrowHtml = eyebrow ? `<div class="question-eyebrow">${escapeHtml(eyebrow)}</div>` : "";
  const snippetHtml = mcq.code_snippet
    ? `<div class="snippet-block">${renderPythonSnippet(mcq.code_snippet)}</div>`
    : "";

  const isRevealed = !examMode && Boolean(answerState);
  const optionsHtml = (mcq.options || [])
    .map((opt, i) => {
      let cls = "option-row";
      let tag = "";
      if (examMode && examSelectedIdx === i) {
        cls += " is-selected";
        tag = `<span class="option-tag">Selected</span>`;
      } else if (isRevealed) {
        if (i === answerState.correct_index) {
          cls += " is-correct";
          tag = `<span class="option-tag">Correct ${ico("check", 15)}</span>`;
        } else if (i === answerState.selected_index && !answerState.is_correct) {
          cls += " is-wrong";
          tag = `<span class="option-tag">Your answer</span>`;
        }
      }
      return `<button type="button" class="${cls}" data-opt-idx="${i}">
                <span class="option-key">${keys[i]}</span>
                <span class="option-text">${escapeHtml(opt)}</span>
                ${tag}
              </button>`;
    })
    .join("");

  let footerNoteHtml = "";
  if (isRevealed) {
    footerNoteHtml = `<div class="explanation-box">
      <strong>${answerState.is_correct ? "Why this is right" : "Why this happens"}</strong>
      <div class="explanation-body">${renderSimpleMarkdown(answerState.explanation || mcq.explanation || "")}</div>
    </div>`;
  } else if (helperText) {
    const iconName = examMode ? "exam" : "zap";
    footerNoteHtml = `<div class="question-helper-note">${ico(iconName, 16)} <span>${escapeHtml(helperText)}</span></div>`;
  }

  safeSetHTML(
    card,
    `<div class="question-meta-row">${metaLeft}${badges}</div>
     ${eyebrowHtml}
     <div class="question-prompt">${renderSimpleMarkdown(mcq.prompt)}</div>
     ${snippetHtml}
     <div class="options-stack">${optionsHtml}</div>
     ${footerNoteHtml}
     <div class="question-nav-footer">
       <button type="button" class="btn btn-secondary btn-sm btn-q-prev" ${index <= 0 ? "disabled" : ""}>
         ${ico("left", 15)} <span>Previous</span>
       </button>
       <button type="button" class="btn btn-primary btn-sm btn-q-next" ${index >= total - 1 ? "disabled" : ""}>
         <span>${escapeHtml(nextLabel)}</span> ${ico("right", 15)}
       </button>
     </div>`
  );

  for (const btn of card.querySelectorAll(".option-row")) {
    btn.addEventListener("click", () => {
      if (onPick) onPick(Number(btn.dataset.optIdx));
    });
  }
  const prevBtn = card.querySelector(".btn-q-prev");
  const nextBtn = card.querySelector(".btn-q-next");
  if (prevBtn && onPrev) prevBtn.addEventListener("click", onPrev);
  if (nextBtn && onNext) nextBtn.addEventListener("click", onNext);

  const delBtn = card.querySelector(".btn-del-mcq");
  if (delBtn) {
    delBtn.addEventListener("click", async () => {
      await api.deleteMcq(mcq.id);
      showToast("Deleted AI-generated question.");
      if (onDeleted) onDeleted();
    });
  }
  return card;
}

function capitalize(s) {
  const str = String(s || "");
  return str ? str.charAt(0).toUpperCase() + str.slice(1) : "";
}

/* =========================================================================
   VIEW 2: CHAPTER PRACTICE
   ========================================================================= */
async function openChapterPractice(chapterId, subTab = "mcqs") {
  state.activeChapterId = chapterId;
  saveLastChapter(state.activeDeckId, chapterId);
  state.chapterSubTab = subTab;
  state.chapterQuestionIndex = 0;
  state.chapterSessionAnswers = {};
  const detail = await api.getChapter(chapterId);
  state.activeChapterDetail = detail;
  for (const m of detail.mcqs || []) {
    if (m.last_attempt) {
      state.chapterSessionAnswers[m.id] = {
        selected_index: m.last_attempt.selected_index,
        correct_index: m.correct_index,
        is_correct: m.last_attempt.is_correct,
        explanation: m.explanation,
      };
    }
  }
  switchView("chapter-practice");
}

function getChapterFilteredMcqs() {
  const detail = state.activeChapterDetail;
  if (!detail) return [];
  const all = detail.mcqs || [];
  return state.chapterSubTab === "gotchas" ? all.filter((m) => m.is_gotcha) : all;
}

function renderChapterPracticeView() {
  const detail = state.activeChapterDetail;
  if (!detail) {
    switchView("chapters");
    return;
  }
  renderTopbar("chapter-practice");

  const allMcqs = detail.mcqs || [];
  const gotchaCount = allMcqs.filter((m) => m.is_gotcha).length;
  const codingList = detail.coding_problems || [];
  const masteredCount = allMcqs.filter((m) => state.chapterSessionAnswers[m.id]?.is_correct).length;
  const codeDone = codingList.filter((p) => p.latest_verdict === "true").length;
  const totalItems = allMcqs.length + codingList.length;
  const masteryPct = totalItems ? Math.round(((masteredCount + codeDone) / totalItems) * 100) : 0;

  $("chp-title").textContent = detail.title;
  const metaParts = [];
  if (detail.page_range) metaParts.push(escapeHtml(detail.page_range));
  metaParts.push(`${masteredCount} of ${allMcqs.length} mastered`);
  metaParts.push(`${masteryPct}% mastery`);
  safeSetHTML($("chp-meta"), metaParts.join(" &nbsp;·&nbsp; "));

  $("chp-count-mcqs").textContent = String(allMcqs.length);
  $("chp-count-gotchas").textContent = String(gotchaCount);
  $("chp-count-coding").textContent = String(codingList.length);

  for (const t of document.querySelectorAll("#chp-tabs .u-tab")) {
    t.classList.toggle("active", t.dataset.chpTab === state.chapterSubTab);
  }

  $("btn-chp-notes").onclick = () => openNotesDrawer(detail);
  $("btn-chp-res-notes").onclick = () => openNotesDrawer(detail);
  $("btn-chp-res-coding").onclick = () => {
    state.chapterSubTab = "coding";
    renderChapterPracticeView();
  };
  $("btn-chp-generate").onclick = () => openAiGenDialog(detail.id);

  if (state.chapterSubTab === "coding") {
    $("chp-mcq-workspace").classList.add("hidden");
    const grid = $("chp-coding-workspace");
    grid.classList.remove("hidden");
    grid.replaceChildren();
    if (!codingList.length) {
      safeSetHTML(
        grid,
        `<div class="panel" style="padding:24px;grid-column:1/-1;">
           <p class="muted-text" style="margin:0;">No runnable coding exercises in this chapter. Use <strong>Generate questions</strong> to add one!</p>
         </div>`
      );
      return;
    }
    for (const prob of codingList) {
      const card = document.createElement("article");
      card.className = "mini-coding-card";
      safeSetHTML(
        card,
        `<div class="mini-coding-card-head">
           <h3>${escapeHtml(prob.title)}</h3>
           ${verdictBadgeHtml(prob.latest_verdict)}
         </div>
         <div class="badge-row">
           <span class="badge badge-brand">${escapeHtml(RUNNER_LABELS[prob.runner_type] || prob.runner_type)}</span>
           <span class="badge">${escapeHtml(capitalize(prob.difficulty))}</span>
           <span class="badge">${prob.source === "ai_generated" ? "AI Generated" : "PDF Original"}</span>
         </div>
         <div><button type="button" class="btn btn-primary btn-sm">Open in Coding Lab ${ico("right", 14)}</button></div>`
      );
      card.querySelector("button").addEventListener("click", () => {
        $("coding-filter-chapter").value = detail.id;
        $("coding-filter-runner").value = "";
        switchView("coding");
        selectCodingProblem(prob.id);
      });
      grid.appendChild(card);
    }
    return;
  }

  $("chp-coding-workspace").classList.add("hidden");
  $("chp-mcq-workspace").classList.remove("hidden");

  const mcqs = getChapterFilteredMcqs();
  const slot = $("chp-question-slot");
  slot.replaceChildren();
  const navGrid = $("chp-nav-grid");
  navGrid.replaceChildren();

  if (!mcqs.length) {
    safeSetHTML(slot, `<div class="question-card"><p class="muted-text" style="margin:0;">No questions in this tab yet.</p></div>`);
    safeSetHTML($("chp-nav-status"), `<span class="muted-text">0 questions</span>`);
    return;
  }

  if (state.chapterQuestionIndex >= mcqs.length) state.chapterQuestionIndex = mcqs.length - 1;
  if (state.chapterQuestionIndex < 0) state.chapterQuestionIndex = 0;

  const current = mcqs[state.chapterQuestionIndex];
  const ans = state.chapterSessionAnswers[current.id] || null;
  const card = buildFocusedMcqCard(current, {
    index: state.chapterQuestionIndex,
    total: mcqs.length,
    answerState: ans,
    helperText: "Choose an answer to reveal the explanation.",
    onPick: async (optIdx) => {
      try {
        const res = await api.answerMcq(current.id, optIdx, "practice");
        state.chapterSessionAnswers[current.id] = {
          selected_index: optIdx,
          correct_index: res.correct_index,
          is_correct: res.is_correct,
          explanation: res.explanation,
        };
        rpg?.onExternalMcqAnswered(current, res.is_correct, "practice");
        await refreshDecksAndChapters(true);
        renderChapterPracticeView();
      } catch (err) {
        showToast(err.message, "fail");
      }
    },
    onPrev: () => {
      state.chapterQuestionIndex -= 1;
      renderChapterPracticeView();
    },
    onNext: () => {
      state.chapterQuestionIndex += 1;
      renderChapterPracticeView();
    },
    onDeleted: async () => {
      const updated = await api.getChapter(detail.id);
      state.activeChapterDetail = updated;
      await refreshDecksAndChapters(true);
      renderChapterPracticeView();
    },
  });
  slot.appendChild(card);

  // Navigator Grid
  let correctCount = 0;
  let missedCount = 0;
  mcqs.forEach((m, i) => {
    const a = state.chapterSessionAnswers[m.id];
    const b = document.createElement("button");
    b.type = "button";
    let cls = "nav-num-btn";
    if (a) {
      if (a.is_correct) { cls += " is-correct"; correctCount += 1; }
      else { cls += " is-wrong"; missedCount += 1; }
    }
    if (i === state.chapterQuestionIndex) cls += " is-current";
    b.className = cls;
    b.textContent = String(i + 1);
    b.addEventListener("click", () => {
      state.chapterQuestionIndex = i;
      renderChapterPracticeView();
    });
    navGrid.appendChild(b);
  });

  safeSetHTML(
    $("chp-nav-status"),
    `<span class="side-status-left">${ico("check", 16)} ${correctCount} correct</span>
     <span class="side-status-right">${missedCount} missed</span>`
  );
}

/* =========================================================================
   NOTES & GOTCHAS SLIDE-OVER DRAWER
   ========================================================================= */
function openNotesDrawer(chapter) {
  if (!chapter) return;
  const eyebrow = `CHAPTER ${pad2(chapter.order_index)}${chapter.page_range ? `  /  ${chapter.page_range.toUpperCase()}` : ""}`;
  safeSetHTML(
    $("dlg-notes-body"),
    `<div>
       <div class="notes-eyebrow">${escapeHtml(eyebrow)}</div>
       <h3 class="notes-title">${escapeHtml(chapter.title || "Chapter Cheat-Sheet")}</h3>
       ${chapter.subtitle_vi ? `<div class="muted-text">${escapeHtml(chapter.subtitle_vi)}</div>` : ""}
     </div>
     <div class="sidebar-divider"></div>
     <div class="notes-section">${renderSimpleMarkdown(chapter.summary_md || "No summary notes available.")}</div>
     <div class="notes-gotcha-callout">${renderSimpleMarkdown(chapter.gotchas_md || "No gotchas listed yet.")}</div>`
  );
  $("dlg-notes").showModal();
}

/* =========================================================================
   VIEW 3: EDGE CASES & GOTCHAS
   ========================================================================= */
async function loadGotchasView() {
  const allData = await api.getMcqs({ deck_id: state.activeDeckId, is_gotcha: true });
  const allGotchas = allData.items || [];
  const counts = {};
  for (const m of allGotchas) {
    if (m.gotcha_tag) counts[m.gotcha_tag] = (counts[m.gotcha_tag] || 0) + 1;
  }
  state.gotchaTagCounts = counts;
  state.gotchaTags = Object.keys(counts).sort();

  const filteredData = await api.getMcqs({
    deck_id: state.activeDeckId,
    chapter_id: state.gotchaChapterId || "",
    difficulty: state.gotchaDifficulty || "",
    is_gotcha: true,
    gotcha_tag: state.gotchaTag || "",
  });
  state.gotchaItems = filteredData.items || [];
  if (state.gotchaIndex >= state.gotchaItems.length) state.gotchaIndex = 0;

  $("gotcha-heading").textContent = `${state.gotchaItems.length} edge-case question${state.gotchaItems.length === 1 ? "" : "s"}`;
  $("gotcha-sub").textContent = `Practice Python pitfalls across ${state.chapters.length} chapters.`;

  renderGotchaCategories(allGotchas.length);
  renderGotchaQuestion();
}

function renderGotchaCategories(totalAll) {
  const list = $("gotcha-categories-list");
  list.replaceChildren();
  const makeBtn = (label, value, count) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `category-item ${state.gotchaTag === value ? "active" : ""}`;
    safeSetHTML(b, `<span>${escapeHtml(label)}</span><span class="nav-count">${count}</span>`);
    b.addEventListener("click", () => {
      state.gotchaTag = value;
      state.gotchaIndex = 0;
      loadGotchasView();
    });
    return b;
  };
  list.appendChild(makeBtn("All gotchas", "", totalAll));
  for (const tag of state.gotchaTags) {
    list.appendChild(makeBtn(tag, tag, state.gotchaTagCounts[tag] || 0));
  }
}

function renderGotchaQuestion() {
  const slot = $("gotcha-question-slot");
  slot.replaceChildren();
  if (!state.gotchaItems.length) {
    safeSetHTML(slot, `<div class="question-card"><p class="muted-text" style="margin:0;">No edge-case gotchas match the selected filters.</p></div>`);
    return;
  }
  const m = state.gotchaItems[state.gotchaIndex];
  const ans = state.gotchaSessionAnswers[m.id] || null;
  const ch = state.chapters.find((c) => c.id === m.chapter_id);
  const eyebrowParts = [];
  if (ch) eyebrowParts.push(`CHAPTER ${pad2(ch.order_index)}`);
  if (m.gotcha_tag) eyebrowParts.push(m.gotcha_tag.toUpperCase());

  const card = buildFocusedMcqCard(m, {
    index: state.gotchaIndex,
    total: state.gotchaItems.length,
    eyebrow: eyebrowParts.join("  /  "),
    answerState: ans,
    helperText: "Choose an answer to reveal the explanation.",
    nextLabel: ans ? "Next question" : "Skip question",
    onPick: async (optIdx) => {
      try {
        const res = await api.answerMcq(m.id, optIdx, "gotcha_drill");
        state.gotchaSessionAnswers[m.id] = {
          selected_index: optIdx,
          correct_index: res.correct_index,
          is_correct: res.is_correct,
          explanation: res.explanation,
        };
        rpg?.onExternalMcqAnswered(m, res.is_correct, "gotcha_drill");
        await refreshDecksAndChapters(true);
        renderGotchaQuestion();
      } catch (err) {
        showToast(err.message, "fail");
      }
    },
    onPrev: () => {
      state.gotchaIndex -= 1;
      renderGotchaQuestion();
    },
    onNext: () => {
      state.gotchaIndex += 1;
      renderGotchaQuestion();
    },
    onDeleted: () => loadGotchasView(),
  });
  slot.appendChild(card);
}

/* =========================================================================
   VIEW 4: CODING LAB
   ========================================================================= */
function ensureEditor() {
  if (state.editor) return;
  const host = $("cm-editor-host");
  state.editor = createPythonEditor(host, {
    initialCode: "",
    theme: document.documentElement.dataset.theme || "dark",
    onRun: () => runSampleCode(),
    onSubmit: () => submitCode(),
  });
}

let pendingCodingDelete = null;

async function loadCodingView(preferredId) {
  const preferred = typeof preferredId === "string" ? preferredId : null;
  const data = await api.getCodingList({
    deck_id: state.activeDeckId,
    chapter_id: $("coding-filter-chapter").value,
    runner_type: $("coding-filter-runner").value,
  });
  state.codingList = data.items || [];
  renderProblemPickerMenu();

  if (!state.codingList.length) {
    state.activeProblem = null;
    state.activeEvalResult = null;
    state.activeEvalLayer = null;
    if (state.editor) state.editor.setCode("");
    $("coding-desc-content").classList.add("hidden");
    $("coding-empty-msg").classList.remove("hidden");
    $("coding-picker-idx").textContent = "00 / 00";
    $("coding-picker-title").textContent = "No matching problems";
    $("btn-coding-prev").disabled = true;
    $("btn-coding-next").disabled = true;
    $("verdict-banner").classList.add("hidden");
    $("eval-tiles-area").classList.add("hidden");
    $("eval-layer-detail").classList.add("hidden");
    safeSetHTML($("ai-review-slot"), "");
    $("eval-empty-msg").classList.remove("hidden");
    safeSetHTML($("submissions-list"), '<div class="muted-text">No submissions yet. Submit your code to build history.</div>');
    return;
  }

  $("coding-empty-msg").classList.add("hidden");
  $("coding-desc-content").classList.remove("hidden");
  const stillVisible = state.activeProblem && state.codingList.some((p) => p.id === state.activeProblem.id);
  if (!stillVisible) {
    const targetId = preferred && state.codingList.some((p) => p.id === preferred) ? preferred : state.codingList[0].id;
    await selectCodingProblem(targetId);
  } else {
    updateCodingPickerBar();
  }
}

function updateCodingPickerBar() {
  const idx = state.codingList.findIndex((p) => p.id === state.activeProblem?.id);
  const total = state.codingList.length;
  $("coding-picker-idx").textContent = idx >= 0 ? `${pad2(idx + 1)} / ${pad2(total)}` : `00 / ${pad2(total)}`;
  $("coding-picker-title").textContent = state.activeProblem?.title || "Select a problem";
  $("btn-coding-prev").disabled = idx <= 0;
  $("btn-coding-next").disabled = idx < 0 || idx >= total - 1;
}

function renderProblemPickerMenu() {
  const menu = $("problem-picker-menu");
  menu.replaceChildren();
  const search = document.createElement("input");
  search.type = "search";
  search.className = "popover-search";
  search.placeholder = "Filter problems...";
  menu.appendChild(search);

  const listWrap = document.createElement("div");
  listWrap.style.display = "flex";
  listWrap.style.flexDirection = "column";
  listWrap.style.gap = "2px";
  menu.appendChild(listWrap);

  const populate = (q = "") => {
    listWrap.replaceChildren();
    const norm = q.trim().toLowerCase();
    state.codingList.forEach((p, idx) => {
      if (norm && !`${idx + 1} ${p.title} ${p.runner_type}`.toLowerCase().includes(norm)) return;
      const row = document.createElement("div");
      row.className = `problem-picker-row ${state.activeProblem?.id === p.id ? "active" : ""}`;
      row.setAttribute("role", "menuitem");

      const selectBtn = document.createElement("button");
      selectBtn.type = "button";
      selectBtn.className = "problem-picker-select";
      safeSetHTML(
        selectBtn,
        `<span class="popover-item-main">
           <span class="popover-item-title">${pad2(idx + 1)}. ${escapeHtml(p.title)}</span>
           <span class="popover-item-sub">${escapeHtml(RUNNER_LABELS[p.runner_type] || p.runner_type)} · ${escapeHtml(capitalize(p.difficulty))}</span>
         </span>
         ${verdictBadgeHtml(p.latest_verdict)}`
      );
      selectBtn.addEventListener("click", () => {
        closeAllPopovers();
        selectCodingProblem(p.id);
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "problem-picker-delete";
      delBtn.textContent = "Delete";
      delBtn.title = "Delete exercise";
      delBtn.setAttribute("aria-label", `Delete exercise: ${p.title}`);
      delBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeAllPopovers();
        openDeleteCodingDialog(p);
      });

      row.appendChild(selectBtn);
      row.appendChild(delBtn);
      listWrap.appendChild(row);
    });
  };
  search.addEventListener("input", () => populate(search.value));
  search.addEventListener("click", (e) => e.stopPropagation());
  populate();
}

function openDeleteCodingDialog(problem) {
  pendingCodingDelete = problem;
  $("delete-coding-name").textContent = problem.title;
  $("delete-coding-meta").textContent = `${RUNNER_LABELS[problem.runner_type] || problem.runner_type} · ${capitalize(problem.difficulty || "medium")}`;
  const errorBox = $("delete-coding-error");
  errorBox.textContent = "";
  errorBox.classList.add("hidden");
  $("dlg-delete-coding").showModal();
}

async function confirmDeleteCoding() {
  const problem = pendingCodingDelete;
  const confirmBtn = $("btn-confirm-delete-coding");
  const cancelBtn = $("btn-cancel-delete-coding");
  const label = $("btn-confirm-delete-coding-label");
  const errorBox = $("delete-coding-error");
  if (!problem || confirmBtn.disabled) return;

  const wasActive = state.activeProblem?.id === problem.id;
  const oldIndex = state.codingList.findIndex((p) => p.id === problem.id);
  const remaining = state.codingList.filter((p) => p.id !== problem.id);
  const fallbackIdx = Math.min(oldIndex >= 0 ? oldIndex : 0, remaining.length - 1);
  const neighborId = fallbackIdx >= 0 ? remaining[fallbackIdx].id : null;

  confirmBtn.disabled = true;
  cancelBtn.disabled = true;
  label.textContent = "Deleting...";
  errorBox.textContent = "";
  errorBox.classList.add("hidden");

  try {
    try {
      await api.deleteCoding(problem.id);
    } catch (err) {
      errorBox.textContent = `Could not delete exercise: ${err.message}`;
      errorBox.classList.remove("hidden");
      showToast("Could not delete coding exercise.", "fail");
      return;
    }

    $("dlg-delete-coding").close();
    pendingCodingDelete = null;
    showToast(`Deleted coding exercise "${problem.title}".`);

    try {
      if (state.activeChapterDetail) {
        state.activeChapterDetail.coding_problems = (state.activeChapterDetail.coding_problems || []).filter((p) => p.id !== problem.id);
      }
      await refreshDecksAndChapters(true);
      if (wasActive) state.activeProblem = null;
      await loadCodingView(wasActive ? neighborId : undefined);
    } catch {
      showToast("Exercise deleted, but the screen could not refresh. Reload the app.", "fail");
    }
  } finally {
    confirmBtn.disabled = false;
    cancelBtn.disabled = false;
    label.textContent = "Delete exercise";
  }
}

async function selectCodingProblem(problemId) {
  ensureEditor();
  const prob = await api.getCodingProblem(problemId);
  state.activeProblem = prob;
  state.hintsShown = 0;
  state.activeEvalLayer = null;
  state.aiAnalysisExpanded = false;

  updateCodingPickerBar();
  renderProblemPickerMenu();

  const ch = state.chapters.find((c) => c.id === prob.chapter_id);
  $("prob-eyebrow").textContent = ch ? `CHAPTER ${pad2(ch.order_index)}` : "EXERCISE";
  $("prob-title").textContent = prob.title;
  safeSetHTML(
    $("prob-badges"),
    `<span class="badge badge-brand">${escapeHtml(RUNNER_LABELS[prob.runner_type] || prob.runner_type)}</span>` +
    `<span class="badge badge-success">${escapeHtml(capitalize(prob.difficulty))}</span>` +
    `<span class="badge">${prob.source === "ai_generated" ? "AI Generated" : "PDF Original"}</span>`
  );
  safeSetHTML($("prob-description"), renderSimpleMarkdown(prob.description_md));

  // Constraints
  const cons = prob.constraints || {};
  const parts = [];
  if (cons.required_constructs?.length) parts.push(`Required: ${cons.required_constructs.join(", ")}`);
  if (cons.forbidden_calls?.length) parts.push(`Do not call ${cons.forbidden_calls.map((x) => `${x}()`).join(", ")}`);
  if (cons.forbidden_imports?.length) parts.push(`Forbidden imports: ${cons.forbidden_imports.join(", ")}`);
  if (parts.length) {
    $("prob-constraints").classList.remove("hidden");
    $("prob-constraints-body").textContent = parts.join(". ") + ".";
  } else {
    $("prob-constraints").classList.add("hidden");
  }

  // Visible Sample Cases
  const exWrap = $("prob-visible-tests");
  exWrap.replaceChildren();
  (prob.visible_tests || []).forEach((vt) => {
    const row = document.createElement("div");
    row.className = "sample-case-row";
    let inText = "";
    let outText = "";
    if (vt.stdin !== undefined) {
      inText = vt.stdin.trim().replace(/\n/g, " / ");
      outText = String(vt.expected_stdout ?? "").trim();
    } else {
      const args = Array.isArray(vt.args) && vt.args.length === 1 ? vt.args[0] : vt.args;
      inText = JSON.stringify(args);
      outText = JSON.stringify(vt.expected);
    }
    safeSetHTML(
      row,
      `<span class="sample-case-in">${escapeHtml(inText)}</span>
       <span class="sample-case-arrow">→</span>
       <span class="sample-case-out">${escapeHtml(outText)}</span>`
    );
    exWrap.appendChild(row);
  });
  $("prob-hidden-meta").textContent = `${prob.hidden_test_count} hidden test${prob.hidden_test_count === 1 ? "" : "s"}  ·  Randomized tests ${prob.has_random_tests ? "on" : "off"}`;

  // Hints & Solution
  $("prob-hints-list").replaceChildren();
  $("prob-solution-box").classList.add("hidden");
  $("sol-btn-label").textContent = "Reveal reference solution";
  const hTotal = prob.hints?.length || 0;
  $("btn-next-hint").disabled = hTotal === 0;
  $("hint-btn-label").textContent = hTotal ? `Show hint (0/${hTotal})` : "No hints available";

  // Editor code
  const initialCode = prob.latest_submission?.submitted_code || prob.starter_code || "";
  state.editor.setCode(initialCode);

  // Scratchpad labels
  if (prob.runner_type === "stdin_stdout") {
    $("scratch-label").textContent = "Standard input (stdin)";
    $("scratch-hint").textContent = "Enter input lines separated by Enter.";
    $("scratch-input").placeholder = prob.visible_tests?.[0]?.stdin || "Enter input...";
  } else {
    $("scratch-label").textContent = "Function arguments";
    $("scratch-hint").textContent = "Enter arguments as a JSON array. Wrap a list argument in an outer array.";
    $("scratch-input").placeholder = prob.visible_tests?.[0]?.args ? JSON.stringify(prob.visible_tests[0].args) : "[1, 2]";
  }
  $("scratch-error").classList.add("hidden");
  $("scratch-output").classList.add("hidden");

  if (prob.latest_submission) {
    renderSubmissionResult(prob.latest_submission, true);
  } else {
    state.activeEvalResult = null;
    $("verdict-banner").classList.add("hidden");
    $("eval-tiles-area").classList.add("hidden");
    $("eval-layer-detail").classList.add("hidden");
    safeSetHTML($("ai-review-slot"), "");
    $("eval-empty-msg").classList.remove("hidden");
  }
  loadSubmissionsHistory(prob.id);
}

function switchResultTab(tabName) {
  state.codingResultTab = tabName;
  for (const b of document.querySelectorAll("[data-res-tab]")) {
    b.classList.toggle("active", b.dataset.resTab === tabName);
  }
  for (const p of document.querySelectorAll(".results-body .tab-panel")) {
    p.classList.toggle("active", p.id === `res-tab-${tabName}`);
  }
}

async function runSampleCode() {
  if (!state.activeProblem || !state.editor) return;
  switchResultTab("output");
  const btn = $("btn-run-sample");
  btn.disabled = true;
  btn.querySelector("span:last-child").textContent = "Running...";
  try {
    const res = await api.runCoding(state.activeProblem.id, state.editor.getCode());
    rpg?.onCodingRunSample();
    $("eval-empty-msg").classList.add("hidden");
    const banner = $("verdict-banner");
    banner.classList.remove("hidden", "is-true", "is-false", "is-pending_ai");
    if (res.passed) {
      banner.classList.add("is-true");
      safeSetHTML(
        banner,
        `<div class="verdict-left">
           ${ico("check", 19)}
           <div>
             <div class="verdict-title">Sample tests passed (${res.passed_count}/${res.total})</div>
             <div class="verdict-sub">Click Submit &amp; analyze for hidden edge cases, randomized checks, and AI review.</div>
           </div>
         </div>`
      );
    } else {
      banner.classList.add("is-false");
      safeSetHTML(
        banner,
        `<div class="verdict-left">
           ${ico("retry", 19)}
           <div>
             <div class="verdict-title">Sample check failed (${res.passed_count}/${res.total})</div>
             <div class="verdict-sub">${escapeHtml(res.error || "Check the failing case below.")}</div>
           </div>
         </div>`
      );
    }

    $("eval-tiles-area").classList.add("hidden");
    safeSetHTML($("ai-review-slot"), "");
    const detail = $("eval-layer-detail");
    const rows = [];
    if (res.ast && !res.ast.passed) {
      for (const v of res.ast.violations || []) {
        rows.push(`<div class="case-detail-row"><span class="text-error">${escapeHtml(v)}</span><span class="badge badge-error">AST</span></div>`);
      }
    }
    for (const c of res.cases || []) {
      const status = c.passed
        ? `<span class="text-success">Expected ${escapeHtml(c.expected)}</span>`
        : `<span class="text-error">${c.error ? escapeHtml(c.error) : `Expected: ${escapeHtml(c.expected)} · Actual: ${escapeHtml(c.actual)}`}</span>`;
      rows.push(`<div class="case-detail-row"><strong>${escapeHtml(c.label)}</strong>${status}</div>`);
    }
    if (rows.length) {
      detail.classList.remove("hidden");
      safeSetHTML(detail, rows.join(""));
    } else {
      detail.classList.add("hidden");
    }
  } catch (err) {
    showToast(err.message, "fail");
  } finally {
    btn.disabled = false;
    btn.querySelector("span:last-child").textContent = "Run sample";
  }
}

async function submitCode() {
  if (!state.activeProblem || !state.editor) return;
  switchResultTab("output");
  const btn = $("btn-submit-code");
  btn.disabled = true;
  btn.querySelector("span:last-child").textContent = "Evaluating...";
  $("eval-empty-msg").classList.add("hidden");
  const banner = $("verdict-banner");
  banner.className = "verdict-banner";
  safeSetHTML(
    banner,
    `<div class="verdict-left">${ico("retry", 18)}<div><div class="verdict-title">Evaluating submission...</div><div class="verdict-sub">Running AST checks, visible, hidden, randomized tests, and OpenCode Go AI review.</div></div></div>`
  );
  try {
    const res = await api.submitCoding(state.activeProblem.id, state.editor.getCode());
    state.activeEvalLayer = null;
    state.aiAnalysisExpanded = false;
    renderSubmissionResult(res, false);
    rpg?.onCodingSubmitted(state.activeProblem, res);
    await refreshDecksAndChapters(true);
    const listData = await api.getCodingList({
      deck_id: state.activeDeckId,
      chapter_id: $("coding-filter-chapter").value,
      runner_type: $("coding-filter-runner").value,
    });
    state.codingList = listData.items || [];
    renderProblemPickerMenu();
    loadSubmissionsHistory(state.activeProblem.id);
  } catch (err) {
    showToast(err.message, "fail");
    banner.className = "verdict-banner is-false";
    safeSetHTML(banner, `<div class="verdict-left"><div class="verdict-title">Submission error: ${escapeHtml(err.message)}</div></div>`);
  } finally {
    btn.disabled = false;
    btn.querySelector("span:last-child").textContent = "Submit & analyze";
  }
}

function renderSubmissionResult(res, isHistorical) {
  state.activeEvalResult = res;
  $("eval-empty-msg").classList.add("hidden");

  const verdict = res.final_verdict || "false";
  const banner = $("verdict-banner");
  banner.className = `verdict-banner is-${verdict}`;
  if (verdict === "true") {
    safeSetHTML(
      banner,
      `<div class="verdict-left">
         ${ico("check", 20)}
         <div>
           <div class="verdict-title">True · Solution verified${isHistorical ? " (last submission)" : ""}</div>
           <div class="verdict-sub">All four local checks passed and AI approved your solution.</div>
         </div>
       </div>`
    );
  } else if (verdict === "pending_ai") {
    safeSetHTML(
      banner,
      `<div class="verdict-left">
         ${ico("retry", 20)}
         <div>
           <div class="verdict-title">Pending AI · Local tests passed</div>
           <div class="verdict-sub">Add an OpenCode Go API key for AI verification.</div>
         </div>
       </div>
       <button type="button" class="btn btn-secondary btn-xs" id="btn-banner-add-key">Add API key</button>`
    );
    $("btn-banner-add-key").addEventListener("click", () => switchView("settings"));
  } else {
    safeSetHTML(
      banner,
      `<div class="verdict-left">
         ${ico("retry", 20)}
         <div>
           <div class="verdict-title">False · Check failed${isHistorical ? " (last submission)" : ""}</div>
           <div class="verdict-sub">Inspect failing tests, AST constraints, or AI review feedback below.</div>
         </div>
       </div>`
    );
  }

  const ast = res.ast || { passed: Boolean(res.ast_passed), violations: [], warnings: [] };
  const vis = res.visible || res.visible_summary || { total: 0, passed_count: 0, cases: [] };
  const hid = res.hidden || res.hidden_summary || { total: 0, passed_count: 0, passed: false, failures: [] };
  const rnd = res.random || res.random_summary || { total: 0, passed_count: 0, passed: false, failures: [] };

  const tiles = [
    { key: "ast", label: "AST rules", ok: Boolean(ast.passed), val: ast.passed ? "Passed" : "Violation" },
    { key: "visible", label: "Samples", ok: vis.passed_count === vis.total && vis.total > 0, val: `${vis.passed_count || 0}/${vis.total || 0}` },
    { key: "hidden", label: "Hidden", ok: Boolean(hid.passed), val: `${hid.passed_count || 0}/${hid.total || 0}` },
    { key: "random", label: "Randomized", ok: Boolean(rnd.passed), val: `${rnd.passed_count || 0}/${rnd.total || 0}` },
  ];

  const tilesEl = $("eval-tiles-area");
  tilesEl.classList.remove("hidden");
  tilesEl.replaceChildren();
  for (const t of tiles) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `eval-tile ${state.activeEvalLayer === t.key ? "active" : ""}`;
    safeSetHTML(
      b,
      `<div class="eval-tile-head"><span>${escapeHtml(t.label)}</span>${ico("chev", 14)}</div>
       <div class="eval-tile-val ${t.ok ? "is-pass" : "is-fail"}">${ico(t.ok ? "check" : "retry", 14)} <span>${escapeHtml(t.val)}</span></div>`
    );
    b.addEventListener("click", () => {
      state.activeEvalLayer = state.activeEvalLayer === t.key ? null : t.key;
      renderSubmissionResult(res, isHistorical);
    });
    tilesEl.appendChild(b);
  }

  // Layer detail drawer OR first failing sample preview
  const detailBox = $("eval-layer-detail");
  const detailRows = [];
  if (state.activeEvalLayer === "ast") {
    for (const v of ast.violations || []) detailRows.push(`<div class="case-detail-row"><span class="text-error">${escapeHtml(v)}</span></div>`);
    for (const w of ast.warnings || []) detailRows.push(`<div class="case-detail-row"><span class="text-warning">${escapeHtml(w)}</span></div>`);
    if (!detailRows.length) detailRows.push(`<div class="text-success">No syntax errors or constraint violations detected.</div>`);
  } else if (state.activeEvalLayer === "visible") {
    for (const c of vis.cases || []) {
      const msg = c.error ? escapeHtml(c.error) : `Expected: ${escapeHtml(c.expected)} · Actual: ${escapeHtml(c.actual)}`;
      detailRows.push(`<div class="case-detail-row"><strong>${escapeHtml(c.label)}</strong><span class="${c.passed ? "text-success" : "text-error"}">${msg}</span></div>`);
    }
  } else if (state.activeEvalLayer === "hidden") {
    for (const f of hid.failures || []) detailRows.push(`<div class="case-detail-row"><strong>${escapeHtml(f.label)}</strong><span class="text-error">${escapeHtml(f.error || f.hint || "Mismatch")}</span></div>`);
    if (!detailRows.length) detailRows.push(`<div class="text-success">All ${hid.total || 0} hidden edge-case tests passed.</div>`);
  } else if (state.activeEvalLayer === "random") {
    for (const f of rnd.failures || []) detailRows.push(`<div class="case-detail-row"><strong>${escapeHtml(f.label)}</strong><span class="text-error">${escapeHtml(f.error || f.hint || "Mismatch")}</span></div>`);
    if (!detailRows.length) detailRows.push(`<div class="text-success">All ${rnd.total || 0} randomized anti-hardcoding tests passed.</div>`);
  } else if (verdict === "false") {
    const firstFail = (vis.cases || []).find((c) => !c.passed);
    if (firstFail) {
      const msg = firstFail.error ? escapeHtml(firstFail.error) : `Expected: <span class="text-success">${escapeHtml(firstFail.expected)}</span> &nbsp;·&nbsp; Actual: <span class="text-error">${escapeHtml(firstFail.actual)}</span>`;
      detailRows.push(`<div class="case-detail-row"><strong>${escapeHtml(firstFail.label)}</strong><span>${msg}</span></div>`);
    }
  }
  if (detailRows.length) {
    detailBox.classList.remove("hidden");
    safeSetHTML(detailBox, detailRows.join(""));
  } else {
    detailBox.classList.add("hidden");
  }

  // OpenCode Go AI review card
  const fb = res.ai_feedback || {};
  const status = res.ai_status || "unconfigured";
  let statusText = "Not connected";
  let statusCls = "is-pending";
  if (status === "approved" || res.ai_approved === true) {
    statusText = `Approved${fb.model_used ? ` · ${fb.model_used}` : ""}`;
    statusCls = "is-approved";
  } else if (status === "rejected" || res.ai_approved === false) {
    statusText = `Rejected${fb.model_used ? ` · ${fb.model_used}` : ""}`;
    statusCls = "is-rejected";
  }
  const summary = fb.verdict_summary || (status === "unconfigured"
    ? "Your submission is saved locally. Connect in Settings and resubmit to finish verification."
    : "");
  const extraParts = [];
  if (fb.logic_analysis) extraParts.push(`<p class="ai-review-text"><strong>Logic:</strong> ${escapeHtml(fb.logic_analysis)}</p>`);
  if (fb.edge_cases_feedback) extraParts.push(`<p class="ai-review-text"><strong>Edge cases:</strong> ${escapeHtml(fb.edge_cases_feedback)}</p>`);
  if (fb.improvements) extraParts.push(`<p class="ai-review-text"><strong>Improvements:</strong> ${escapeHtml(fb.improvements)}</p>`);

  safeSetHTML(
    $("ai-review-slot"),
    `<div class="ai-review-card">
       <div class="ai-review-head">
         <span class="ai-review-title">${ico("spark", 15)} OpenCode Go review</span>
         <span class="ai-review-status ${statusCls}">${escapeHtml(statusText)}</span>
       </div>
       ${summary ? `<p class="ai-review-text">${escapeHtml(summary)}</p>` : ""}
       ${extraParts.length ? (state.aiAnalysisExpanded ? extraParts.join("") : "") : ""}
       ${extraParts.length ? `<div><button type="button" class="btn-link-inline" id="btn-toggle-ai-detail">${state.aiAnalysisExpanded ? "Hide full analysis" : "View full analysis →"}</button></div>` : ""}
     </div>`
  );
  const toggleBtn = $("btn-toggle-ai-detail");
  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      state.aiAnalysisExpanded = !state.aiAnalysisExpanded;
      renderSubmissionResult(res, isHistorical);
    });
  }
}

async function runCustomInputCode() {
  if (!state.activeProblem || !state.editor) return;
  const errBox = $("scratch-error");
  const outBox = $("scratch-output");
  errBox.classList.add("hidden");
  outBox.classList.add("hidden");

  const raw = $("scratch-input").value;
  if (state.activeProblem.runner_type !== "stdin_stdout") {
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        errBox.classList.remove("hidden");
        safeSetHTML(errBox, `<strong>Expected a JSON array</strong>Wrap function arguments in square brackets, e.g. <code>[[4, 2, 4, 1]]</code>.`);
        return;
      }
    } catch (e) {
      errBox.classList.remove("hidden");
      safeSetHTML(errBox, `<strong>Invalid JSON</strong>${escapeHtml(e.message)}. Fix the syntax and run again.`);
      return;
    }
  }

  const btn = $("btn-run-custom");
  btn.disabled = true;
  outBox.classList.remove("hidden");
  outBox.textContent = "Running...";
  try {
    const res = await api.runCoding(state.activeProblem.id, state.editor.getCode(), raw);
    const cr = res.custom_result || {};
    if (cr.ok) {
      const parts = [];
      if (cr.actual !== undefined && cr.actual !== "") parts.push(`Return: ${cr.actual}`);
      if (cr.stdout) parts.push(`Stdout:\n${cr.stdout}`);
      outBox.textContent = parts.join("\n\n") || "(no return value or stdout)";
    } else {
      outBox.classList.add("hidden");
      errBox.classList.remove("hidden");
      safeSetHTML(errBox, `<strong>Execution error</strong>${escapeHtml(cr.error || "Execution failed")}`);
    }
  } catch (err) {
    outBox.classList.add("hidden");
    errBox.classList.remove("hidden");
    safeSetHTML(errBox, `<strong>Request error</strong>${escapeHtml(err.message)}`);
  } finally {
    btn.disabled = false;
  }
}

async function loadSubmissionsHistory(problemId) {
  const data = await api.getSubmissions(problemId);
  const host = $("submissions-list");
  host.replaceChildren();
  const subs = data.submissions || [];
  if (!subs.length) {
    safeSetHTML(host, '<div class="muted-text">No submissions yet. Submit your code to build history.</div>');
    return;
  }
  for (const s of subs) {
    const v = s.final_verdict || "false";
    const label = v === "true" ? "True" : v === "pending_ai" ? "Pending AI" : "False";
    const sub = v === "true"
      ? "All checks passed"
      : v === "pending_ai"
        ? "Local tests passed"
        : (!s.ast_passed ? "Constraint violation" : "Incorrect result");
    const row = document.createElement("div");
    row.className = "history-row";
    safeSetHTML(
      row,
      `<div class="history-left">
         <span class="${v === "true" ? "text-success" : v === "pending_ai" ? "text-warning" : "text-error"}">${ico(v === "true" ? "check" : "retry", 18)}</span>
         <div>
           <div class="history-verdict is-${v}">${label}</div>
           <div class="history-sub">${sub}</div>
         </div>
       </div>
       <div class="history-right">
         <span class="history-time">${escapeHtml(formatShortDate(s.created_at))}</span>
         <button type="button" class="btn btn-raised btn-xs">Load code</button>
       </div>`
    );
    row.querySelector("button").addEventListener("click", () => {
      if (state.editor) state.editor.setCode(s.submitted_code || "");
      state.activeEvalLayer = null;
      renderSubmissionResult(s, true);
      switchResultTab("output");
    });
    host.appendChild(row);
  }
}

/* =========================================================================
   VIEW 5: MISTAKE REVIEW
   ========================================================================= */
async function loadMistakesView() {
  const data = await api.getMistakes(state.activeDeckId);
  state.mistakeMcqs = data.mcqs || [];
  state.mistakeCoding = data.coding_problems || [];
  state.mistakeSessionAnswers = {};
  if (state.mistakeIndex >= state.mistakeMcqs.length) state.mistakeIndex = 0;
  renderMistakesView();
}

function renderMistakesView() {
  const mcqCount = state.mistakeMcqs.length;
  const codeCount = state.mistakeCoding.length;
  const total = mcqCount + codeCount;

  if (total === 0) {
    $("mistakes-active-wrap").classList.add("hidden");
    $("mistakes-empty-wrap").classList.remove("hidden");
    return;
  }

  $("mistakes-empty-wrap").classList.add("hidden");
  $("mistakes-active-wrap").classList.remove("hidden");
  $("mistakes-heading").textContent = `${total} item${total === 1 ? "" : "s"} to review`;
  $("mistakes-sub").textContent = `${mcqCount} missed question${mcqCount === 1 ? "" : "s"}  ·  ${codeCount} unverified coding exercise${codeCount === 1 ? "" : "s"}`;

  // Left slot
  const slot = $("mistakes-question-slot");
  slot.replaceChildren();
  if (mcqCount > 0) {
    const m = state.mistakeMcqs[state.mistakeIndex];
    const ch = state.chapters.find((c) => c.id === m.chapter_id);
    const eyebrowParts = [];
    if (ch) eyebrowParts.push(`CHAPTER ${pad2(ch.order_index)}`);
    if (m.gotcha_tag) eyebrowParts.push(m.gotcha_tag.toUpperCase());
    const ans = state.mistakeSessionAnswers[m.id] || null;
    slot.appendChild(
      buildFocusedMcqCard(m, {
        index: state.mistakeIndex,
        total: mcqCount,
        eyebrow: eyebrowParts.join("  /  "),
        answerState: ans,
        helperText: "A correct answer removes this question from your review queue.",
        nextLabel: "Skip question",
        onPick: async (optIdx) => {
          try {
            const res = await api.answerMcq(m.id, optIdx, "mistake_retry");
            state.mistakeSessionAnswers[m.id] = {
              selected_index: optIdx,
              correct_index: res.correct_index,
              is_correct: res.is_correct,
              explanation: res.explanation,
            };
            rpg?.onExternalMcqAnswered(m, res.is_correct, "mistake_retry");
            await refreshDecksAndChapters(true);
            if (res.is_correct) {
              showToast("Cleared from Mistake Review!", "pass");
              state.mistakeMcqs = state.mistakeMcqs.filter((x) => x.id !== m.id);
              if (state.mistakeIndex >= state.mistakeMcqs.length) state.mistakeIndex = Math.max(0, state.mistakeMcqs.length - 1);
            }
            renderMistakesView();
          } catch (err) {
            showToast(err.message, "fail");
          }
        },
        onPrev: () => { state.mistakeIndex -= 1; renderMistakesView(); },
        onNext: () => { state.mistakeIndex += 1; renderMistakesView(); },
      })
    );
  } else {
    safeSetHTML(
      slot,
      `<div class="question-card">
         <h3 style="margin:0;">All missed MCQs cleared</h3>
         <p class="muted-text" style="margin:0;">Select any unverified coding exercise in the Review queue to fix and resubmit it in Coding Lab.</p>
       </div>`
    );
  }

  // Right Queue
  const mcqQueue = $("mistakes-mcq-queue");
  mcqQueue.replaceChildren();
  state.mistakeMcqs.forEach((m, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `queue-item ${i === state.mistakeIndex ? "active" : ""}`;
    const shortTitle = m.gotcha_tag || m.prompt.replace(/[#*`]/g, "").slice(0, 38);
    safeSetHTML(
      b,
      `${ico("retry", 17)}
       <span class="queue-item-text">
         <span class="queue-item-title">${escapeHtml(shortTitle)}</span>
         <span class="queue-item-sub">Missed MCQ</span>
       </span>
       ${ico("chev", 15)}`
    );
    b.addEventListener("click", () => {
      state.mistakeIndex = i;
      renderMistakesView();
    });
    mcqQueue.appendChild(b);
  });

  const codeWrap = $("mistakes-coding-wrap");
  const codeQueue = $("mistakes-coding-queue");
  codeQueue.replaceChildren();
  if (codeCount > 0) {
    codeWrap.classList.remove("hidden");
    for (const p of state.mistakeCoding) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "queue-item";
      const label = p.latest_verdict === "pending_ai" ? "Pending AI · Open lab" : "False · Open lab";
      safeSetHTML(
        b,
        `${ico("code", 17)}
         <span class="queue-item-text">
           <span class="queue-item-title">${escapeHtml(p.title)}</span>
           <span class="queue-item-sub">${label}</span>
         </span>
         ${ico("chev", 15)}`
      );
      b.addEventListener("click", () => {
        $("coding-filter-chapter").value = "";
        $("coding-filter-runner").value = "";
        switchView("coding");
        selectCodingProblem(p.id);
      });
      codeQueue.appendChild(b);
    }
  } else {
    codeWrap.classList.add("hidden");
  }
}

/* =========================================================================
   VIEW 6: MOCK EXAM
   ========================================================================= */
async function renderExamView() {
  $("exam-setup-panel").classList.toggle("hidden", state.examMode !== "setup");
  $("exam-active-panel").classList.toggle("hidden", state.examMode !== "active");
  $("exam-result-panel").classList.toggle("hidden", state.examMode !== "results");
  renderTopbar("exam");

  if (state.examMode === "setup") {
    await renderExamSetup();
  } else if (state.examMode === "active") {
    renderExamActiveQuestion();
  } else if (state.examMode === "results") {
    renderExamResults();
  }
}

function updateExamPreviewSummary() {
  const count = Math.max(1, Math.min(60, Number($("exam-count").value) || 12));
  const mins = Math.max(0, Math.min(180, Number($("exam-timer").value) || 0));
  $("exam-preview-summary").textContent = `${count} question${count === 1 ? "" : "s"} · ${mins > 0 ? `${mins} min` : "Untimed"}`;
  const checks = $("exam-chapter-checks").querySelectorAll("input[type=checkbox]");
  const checked = Array.from(checks).filter((c) => c.checked).length;
  $("exam-chapters-label").textContent = `Chapters · ${checked} selected`;
  $("btn-exam-toggle-all").textContent = checked === checks.length && checks.length > 0 ? "Clear all" : "Select all";
}

async function renderExamSetup() {
  const list = $("exam-chapter-checks");
  list.replaceChildren();
  for (const ch of state.chapters) {
    const lbl = document.createElement("label");
    lbl.className = "exam-chapter-row";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = ch.id;
    cb.checked = true;
    cb.addEventListener("change", updateExamPreviewSummary);
    safeSetHTML(
      lbl,
      `<span class="exam-ch-num">${pad2(ch.order_index)}</span>
       <span class="exam-ch-title">${escapeHtml(ch.title)}</span>
       <span class="exam-ch-count">${ch.mcq_total} MCQs</span>`
    );
    lbl.prepend(cb);
    list.appendChild(lbl);
  }
  updateExamPreviewSummary();

  const hist = await api.getMockExamHistory();
  state.examHistory = hist.exams || [];
  const hList = $("exam-history-list");
  hList.replaceChildren();
  if (!state.examHistory.length) {
    safeSetHTML(hList, '<div class="muted-text">No exams completed yet.</div>');
    return;
  }
  for (const ex of state.examHistory.slice(0, 6)) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "exam-history-row";
    const scoreCls = ex.score_pct >= 70 ? "text-success" : "text-warning";
    safeSetHTML(
      b,
      `<div>
         <div style="font-size:13px;font-weight:600;color:var(--text-primary);">${escapeHtml(formatShortDate(ex.created_at))}</div>
         <div class="field-hint">${ex.details?.length || 0} questions</div>
       </div>
       <div style="display:flex;align-items:center;gap:8px;">
         <strong class="${scoreCls}" style="font-variant-numeric:tabular-nums;">${ex.score_pct}%</strong>
         ${ico("chev", 15)}
       </div>`
    );
    b.addEventListener("click", () => {
      const details = ex.details || [];
      const correctCount = details.filter((d) => d.is_correct).length;
      state.examLastResult = {
        score_pct: ex.score_pct,
        correct_count: correctCount,
        total: details.length,
        details,
      };
      state.examBreakdownFilter = "missed";
      state.examMode = "results";
      renderExamView();
    });
    hList.appendChild(b);
  }
}

async function startExam() {
  const chIds = Array.from($("exam-chapter-checks").querySelectorAll("input:checked")).map((c) => c.value);
  const count = Math.max(1, Math.min(60, Number($("exam-count").value) || 12));
  const timerMin = Math.max(0, Math.min(180, Number($("exam-timer").value) || 0));
  try {
    const res = await api.startMockExam({
      deck_id: state.activeDeckId,
      chapter_ids: chIds,
      count,
      include_gotchas: $("exam-include-gotchas").checked,
      gotchas_only: $("exam-gotchas-only").checked,
      timed_minutes: timerMin,
    });
    state.examQuestions = res.questions || [];
    state.examAnswers = {};
    state.examIndex = 0;
    state.examTimerMinutes = timerMin;
    state.examChapterCount = chIds.length;
    state.examMode = "active";

    if (state.examTimerId) clearInterval(state.examTimerId);
    if (timerMin > 0) {
      state.examSecondsLeft = timerMin * 60;
      const tick = () => {
        const m = Math.floor(state.examSecondsLeft / 60);
        const s = state.examSecondsLeft % 60;
        $("exam-clock").textContent = `${pad2(m)}:${pad2(s)}`;
        if (state.examSecondsLeft <= 0) {
          clearInterval(state.examTimerId);
          state.examTimerId = null;
          finishExam();
        }
        state.examSecondsLeft -= 1;
      };
      tick();
      state.examTimerId = setInterval(tick, 1000);
    } else {
      $("exam-clock").textContent = "Untimed";
    }
    renderExamView();
  } catch (err) {
    showToast(err.message, "fail");
  }
}

function renderExamActiveQuestion() {
  const qs = state.examQuestions;
  const total = qs.length;
  if (!total) return;
  const answered = Object.keys(state.examAnswers).length;
  $("exam-active-title").textContent = `Question ${state.examIndex + 1} of ${total}`;
  $("exam-active-meta").textContent = `${answered} answered  ·  ${total - answered} remaining`;
  $("exam-details-meta").textContent = `${state.examTimerMinutes > 0 ? `${state.examTimerMinutes} minutes` : "Untimed"}  ·  ${state.examChapterCount} chapters`;

  const q = qs[state.examIndex];
  const ch = state.chapters.find((c) => c.id === q.chapter_id);
  const eyebrow = [ch ? `CHAPTER ${pad2(ch.order_index)}` : "", q.gotcha_tag ? q.gotcha_tag.toUpperCase() : ""].filter(Boolean).join("  /  ");

  const slot = $("exam-question-slot");
  slot.replaceChildren();
  slot.appendChild(
    buildFocusedMcqCard(q, {
      index: state.examIndex,
      total,
      eyebrow,
      examMode: true,
      examSelectedIdx: state.examAnswers[q.id] ?? -1,
      helperText: "You can change your answer until you finish the exam.",
      onPick: (optIdx) => {
        state.examAnswers[q.id] = optIdx;
        renderExamActiveQuestion();
      },
      onPrev: () => { state.examIndex -= 1; renderExamActiveQuestion(); },
      onNext: () => { state.examIndex += 1; renderExamActiveQuestion(); },
    })
  );

  const nav = $("exam-nav-grid");
  nav.replaceChildren();
  qs.forEach((item, i) => {
    const b = document.createElement("button");
    b.type = "button";
    let cls = "nav-num-btn";
    if (state.examAnswers[item.id] !== undefined) cls += " is-answered";
    if (i === state.examIndex) cls += " is-current";
    b.className = cls;
    b.textContent = String(i + 1);
    b.addEventListener("click", () => {
      state.examIndex = i;
      renderExamActiveQuestion();
    });
    nav.appendChild(b);
  });

  safeSetHTML(
    $("exam-nav-status"),
    `<span class="side-status-left" style="color:var(--brand-accent);">${ico("check", 16)} ${answered} answered</span>
     <span class="muted-text">${total - answered} left</span>`
  );
}

async function finishExam() {
  if (state.examTimerId) {
    clearInterval(state.examTimerId);
    state.examTimerId = null;
  }
  const answers = state.examQuestions.map((q) => ({
    mcq_id: q.id,
    selected_index: state.examAnswers[q.id] !== undefined ? state.examAnswers[q.id] : -1,
  }));
  try {
    const res = await api.finishMockExam({
      deck_id: state.activeDeckId,
      config: { count: state.examQuestions.length },
      answers,
    });
    state.examLastResult = res;
    state.examBreakdownFilter = "missed";
    state.examMode = "results";
    rpg?.onExamFinished(res);
    await refreshDecksAndChapters(true);
    renderExamView();
  } catch (err) {
    showToast(err.message, "fail");
  }
}

function renderExamResults() {
  const res = state.examLastResult;
  if (!res) return;
  const details = res.details || [];
  const correct = res.correct_count ?? details.filter((d) => d.is_correct).length;
  const skipped = details.filter((d) => d.selected_index < 0).length;
  const incorrect = details.length - correct - skipped;
  const missedOrSkipped = incorrect + skipped;

  $("exam-score-big").textContent = `${res.score_pct}%`;
  $("exam-score-sub").textContent = `${correct} of ${details.length} correct  ·  ${incorrect} incorrect  ·  ${skipped} skipped`;
  $("exam-filter-label").textContent = state.examBreakdownFilter === "missed"
    ? `Missed & skipped (${missedOrSkipped})`
    : `All questions (${details.length})`;

  const keys = ["A", "B", "C", "D"];
  const list = $("exam-breakdown-list");
  list.replaceChildren();
  const visible = details
    .map((d, idx) => ({ d, idx }))
    .filter(({ d }) => state.examBreakdownFilter === "all" || !d.is_correct);

  if (!visible.length) {
    safeSetHTML(list, `<div class="breakdown-card"><div class="text-success" style="font-weight:600;">${ico("check", 16)} Perfect score — no missed or skipped questions!</div></div>`);
    return;
  }

  for (const { d, idx } of visible) {
    const qMeta = state.examQuestions[idx];
    const promptText = d.prompt || qMeta?.prompt || d.mcq_id;
    const opts = d.options || qMeta?.options || [];
    const picked = d.selected_index >= 0 ? `${keys[d.selected_index]} ${opts[d.selected_index] ?? ""}` : "Skipped";
    const right = `${keys[d.correct_index]} ${opts[d.correct_index] ?? ""}`;
    const badge = d.is_correct
      ? `<span class="badge badge-success">Correct</span>`
      : d.selected_index < 0
        ? `<span class="badge badge-warning">Skipped</span>`
        : `<span class="badge badge-error">Incorrect</span>`;

    const card = document.createElement("article");
    card.className = "breakdown-card";
    safeSetHTML(
      card,
      `<div class="breakdown-head">
         <div class="breakdown-title"><span class="qnum">${pad2(idx + 1)}</span>${escapeHtml(promptText)}</div>
         ${badge}
       </div>
       <div class="breakdown-answers">
         <span>Your answer: <strong class="${d.is_correct ? "text-success" : d.selected_index < 0 ? "text-warning" : "text-error"}">${escapeHtml(picked)}</strong></span>
         <span>Correct: <strong class="text-success">${escapeHtml(right)}</strong></span>
       </div>
       ${d.explanation ? `<div class="breakdown-exp">${renderSimpleMarkdown(d.explanation)}</div>` : ""}`
    );
    list.appendChild(card);
  }
}

/* =========================================================================
   VIEW 7: SETTINGS (FULL WORKSPACE VIEW)
   ========================================================================= */
function populateModelDropdowns() {
  const s = state.settings || {};
  const list = state.models || [];
  const fill = (el, allowDefault, selected) => {
    el.replaceChildren();
    if (allowDefault) el.appendChild(new Option("Use default", ""));
    const ids = new Set();
    for (const m of list) {
      ids.add(m.id);
      el.appendChild(new Option(`${m.name || m.id}${m.supports_vision ? " · Vision" : ""}`, m.id));
    }
    if (selected && !ids.has(selected)) {
      el.appendChild(new Option(`${selected} (saved)`, selected));
    }
    el.value = selected || "";
  };
  fill($("set-default-model"), false, s.default_model || "deepseek-v4.1-flash");
  fill($("set-analysis-model"), true, s.analysis_model || "");
  fill($("set-generation-model"), true, s.generation_model || "");
}

async function fetchModelsUi(forceRefresh = false) {
  $("set-models-meta").textContent = forceRefresh ? "Fetching live OpenCode Go model catalog..." : "Loading model catalog...";
  try {
    const res = await api.getModels(forceRefresh);
    state.models = res.models || [];
    populateModelDropdowns();
    $("set-models-meta").textContent = `${state.models.length} live models · Updated ${formatShortDate(res.fetched_at)}`;
  } catch (err) {
    $("set-models-meta").textContent = `Could not fetch catalog: ${err.message}. Enter a custom model ID below.`;
    populateModelDropdowns();
  }
}

async function refreshUsageUi() {
  const host = $("quota-meters");
  safeSetHTML(host, '<div class="muted-text">Checking OpenCode Go usage limits...</div>');
  const res = await api.getUsage();
  if (res.status !== "ok" || !res.usage) {
    safeSetHTML(host, `<div class="muted-text">${escapeHtml(res.message || "Usage unavailable.")}</div>`);
    return;
  }
  const labels = { rolling: "5-hour rolling", weekly: "Weekly", monthly: "Monthly" };
  const items = ["rolling", "weekly", "monthly"]
    .map((k) => {
      const m = res.usage[k];
      if (!m) return null;
      const pct = Math.min(100, Math.max(0, Number(m.percent || 0)));
      const cls = m.status === "rate-limited" || pct >= 95 ? "is-error" : pct >= 75 ? "is-warning" : "";
      const reset = m.resetsAt ? ` · Resets ${formatShortDate(m.resetsAt)}` : "";
      const wrap = document.createElement("div");
      wrap.className = "quota-item";
      safeSetHTML(
        wrap,
        `<div class="quota-item-head"><strong>${labels[k]}</strong><span>${pct}% used</span></div>
         <div class="quota-track"><div class="progress-fill ${cls}" style="width:${pct}%;"></div></div>
         <div class="field-hint">${escapeHtml(m.status || "OK")}${escapeHtml(reset)}</div>`
      );
      return wrap;
    })
    .filter(Boolean);
  host.replaceChildren(...items);
}

async function openSettingsView() {
  state.settings = await api.getSettings();
  $("set-api-key").value = "";
  $("set-key-hint").textContent = state.settings.has_api_key
    ? `Saved: ${state.settings.api_key_masked}. Leave blank to keep your saved key.`
    : "No API key saved yet. Add your OpenCode Go key for AI verification & generation.";
  $("set-custom-model").value = state.settings.custom_model_id || "";
  $("set-ai-language").value = state.settings.ai_language || "en";
  $("set-theme").value = state.settings.theme || "dark";
  $("backup-status").textContent = "";
  $("progress-status").textContent = "";

  const badge = $("set-conn-badge");
  if (state.settings.has_api_key) {
    badge.className = "badge badge-success";
    badge.textContent = "Key saved";
  } else {
    badge.className = "badge";
    badge.textContent = "Offline";
  }

  await fetchModelsUi(false);
  if (state.settings.has_api_key) refreshUsageUi();
}

function clearInMemoryProgress() {
  if (state.examTimerId) {
    clearInterval(state.examTimerId);
    state.examTimerId = null;
  }
  state.chapterSessionAnswers = {};
  state.gotchaSessionAnswers = {};
  state.mistakeSessionAnswers = {};
  state.activeChapterDetail = null;
  state.activeEvalResult = null;
  state.activeEvalLayer = null;
  state.activeProblem = null;
  state.codingList = [];
  state.gotchaItems = [];
  state.gotchaIndex = 0;
  state.mistakeMcqs = [];
  state.mistakeCoding = [];
  state.mistakeIndex = 0;
  state.examMode = "setup";
  state.examQuestions = [];
  state.examAnswers = {};
  state.examIndex = 0;
  state.examTimerMinutes = 0;
  state.examSecondsLeft = 0;
  state.examLastResult = null;
  state.examHistory = [];
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("pyrevise_last_ch_")) localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}

function openClearProgressDialog() {
  const errorBox = $("clear-progress-error");
  errorBox.textContent = "";
  errorBox.classList.add("hidden");
  $("dlg-clear-progress").showModal();
}

async function confirmClearProgress() {
  const confirmBtn = $("btn-confirm-clear-progress");
  const cancelBtn = $("btn-cancel-clear-progress");
  const label = $("btn-confirm-clear-label");
  const errorBox = $("clear-progress-error");
  if (confirmBtn.disabled) return;

  confirmBtn.disabled = true;
  cancelBtn.disabled = true;
  label.textContent = "Clearing...";
  errorBox.textContent = "";
  errorBox.classList.add("hidden");

  try {
    const res = await api.clearProgress();
    clearInMemoryProgress();
    $("dlg-clear-progress").close();

    const c = res.cleared || {};
    const parts = [];
    if (c.mcq_attempts) parts.push(`${c.mcq_attempts} quiz answer${c.mcq_attempts === 1 ? "" : "s"}`);
    if (c.coding_submissions) parts.push(`${c.coding_submissions} coding submission${c.coding_submissions === 1 ? "" : "s"}`);
    if (c.mock_exams) parts.push(`${c.mock_exams} mock exam${c.mock_exams === 1 ? "" : "s"}`);
    if (parts.length) {
      $("progress-status").textContent = `Cleared ${parts.join(", ")}. You're starting fresh.`;
      showToast("Learning progress cleared.", "pass");
    } else {
      $("progress-status").textContent = "No saved progress to clear — you're already starting fresh.";
      showToast("No saved progress to clear.");
    }

    try {
      await refreshDecksAndChapters(true);
    } catch {
      showToast("Progress cleared, but the screen could not refresh. Reload the app.", "fail");
    }
  } catch (err) {
    errorBox.textContent = `Could not clear progress: ${err.message}`;
    errorBox.classList.remove("hidden");
    showToast("Could not clear progress.", "fail");
  } finally {
    confirmBtn.disabled = false;
    cancelBtn.disabled = false;
    label.textContent = "Clear progress";
  }
}

/* =========================================================================
   AI QUESTION GENERATOR MODAL
   ========================================================================= */
function syncAiGenForm() {
  const isCoding = state.genKind === "coding";
  for (const b of document.querySelectorAll("[data-gen-kind]")) {
    b.classList.toggle("active", b.dataset.genKind === state.genKind);
  }
  const max = isCoding ? 3 : 8;
  const countEl = $("gen-count");
  countEl.max = String(max);
  let val = Number(countEl.value) || (isCoding ? 2 : 3);
  if (val > max) { val = max; countEl.value = String(max); }
  if (val < 1) { val = 1; countEl.value = "1"; }
  $("gen-count-label").textContent = `Count (1–${max})`;
  $("gen-info-text").textContent = isCoding
    ? "Each exercise is tested locally before saving. If it fails, one repair is attempted automatically."
    : "Generated MCQs include explanations and are saved directly to the selected chapter.";
  $("gen-submit-label").textContent = isCoding
    ? `Generate ${val} exercise${val === 1 ? "" : "s"}`
    : `Generate ${val} question${val === 1 ? "" : "s"}`;
}

function openAiGenDialog(defaultChapterId = null) {
  populateChapterSelects();
  if (defaultChapterId) $("gen-chapter").value = defaultChapterId;
  $("gen-status").classList.add("hidden");
  syncAiGenForm();
  $("dlg-ai-gen").showModal();
}

/* =========================================================================
   IMPORT PDF 3-STEP FLOW
   ========================================================================= */
function setPdfSelectedFile(file) {
  state.pdfFile = file || null;
  $("pdf-select-status").classList.add("hidden");
  if (!file) {
    $("pdf-file-chip").classList.add("hidden");
    $("btn-analyze-pdf").disabled = true;
    return;
  }
  if (!file.name.toLowerCase().endsWith(".pdf")) {
    $("pdf-select-status").classList.remove("hidden");
    $("pdf-select-status").textContent = "Please choose a valid .pdf file.";
    state.pdfFile = null;
    $("pdf-file-chip").classList.add("hidden");
    $("btn-analyze-pdf").disabled = true;
    return;
  }
  $("pdf-file-name").textContent = file.name;
  $("pdf-file-size").textContent = formatBytes(file.size);
  $("pdf-file-chip").classList.remove("hidden");
  $("btn-analyze-pdf").disabled = false;
}

function renderPdfReviewView() {
  const data = state.pdfAnalyzed;
  if (!data) {
    switchView("chapters");
    return;
  }
  renderTopbar("pdf-review");
  $("pdf-review-total-pages").textContent = `${data.page_count} page${data.page_count === 1 ? "" : "s"}`;

  const flagged = data.flagged_pages || [];
  const alert = $("pdf-flagged-alert");
  if (flagged.length) {
    alert.classList.remove("hidden");
    $("pdf-flagged-title").textContent = `${flagged.length} page${flagged.length === 1 ? "" : "s"} need review`;
    const chips = $("pdf-flagged-chips");
    chips.replaceChildren();
    for (const fp of flagged) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "flagged-chip";
      b.textContent = `Page ${fp.page}`;
      b.addEventListener("click", () => {
        saveCurrentPdfPageEdit();
        state.pdfPageIndex = Math.max(0, Math.min(state.pdfEditedPages.length - 1, fp.page - 1));
        renderPdfPageEditor();
      });
      chips.appendChild(b);
    }
  } else {
    alert.classList.add("hidden");
  }

  const visionSlots = Math.min(flagged.length, 6);
  $("pdf-vision-note").textContent = `${visionSlots} of 6 image slots used.`;
  const modelName = state.settings?.effective_generation_model || state.settings?.default_model || "OpenCode Go";
  $("pdf-model-note").textContent = `OpenCode Go · ${modelName}`;
  renderPdfPageEditor();
}

function saveCurrentPdfPageEdit() {
  if (state.pdfEditedPages[state.pdfPageIndex] !== undefined) {
    state.pdfEditedPages[state.pdfPageIndex] = $("pdf-page-editor").value;
  }
}

function renderPdfPageEditor() {
  const total = state.pdfEditedPages.length || 1;
  $("pdf-page-label").textContent = `PAGE ${state.pdfPageIndex + 1}`;
  $("pdf-page-editor").value = state.pdfEditedPages[state.pdfPageIndex] ?? "";
  $("pdf-page-indicator").textContent = `Page ${state.pdfPageIndex + 1} of ${total}`;
  $("btn-pdf-prev-page").disabled = state.pdfPageIndex <= 0;
  $("btn-pdf-next-page").disabled = state.pdfPageIndex >= total - 1;
}

/* =========================================================================
   EVENT WIRING
   ========================================================================= */
function wireEvents() {
  // Fullscreen controls (topbar button, RPG World button, and F11)
  for (const btn of document.querySelectorAll("[data-app-fullscreen]")) {
    btn.addEventListener("click", () => toggleAppFullscreen());
  }
  window.addEventListener("keydown", (e) => {
    if (e.key === "F11" && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
      e.preventDefault();
      toggleAppFullscreen();
    }
  });
  document.addEventListener("fullscreenchange", () => {
    if (appFullscreenState.usingBridge) return;
    appFullscreenState.active = Boolean(document.fullscreenElement);
    syncAppFullscreenUI();
  });
  syncAppFullscreenUI();

  // Brand & Navigation
  $("btn-brand-home").addEventListener("click", () => switchView("chapters"));
  $("btn-deck-switcher").addEventListener("click", () => togglePopover("btn-deck-switcher", "deck-menu"));
  $("btn-sidebar-api").addEventListener("click", () => switchView("settings"));

  for (const btn of document.querySelectorAll(".nav-item")) {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  }

  // Theme segmented toggle
  const setThemeAndSave = async (mode) => {
    applyTheme(mode);
    try {
      state.settings = await api.saveSettings({ theme: mode });
    } catch (err) {
      showToast(err.message, "fail");
    }
  };
  $("btn-theme-rpg")?.addEventListener("click", () => setThemeAndSave("rpg"));
  $("btn-theme-light").addEventListener("click", () => setThemeAndSave("light"));
  $("btn-theme-dark").addEventListener("click", () => setThemeAndSave("dark"));

  // Topbar actions
  $("btn-open-ai-gen").addEventListener("click", () => openAiGenDialog(state.activeChapterId));
  $("btn-open-pdf").addEventListener("click", () => {
    $("pdf-select-status").classList.add("hidden");
    $("dlg-pdf").showModal();
  });

  // Chapters search, filter, resize pagination
  $("chapters-search").addEventListener("input", (e) => {
    state.chapterSearch = e.target.value;
    state.chapterPage = 1;
    renderChaptersView();
  });
  $("btn-chapters-filter").addEventListener("click", () => togglePopover("btn-chapters-filter", "chapter-filter-menu"));
  for (const item of document.querySelectorAll("#chapter-filter-menu .popover-item")) {
    item.addEventListener("click", () => {
      state.chapterFilter = item.dataset.filter;
      state.chapterPage = 1;
      closeAllPopovers();
      renderChaptersView();
    });
  }
  window.addEventListener("resize", () => {
    if (state.activeView === "chapters") renderChaptersView();
  });

  // Chapter Practice tabs
  for (const tab of document.querySelectorAll("#chp-tabs .u-tab")) {
    tab.addEventListener("click", () => {
      state.chapterSubTab = tab.dataset.chpTab;
      state.chapterQuestionIndex = 0;
      renderChapterPracticeView();
    });
  }

  // Gotchas filters
  $("gotcha-filter-chapter").addEventListener("change", (e) => {
    state.gotchaChapterId = e.target.value;
    state.gotchaIndex = 0;
    loadGotchasView();
  });
  $("gotcha-filter-difficulty").addEventListener("change", (e) => {
    state.gotchaDifficulty = e.target.value;
    state.gotchaIndex = 0;
    loadGotchasView();
  });

  // Coding Lab controls
  $("coding-filter-chapter").addEventListener("change", loadCodingView);
  $("coding-filter-runner").addEventListener("change", loadCodingView);
  $("btn-problem-picker").addEventListener("click", () => togglePopover("btn-problem-picker", "problem-picker-menu"));
  $("btn-confirm-delete-coding").addEventListener("click", confirmDeleteCoding);
  $("dlg-delete-coding").addEventListener("close", () => { pendingCodingDelete = null; });
  $("btn-coding-prev").addEventListener("click", () => {
    const idx = state.codingList.findIndex((p) => p.id === state.activeProblem?.id);
    if (idx > 0) selectCodingProblem(state.codingList[idx - 1].id);
  });
  $("btn-coding-next").addEventListener("click", () => {
    const idx = state.codingList.findIndex((p) => p.id === state.activeProblem?.id);
    if (idx >= 0 && idx < state.codingList.length - 1) selectCodingProblem(state.codingList[idx + 1].id);
  });
  $("btn-prob-notes").addEventListener("click", () => {
    if (!state.activeProblem) return;
    const ch = state.chapters.find((c) => c.id === state.activeProblem.chapter_id);
    if (ch) openNotesDrawer(ch);
  });
  $("btn-reset-code").addEventListener("click", () => {
    if (state.activeProblem && state.editor) {
      state.editor.setCode(state.activeProblem.starter_code || "");
      showToast("Reset to starter code.");
    }
  });
  $("btn-run-sample").addEventListener("click", runSampleCode);
  $("btn-submit-code").addEventListener("click", submitCode);
  $("btn-run-custom").addEventListener("click", runCustomInputCode);
  $("btn-use-sample-input").addEventListener("click", () => {
    const vt = state.activeProblem?.visible_tests?.[0];
    if (!vt) return;
    $("scratch-input").value = vt.stdin !== undefined ? vt.stdin : JSON.stringify(vt.args);
    $("scratch-error").classList.add("hidden");
  });
  $("btn-next-hint").addEventListener("click", () => {
    const hints = state.activeProblem?.hints || [];
    if (state.hintsShown >= hints.length) return;
    const h = hints[state.hintsShown];
    state.hintsShown += 1;
    const box = document.createElement("div");
    box.className = "hint-card";
    safeSetHTML(box, `<strong>Hint ${state.hintsShown}:</strong> ${renderSimpleMarkdown(h)}`);
    $("prob-hints-list").appendChild(box);
    $("hint-btn-label").textContent = state.hintsShown >= hints.length ? `All hints shown (${hints.length}/${hints.length})` : `Show hint (${state.hintsShown}/${hints.length})`;
    $("btn-next-hint").disabled = state.hintsShown >= hints.length;
  });
  $("btn-reveal-solution").addEventListener("click", () => {
    const box = $("prob-solution-box");
    if (!box.classList.contains("hidden")) {
      box.classList.add("hidden");
      $("sol-btn-label").textContent = "Reveal reference solution";
      return;
    }
    const sol = state.activeProblem?.reference_solution || "";
    safeSetHTML(box, `<div class="snippet-block" style="margin-top:6px;">${renderPythonSnippet(sol)}</div>`);
    box.classList.remove("hidden");
    $("sol-btn-label").textContent = "Hide reference solution";
  });
  for (const tbtn of document.querySelectorAll("[data-res-tab]")) {
    tbtn.addEventListener("click", () => switchResultTab(tbtn.dataset.resTab));
  }

  // Mistakes empty CTA
  $("btn-mistakes-back-chapters").addEventListener("click", () => switchView("chapters"));

  // Mock Exam controls
  $("exam-count").addEventListener("input", updateExamPreviewSummary);
  $("exam-timer").addEventListener("input", updateExamPreviewSummary);
  $("btn-exam-toggle-all").addEventListener("click", () => {
    const checks = Array.from($("exam-chapter-checks").querySelectorAll("input[type=checkbox]"));
    const allChecked = checks.length > 0 && checks.every((c) => c.checked);
    checks.forEach((c) => { c.checked = !allChecked; });
    updateExamPreviewSummary();
  });
  $("exam-gotchas-only").addEventListener("change", (e) => {
    if (e.target.checked) $("exam-include-gotchas").checked = true;
  });
  $("exam-include-gotchas").addEventListener("change", (e) => {
    if (!e.target.checked) $("exam-gotchas-only").checked = false;
  });
  $("btn-start-exam").addEventListener("click", startExam);
  $("btn-finish-exam").addEventListener("click", finishExam);
  $("btn-exam-filter-breakdown").addEventListener("click", () => {
    state.examBreakdownFilter = state.examBreakdownFilter === "missed" ? "all" : "missed";
    renderExamResults();
  });
  $("btn-exam-again").addEventListener("click", () => {
    state.examMode = "setup";
    renderExamView();
  });

  // Settings controls
  $("btn-toggle-key-vis").addEventListener("click", () => {
    const inp = $("set-api-key");
    const show = inp.type === "password";
    inp.type = show ? "text" : "password";
    $("btn-toggle-key-vis").textContent = show ? "Hide" : "Show";
  });
  $("btn-clear-key").addEventListener("click", async () => {
    state.settings = await api.saveSettings({ clear_api_key: true });
    $("set-api-key").value = "";
    $("set-key-hint").textContent = "API key cleared.";
    $("set-conn-badge").className = "badge";
    $("set-conn-badge").textContent = "Offline";
    updateSidebarApiStatus();
    refreshUsageUi();
  });
  $("btn-fetch-models").addEventListener("click", () => fetchModelsUi(true));
  $("btn-refresh-usage").addEventListener("click", refreshUsageUi);
  $("btn-test-connection").addEventListener("click", async () => {
    const badge = $("set-conn-badge");
    badge.className = "badge";
    badge.textContent = "Testing...";
    const res = await api.testConnection({
      api_key: $("set-api-key").value.trim() || null,
      model_id: $("set-custom-model").value.trim() || $("set-default-model").value || null,
    });
    if (res.ok) {
      badge.className = "badge badge-success";
      badge.textContent = res.latency_ms ? `Connected · ${res.latency_ms} ms` : "Connected";
    } else {
      badge.className = "badge badge-error";
      badge.textContent = "Error";
      showToast(res.message || "Connection failed.", "fail");
    }
    if (res.usage) refreshUsageUi();
  });
  $("btn-save-settings").addEventListener("click", async () => {
    const payload = {
      default_model: $("set-default-model").value,
      analysis_model: $("set-analysis-model").value,
      generation_model: $("set-generation-model").value,
      custom_model_id: $("set-custom-model").value.trim(),
      ai_language: $("set-ai-language").value,
      theme: $("set-theme").value,
    };
    const rawKey = $("set-api-key").value.trim();
    if (rawKey) payload.opencode_api_key = rawKey;
    state.settings = await api.saveSettings(payload);
    applyTheme(state.settings.theme);
    updateSidebarApiStatus();
    showToast("Settings saved locally.", "pass");
    switchView(state.previousView || "chapters", { rememberPrev: false });
  });
  $("btn-settings-close").addEventListener("click", () => {
    switchView(state.previousView || "chapters", { rememberPrev: false });
  });
  $("btn-export-backup").addEventListener("click", () => {
    const a = document.createElement("a");
    a.href = "/api/backup/export";
    a.download = "pyrevise-backup.json";
    a.click();
  });
  $("input-import-backup").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const res = await api.importBackup(file);
      $("backup-status").textContent = `Imported: ${res.imported.mcqs} MCQs, ${res.imported.coding_problems} coding problems, ${res.imported.mcq_attempts} attempts.`;
      await refreshDecksAndChapters(true);
      showToast("Backup imported successfully!", "pass");
    } catch (err) {
      $("backup-status").textContent = `Import failed: ${err.message}`;
    } finally {
      e.target.value = "";
    }
  });
  $("btn-clear-progress").addEventListener("click", openClearProgressDialog);
  $("btn-confirm-clear-progress").addEventListener("click", confirmClearProgress);

  // AI Question Generator modal
  for (const b of document.querySelectorAll("[data-gen-kind]")) {
    b.addEventListener("click", () => {
      state.genKind = b.dataset.genKind;
      syncAiGenForm();
    });
  }
  $("gen-count").addEventListener("input", syncAiGenForm);
  $("btn-run-ai-gen").addEventListener("click", async () => {
    const btn = $("btn-run-ai-gen");
    const status = $("gen-status");
    status.className = "status-callout";
    status.textContent = "Generating & verifying questions via OpenCode Go...";
    btn.disabled = true;
    try {
      const res = await api.aiGenerate({
        chapter_id: $("gen-chapter").value,
        question_kind: state.genKind,
        count: Number($("gen-count").value) || 3,
        difficulty: $("gen-difficulty").value,
        focus_gotchas: $("gen-focus-gotchas").checked,
      });
      status.className = "status-callout ok";
      status.textContent = `Saved ${res.created_count} AI-generated ${res.kind === "coding" ? "coding exercise(s)" : "MCQ(s)"}!`;
      await refreshDecksAndChapters(true);
      if (state.activeView === "chapter-practice" && state.activeChapterId === $("gen-chapter").value) {
        const updated = await api.getChapter(state.activeChapterId);
        state.activeChapterDetail = updated;
        renderChapterPracticeView();
      } else if (state.activeView === "chapters") {
        renderChaptersView();
      }
      showToast(`Generated ${res.created_count} item(s)!`, "pass");
    } catch (err) {
      status.className = "status-callout err";
      status.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  });

  // PDF Import Step 1 Modal
  const dz = $("pdf-dropzone");
  dz.addEventListener("dragover", (e) => {
    e.preventDefault();
    dz.classList.add("is-dragover");
  });
  dz.addEventListener("dragleave", () => dz.classList.remove("is-dragover"));
  dz.addEventListener("drop", (e) => {
    e.preventDefault();
    dz.classList.remove("is-dragover");
    const file = e.dataTransfer?.files?.[0];
    if (file) setPdfSelectedFile(file);
  });
  $("pdf-file-input").addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (file) setPdfSelectedFile(file);
    e.target.value = "";
  });
  $("btn-pdf-remove-file").addEventListener("click", () => setPdfSelectedFile(null));

  $("btn-analyze-pdf").addEventListener("click", async () => {
    if (!state.pdfFile) return;
    const btn = $("btn-analyze-pdf");
    btn.disabled = true;
    btn.querySelector("span:first-child").textContent = "Extracting...";
    try {
      const data = await api.analyzePdf(state.pdfFile);
      state.pdfAnalyzed = data;
      state.pdfEditedPages = (data.pages || []).map((p) => p.text ?? p.preview ?? "");
      if (!state.pdfEditedPages.length) state.pdfEditedPages = [data.extracted_text || ""];
      state.pdfPageIndex = 0;
      $("pdf-deck-title").value = state.pdfFile.name.replace(/\.pdf$/i, "").replace(/[_-]+/g, " ");
      $("pdf-import-error").classList.add("hidden");
      $("dlg-pdf").close();
      switchView("pdf-review");
    } catch (err) {
      $("pdf-select-status").classList.remove("hidden");
      $("pdf-select-status").textContent = err.message;
    } finally {
      btn.disabled = false;
      btn.querySelector("span:first-child").textContent = "Extract & inspect";
    }
  });

  // PDF Import Step 2 Review
  $("btn-pdf-prev-page").addEventListener("click", () => {
    saveCurrentPdfPageEdit();
    state.pdfPageIndex = Math.max(0, state.pdfPageIndex - 1);
    renderPdfPageEditor();
  });
  $("btn-pdf-next-page").addEventListener("click", () => {
    saveCurrentPdfPageEdit();
    state.pdfPageIndex = Math.min(state.pdfEditedPages.length - 1, state.pdfPageIndex + 1);
    renderPdfPageEditor();
  });
  $("btn-pdf-review-back").addEventListener("click", () => {
    switchView("chapters");
    $("dlg-pdf").showModal();
  });

  $("btn-confirm-pdf-import").addEventListener("click", async () => {
    if (!state.pdfAnalyzed) return;
    saveCurrentPdfPageEdit();
    const deckTitle = $("pdf-deck-title").value.trim() || state.pdfAnalyzed.filename;
    const reviewedText = state.pdfEditedPages
      .map((txt, i) => `--- PAGE ${i + 1} ---\n${txt}`)
      .join("\n\n");

    $("pdf-import-error").classList.add("hidden");
    $("pdf-prog-deck-name").textContent = deckTitle;
    $("prog-step-1-text").textContent = `Extracted ${state.pdfAnalyzed.page_count} pages`;
    $("prog-step-2-text").textContent = `Reviewed ${state.pdfAnalyzed.flagged_count || 0} flagged pages`;
    $("prog-step-3").className = "prog-step is-active";
    $("prog-step-4").className = "prog-step";
    $("pdf-prog-bar").style.width = "52%";
    $("dlg-pdf-progress").showModal();

    if (state.pdfProgressTimer) clearTimeout(state.pdfProgressTimer);
    state.pdfProgressTimer = setTimeout(() => {
      $("prog-step-3").className = "prog-step is-done";
      $("prog-step-4").className = "prog-step is-active";
      $("pdf-prog-bar").style.width = "82%";
    }, 6000);

    try {
      const fd = new FormData();
      fd.append("title", deckTitle);
      fd.append("reviewed_text", reviewedText);
      fd.append("source_pdf", state.pdfAnalyzed.filename);
      fd.append("use_vision", $("pdf-use-vision").checked ? "true" : "false");
      fd.append("flagged_pages_json", JSON.stringify((state.pdfAnalyzed.flagged_pages || []).map((p) => p.page)));
      fd.append("num_mcqs_per_ch", $("pdf-mcqs-per-ch").value);
      fd.append("num_coding_per_ch", $("pdf-coding-per-ch").value);
      if (state.pdfFile) fd.append("file", state.pdfFile);

      const res = await api.importPdf(fd);
      clearTimeout(state.pdfProgressTimer);
      $("prog-step-3").className = "prog-step is-done";
      $("prog-step-4").className = "prog-step is-done";
      $("pdf-prog-bar").style.width = "100%";

      await refreshDecksAndChapters(true);
      state.activeDeckId = res.deck_id;
      await refreshDecksAndChapters(true);
      $("dlg-pdf-progress").close();
      switchView("chapters");
      showToast(`Imported "${res.title}" (${res.chapter_count} chapters)!`, "pass");
    } catch (err) {
      clearTimeout(state.pdfProgressTimer);
      $("dlg-pdf-progress").close();
      $("pdf-import-error").classList.remove("hidden");
      $("pdf-import-error").textContent = err.message;
      showToast(err.message, "fail");
    }
  });
}

/* =========================================================================
   BOOT
   ========================================================================= */
async function boot() {
  initDialogBehaviors();
  wireEvents();
  rpg = createRpgController({
    switchView: (v) => switchView(v),
    showToast: (msg, tone) => showToast(msg, tone),
    refreshDecks: () => refreshDecksAndChapters(true),
    getChapters: () => state.chapters,
    openCodingProblem: async (chapterId, problemId) => {
      $("coding-filter-chapter").value = chapterId;
      $("coding-filter-runner").value = "";
      switchView("coding");
      await loadCodingView(problemId);
      await selectCodingProblem(problemId);
    },
  });
  try {
    state.settings = await api.getSettings();
    const initialTheme = state.settings.theme || "rpg";
    await refreshDecksAndChapters(false);
    await rpg.boot();
    applyTheme(initialTheme);
    updateSidebarApiStatus();
    if (initialTheme === "rpg") {
      switchView("rpg-world");
    } else {
      renderChaptersView();
    }
  } catch (err) {
    showToast(`Failed to initialize app: ${err.message}`, "fail");
  }
}

boot();
