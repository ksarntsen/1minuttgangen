(() => {
  const CLASS_MODE = document.documentElement.dataset.mode === "class";
  const LS_PROFILE_KEY = "multTrainerProfileV1";
  const LS_LOCAL_SCORES_KEY = "multTrainerLocalScoresV1";
  const MAX_SCORES = 10;
  const WRONG_PAUSE_MS = 1300;
  const INITIAL_TIME = 60.0;
  const INITIAL_LIVES = 3;

  // Detect touch-first devices for single-screen numpad mode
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
  let a = 0;
  let b = 0;
  let maxFactor = 10;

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
  let othersView = "class";
  let profileCanClose = false;
  let profileResolver = null;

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

  // ========= Exact Scoring Rules (preserved) =========
  function timeBonusPerCorrect() {
    if (maxFactor <= 5) return 0.4;
    if (maxFactor <= 10) return 0.5;
    return 0.75;
  }

  function fmtBonus(x) {
    return String(x).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  }

  function fmtSec(x) {
    return Number(x).toFixed(1);
  }

  function maxStageForDifficulty() {
    if (maxFactor <= 5) return 1;
    if (maxFactor <= 10) return 2;
    return 3;
  }

  function stageIndexFromStreak(s) {
    let idx = 0;
    if (s >= 15) idx = 3;
    else if (s >= 10) idx = 2;
    else if (s >= 5) idx = 1;
    else idx = 0;
    return Math.min(idx, maxStageForDifficulty());
  }

  function stageStart(i) {
    return [0, 5, 10, 15][i] ?? 0;
  }

  function stageSpan() {
    return 5;
  }

  function multiplierFromStageIndex(i) {
    if (i === 3) return 5;
    return i + 1;
  }

  function classForStage(i) {
    if (i === 0) return "stage1";
    if (i === 1) return "stage2";
    if (i === 2) return "stage3";
    return "max";
  }

  function nextThreshold(s) {
    const cap = maxStageForDifficulty();
    if (cap === 1) return 5;
    if (cap === 2) return s < 5 ? 5 : 10;
    if (s < 5) return 5;
    if (s < 10) return 10;
    if (s < 15) return 15;
    return 20;
  }

  function factorWeight(x) {
    if (x === 10) return 0;
    if (x <= 2) return 0;
    if (x <= 5) return 1;
    if (x <= 7) return 2;
    if (x <= 9) return 3;
    if (x === 11) return 4;
    if (x === 12) return 6;
    return 4;
  }

  function basePointsForProblem(x, y) {
    const hasTen = x === 10 || y === 10;
    const w = factorWeight(x) + factorWeight(y);
    let base = 1 + Math.floor(w / 2);
    const product = x * y;
    if (!hasTen && product >= 80) base += 1;
    return base;
  }

  function computeSlowestCorrectTop3(list) {
    if (!Array.isArray(list) || list.length === 0) return [];
    return list
      .slice()
      .filter((x) => x && Number.isFinite(x.sec) && x.sec >= 0)
      .sort((p, q) => q.sec - p.sec)
      .slice(0, 3);
  }

  // ========= Normalization & Formatting =========
  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function fmtDate(ts) {
    const d = new Date(ts);
    return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${String(d.getFullYear()).slice(-2)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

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
      }));

    if (!safe.avgSec && safe.attempts > 0 && safe.elapsedSec > 0) {
      safe.avgSec = safe.elapsedSec / safe.attempts;
    }
    if (!safe.accuracy && safe.attempts > 0) {
      safe.accuracy = Math.round((safe.correct / safe.attempts) * 100);
    }
    return safe;
  }

  // ========= Profile Storage =========
  function getStoredProfile() {
    try {
      const raw = localStorage.getItem(LS_PROFILE_KEY);
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== "object") return null;
      return {
        playerId: String(obj.playerId || ""),
        name: String(obj.name || ""),
        className: String(obj.className || ""),
      };
    } catch {
      return null;
    }
  }

  function saveProfile(p) {
    try {
      localStorage.setItem(LS_PROFILE_KEY, JSON.stringify(p));
    } catch {}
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

  const ruleBonusEl = document.getElementById("ruleBonus");
  const ruleMaxComboEl = document.getElementById("ruleMaxCombo");

  const d5 = document.getElementById("d5");
  const d10 = document.getElementById("d10");
  const d12 = document.getElementById("d12");
  const sd5 = document.getElementById("sd5");
  const sd10 = document.getElementById("sd10");
  const sd12 = document.getElementById("sd12");
  const diffButtons = [
    { n: 5, el: d5 },
    { n: 10, el: d10 },
    { n: 12, el: d12 },
    { n: 5, el: sd5 },
    { n: 10, el: sd10 },
    { n: 12, el: sd12 },
  ];

  const startBtn = document.getElementById("startBtn");
  const playAgainBtn = document.getElementById("playAgainBtn");
  const stopBtn = document.getElementById("stopBtn");
  const mobileStopBtn = document.getElementById("mobileStopBtn");

  const equationWrapEl = document.getElementById("equationWrap");
  const problemTextEl = document.getElementById("problemText");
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

  // ========= Views & Modals =========
  function setStageView(name) {
    viewIdle.classList.toggle("active", name === "idle");
    viewPlay.classList.toggle("active", name === "play");
    viewSummary.classList.toggle("active", name === "summary");
  }

  function anyModalOpen() {
    return (
      profileModal.classList.contains("open") ||
      myScoresModal.classList.contains("open") ||
      othersModal.classList.contains("open")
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

  // ========= Difficulty & HUD =========
  function setDifficulty(n) {
    maxFactor = n;
    for (const item of diffButtons) {
      item.el.classList.toggle("active", item.n === n);
    }
    ruleBonusEl.textContent = `+${fmtBonus(timeBonusPerCorrect())}s per riktig`;
    const maxMult = multiplierFromStageIndex(maxStageForDifficulty());
    ruleMaxComboEl.textContent = `Maks kombo x${maxMult}`;
    updateComboMeter();
  }

  function updateHearts() {
    const nodes = heartsEl.querySelectorAll(".heartSvg");
    nodes.forEach((n, idx) => {
      n.classList.toggle("off", idx + 1 > lives);
    });
    heartsEl.setAttribute("aria-label", `${lives} liv igjen`);
  }

  function updateComboMeter() {
    const cap = maxStageForDifficulty();
    const stageIndex = stageIndexFromStreak(streak);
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
      const next = nextThreshold(streak);
      const capped = (cap === 1 && streak >= 5) || (cap === 2 && streak >= 10);
      comboNoteEl.textContent = capped ? "MAX" : `→ ${next}`;
    }

    comboFillEl.style.transform = `scaleX(${ratio})`;
  }

  function updateUI() {
    timeLeftEl.textContent = time.toFixed(1);
    pointsEl.textContent = String(points);
    streakEl.textContent = String(streak);

    const urgent = running && time <= 10;
    timeWrapEl.classList.toggle("urgent", urgent);
    timeBarEl.classList.toggle("urgent", urgent);

    const ratio = Math.max(0, Math.min(1, time / INITIAL_TIME));
    timeBarEl.style.transform = `scaleX(${ratio})`;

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

  function showCorrectFeedback(gained, base, mult, bonus) {
    const bonusTxt = `+${fmtBonus(bonus)}s`;
    const multTxt = mult > 1 ? ` (${base}×${mult})` : "";
    feedbackAreaEl.innerHTML = "";
    const pill = document.createElement("div");
    pill.className = "feedbackPill good";
    pill.textContent = `Riktig! +${gained}${multTxt} • ${bonusTxt}`;
    feedbackAreaEl.appendChild(pill);

    // Floating pop badge above equation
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
    sub.textContent = "−1 liv • streaken nullstilles";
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
    badge.className = "pillBadge";
    badge.textContent = `1–${entry.maxFactor}`;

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

  // ========= Summary Rendering =========
  function showSummary(data, opts = {}) {
    const isHistorical = Boolean(opts.isHistorical);
    const isNewPb = Boolean(opts.isNewPb);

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
    summaryReasonEl.textContent = String(data.reasonText || (isHistorical ? fmtDate(data.ts) : ""));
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

    // Slowest 3
    slowListEl.innerHTML = "";
    const slow = Array.isArray(data.slowestCorrect) ? data.slowestCorrect : [];
    if (slow.length === 0) {
      slowEmptyEl.style.display = "block";
    } else {
      slowEmptyEl.style.display = "none";
      slow.forEach((s) => {
        const li = document.createElement("li");
        const eq = document.createElement("span");
        eq.textContent = `${s.a} × ${s.b} = ${s.correctAnswer}`;
        const tm = document.createElement("span");
        tm.className = "rightMeta";
        tm.textContent = `${fmtSec(s.sec)}s`;
        li.appendChild(eq);
        li.appendChild(tm);
        slowListEl.appendChild(li);
      });
    }

    // Mistakes
    mistakesListEl.innerHTML = "";
    const list = Array.isArray(data.mistakes) ? data.mistakes : [];
    if (list.length === 0) {
      mistakesEmptyEl.style.display = "block";
    } else {
      mistakesEmptyEl.style.display = "none";
      list.forEach((m) => {
        const li = document.createElement("li");
        const eq = document.createElement("span");
        eq.textContent = `${m.a} × ${m.b} = ${m.correctAnswer}`;
        const yours = document.createElement("span");
        yours.className = "rightMeta";
        yours.textContent = `Du svarte ${m.userAnswer}`;
        li.appendChild(eq);
        li.appendChild(yours);
        mistakesListEl.appendChild(li);
      });
    }

    if (isHistorical) {
      setDifficulty(maxFactorLocal);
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

  function rand1toMax() {
    return Math.floor(Math.random() * maxFactor) + 1;
  }

  function newProblem() {
    a = rand1toMax();
    b = rand1toMax();
    problemTextEl.textContent = `${a} × ${b} =`;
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

    document.body.classList.remove("is-playing");

    roundEndPerf = performance.now();
    const elapsedSec = roundStartPerf ? Math.max(0, (roundEndPerf - roundStartPerf) / 1000) : 0;

    let reasonText = "Tiden er ute";
    if (reason === "lives") reasonText = "Mistet alle liv";
    if (reason === "stop") reasonText = "Stoppet";

    const accuracy = attempts === 0 ? 0 : Math.round((correct / attempts) * 100);
    const slowestCorrect = computeSlowestCorrectTop3(correctTimes);

    const prevBest = myScoresCache.length
      ? Math.max(...myScoresCache.map((e) => Number(e.points) || 0))
      : -1;
    const isNewPb = attempts > 0 && points > 0 && points > prevBest;

    const entry = normalizeEntry({
      ts: Date.now(),
      points,
      attempts,
      correct,
      accuracy,
      bestStreak,
      maxFactor,
      elapsedSec,
      avgSec: attempts ? elapsedSec / attempts : 0,
      reasonText,
      mistakes,
      slowestCorrect,
    });

    showSummary(entry, { isNewPb });

    if (attempts > 0) {
      if (!CLASS_MODE) {
        myScoresCache = saveLocalScore(entry);
        renderMyScores(myScoresCache);
      } else {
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
    if (!running || inputLocked) return;

    const raw = isTouchMode() ? answerStr.trim() : answerInput.value.trim();
    if (raw === "") return;

    const userAnswer = Number(raw);
    if (!Number.isFinite(userAnswer)) return;

    const correctAnswer = a * b;
    attempts += 1;

    if (userAnswer === correctAnswer) {
      correct += 1;
      const now = performance.now();
      const spent = currentProblemStartPerf
        ? Math.max(0, (now - currentProblemStartPerf) / 1000)
        : 0;
      correctTimes.push({ a, b, correctAnswer, sec: spent });

      const bonus = timeBonusPerCorrect();
      time += bonus;
      streak += 1;
      if (streak > bestStreak) bestStreak = streak;

      const stageIndex = stageIndexFromStreak(streak);
      const mult = multiplierFromStageIndex(stageIndex);
      const base = basePointsForProblem(a, b);
      const gained = base * mult;
      points += gained;

      showCorrectFeedback(gained, base, mult, bonus);
      flashAnswerGood();
      haptic(12);
      updateUI();
      newProblem();
      return;
    }

    mistakes.push({ a, b, userAnswer, correctAnswer });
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

  // ========= Touch Keypad Helpers =========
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
  for (const item of diffButtons) {
    item.el.addEventListener("click", () => {
      if (!running) setDifficulty(item.n);
    });
  }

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

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      releaseWakeLock();
    } else if (running) {
      acquireWakeLock();
    }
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

  // Global keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (othersModal.classList.contains("open")) {
        closeOthersModal();
      } else if (myScoresModal.classList.contains("open")) {
        myScoresModal.classList.remove("open");
      } else if (profileModal.classList.contains("open") && profileCanClose) {
        closeProfileModal(null);
      }
      return;
    }

    if (!running && !anyModalOpen() && (e.key === "Enter" || e.code === "Space")) {
      const tag = (e.target && e.target.tagName) || "";
      if (tag === "BUTTON" || tag === "A" || tag === "INPUT" || tag === "SELECT") return;
      e.preventDefault();
      startGame();
    }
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
  syncTouchClass();
  setDifficulty(10);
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
