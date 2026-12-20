import test from "node:test";
import assert from "node:assert/strict";
import {
  basePointsForProblem,
  canonicalFactKey,
  classifyMastery,
  createQuestionDeck,
  dailySeedString,
  factorWeight,
  formatQuestion,
  getMasterySummary,
  getWeakestFacts,
  interpolateGhostScore,
  stageIndexFromStreak,
  timeBonusPerCorrect,
  updateMastery,
} from "../public/engine.js";

test("scoring helpers preserve exact v1 formulas", () => {
  assert.equal(timeBonusPerCorrect(5), 0.4);
  assert.equal(timeBonusPerCorrect(10), 0.5);
  assert.equal(timeBonusPerCorrect(12), 0.75);

  assert.equal(factorWeight(10), 0);
  assert.equal(factorWeight(2), 0);
  assert.equal(factorWeight(5), 1);
  assert.equal(factorWeight(7), 2);
  assert.equal(factorWeight(9), 3);
  assert.equal(factorWeight(11), 4);
  assert.equal(factorWeight(12), 6);

  assert.equal(basePointsForProblem(1, 2), 1);
  assert.equal(basePointsForProblem(7, 8), 3);
  assert.equal(basePointsForProblem(9, 9), 5); // 1 + floor(6/2) + 1 (>=80, no 10)
  assert.equal(basePointsForProblem(10, 9), 2); // has 10 -> no >=80 bonus

  assert.equal(stageIndexFromStreak(4, 12), 0);
  assert.equal(stageIndexFromStreak(5, 12), 1);
  assert.equal(stageIndexFromStreak(10, 12), 2);
  assert.equal(stageIndexFromStreak(15, 12), 3);
  assert.equal(stageIndexFromStreak(15, 10), 2); // capped
  assert.equal(stageIndexFromStreak(15, 5), 1); // capped
});

test("classic deck never repeats the same canonical fact back-to-back", () => {
  const deck = createQuestionDeck({ mode: "classic", maxFactor: 10 });
  let prevKey = null;
  for (let i = 0; i < 300; i++) {
    const q = deck.next();
    const key = canonicalFactKey(q.a, q.b);
    assert.notEqual(key, prevKey, `Repeated canonical fact ${key} at draw ${i}`);
    assert.equal(q.op, "mul");
    assert.equal(q.answer, q.a * q.b);
    prevKey = key;
  }
});

test("daily deck is deterministic per date and differs across dates", () => {
  const d1 = createQuestionDeck({ mode: "daily", seed: dailySeedString("2026-12-20") });
  const d2 = createQuestionDeck({ mode: "daily", seed: dailySeedString("2026-12-20") });
  const dOther = createQuestionDeck({ mode: "daily", seed: dailySeedString("2026-12-21") });

  const seq1 = Array.from({ length: 40 }, () => d1.next().expr);
  const seq2 = Array.from({ length: 40 }, () => d2.next().expr);
  const seqOther = Array.from({ length: 40 }, () => dOther.next().expr);

  assert.deepEqual(seq1, seq2);
  assert.notDeepEqual(seq1, seqOther);
});

test("revenge queue brings missed fact back in 3-5 turns and skips daily mode", () => {
  const deck = createQuestionDeck({ mode: "classic", maxFactor: 10, seed: "revenge-test" });
  const first = deck.next();
  const targetKey = canonicalFactKey(first.a, first.b);
  deck.scheduleRevenge(first);

  let foundAt = -1;
  for (let turn = 1; turn <= 8; turn++) {
    const q = deck.next();
    if (q.isRevenge && canonicalFactKey(q.a, q.b) === targetKey) {
      foundAt = turn;
      break;
    }
  }
  assert.ok(foundAt >= 3 && foundAt <= 6, `Expected revenge between turns 3..6, got ${foundAt}`);

  // Daily mode ignores revenge scheduling
  const daily = createQuestionDeck({ mode: "daily", seed: dailySeedString("2026-12-20") });
  const dq = daily.next();
  daily.scheduleRevenge(dq);
  for (let i = 0; i < 10; i++) {
    assert.equal(daily.next().isRevenge, false);
  }
});

test("formatQuestion supports mul, missing, and div", () => {
  const mul = formatQuestion(7, 8, "mul");
  assert.equal(mul.answer, 56);
  assert.equal(mul.leftText, "7 × 8 =");
  assert.equal(mul.rightText, "");

  const missing = formatQuestion(7, 8, "missing");
  assert.equal(missing.answer, 8);
  assert.equal(missing.leftText, "7 ×");
  assert.equal(missing.rightText, "= 56");

  const div = formatQuestion(7, 8, "div");
  assert.equal(div.answer, 8);
  assert.equal(div.leftText, "56 ÷ 7 =");
  assert.equal(div.rightText, "");
});

test("custom tables only draw facts containing selected tables", () => {
  const deck = createQuestionDeck({
    mode: "custom",
    selectedTables: [7],
    op: "mul",
    seed: "custom-7",
  });
  for (let i = 0; i < 60; i++) {
    const q = deck.next();
    assert.ok(q.a === 7 || q.b === 7, `Expected factor 7 in ${q.a}x${q.b}`);
  }

  const divDeck = createQuestionDeck({
    mode: "custom",
    selectedTables: [7],
    op: "div",
    seed: "custom-7-div",
  });
  for (let i = 0; i < 30; i++) {
    const q = divDeck.next();
    assert.equal(q.a, 7);
    assert.equal(q.answer, q.b);
  }
});

test("mastery heatmap classifies facts canonically and ranks weakest first", () => {
  assert.equal(canonicalFactKey(7, 8), canonicalFactKey(8, 7));

  let m = {};
  // Master 3x4 quickly
  m = updateMastery(m, { a: 3, b: 4, correct: true, sec: 1.1 });
  m = updateMastery(m, { a: 4, b: 3, correct: true, sec: 1.2 });
  assert.equal(classifyMastery(m[canonicalFactKey(3, 4)]), "mastered");

  // Miss 7x8 -> weak
  m = updateMastery(m, { a: 7, b: 8, correct: false, sec: 4.0 });
  assert.equal(classifyMastery(m[canonicalFactKey(7, 8)]), "weak");

  // Slow 6x9 -> weak
  m = updateMastery(m, { a: 6, b: 9, correct: true, sec: 4.2 });
  assert.equal(classifyMastery(m[canonicalFactKey(6, 9)]), "weak");

  const summary = getMasterySummary(m, 12);
  assert.equal(summary.total, 78);
  assert.equal(summary.mastered, 1);
  assert.equal(summary.weak, 2);

  const weakest = getWeakestFacts(m, 12);
  assert.equal(canonicalFactKey(weakest[0].a, weakest[0].b), "7x8");
  assert.ok(!weakest.some((f) => canonicalFactKey(f.a, f.b) === "3x4"));
});

test("interpolateGhostScore handles empty, bounds, and mid-segment", () => {
  assert.equal(interpolateGhostScore([], 10), null);
  const curve = [
    [5, 10],
    [15, 30],
    [30, 60],
  ];
  assert.equal(interpolateGhostScore(curve, 0), 0);
  assert.equal(interpolateGhostScore(curve, 2), 0);
  assert.equal(interpolateGhostScore(curve, 5), 10);
  assert.equal(interpolateGhostScore(curve, 10), 20);
  assert.equal(interpolateGhostScore(curve, 30), 60);
  assert.equal(interpolateGhostScore(curve, 45), 60);
});
