// Pure game logic, question deck, mastery heatmap, and PB ghost helpers.

export function hashSeed(str) {
  let h = 0x811c9dc5;
  const s = String(str ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function getLocalDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function dailySeedString(dateKey) {
  return `daily|${dateKey}|10|mul`;
}

// ========= Scoring & Combo Rules (exact parity with v1) =========
export function timeBonusPerCorrect(maxFactor) {
  if (maxFactor <= 5) return 0.4;
  if (maxFactor <= 10) return 0.5;
  return 0.75;
}

export function maxStageForDifficulty(maxFactor) {
  if (maxFactor <= 5) return 1;
  if (maxFactor <= 10) return 2;
  return 3;
}

export function stageIndexFromStreak(streak, maxFactor) {
  let idx = 0;
  if (streak >= 15) idx = 3;
  else if (streak >= 10) idx = 2;
  else if (streak >= 5) idx = 1;
  else idx = 0;
  return Math.min(idx, maxStageForDifficulty(maxFactor));
}

export function stageStart(i) {
  return [0, 5, 10, 15][i] ?? 0;
}

export function stageSpan() {
  return 5;
}

export function multiplierFromStageIndex(i) {
  if (i === 3) return 5;
  return i + 1;
}

export function classForStage(i) {
  if (i === 0) return "stage1";
  if (i === 1) return "stage2";
  if (i === 2) return "stage3";
  return "max";
}

export function nextThreshold(streak, maxFactor) {
  const cap = maxStageForDifficulty(maxFactor);
  if (cap === 1) return 5;
  if (cap === 2) return streak < 5 ? 5 : 10;
  if (streak < 5) return 5;
  if (streak < 10) return 10;
  if (streak < 15) return 15;
  return 20;
}

export function factorWeight(x) {
  if (x === 10) return 0;
  if (x <= 2) return 0;
  if (x <= 5) return 1;
  if (x <= 7) return 2;
  if (x <= 9) return 3;
  if (x === 11) return 4;
  if (x === 12) return 6;
  return 4;
}

export function basePointsForProblem(a, b) {
  const hasTen = a === 10 || b === 10;
  const w = factorWeight(a) + factorWeight(b);
  let base = 1 + Math.floor(w / 2);
  const product = a * b;
  if (!hasTen && product >= 80) base += 1;
  return base;
}

// ========= 12x12 Mastery Heatmap =========
export const CLASSIC_TRICKY_FACTS = [
  [6, 7],
  [6, 8],
  [6, 9],
  [7, 8],
  [7, 9],
  [8, 9],
  [4, 7],
  [4, 8],
  [3, 8],
  [6, 6],
  [7, 7],
  [8, 8],
];

export function canonicalFactKey(a, b) {
  const x = Number(a);
  const y = Number(b);
  return x <= y ? `${x}x${y}` : `${y}x${x}`;
}

export function updateMastery(masteryMap, { a, b, correct, sec, now = Date.now() }) {
  const key = canonicalFactKey(a, b);
  const prev = (masteryMap && masteryMap[key]) || {
    seen: 0,
    correct: 0,
    wrong: 0,
    ewmaSec: null,
    lastSeen: 0,
    lastWrong: 0,
    streakGood: 0,
  };

  const next = {
    seen: prev.seen + 1,
    correct: prev.correct + (correct ? 1 : 0),
    wrong: prev.wrong + (correct ? 0 : 1),
    ewmaSec: prev.ewmaSec,
    lastSeen: now,
    lastWrong: correct ? prev.lastWrong : now,
    streakGood: correct ? prev.streakGood + 1 : 0,
  };

  if (correct && Number.isFinite(sec) && sec >= 0) {
    const clampedSec = Math.min(sec, 30);
    next.ewmaSec =
      prev.ewmaSec === null || !Number.isFinite(prev.ewmaSec)
        ? clampedSec
        : 0.65 * prev.ewmaSec + 0.35 * clampedSec;
  }

  return { ...(masteryMap || {}), [key]: next };
}

export function classifyMastery(stat) {
  if (!stat || !stat.seen) return "unseen";
  const acc = stat.correct / stat.seen;
  if (
    acc < 0.75 ||
    (stat.ewmaSec !== null && Number.isFinite(stat.ewmaSec) && stat.ewmaSec > 3.5) ||
    (stat.wrong > 0 && stat.streakGood < 2)
  ) {
    return "weak";
  }
  if (
    stat.seen >= 2 &&
    acc >= 0.85 &&
    stat.ewmaSec !== null &&
    Number.isFinite(stat.ewmaSec) &&
    stat.ewmaSec <= 1.8
  ) {
    return "mastered";
  }
  return "learning";
}

export function getMasterySummary(masteryMap, max = 12) {
  let total = 0;
  let seen = 0;
  let mastered = 0;
  let learning = 0;
  let weak = 0;
  for (let a = 1; a <= max; a++) {
    for (let b = a; b <= max; b++) {
      total += 1;
      const status = classifyMastery(masteryMap?.[canonicalFactKey(a, b)]);
      if (status === "mastered") {
        seen += 1;
        mastered += 1;
      } else if (status === "learning") {
        seen += 1;
        learning += 1;
      } else if (status === "weak") {
        seen += 1;
        weak += 1;
      }
    }
  }
  return { total, seen, mastered, learning, weak };
}

export function getWeakestFacts(masteryMap, limit = 12) {
  const candidates = [];
  const used = new Set();

  for (let a = 1; a <= 12; a++) {
    for (let b = a; b <= 12; b++) {
      const key = canonicalFactKey(a, b);
      const stat = masteryMap?.[key];
      if (!stat || !stat.seen) continue;
      const status = classifyMastery(stat);
      if (status === "mastered") continue;
      const wrongRate = stat.wrong / stat.seen;
      const secScore = stat.ewmaSec !== null && Number.isFinite(stat.ewmaSec) ? stat.ewmaSec : 2.5;
      const score = (status === "weak" ? 10 : 0) + wrongRate * 4 + secScore;
      candidates.push({ a, b, status, score });
      used.add(key);
    }
  }

  candidates.sort((x, y) => y.score - x.score);
  const out = candidates.slice(0, limit);

  if (out.length < 6) {
    for (const [a, b] of CLASSIC_TRICKY_FACTS) {
      if (out.length >= Math.min(limit, 12)) break;
      const key = canonicalFactKey(a, b);
      if (used.has(key)) continue;
      used.add(key);
      out.push({ a, b, status: "learning", score: 1 });
    }
  }

  return out;
}

// ========= Question Formatting & Smart Deck =========
export function formatQuestion(a, b, op = "mul", isRevenge = false) {
  if (op === "missing") {
    return {
      a,
      b,
      op: "missing",
      answer: b,
      leftText: `${a} ×`,
      rightText: `= ${a * b}`,
      expr: `${a} × ${b} = ${a * b}`,
      isRevenge,
    };
  }
  if (op === "div") {
    return {
      a,
      b,
      op: "div",
      answer: b,
      leftText: `${a * b} ÷ ${a} =`,
      rightText: "",
      expr: `${a * b} ÷ ${a} = ${b}`,
      isRevenge,
    };
  }
  return {
    a,
    b,
    op: "mul",
    answer: a * b,
    leftText: `${a} × ${b} =`,
    rightText: "",
    expr: `${a} × ${b} = ${a * b}`,
    isRevenge,
  };
}

function buildWeightedPool({ mode, maxFactor, selectedTables, op, mastery }) {
  const pool = [];

  if (mode === "weakest") {
    const facts = getWeakestFacts(mastery, 12);
    for (const f of facts) {
      pool.push({
        a: f.a,
        b: f.b,
        op,
        swapAllowed: true,
        weight: f.status === "weak" ? 3 : 1.5,
      });
    }
    return pool;
  }

  if (mode === "custom") {
    const tables = Array.isArray(selectedTables) && selectedTables.length
      ? selectedTables.filter((n) => Number.isFinite(n) && n >= 1 && n <= 12)
      : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const maxOther = tables.some((n) => n > 10) ? 12 : 10;
    const trivialW = (n) => (n === 1 || n === 10 ? 0.45 : 1.0);
    for (const t of tables) {
      for (let b = 1; b <= maxOther; b++) {
        pool.push({
          a: t,
          b,
          op,
          swapAllowed: op === "mul",
          weight: trivialW(b),
        });
      }
    }
    return pool;
  }

  // classic / daily
  const cap = Math.max(1, Math.min(12, Math.trunc(maxFactor) || 10));
  const wFactor = (n) => (n === 1 || n === 10 ? 0.35 : 1.0);
  for (let a = 1; a <= cap; a++) {
    for (let b = 1; b <= cap; b++) {
      pool.push({
        a,
        b,
        op: "mul",
        swapAllowed: false,
        weight: wFactor(a) * wFactor(b),
      });
    }
  }
  return pool;
}

export function createQuestionDeck({
  mode = "classic",
  maxFactor = 10,
  selectedTables = [],
  op = "mul",
  mastery = {},
  seed = null,
} = {}) {
  const rng = seed !== null && seed !== undefined ? mulberry32(hashSeed(seed)) : Math.random;
  const effectiveOp = mode === "classic" || mode === "daily" ? "mul" : op;
  const pool = buildWeightedPool({
    mode,
    maxFactor,
    selectedTables,
    op: effectiveOp,
    mastery,
  });

  const totalWeight = pool.reduce((sum, item) => sum + item.weight, 0);
  const uniqueCanonical = new Set(pool.map((p) => canonicalFactKey(p.a, p.b))).size;
  const recent = [];
  const revengeQueue = [];

  function drawWeighted() {
    let r = rng() * totalWeight;
    for (let i = 0; i < pool.length; i++) {
      r -= pool[i].weight;
      if (r <= 0) return pool[i];
    }
    return pool[pool.length - 1];
  }

  function recordRecent(key) {
    recent.push(key);
    if (recent.length > 2) recent.shift();
  }

  function scheduleRevenge(question) {
    if (mode === "daily" || !question) return;
    const key = canonicalFactKey(question.a, question.b);
    if (revengeQueue.some((item) => item.key === key)) return;
    revengeQueue.push({
      key,
      a: question.a,
      b: question.b,
      op: question.op || effectiveOp,
      countdown: 3 + Math.floor(rng() * 3), // 3..5 questions later
    });
  }

  function next() {
    const lastKey = recent.length ? recent[recent.length - 1] : null;

    if (mode !== "daily" && revengeQueue.length > 0) {
      for (const item of revengeQueue) {
        item.countdown -= 1;
      }
      const readyIdx = revengeQueue.findIndex(
        (item) => item.countdown <= 0 && item.key !== lastKey
      );
      if (readyIdx !== -1) {
        const [item] = revengeQueue.splice(readyIdx, 1);
        let qa = item.a;
        let qb = item.b;
        if (item.op === "mul" && rng() < 0.5) {
          qa = item.b;
          qb = item.a;
        }
        recordRecent(item.key);
        return formatQuestion(qa, qb, item.op, true);
      }
    }

    let picked = drawWeighted();
    for (let attempt = 0; attempt < 24; attempt++) {
      const key = canonicalFactKey(picked.a, picked.b);
      const isLast = key === lastKey;
      const isRecent2 = uniqueCanonical >= 4 && recent.includes(key);
      if (!isLast && !isRecent2) break;
      picked = drawWeighted();
    }

    let qa = picked.a;
    let qb = picked.b;
    if (picked.swapAllowed && rng() < 0.5) {
      qa = picked.b;
      qb = picked.a;
    }

    recordRecent(canonicalFactKey(qa, qb));
    return formatQuestion(qa, qb, picked.op, false);
  }

  return { next, scheduleRevenge };
}

// ========= Personal-Best Ghost Interpolation =========
export function interpolateGhostScore(samples, elapsedSec) {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  const tNow = Number(elapsedSec);
  if (!Number.isFinite(tNow) || tNow <= 0) return 0;

  const getT = (s) => (Array.isArray(s) ? Number(s[0]) : Number(s?.t));
  const getP = (s) => (Array.isArray(s) ? Number(s[1]) : Number(s?.p));

  const firstT = getT(samples[0]);
  if (tNow < firstT) return 0;

  for (let i = 0; i < samples.length - 1; i++) {
    const t0 = getT(samples[i]);
    const p0 = getP(samples[i]);
    const t1 = getT(samples[i + 1]);
    const p1 = getP(samples[i + 1]);
    if (tNow === t0) return Math.round(p0);
    if (tNow > t0 && tNow <= t1) {
      if (t1 === t0) return Math.round(p1);
      const ratio = (tNow - t0) / (t1 - t0);
      return Math.round(p0 + (p1 - p0) * ratio);
    }
  }

  return Math.round(getP(samples[samples.length - 1]));
}
