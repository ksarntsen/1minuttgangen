import {
  basePointsForProblem,
  canonicalFactKey,
  classForStage,
  classifyMastery,
  createQuestionDeck,
  dailySeedString,
  getLocalDateKey,
  getMasterySummary,
  interpolateGhostScore,
  maxStageForDifficulty,
  multiplierFromStageIndex,
  nextThreshold,
  stageIndexFromStreak,
  stageSpan,
  stageStart,
  timeBonusPerCorrect,
  updateMastery,
} from "./engine.js";

(() => {
  const CLASS_MODE = document.documentElement.dataset.mode === "class";
  const LS_PROFILE_KEY = "multTrainerProfileV1";
  const LS_LOCAL_SCORES_KEY = "multTrainerLocalScoresV1";
  const LS_MASTERY_KEY = "multTrainerMasteryV1";
  const LS_PB_CURVES_KEY = "multTrainerPbCurvesV1";
  const LS_DAILY_KEY = "multTrainerDailyV1";

  const MAX_SCORES = 10;
  const WRONG_PAUSE_MS = 1300;
  const INITIAL_TIME = 60.0;
  const INITIAL_LIVES = 3;

  // ========= Touch Detection =========
  const isTouchQuery = window.matchMedia && window.matchMedia("(pointer: coarse)");
  function syncTouchClass() {
    const mobile = window.innerWidth <= 768 || Boolean(isTouchQuery && isTouchQuery.matches);
    document.body.classList.toggle("is-touch", mobile);
    if (summaryMyScoresBtn) {
      summaryMyScoresBtn.style.display = mobile ? "inline-flex" : "none";
    }
  }
  function isTouchMode() {
    return document.body.classList.contains("is-touch");
  }

  // ========= Game State =========
  let running = false;
  let time = INITIAL_TIME;
  let points = 0;
  let attempts = 0;
  let correct = 0;
  let streak = 0;
  let bestStreak = 0;
  let lives = INITIAL_LIVES;

  let gameMode = "classic"; // "classic" | "daily" | "custom" | "weakest"
  let maxFactor = 10;
  let operation = "mul"; // "mul" | "missing" | "div"
  let selectedTables = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  let draftOp = "mul";
  let draftTables = new Set(selectedTables);

  let activeDeck = null;
  let currentQuestion = null;
  let activeGhostCurve = null;
  let currentCurve = [];
  let currentDateKey = getLocalDateKey();

  let answerStr = "";
  let inputLocked = true;

  let roundStartPerf = 0;
  let roundEndPerf = 0;
  let mistakes = [];
  let currentProblemStartPerf = 0;
  let correctTimes = [];

  let rafId = null;
  let lastNow = 0;
  let pauseTimerId = null;
  let wakeLock = null;
  let flashGoodTimerId = null;

  let myScoresCache = [];
  let masteryMap = loadJson(LS_MASTERY_KEY, {});
  let pbCurves = loadJson(LS_PB_CURVES_KEY, {});
  let dailyState = loadJson(LS_DAILY_KEY, {});
  let othersView = "class";
  let profileCanClose = false;
  let profileResolver = null;
  let selectedHeatmapCell = null;

  // ========= Helpers =========
  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  }

  function fmtBonus(x) {
    return String(x).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  }

  function fmtSec(x) {
    return Number(x).toFixed(1);
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function fmtDate(ts) {
    const d = new Date(ts);
    return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${String(d.getFullYear()).slice(-2)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function fmtDayShort(dateKey) {
    const parts = String(dateKey || "").split("-");
    if (parts.length !== 3) return dateKey;
    return `${Number(parts[2])}.${Number(parts[1])}.`;
  }

  function opLabel(op) {
    if (op === "missing") return "× ? =";
    if (op === "div") return "Divisjon";
    return "Ganging";
  }

  function effectiveMaxFactor() {
    if (gameMode === "daily") return 10;
    if (gameMode === "weakest") return 12;
    if (gameMode === "custom") {
      return selectedTables.some((n) => n > 10) ? 12 : 10;
    }
    return maxFactor;
  }

  function rankedKey() {
    if (gameMode === "classic") return `classic-${maxFactor}`;
    if (gameMode === "daily") return `daily-${currentDateKey}`;
    return null;
  }

  function computeSlowestCorrectTop3(list) {
    if (!Array.isArray(list) || list.length === 0) return [];
    return list
      .slice()
      .filter((x) => x && Number.isFinite(x.sec) && x.sec >= 0)
      .sort((p, q) => q.sec - p.sec)
      .slice(0, 3);
  }

  function haptic(pattern) {
    try {
      if (navigator && typeof navigator.vibrate === "function") {
        navigator.vibrate(pattern);
      }
    } catch {}
  }

  async function acquireWakeLock() {
    try {
      if ("wakeLock" in navigator && !document.hidden && !wakeLock) {
        wakeLock = await navigator.wakeLock.request("screen");
        wakeLock.addEventListener("release", () => {
          wakeLock = null;
        });
      }
    } catch {}
  }

  async function releaseWakeLock() {
    const lock = wakeLock;
    wakeLock = null;
    if (!lock) return;
    try {
      await lock.release();
    } catch {}
  }

  // ========= Normalization =========
  function normalizeSlowestCorrect(arr) {
    if (!Array.isArray(arr)) return [];
    return arr
      .filter(
        (m) =>
          m &&
          Number.isFinite(Number(m.a)) &&
          Number.isFinite(Number(m.b)) &&
          Number.isFinite(Number(m.correctAnswer)) &&
          Number.isFinite(Number(m.sec))
      )
      .slice(0, 3)
      .map((m) => ({
        a: Number(m.a),
        b: Number(m.b),
        correctAnswer: Number(m.correctAnswer),
        sec: Number(m.sec),
        expr: m.expr ? String(m.expr) : "",
      }));
  }

  function normalizeEntry(e) {
    const safe = {
      ts: Number(e?.ts) || Date.now(),
      points: Number(e?.points) || 0,
      attempts: Number(e?.attempts) || 0,
      correct: Number(e?.correct) || 0,
      accuracy: Number(e?.accuracy) || 0,
      bestStreak: Number(e?.bestStreak) || 0,
      maxFactor: Number(e?.maxFactor) || 10,
      elapsedSec: Number(e?.elapsedSec) || 0,
      avgSec: Number(e?.avgSec) || 0,
      reasonText: String(e?.reasonText || "Tidligere runde"),
      modeTag: e?.modeTag ? String(e.modeTag) : "",
      mistakes: Array.isArray(e?.mistakes) ? e.mistakes : [],
      slowestCorrect: normalizeSlowestCorrect(e?.slowestCorrect),
      name: String(e?.name || ""),
      className: String(e?.className || ""),
    };

    safe.mistakes = safe.mistakes
      .filter(
        (m) =>
          m &&
          Number.isFinite(Number(m.a)) &&
          Number.isFinite(Number(m.b)) &&
          Number.isFinite(Number(m.correctAnswer))
      )
      .slice(0, 40)
      .map((m) => ({
        a: Number(m.a),
        b: Number(m.b),
        userAnswer: Number.isFinite(Number(m.userAnswer)) ? Number(m.userAnswer) : 0,
        correctAnswer: Number(m.correctAnswer),
        expr: m.expr ? String(m.expr) : "",
      }));

    if (!safe.avgSec && safe.attempts > 0 && safe.elapsedSec > 0) {
      safe.avgSec = safe.elapsedSec / safe.attempts;
    }
    if (!safe.accuracy && safe.attempts > 0) {
      safe.accuracy = Math.round((safe.correct / safe.attempts) * 100);
    }
    return safe;
  }

  // ========= Profile & Local Scores Storage =========
  function getStoredProfile() {
    const obj = loadJson(LS_PROFILE_KEY, null);
    if (!obj) return null;
    return {
      playerId: String(obj.playerId || ""),
      name: String(obj.name || ""),
      className: String(obj.className || ""),
    };
  }

  function saveProfile(p) {
    saveJson(LS_PROFILE_KEY, p);
  }

  function sortScores(list) {
    return list.slice().sort((x, y) => {
      if (y.points !== x.points) return y.points - x.points;
      if (y.accuracy !== x.accuracy) return y.accuracy - x.accuracy;
      if (y.bestStreak !== x.bestStreak) return y.bestStreak - x.bestStreak;
      return y.ts - x.ts;
    });
  }

  function loadLocalScores() {
    try {
      const raw = localStorage.getItem(LS_LOCAL_SCORES_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      return sortScores(arr.map(normalizeEntry)).slice(0, MAX_SCORES);
    } catch {
      return [];
    }
  }

  function saveLocalScore(entry) {
    const next = sortScores([...loadLocalScores(), normalizeEntry(entry)]).slice(0, MAX_SCORES);
    try {
      localStorage.setItem(LS_LOCAL_SCORES_KEY, JSON.stringify(next));
    } catch {}
    return next;
  }

  function clearLocalScores() {
    try {
      localStorage.removeItem(LS_LOCAL_SCORES_KEY);
    } catch {}
    myScoresCache = [];
    renderMyScores([]);
  }

  function makePlayerId() {
    try {
      if (crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    } catch {}
    return "p_" + Date.now().toString(36) + "_" + Math.random().toString(16).slice(2);
  }

  function isRealClassName(x) {
    const s = String(x || "").trim();
    return Boolean(s) && s.toLowerCase() !== "ukjent";
  }

  function updateDailyState(dateKey, pts) {
    const prevDate = dailyState?.lastCompletedDate || "";
    let streakDays = Number(dailyState?.streakDays) || 0;

    if (prevDate !== dateKey) {
      const d = new Date(`${dateKey}T12:00:00`);
      d.setDate(d.getDate() - 1);
      const yesterday = getLocalDateKey(d);
      streakDays = prevDate === yesterday ? streakDays + 1 : 1;
    }

    const bestPoints =
      dailyState?.date === dateKey ? Math.max(Number(dailyState.bestPoints) || 0, pts) : pts;

    dailyState = {
      date: dateKey,
      bestPoints,
      streakDays,
      lastCompletedDate: dateKey,
    };
    saveJson(LS_DAILY_KEY, dailyState);
  }

  // ========= API =========
  async function apiSubmitScore(profile, entry) {
    const payload = {
      ...entry,
      playerId: profile.playerId,
      name: profile.name,
      className: profile.className,
    };
    const res = await fetch("/api/submit-score", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`submit-score feilet (${res.status}): ${txt}`);
    }
    return res.json().catch(() => ({ ok: true }));
  }

  async function apiGetMyScores(playerId) {
    const res = await fetch(`/api/get-my-scores?playerId=${encodeURIComponent(playerId)}`, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`get-my-scores feilet (${res.status})`);
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  }

  async function apiGetClassTopScores(className) {
    const res = await fetch(
      `/api/get-top-scores?className=${encodeURIComponent(String(className || ""))}`,
      { headers: { Accept: "application/json" } }
    );
    if (!res.ok) throw new Error(`get-top-scores (class) feilet (${res.status})`);
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  }

  async function apiGetGlobalTopScores() {
    const res = await fetch("/api/get-top-scores", {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`get-top-scores (global) feilet (${res.status})`);
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  }

  // ========= UI Refs =========
  const themeToggle = document.getElementById("themeToggle");
  if (window.multTheme) window.multTheme.bindButton(themeToggle);

  const playerChip = document.getElementById("playerChip");
  const playerInitialEl = document.getElementById("playerInitial");
  const playerChipNameEl = document.getElementById("playerChipName");
  const playerChipClassEl = document.getElementById("playerChipClass");

  const timeWrapEl = document.getElementById("timeWrap");
  const timeLeftEl = document.getElementById("timeLeft");
  const pointsEl = document.getElementById("points");
  const ghostDeltaEl = document.getElementById("ghostDelta");
  const streakEl = document.getElementById("streak");
  const heartsEl = document.getElementById("hearts");
  const timeBarEl = document.getElementById("timeBar");

  const comboLabelEl = document.getElementById("comboLabel");
  const comboNoteEl = document.getElementById("comboNote");
  const comboBaseEl = document.getElementById("comboBase");
  const comboFillEl = document.getElementById("comboFill");

  const viewIdle = document.getElementById("viewIdle");
  const viewPlay = document.getElementById("viewPlay");
  const viewSummary = document.getElementById("viewSummary");

  const brandHomeBtn = document.getElementById("brandHomeBtn");
  const idleKickerEl = document.getElementById("idleKicker");
  const idleSpecsEl = document.getElementById("idleSpecs");
  const modeNoteEl = document.getElementById("modeNote");
  const customizeBtnLabelEl = document.getElementById("customizeBtnLabel");
  const summaryBackBtn = document.getElementById("summaryBackBtn");

  const d5 = document.getElementById("d5");
  const d10 = document.getElementById("d10");
  const d12 = document.getElementById("d12");
  const dDaily = document.getElementById("dDaily");

  const openCustomizeBtn = document.getElementById("openCustomizeBtn");
  const quickWeakBtn = document.getElementById("quickWeakBtn");

  const startBtn = document.getElementById("startBtn");
  const playAgainBtn = document.getElementById("playAgainBtn");
  const stopBtn = document.getElementById("stopBtn");
  const mobileStopBtn = document.getElementById("mobileStopBtn");

  const revengeBadgeEl = document.getElementById("revengeBadge");
  const equationWrapEl = document.getElementById("equationWrap");
  const problemLeftEl = document.getElementById("problemLeft");
  const problemRightEl = document.getElementById("problemRight");
  const answerInput = document.getElementById("answerInput");
  const answerDisplayEl = document.getElementById("answerDisplay");
  const feedbackAreaEl = document.getElementById("feedbackArea");

  const keypadKeys = Array.from(document.querySelectorAll(".key[data-digit]"));
  const backspaceKey = document.getElementById("backspaceKey");
  const answerBtn = document.getElementById("answerBtn");

  const summaryTitleEl = document.getElementById("summaryTitle");
  const summaryReasonEl = document.getElementById("summaryReason");
  const pbBadgeEl = document.getElementById("pbBadge");
  const finishPointsEl = document.getElementById("finishPoints");
  const finishMetaEl = document.getElementById("finishMeta");
  const slowListEl = document.getElementById("slowList");
  const slowEmptyEl = document.getElementById("slowEmpty");
  const mistakesListEl = document.getElementById("mistakesList");
  const mistakesEmptyEl = document.getElementById("mistakesEmpty");
  const summaryHeatmapBtn = document.getElementById("summaryHeatmapBtn");
  const summaryMyScoresBtn = document.getElementById("summaryMyScoresBtn");

  const hiscoreListEl = document.getElementById("hiscoreList");
  const hiscoreEmptyEl = document.getElementById("hiscoreEmpty");
  const myScoresSubEl = document.getElementById("myScoresSub");
  const clearLocalScoresBtn = document.getElementById("clearLocalScoresBtn");
  const clearLocalScoresMobileBtn = document.getElementById("clearLocalScoresMobileBtn");
  const mobileMyScoresListEl = document.getElementById("mobileMyScoresList");
  const mobileMyScoresEmptyEl = document.getElementById("mobileMyScoresEmpty");

  const openOthersBtn = document.getElementById("openOthersBtn");
  const cardOthersBtn = document.getElementById("cardOthersBtn");
  const summaryOthersBtn = document.getElementById("summaryOthersBtn");
  const mobileOthersBtn = document.getElementById("mobileOthersBtn");
  const mobileMyScoresBtn = document.getElementById("mobileMyScoresBtn");

  const profileModal = document.getElementById("profileModal");
  const profileModalTitle = document.getElementById("profileModalTitle");
  const profileModalSub = document.getElementById("profileModalSub");
  const profileCloseBtn = document.getElementById("profileCloseBtn");
  const profileForm = document.getElementById("profileForm");
  const profileNameInput = document.getElementById("profileNameInput");
  const profileClassSelect = document.getElementById("profileClassSelect");
  const profileSubmitBtn = document.getElementById("profileSubmitBtn");

  const myScoresModal = document.getElementById("myScoresModal");
  const closeMyScoresBtn = document.getElementById("closeMyScoresBtn");

  const othersModal = document.getElementById("othersModal");
  const othersTitleEl = document.getElementById("othersTitle");
  const othersSubEl = document.getElementById("othersSub");
  const othersTabClass = document.getElementById("othersTabClass");
  const othersTabGlobal = document.getElementById("othersTabGlobal");
  const othersListEl = document.getElementById("othersList");
  const othersEmptyEl = document.getElementById("othersEmpty");
  const closeOthersBtn = document.getElementById("closeOthersBtn");
  const othersCloseFooterBtn = document.getElementById("othersCloseFooterBtn");

  const openHeatmapBtn = document.getElementById("openHeatmapBtn");
  const heatmapModal = document.getElementById("heatmapModal");
  const heatmapSummaryEl = document.getElementById("heatmapSummary");
  const heatmapGridEl = document.getElementById("heatmapGrid");
  const heatmapDetailEl = document.getElementById("heatmapDetail");
  const closeHeatmapBtn = document.getElementById("closeHeatmapBtn");
  const resetHeatmapBtn = document.getElementById("resetHeatmapBtn");
  const trainWeakestBtn = document.getElementById("trainWeakestBtn");

  const customizeModal = document.getElementById("customizeModal");
  const closeCustomizeBtn = document.getElementById("closeCustomizeBtn");
  const opMulBtn = document.getElementById("opMulBtn");
  const opMissingBtn = document.getElementById("opMissingBtn");
  const opDivBtn = document.getElementById("opDivBtn");
  const preset1to10 = document.getElementById("preset1to10");
  const presetHard = document.getElementById("presetHard");
  const presetWeakest = document.getElementById("presetWeakest");
  const tablePickerGridEl = document.getElementById("tablePickerGrid");
  const resetClassicBtn = document.getElementById("resetClassicBtn");
  const startCustomBtn = document.getElementById("startCustomBtn");

  // ========= Views & Modals =========
  function setStageView(name) {
    document.body.dataset.view = name;
    viewIdle.classList.toggle("active", name === "idle");
    viewPlay.classList.toggle("active", name === "play");
    viewSummary.classList.toggle("active", name === "summary");
  }

  function goToStart() {
    if (running) return;
    clearPauseTimer();
    stopClock();
    time = INITIAL_TIME;
    points = 0;
    streak = 0;
    lives = INITIAL_LIVES;
    clearFeedback();
    revengeBadgeEl.classList.remove("show");
    document.body.classList.remove("is-playing");
    setStageView("idle");
    syncModeButtons();
    updateUI();
  }

  function anyModalOpen() {
    return (
      profileModal.classList.contains("open") ||
      myScoresModal.classList.contains("open") ||
      othersModal.classList.contains("open") ||
      heatmapModal.classList.contains("open") ||
      customizeModal.classList.contains("open")
    );
  }

  function updatePlayerChip() {
    const p = getStoredProfile();
    if (p && p.name) {
      playerInitialEl.textContent = p.name.trim().charAt(0).toUpperCase() || "?";
      playerChipNameEl.textContent = p.name.trim();
      playerChipClassEl.textContent = p.className ? `• ${p.className}` : "";
    } else {
      playerInitialEl.textContent = "?";
      playerChipNameEl.textContent = "Registrer";
      playerChipClassEl.textContent = "";
    }
  }

  function openProfileModal(allowClose) {
    const existing = getStoredProfile();
    profileCanClose = Boolean(allowClose && existing && existing.name && existing.className);
    profileModalTitle.textContent = profileCanClose ? "Bytt spiller" : "Hvem spiller?";
    profileModalSub.textContent = profileCanClose
      ? "Endrer du navn eller klasse starter en ny personlig historikk."
      : "Navn og klasse lagres lokalt og brukes på topplisten.";
    profileSubmitBtn.textContent = profileCanClose ? "Lagre" : "Lagre og spill";
    profileCloseBtn.style.display = profileCanClose ? "inline-flex" : "none";

    profileNameInput.value = existing?.name || "";
    profileClassSelect.value = existing?.className || "";
    profileModal.classList.add("open");
    setTimeout(() => profileNameInput.focus(), 30);

    return new Promise((resolve) => {
      profileResolver = resolve;
    });
  }

  function closeProfileModal(result) {
    profileModal.classList.remove("open");
    const r = profileResolver;
    profileResolver = null;
    if (r) r(result);
  }

  async function ensureProfileReady() {
    let p = getStoredProfile();
    if (!p || !p.playerId || !p.name || !p.className) {
      const created = await openProfileModal(false);
      if (created) p = created;
    }
    updatePlayerChip();
    return p;
  }

  // ========= Mode Selection & Rules =========
  function syncModeButtons() {
    d5.classList.toggle("active", gameMode === "classic" && maxFactor === 5);
    d10.classList.toggle("active", gameMode === "classic" && maxFactor === 10);
    d12.classList.toggle("active", gameMode === "classic" && maxFactor === 12);
    dDaily.classList.toggle("active", gameMode === "daily");

    const eff = effectiveMaxFactor();
    const bonus = fmtBonus(timeBonusPerCorrect(eff));
    const maxMult = multiplierFromStageIndex(maxStageForDifficulty(eff));

    // Intentional hero kicker, spec line, and optional mode note
    modeNoteEl.className = "modeNote";
    modeNoteEl.textContent = "";

    if (gameMode === "daily") {
      const todayKey = getLocalDateKey();
      idleKickerEl.textContent = `DAGENS UTFORDRING • ${fmtDayShort(todayKey)}`;
      idleSpecsEl.textContent = "60 sek · 3 liv · +0.5s · samme oppgaver for alle i dag";
      const parts = [];
      if (dailyState?.date === todayKey && dailyState?.bestPoints > 0) {
        parts.push(`I dag: ${dailyState.bestPoints}p`);
      }
      if (dailyState?.streakDays > 0) {
        parts.push(`${dailyState.streakDays} dagers streak`);
      }
      if (parts.length > 0) {
        modeNoteEl.textContent = parts.join(" · ");
        modeNoteEl.className = "modeNote show good";
      }
    } else if (gameMode === "weakest") {
      idleKickerEl.textContent = "MÅLRETTET ØVING • MINE SVAKESTE";
      idleSpecsEl.textContent = `60 sek · 3 liv · +${bonus}s · øvingsmodus (ikke rangert)`;
      modeNoteEl.textContent =
        operation !== "mul"
          ? `${opLabel(operation)} · fokuserer på dine røde og tregeste stykker`
          : "Fokuserer på dine røde og tregeste stykker";
      modeNoteEl.className = "modeNote show";
    } else if (gameMode === "custom") {
      idleKickerEl.textContent = `ØVINGSMODUS • ${opLabel(operation).toUpperCase()}`;
      idleSpecsEl.textContent = `60 sek · 3 liv · +${bonus}s · øvingsmodus (ikke rangert)`;
      const tblLabel =
        selectedTables.length <= 5
          ? `Tabell ${selectedTables.join(", ")}`
          : `${selectedTables.length} tabeller valgt`;
      modeNoteEl.textContent = `${opLabel(operation)} · ${tblLabel}`;
      modeNoteEl.className = "modeNote show";
    } else {
      idleKickerEl.textContent = `KLASSISK • 1–${maxFactor}`;
      idleSpecsEl.textContent = `60 sek · 3 liv · +${bonus}s per riktig · maks ×${maxMult}`;
    }

    if (customizeBtnLabelEl) {
      if (gameMode === "custom") {
        customizeBtnLabelEl.textContent = `${opLabel(operation)} (${selectedTables.length})`;
      } else if (gameMode === "weakest") {
        customizeBtnLabelEl.textContent = "Endre øving";
      } else {
        customizeBtnLabelEl.textContent = "Tilpass øving";
      }
    }

    const summary = getMasterySummary(masteryMap, 12);
    if (quickWeakBtn) {
      if (summary.weak > 0) {
        quickWeakBtn.textContent = `Øv på svakeste (${summary.weak})`;
        quickWeakBtn.dataset.action = "weakest";
      } else {
        quickWeakBtn.textContent = `Ferdighetskart (${summary.mastered}/${summary.total})`;
        quickWeakBtn.dataset.action = "heatmap";
      }
    }

    updateComboMeter();
  }

  function setClassicDifficulty(n) {
    gameMode = "classic";
    operation = "mul";
    maxFactor = n;
    syncModeButtons();
  }

  function setDailyMode() {
    gameMode = "daily";
    operation = "mul";
    maxFactor = 10;
    currentDateKey = getLocalDateKey();
    syncModeButtons();
  }

  // ========= HUD =========
  function updateHearts() {
    const nodes = heartsEl.querySelectorAll(".heartSvg");
    nodes.forEach((n, idx) => {
      n.classList.toggle("off", idx + 1 > lives);
    });
    heartsEl.setAttribute("aria-label", `${lives} liv igjen`);
  }

  function updateComboMeter() {
    const eff = effectiveMaxFactor();
    const cap = maxStageForDifficulty(eff);
    const stageIndex = stageIndexFromStreak(streak, eff);
    const mult = multiplierFromStageIndex(stageIndex);
    comboLabelEl.textContent = `x${mult}`;

    const start = stageStart(stageIndex);
    const span = stageSpan();
    let ratio = Math.max(0, Math.min(1, (streak - start) / span));

    const isMaxForDifficulty = stageIndex === cap && streak >= start + span;
    if (isMaxForDifficulty) ratio = 1;

    comboBaseEl.className = stageIndex === 0 ? "comboBase" : `comboBase ${classForStage(stageIndex - 1)}`;

    if (cap === 3 && stageIndex === 3) {
      comboFillEl.className = `comboFill ${ratio >= 1 ? "max" : "maxBuild"}`;
      comboNoteEl.textContent = streak >= 20 ? "MAX" : "→ 20";
    } else {
      comboFillEl.className = `comboFill ${classForStage(stageIndex)}`;
      const next = nextThreshold(streak, eff);
      const capped = (cap === 1 && streak >= 5) || (cap === 2 && streak >= 10);
      comboNoteEl.textContent = capped ? "MAX" : `→ ${next}`;
    }

    comboFillEl.style.transform = `scaleX(${ratio})`;
  }

  function updateGhostDelta() {
    if (!running || !activeGhostCurve || activeGhostCurve.length === 0) {
      ghostDeltaEl.className = "ghostDelta";
      ghostDeltaEl.textContent = "";
      return;
    }
    const elapsed = roundStartPerf ? Math.max(0, (performance.now() - roundStartPerf) / 1000) : 0;
    const ghostPts = interpolateGhostScore(activeGhostCurve, elapsed);
    if (ghostPts === null) {
      ghostDeltaEl.className = "ghostDelta";
      return;
    }
    const delta = points - ghostPts;
    ghostDeltaEl.textContent = delta >= 0 ? `+${delta}` : String(delta);
    ghostDeltaEl.className = `ghostDelta show ${delta >= 0 ? "ahead" : "behind"}`;
  }

  function updateUI() {
    timeLeftEl.textContent = time.toFixed(1);
    pointsEl.textContent = String(points);
    streakEl.textContent = String(streak);

    const urgent = running && time <= 10;
    const overtime = running && time > INITIAL_TIME;
    timeWrapEl.classList.toggle("urgent", urgent);
    timeWrapEl.classList.toggle("overtime", overtime);
    timeBarEl.classList.toggle("urgent", urgent);
    timeBarEl.classList.toggle("overtime", overtime);

    const ratio = Math.max(0, Math.min(1, time / INITIAL_TIME));
    timeBarEl.style.transform = `scaleX(${ratio})`;

    updateGhostDelta();
    updateHearts();
    updateComboMeter();
  }

  function setInputLocked(locked) {
    inputLocked = locked;
    answerInput.disabled = locked;
    answerDisplayEl.classList.toggle("disabled", locked);
    keypadKeys.forEach((k) => {
      k.disabled = locked;
    });
    backspaceKey.disabled = locked;
    answerBtn.disabled = locked;
  }

  function syncAnswerDisplay() {
    if (!answerStr) {
      answerDisplayEl.textContent = "?";
      answerDisplayEl.classList.add("empty");
    } else {
      answerDisplayEl.textContent = answerStr;
      answerDisplayEl.classList.remove("empty");
    }
  }

  function clearFeedback() {
    feedbackAreaEl.innerHTML = "";
  }

  function flashAnswerGood() {
    if (flashGoodTimerId) {
      clearTimeout(flashGoodTimerId);
      flashGoodTimerId = null;
    }
    answerInput.classList.remove("flash-good");
    answerDisplayEl.classList.remove("flash-good");
    void answerInput.offsetWidth;
    answerInput.classList.add("flash-good");
    answerDisplayEl.classList.add("flash-good");
    flashGoodTimerId = setTimeout(() => {
      answerInput.classList.remove("flash-good");
      answerDisplayEl.classList.remove("flash-good");
      flashGoodTimerId = null;
    }, 220);
  }

  function showCorrectFeedback(gained, base, mult, bonus) {
    const bonusTxt = `+${fmtBonus(bonus)}s`;
    const multTxt = mult > 1 ? ` (${base}×${mult})` : "";
    feedbackAreaEl.innerHTML = "";
    const pill = document.createElement("div");
    pill.className = "feedbackPill good";
    pill.textContent = `Riktig! +${gained}${multTxt} • ${bonusTxt}`;
    feedbackAreaEl.appendChild(pill);

    const pop = document.createElement("div");
    pop.className = "popBadge";
    pop.textContent = `+${gained}  ${bonusTxt}`;
    equationWrapEl.appendChild(pop);
    setTimeout(() => pop.remove(), 750);
  }

  function showWrongFeedback(correctAnswer) {
    feedbackAreaEl.innerHTML = "";
    const card = document.createElement("div");
    card.className = "feedbackCard";
    const big = document.createElement("strong");
    big.textContent = `Riktig svar: ${correctAnswer}`;
    const sub = document.createElement("span");
    sub.textContent = gameMode === "daily" ? "−1 liv • streaken nullstilles" : "−1 liv • kommer tilbake som revanche";
    card.appendChild(big);
    card.appendChild(sub);
    feedbackAreaEl.appendChild(card);

    equationWrapEl.classList.remove("shake");
    void equationWrapEl.offsetWidth;
    equationWrapEl.classList.add("shake");
  }

  // ========= Highscore Lists =========
  function createScoreRow(entry, idx, opts = {}) {
    const row = document.createElement("div");
    row.className = "scoreRow";
    row.title = "Klikk for oppsummering";

    const rank = document.createElement("div");
    rank.className = `rankBadge${idx < 3 ? ` r${idx + 1}` : ""}`;
    rank.textContent = String(idx + 1);

    const meta = document.createElement("div");
    meta.className = "scoreRowMeta";

    const top = document.createElement("div");
    top.className = "scoreRowTop";

    const pts = document.createElement("span");
    pts.className = "scoreRowPts";
    pts.textContent = `${entry.points}p`;
    top.appendChild(pts);

    if (opts.showWho) {
      const who = document.createElement("span");
      who.className = "scoreRowWho";
      who.textContent = opts.includeClass
        ? [entry.name, entry.className].filter(Boolean).join(" • ") || "Ukjent"
        : entry.name || "Ukjent";
      top.appendChild(who);
    }

    const date = document.createElement("span");
    date.className = "scoreRowDate";
    date.textContent = fmtDate(entry.ts);
    top.appendChild(date);

    const sub = document.createElement("div");
    sub.className = "scoreRowSub";
    sub.textContent = `${entry.correct}/${entry.attempts} riktig • ${entry.accuracy}% • streak ${entry.bestStreak}`;

    meta.appendChild(top);
    meta.appendChild(sub);

    const badge = document.createElement("span");
    badge.className = `pillBadge${entry.modeTag ? " accent" : ""}`;
    badge.textContent = entry.modeTag || `1–${entry.maxFactor}`;

    row.appendChild(rank);
    row.appendChild(meta);
    row.appendChild(badge);

    row.addEventListener("click", () => {
      if (running) return;
      if (opts.onClick) opts.onClick();
      showSummary(entry, { isHistorical: true });
    });

    return row;
  }

  function renderMyScoresInto(listEl, emptyEl, list, onRowClick) {
    listEl.innerHTML = "";
    if (!list || list.length === 0) {
      emptyEl.style.display = "block";
      return;
    }
    emptyEl.style.display = "none";
    list.slice(0, MAX_SCORES).forEach((entry, idx) => {
      listEl.appendChild(createScoreRow(entry, idx, { onClick: onRowClick }));
    });
  }

  function renderMyScores(list) {
    renderMyScoresInto(hiscoreListEl, hiscoreEmptyEl, list);
    renderMyScoresInto(mobileMyScoresListEl, mobileMyScoresEmptyEl, list, () => {
      myScoresModal.classList.remove("open");
    });
  }

  async function refreshMyScores() {
    if (!CLASS_MODE) {
      myScoresCache = loadLocalScores();
      hiscoreEmptyEl.textContent = "Ingen runder lagret ennå. Spill din første runde!";
      mobileMyScoresEmptyEl.textContent = "Ingen runder lagret ennå.";
      renderMyScores(myScoresCache);
      return;
    }
    const p = getStoredProfile();
    if (!p || !p.playerId) {
      myScoresCache = [];
      renderMyScores([]);
      return;
    }
    try {
      const list = await apiGetMyScores(p.playerId);
      myScoresCache = list.map(normalizeEntry);
      hiscoreEmptyEl.textContent = "Ingen runder lagret ennå. Spill din første runde!";
      mobileMyScoresEmptyEl.textContent = "Ingen runder lagret ennå.";
      renderMyScores(myScoresCache);
    } catch {
      myScoresCache = [];
      renderMyScores([]);
      hiscoreEmptyEl.style.display = "block";
      hiscoreEmptyEl.textContent = "Får ikke kontakt med serveren.";
      mobileMyScoresEmptyEl.style.display = "block";
      mobileMyScoresEmptyEl.textContent = "Får ikke kontakt med serveren.";
    }
  }

  // ========= Others Modal =========
  function openOthersModal() {
    if (!CLASS_MODE || running) return;
    othersView = "class";
    othersModal.classList.add("open");
    loadOthersScores();
  }

  function closeOthersModal() {
    othersModal.classList.remove("open");
  }

  async function loadOthersScores() {
    othersListEl.innerHTML = '<div class="emptyState">Laster…</div>';
    othersEmptyEl.style.display = "none";

    const p = getStoredProfile();
    const className = p?.className ? String(p.className).trim() : "";
    const hasClass = isRealClassName(className);

    let view = othersView;
    if (view === "class" && !hasClass) view = "global";
    othersView = view;

    othersTabClass.disabled = !hasClass;
    othersTabClass.classList.toggle("active", view === "class");
    othersTabGlobal.classList.toggle("active", view === "global");

    try {
      let list = [];
      if (view === "class") {
        othersTitleEl.textContent = `Toppliste — ${className}`;
        othersSubEl.textContent = "Topp 5 unike spillere i din klasse";
        list = (await apiGetClassTopScores(className)).map(normalizeEntry);
      } else {
        othersTitleEl.textContent = "Toppliste — Alle klasser";
        othersSubEl.textContent = "Topp 25 unike spillere på tvers av klassene";
        list = (await apiGetGlobalTopScores()).map(normalizeEntry);
      }

      othersListEl.innerHTML = "";
      if (!list.length) {
        othersEmptyEl.style.display = "block";
        othersEmptyEl.textContent = "Ingen runder lagret ennå.";
        return;
      }

      list.forEach((entry, idx) => {
        othersListEl.appendChild(
          createScoreRow(entry, idx, {
            showWho: true,
            includeClass: view === "global",
            onClick: closeOthersModal,
          })
        );
      });
    } catch {
      othersListEl.innerHTML = "";
      othersEmptyEl.style.display = "block";
      othersEmptyEl.textContent = "Får ikke kontakt med serveren.";
    }
  }

  // ========= 12x12 Heatmap Modal =========
  function renderHeatmap() {
    const summary = getMasterySummary(masteryMap, 12);
    heatmapSummaryEl.textContent = `${summary.mastered}/${summary.total} mestret • ${summary.weak} å øve på`;
    heatmapGridEl.innerHTML = "";

    const corner = document.createElement("div");
    corner.className = "hmAxis";
    corner.textContent = "×";
    heatmapGridEl.appendChild(corner);

    for (let col = 1; col <= 12; col++) {
      const lbl = document.createElement("div");
      lbl.className = "hmAxis";
      lbl.textContent = String(col);
      heatmapGridEl.appendChild(lbl);
    }

    for (let row = 1; row <= 12; row++) {
      const rowLbl = document.createElement("div");
      rowLbl.className = "hmAxis";
      rowLbl.textContent = String(row);
      heatmapGridEl.appendChild(rowLbl);

      for (let col = 1; col <= 12; col++) {
        const key = canonicalFactKey(row, col);
        const stat = masteryMap?.[key];
        const status = classifyMastery(stat);
        const cell = document.createElement("button");
        cell.type = "button";
        cell.className = `hmCell hm-${status}`;
        if (selectedHeatmapCell === `${row}x${col}`) cell.classList.add("hm-selected");
        cell.setAttribute("aria-label", `${row} ganger ${col} = ${row * col}`);
        cell.title = `${row} × ${col} = ${row * col}`;
        cell.addEventListener("click", () => {
          selectedHeatmapCell = `${row}x${col}`;
          Array.from(heatmapGridEl.querySelectorAll(".hm-selected")).forEach((n) =>
            n.classList.remove("hm-selected")
          );
          cell.classList.add("hm-selected");
          if (!stat || !stat.seen) {
            heatmapDetailEl.textContent = `${row} × ${col} = ${row * col} — ikke øvd ennå.`;
          } else {
            const acc = Math.round((stat.correct / stat.seen) * 100);
            const avgTxt =
              stat.ewmaSec !== null && Number.isFinite(stat.ewmaSec)
                ? `snitt ${fmtSec(stat.ewmaSec)}s`
                : "ingen riktige ennå";
            heatmapDetailEl.textContent = `${row} × ${col} = ${row * col} • ${stat.correct}/${stat.seen} riktig (${acc}%) • ${avgTxt}`;
          }
        });
        heatmapGridEl.appendChild(cell);
      }
    }
  }

  function openHeatmapModal() {
    if (running) return;
    selectedHeatmapCell = null;
    heatmapDetailEl.textContent = "Trykk på en rute for detaljer.";
    renderHeatmap();
    heatmapModal.classList.add("open");
  }

  function closeHeatmapModal() {
    heatmapModal.classList.remove("open");
  }

  // ========= Customize Practice Modal =========
  function syncCustomizeUI() {
    opMulBtn.classList.toggle("active", draftOp === "mul");
    opMissingBtn.classList.toggle("active", draftOp === "missing");
    opDivBtn.classList.toggle("active", draftOp === "div");

    Array.from(tablePickerGridEl.querySelectorAll(".tableToggle")).forEach((btn) => {
      const n = Number(btn.dataset.table);
      btn.classList.toggle("active", draftTables.has(n));
    });
    startCustomBtn.disabled = draftTables.size === 0;
  }

  function buildTablePicker() {
    tablePickerGridEl.innerHTML = "";
    for (let n = 1; n <= 12; n++) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tableToggle";
      btn.dataset.table = String(n);
      btn.textContent = String(n);
      btn.addEventListener("click", () => {
        if (draftTables.has(n)) draftTables.delete(n);
        else draftTables.add(n);
        syncCustomizeUI();
      });
      tablePickerGridEl.appendChild(btn);
    }
  }

  function openCustomizeModal() {
    if (running) return;
    draftOp = gameMode === "custom" || gameMode === "weakest" ? operation : "mul";
    draftTables = new Set(
      gameMode === "custom" ? selectedTables : Array.from({ length: maxFactor }, (_, i) => i + 1)
    );
    syncCustomizeUI();
    customizeModal.classList.add("open");
  }

  function closeCustomizeModal() {
    customizeModal.classList.remove("open");
  }

  // ========= Summary Rendering =========
  function showSummary(data, opts = {}) {
    const isHistorical = Boolean(opts.isHistorical);
    const isNewPb = Boolean(opts.isNewPb);
    const modePill = opts.modePill || data.modeTag || "";

    const elapsedSec = Number(data.elapsedSec) || 0;
    const attemptsLocal = Number(data.attempts) || 0;
    const correctLocal = Number(data.correct) || 0;
    const accuracyLocal = Number.isFinite(Number(data.accuracy))
      ? Number(data.accuracy)
      : attemptsLocal
      ? Math.round((correctLocal / attemptsLocal) * 100)
      : 0;
    const bestStreakLocal = Number(data.bestStreak) || 0;
    const maxFactorLocal = Number(data.maxFactor) || 10;
    const pointsLocal = Number(data.points) || 0;
    const avg = attemptsLocal > 0 ? Number(data.avgSec) || elapsedSec / attemptsLocal : 0;

    summaryTitleEl.textContent = isHistorical
      ? data.name
        ? `${data.name}${data.className ? ` (${data.className})` : ""}`
        : "Tidligere runde"
      : "Ferdig";
    summaryReasonEl.textContent = modePill
      ? `${modePill} • ${String(data.reasonText || (isHistorical ? fmtDate(data.ts) : ""))}`
      : String(data.reasonText || (isHistorical ? fmtDate(data.ts) : ""));
    pbBadgeEl.style.display = isNewPb ? "inline-flex" : "none";
    finishPointsEl.textContent = String(pointsLocal);

    finishMetaEl.innerHTML = `
      <div class="sumTile">
        <div class="k">Riktige</div>
        <div class="v">${correctLocal}/${attemptsLocal}</div>
        <div class="s">Tabell 1–${maxFactorLocal}</div>
      </div>
      <div class="sumTile">
        <div class="k">Nøyaktighet</div>
        <div class="v">${accuracyLocal}%</div>
        <div class="s">${Array.isArray(data.mistakes) ? data.mistakes.length : 0} feil</div>
      </div>
      <div class="sumTile">
        <div class="k">Snittid</div>
        <div class="v">${fmtSec(avg)}s</div>
        <div class="s">Totalt ${fmtSec(elapsedSec)}s</div>
      </div>
      <div class="sumTile">
        <div class="k">Beste streak</div>
        <div class="v">${bestStreakLocal}</div>
        <div class="s">I denne runden</div>
      </div>
    `;

    slowListEl.innerHTML = "";
    const slow = Array.isArray(data.slowestCorrect) ? data.slowestCorrect : [];
    if (slow.length === 0) {
      slowEmptyEl.style.display = "block";
    } else {
      slowEmptyEl.style.display = "none";
      slow.forEach((s) => {
        const li = document.createElement("li");
        const eq = document.createElement("span");
        eq.textContent = s.expr || `${s.a} × ${s.b} = ${s.correctAnswer}`;
        const tm = document.createElement("span");
        tm.className = "rightMeta";
        tm.textContent = `${fmtSec(s.sec)}s`;
        li.appendChild(eq);
        li.appendChild(tm);
        slowListEl.appendChild(li);
      });
    }

    mistakesListEl.innerHTML = "";
    const list = Array.isArray(data.mistakes) ? data.mistakes : [];
    if (list.length === 0) {
      mistakesEmptyEl.style.display = "block";
    } else {
      mistakesEmptyEl.style.display = "none";
      list.forEach((m) => {
        const li = document.createElement("li");
        const eq = document.createElement("span");
        eq.textContent = m.expr || `${m.a} × ${m.b} = ${m.correctAnswer}`;
        const yours = document.createElement("span");
        yours.className = "rightMeta";
        yours.textContent = `Du svarte ${m.userAnswer}`;
        li.appendChild(eq);
        li.appendChild(yours);
        mistakesListEl.appendChild(li);
      });
    }

    setStageView("summary");
    updateUI();
  }

  // ========= Game Loop =========
  function stopClock() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function clearPauseTimer() {
    if (pauseTimerId) {
      clearTimeout(pauseTimerId);
      pauseTimerId = null;
    }
  }

  function renderCurrentQuestion() {
    const q = currentQuestion;
    if (!q) return;
    problemLeftEl.textContent = q.leftText;
    if (q.rightText) {
      problemRightEl.textContent = q.rightText;
      problemRightEl.style.display = "inline";
      equationWrapEl.classList.add("is-missing");
    } else {
      problemRightEl.textContent = "";
      problemRightEl.style.display = "none";
      equationWrapEl.classList.remove("is-missing");
    }
    revengeBadgeEl.classList.toggle("show", Boolean(q.isRevenge));
  }

  function newProblem() {
    currentQuestion = activeDeck.next();
    renderCurrentQuestion();
    currentProblemStartPerf = performance.now();

    answerStr = "";
    syncAnswerDisplay();
    answerInput.value = "";
    if (!isTouchMode()) {
      answerInput.focus();
    }
  }

  function tick(now) {
    if (!running) return;
    if (!lastNow) lastNow = now;
    const dt = (now - lastNow) / 1000;
    lastNow = now;
    time -= dt;

    if (time <= 0) {
      time = 0;
      updateUI();
      endGame("time");
      return;
    }

    updateUI();
    rafId = requestAnimationFrame(tick);
  }

  function startClock() {
    stopClock();
    lastNow = 0;
    rafId = requestAnimationFrame(tick);
  }

  function startGame() {
    if (anyModalOpen()) return;
    clearPauseTimer();
    stopClock();

    currentDateKey = getLocalDateKey();
    const eff = effectiveMaxFactor();
    const seed = gameMode === "daily" ? dailySeedString(currentDateKey) : null;

    activeDeck = createQuestionDeck({
      mode: gameMode,
      maxFactor: eff,
      selectedTables,
      op: gameMode === "classic" || gameMode === "daily" ? "mul" : operation,
      mastery: masteryMap,
      seed,
    });

    const rk = rankedKey();
    activeGhostCurve = rk && Array.isArray(pbCurves?.[rk]) ? pbCurves[rk] : null;
    currentCurve = [];

    running = true;
    time = INITIAL_TIME;
    points = 0;
    attempts = 0;
    correct = 0;
    streak = 0;
    bestStreak = 0;
    lives = INITIAL_LIVES;
    mistakes = [];
    correctTimes = [];
    roundStartPerf = performance.now();
    roundEndPerf = 0;
    answerStr = "";

    document.body.classList.add("is-playing");
    clearFeedback();
    revengeBadgeEl.classList.remove("show");
    setStageView("play");
    setInputLocked(false);
    newProblem();
    updateUI();
    startClock();
    acquireWakeLock();
  }

  function endGame(reason) {
    running = false;
    stopClock();
    clearPauseTimer();
    setInputLocked(true);
    releaseWakeLock();
    revengeBadgeEl.classList.remove("show");
    document.body.classList.remove("is-playing");

    roundEndPerf = performance.now();
    const elapsedSec = roundStartPerf ? Math.max(0, (roundEndPerf - roundStartPerf) / 1000) : 0;

    let reasonText = "Tiden er ute";
    if (reason === "lives") reasonText = "Mistet alle liv";
    if (reason === "stop") reasonText = "Stoppet";

    const eff = effectiveMaxFactor();
    const accuracy = attempts === 0 ? 0 : Math.round((correct / attempts) * 100);
    const slowestCorrect = computeSlowestCorrectTop3(correctTimes);

    const rk = rankedKey();
    let isNewPb = false;
    let modeTag = "";
    let modePill = "";

    if (gameMode === "daily") {
      modeTag = "Dagens";
      modePill = `Dagens ${fmtDayShort(currentDateKey)}`;
    } else if (gameMode === "weakest") {
      modePill = `Øving • Mine svakeste`;
    } else if (gameMode === "custom") {
      modePill = `Øving • ${opLabel(operation)}`;
    }

    if (rk && attempts > 0 && points > 0) {
      const priorCurve = pbCurves?.[rk];
      const priorCurveBest =
        Array.isArray(priorCurve) && priorCurve.length
          ? Number(priorCurve[priorCurve.length - 1][1]) || 0
          : -1;
      const priorModeBest =
        gameMode === "classic"
          ? Math.max(
              priorCurveBest,
              ...myScoresCache
                .filter((e) => !e.modeTag && Number(e.maxFactor) === maxFactor)
                .map((e) => Number(e.points) || 0)
            )
          : dailyState?.date === currentDateKey
          ? Math.max(priorCurveBest, Number(dailyState.bestPoints) || 0)
          : priorCurveBest;

      if (points > priorModeBest) {
        isNewPb = true;
        if (currentCurve.length > 0) {
          pbCurves = { ...pbCurves, [rk]: currentCurve };
          saveJson(LS_PB_CURVES_KEY, pbCurves);
        }
      }
      if (gameMode === "daily") {
        updateDailyState(currentDateKey, points);
      }
    }

    const entry = normalizeEntry({
      ts: Date.now(),
      points,
      attempts,
      correct,
      accuracy,
      bestStreak,
      maxFactor: eff,
      elapsedSec,
      avgSec: attempts ? elapsedSec / attempts : 0,
      reasonText,
      modeTag,
      mistakes,
      slowestCorrect,
    });

    // Save mastery heatmap immediately (even after stop)
    saveJson(LS_MASTERY_KEY, masteryMap);
    syncModeButtons();
    showSummary(entry, { isNewPb, modePill });

    if (attempts > 0) {
      if (!CLASS_MODE) {
        if (gameMode === "classic" || gameMode === "daily") {
          myScoresCache = saveLocalScore(entry);
          renderMyScores(myScoresCache);
        }
      } else if (gameMode === "classic") {
        // Fairness: ONLY classic multiplication submits to D1 class leaderboards
        (async () => {
          try {
            const profile = getStoredProfile() || (await ensureProfileReady());
            if (profile && profile.playerId) {
              await apiSubmitScore(profile, entry);
            }
          } catch (err) {
            console.warn("Kunne ikke lagre highscore", err);
          } finally {
            refreshMyScores().catch(() => {});
          }
        })();
      }
    } else {
      refreshMyScores().catch(() => {});
    }
  }

  function submitAnswer() {
    if (!running || inputLocked || !currentQuestion) return;

    const raw = isTouchMode() ? answerStr.trim() : answerInput.value.trim();
    if (raw === "") return;

    const userAnswer = Number(raw);
    if (!Number.isFinite(userAnswer)) return;

    const q = currentQuestion;
    const correctAnswer = q.answer;
    const now = performance.now();
    const spent = currentProblemStartPerf ? Math.max(0, (now - currentProblemStartPerf) / 1000) : 0;

    attempts += 1;

    if (userAnswer === correctAnswer) {
      correct += 1;
      masteryMap = updateMastery(masteryMap, { a: q.a, b: q.b, correct: true, sec: spent });
      saveJson(LS_MASTERY_KEY, masteryMap);

      correctTimes.push({ a: q.a, b: q.b, correctAnswer, sec: spent, expr: q.expr });

      const eff = effectiveMaxFactor();
      const bonus = timeBonusPerCorrect(eff);
      time += bonus;
      streak += 1;
      if (streak > bestStreak) bestStreak = streak;

      const stageIndex = stageIndexFromStreak(streak, eff);
      const mult = multiplierFromStageIndex(stageIndex);
      const base = basePointsForProblem(q.a, q.b);
      const gained = base * mult;
      points += gained;

      const elapsedNow = roundStartPerf ? Math.max(0, (now - roundStartPerf) / 1000) : 0;
      currentCurve.push([Number(elapsedNow.toFixed(1)), points]);

      showCorrectFeedback(gained, base, mult, bonus);
      flashAnswerGood();
      haptic(12);
      updateUI();
      newProblem();
      return;
    }

    masteryMap = updateMastery(masteryMap, { a: q.a, b: q.b, correct: false, sec: spent });
    saveJson(LS_MASTERY_KEY, masteryMap);

    mistakes.push({ a: q.a, b: q.b, userAnswer, correctAnswer, expr: q.expr });
    if (activeDeck) activeDeck.scheduleRevenge(q);

    lives -= 1;
    streak = 0;
    showWrongFeedback(correctAnswer);
    haptic([20, 40, 20]);
    setInputLocked(true);

    if (lives <= 0) {
      lives = 0;
      updateUI();
      pauseTimerId = setTimeout(() => {
        if (running) endGame("lives");
      }, WRONG_PAUSE_MS);
      return;
    }

    updateUI();
    pauseTimerId = setTimeout(() => {
      if (!running) return;
      clearFeedback();
      setInputLocked(false);
      newProblem();
    }, WRONG_PAUSE_MS);
  }

  // ========= Instant Touch Keypad Helpers =========
  function addDigit(d) {
    if (!running || inputLocked) return;
    if (answerStr.length >= 4) return;
    if (answerStr === "0") answerStr = d;
    else answerStr += d;
    syncAnswerDisplay();
  }

  function removeLastDigit() {
    if (!running || inputLocked) return;
    answerStr = answerStr.slice(0, -1);
    syncAnswerDisplay();
  }

  function clearAnswer() {
    if (!running || inputLocked) return;
    answerStr = "";
    syncAnswerDisplay();
  }

  function bindInstantKey(el, onPress) {
    let pressTimer = null;
    const release = () => {
      if (pressTimer) {
        clearTimeout(pressTimer);
        pressTimer = null;
      }
      el.classList.remove("pressed");
    };
    el.addEventListener("pointerdown", (e) => {
      if (el.disabled || !running || inputLocked) return;
      e.preventDefault();
      el.classList.add("pressed");
      if (pressTimer) clearTimeout(pressTimer);
      pressTimer = setTimeout(release, 140);
      onPress(e);
    });
    el.addEventListener("pointerup", release);
    el.addEventListener("pointercancel", release);
    el.addEventListener("pointerleave", release);
    el.addEventListener("keydown", (e) => {
      if (el.disabled || !running || inputLocked) return;
      if (e.key === "Enter" || e.code === "Space") {
        e.preventDefault();
        onPress(e);
      }
    });
  }

  function attachHoldClear(el) {
    let holdTimer = null;
    const end = () => {
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
      el.classList.remove("pressed");
    };
    el.addEventListener("pointerdown", (e) => {
      if (inputLocked || !running) return;
      e.preventDefault();
      el.classList.add("pressed");
      removeLastDigit();
      haptic(8);
      if (holdTimer) clearTimeout(holdTimer);
      holdTimer = setTimeout(() => {
        holdTimer = null;
        clearAnswer();
        haptic(18);
      }, 420);
    });
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    el.addEventListener("pointerleave", end);
    el.addEventListener("keydown", (e) => {
      if (inputLocked || !running) return;
      if (e.key === "Backspace" || e.key === "Enter" || e.code === "Space") {
        e.preventDefault();
        removeLastDigit();
      }
    });
  }

  // ========= Events =========
  [
    { el: d5, n: 5 },
    { el: d10, n: 10 },
    { el: d12, n: 12 },
  ].forEach(({ el, n }) => {
    el.addEventListener("click", () => {
      if (!running) setClassicDifficulty(n);
    });
  });

  dDaily.addEventListener("click", () => {
    if (!running) setDailyMode();
  });

  quickWeakBtn.addEventListener("click", () => {
    if (running) return;
    if (quickWeakBtn.dataset.action === "weakest") {
      gameMode = "weakest";
      operation = "mul";
      syncModeButtons();
      startGame();
    } else {
      openHeatmapModal();
    }
  });

  summaryBackBtn.addEventListener("click", goToStart);
  brandHomeBtn.addEventListener("click", () => {
    if (running) return;
    closeHeatmapModal();
    closeCustomizeModal();
    closeOthersModal();
    myScoresModal.classList.remove("open");
    if (profileModal.classList.contains("open") && profileCanClose) {
      closeProfileModal(null);
    }
    goToStart();
  });

  startBtn.addEventListener("click", startGame);
  playAgainBtn.addEventListener("click", startGame);
  stopBtn.addEventListener("click", () => {
    if (running) endGame("stop");
  });
  mobileStopBtn.addEventListener("click", () => {
    if (running) endGame("stop");
  });

  keypadKeys.forEach((btn) => {
    bindInstantKey(btn, () => {
      addDigit(btn.dataset.digit);
      haptic(8);
    });
  });
  attachHoldClear(backspaceKey);
  attachHoldClear(answerDisplayEl);
  bindInstantKey(answerBtn, () => {
    submitAnswer();
  });

  answerInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.code === "Space") {
      e.preventDefault();
      submitAnswer();
    }
  });
  answerInput.addEventListener("input", () => {
    answerInput.value = answerInput.value.replace(/[^\d]/g, "").slice(0, 4);
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) releaseWakeLock();
    else if (running) acquireWakeLock();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (heatmapModal.classList.contains("open")) closeHeatmapModal();
      else if (customizeModal.classList.contains("open")) closeCustomizeModal();
      else if (othersModal.classList.contains("open")) closeOthersModal();
      else if (myScoresModal.classList.contains("open")) myScoresModal.classList.remove("open");
      else if (profileModal.classList.contains("open") && profileCanClose) closeProfileModal(null);
      else if (!running && viewSummary.classList.contains("active")) goToStart();
      return;
    }

    if (!running && !anyModalOpen() && (e.key === "Enter" || e.code === "Space")) {
      const tag = (e.target && e.target.tagName) || "";
      if (tag === "BUTTON" || tag === "A" || tag === "INPUT" || tag === "SELECT") return;
      e.preventDefault();
      startGame();
    }
  });

  // Heatmap modal events
  openHeatmapBtn.addEventListener("click", openHeatmapModal);
  summaryHeatmapBtn.addEventListener("click", openHeatmapModal);
  closeHeatmapBtn.addEventListener("click", closeHeatmapModal);
  heatmapModal.addEventListener("click", (e) => {
    if (e.target === heatmapModal) closeHeatmapModal();
  });
  resetHeatmapBtn.addEventListener("click", () => {
    if (!confirm("Nullstille hele ferdighetskartet?")) return;
    masteryMap = {};
    saveJson(LS_MASTERY_KEY, masteryMap);
    selectedHeatmapCell = null;
    heatmapDetailEl.textContent = "Ferdighetskartet er nullstilt.";
    renderHeatmap();
    syncModeButtons();
  });
  trainWeakestBtn.addEventListener("click", () => {
    closeHeatmapModal();
    gameMode = "weakest";
    operation = "mul";
    syncModeButtons();
    startGame();
  });

  // Customize modal events
  openCustomizeBtn.addEventListener("click", openCustomizeModal);
  closeCustomizeBtn.addEventListener("click", closeCustomizeModal);
  customizeModal.addEventListener("click", (e) => {
    if (e.target === customizeModal) closeCustomizeModal();
  });
  opMulBtn.addEventListener("click", () => {
    draftOp = "mul";
    syncCustomizeUI();
  });
  opMissingBtn.addEventListener("click", () => {
    draftOp = "missing";
    syncCustomizeUI();
  });
  opDivBtn.addEventListener("click", () => {
    draftOp = "div";
    syncCustomizeUI();
  });
  preset1to10.addEventListener("click", () => {
    draftTables = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    syncCustomizeUI();
  });
  presetHard.addEventListener("click", () => {
    draftTables = new Set([6, 7, 8, 9]);
    syncCustomizeUI();
  });
  presetWeakest.addEventListener("click", () => {
    closeCustomizeModal();
    gameMode = "weakest";
    operation = draftOp;
    syncModeButtons();
    startGame();
  });
  resetClassicBtn.addEventListener("click", () => {
    closeCustomizeModal();
    setClassicDifficulty(10);
  });
  startCustomBtn.addEventListener("click", () => {
    if (draftTables.size === 0) return;
    selectedTables = Array.from(draftTables).sort((x, y) => x - y);
    operation = draftOp;
    gameMode = "custom";
    closeCustomizeModal();
    syncModeButtons();
    startGame();
  });

  // Player switcher
  playerChip.addEventListener("click", async () => {
    if (running) return;
    await openProfileModal(true);
    updatePlayerChip();
    refreshMyScores().catch(() => {});
  });

  profileForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const name = profileNameInput.value.trim().slice(0, 40);
    const className = profileClassSelect.value.trim().slice(0, 40);
    if (!name || !className) return;

    const existing = getStoredProfile();
    const sameIdentity =
      existing &&
      existing.playerId &&
      existing.name.trim().toLowerCase() === name.toLowerCase() &&
      existing.className.trim().toUpperCase() === className.toUpperCase();

    const next = {
      playerId: sameIdentity ? existing.playerId : makePlayerId(),
      name,
      className,
    };
    saveProfile(next);
    updatePlayerChip();
    closeProfileModal(next);
  });

  profileCloseBtn.addEventListener("click", () => {
    if (profileCanClose) closeProfileModal(null);
  });
  profileModal.addEventListener("click", (e) => {
    if (e.target === profileModal && profileCanClose) closeProfileModal(null);
  });

  // My scores modal (mobile)
  mobileMyScoresBtn.addEventListener("click", () => {
    myScoresModal.classList.add("open");
    refreshMyScores().catch(() => {});
  });
  summaryMyScoresBtn.addEventListener("click", () => {
    myScoresModal.classList.add("open");
    refreshMyScores().catch(() => {});
  });
  closeMyScoresBtn.addEventListener("click", () => myScoresModal.classList.remove("open"));
  myScoresModal.addEventListener("click", (e) => {
    if (e.target === myScoresModal) myScoresModal.classList.remove("open");
  });

  // Others modal
  [openOthersBtn, cardOthersBtn, summaryOthersBtn, mobileOthersBtn].forEach((btn) => {
    if (btn) btn.addEventListener("click", openOthersModal);
  });
  closeOthersBtn.addEventListener("click", closeOthersModal);
  othersCloseFooterBtn.addEventListener("click", closeOthersModal);
  othersModal.addEventListener("click", (e) => {
    if (e.target === othersModal) closeOthersModal();
  });
  othersTabClass.addEventListener("click", () => {
    othersView = "class";
    loadOthersScores();
  });
  othersTabGlobal.addEventListener("click", () => {
    othersView = "global";
    loadOthersScores();
  });

  // Clear local highscores (public mode)
  [clearLocalScoresBtn, clearLocalScoresMobileBtn].forEach((btn) => {
    if (!btn) return;
    btn.addEventListener("click", () => {
      if (CLASS_MODE || running) return;
      if (!confirm("Slette alle lokalt lagrede highscores?")) return;
      clearLocalScores();
    });
  });

  // Resize / pointer changes
  window.addEventListener("resize", syncTouchClass);
  if (isTouchQuery && typeof isTouchQuery.addEventListener === "function") {
    isTouchQuery.addEventListener("change", syncTouchClass);
  }

  // ========= Init =========
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  document.getElementById("footerCopy").textContent = `© ${new Date().getFullYear()} Kristian Arntsen`;
  buildTablePicker();
  syncTouchClass();
  setClassicDifficulty(10);
  setStageView("idle");
  updateUI();

  if (CLASS_MODE) {
    document.title = "1-minutts gangetrening — Klasse";
    const brandSub = document.querySelector(".brandSub");
    if (brandSub) brandSub.textContent = "Klassemodus • toppliste";
    if (myScoresSubEl) myScoresSubEl.textContent = "Dine topp 10 • klikk på en runde for oppsummering";
    updatePlayerChip();
    startBtn.disabled = true;
    (async () => {
      try {
        await ensureProfileReady();
      } catch {}
      startBtn.disabled = false;
      refreshMyScores().catch(() => {});
    })();
  } else {
    if (myScoresSubEl) myScoresSubEl.textContent = "Lagres lokalt i denne nettleseren • klikk på en runde for oppsummering";
    startBtn.disabled = false;
    refreshMyScores().catch(() => {});
  }
})();
