import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker.js";

const MIGRATION_SQL = fs.readFileSync(
  path.join(import.meta.dirname, "..", "migrations", "0001_init.sql"),
  "utf8"
);

function createD1Adapter() {
  const db = new DatabaseSync(":memory:");
  db.exec(MIGRATION_SQL);

  return {
    _db: db,
    prepare(sql) {
      let boundParams = [];
      const stmtObj = {
        bind(...params) {
          boundParams = params;
          return stmtObj;
        },
        async run() {
          const stmt = db.prepare(sql);
          const info = stmt.run(...boundParams);
          return {
            success: true,
            meta: {
              changes: Number(info.changes || 0),
              last_row_id: Number(info.lastInsertRowid || 0),
            },
          };
        },
        async all() {
          const stmt = db.prepare(sql);
          const results = stmt.all(...boundParams);
          return { success: true, results };
        },
      };
      return stmtObj;
    },
  };
}

function createEnv(adminToken = "test-secret-token-123") {
  const assetsCalls = [];
  return {
    DB: createD1Adapter(),
    ADMIN_TOKEN: adminToken,
    ASSETS: {
      async fetch(request) {
        const url = new URL(request.url);
        assetsCalls.push(url.pathname);
        return new Response(`ASSET:${url.pathname}`, { status: 200 });
      },
    },
    _assetsCalls: assetsCalls,
  };
}

function req(pathname, init = {}) {
  return new Request(`https://multiply.appsbyksa.com${pathname}`, init);
}

async function submit(env, payload, prefix = "/api") {
  return worker.fetch(
    req(`${prefix}/submit-score`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
    env
  );
}

test("submit-score validates, clamps, and inserts", async () => {
  const env = createEnv();

  // Wrong method
  const getRes = await worker.fetch(req("/api/submit-score"), env);
  assert.equal(getRes.status, 405);

  // Invalid JSON
  const badJson = await worker.fetch(
    req("/api/submit-score", { method: "POST", body: "{nope" }),
    env
  );
  assert.equal(badJson.status, 400);

  // Missing playerId
  const missingPid = await submit(env, { name: "Ada", className: "8A", points: 10 });
  assert.equal(missingPid.status, 400);

  // Valid with out-of-range values to test clamping
  const okRes = await submit(env, {
    playerId: "p1",
    name: "   ",
    className: "",
    points: 99999999,
    attempts: -5,
    correct: 12,
    accuracy: 150,
    bestStreak: 7,
    maxFactor: 99,
    elapsedSec: 999,
    avgSec: -2,
    reasonText: "",
    mistakes: Array.from({ length: 100 }, (_, i) => ({ q: `${i}x2` })),
    slowestCorrect: Array.from({ length: 20 }, (_, i) => ({ q: `${i}x3`, sec: i })),
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { ok: true });

  const myRes = await worker.fetch(req("/api/get-my-scores?playerId=p1"), env);
  assert.equal(myRes.status, 200);
  const rows = await myRes.json();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "Ukjent");
  assert.equal(rows[0].className, "Ukjent");
  assert.equal(rows[0].points, 1000000);
  assert.equal(rows[0].attempts, 0);
  assert.equal(rows[0].correct, 12);
  assert.equal(rows[0].accuracy, 100);
  assert.equal(rows[0].maxFactor, 12);
  assert.equal(rows[0].elapsedSec, 600);
  assert.equal(rows[0].avgSec, 0);
  assert.equal(rows[0].reasonText, "Ferdig");
  assert.equal(rows[0].mistakes.length, 80);
  assert.equal(rows[0].slowestCorrect.length, 10);
});

test("get-my-scores orders top 10 and requires playerId", async () => {
  const env = createEnv();

  const bad = await worker.fetch(req("/api/get-my-scores"), env);
  assert.equal(bad.status, 400);

  for (let i = 1; i <= 12; i++) {
    await submit(env, {
      playerId: "p-multi",
      name: "Ola",
      className: "9A",
      points: i * 10,
      attempts: 10,
      correct: 8,
      accuracy: 80,
      bestStreak: 3,
      maxFactor: 10,
      elapsedSec: 60,
      avgSec: 6,
      mistakes: [{ a: 7, b: 8 }],
      slowestCorrect: [{ a: 6, b: 7, sec: 2.1 }],
    });
  }

  const res = await worker.fetch(req("/api/get-my-scores?playerId=p-multi"), env);
  assert.equal(res.status, 200);
  const rows = await res.json();
  assert.equal(rows.length, 10);
  assert.equal(rows[0].points, 120);
  assert.equal(rows[9].points, 30);
  assert.deepEqual(rows[0].mistakes, [{ a: 7, b: 8 }]);
  assert.deepEqual(rows[0].slowestCorrect, [{ a: 6, b: 7, sec: 2.1 }]);
});

test("get-top-scores deduplicates class and global, supports limits and legacy prefix", async () => {
  const env = createEnv();

  // Same player name (different case) in same class -> keep best only
  await submit(env, { playerId: "a1", name: "Ada", className: "8A", points: 100, accuracy: 90, bestStreak: 5 });
  await submit(env, { playerId: "a2", name: "ada", className: "8A", points: 200, accuracy: 95, bestStreak: 8 });
  // Same name in different class -> both appear globally
  await submit(env, { playerId: "a3", name: "Ada", className: "8B", points: 180, accuracy: 92, bestStreak: 6 });

  // Extra players in 8A to test default limit=5
  for (let i = 1; i <= 6; i++) {
    await submit(env, {
      playerId: `x${i}`,
      name: `Elev${i}`,
      className: "8A",
      points: 50 + i * 10,
      accuracy: 80,
      bestStreak: 2,
    });
  }

  // Class mode default limit = 5
  const clsRes = await worker.fetch(req("/api/get-top-scores?className=8A"), env);
  assert.equal(clsRes.status, 200);
  const clsRows = await clsRes.json();
  assert.equal(clsRows.length, 5);
  assert.equal(clsRows[0].name, "ada");
  assert.equal(clsRows[0].points, 200);
  assert.equal(clsRows.filter((r) => r.name.toLowerCase() === "ada").length, 1);

  // Class mode custom limit
  const clsAll = await worker.fetch(req("/api/get-top-scores?className=8A&limit=80"), env);
  assert.equal((await clsAll.json()).length, 7);

  // Global mode keeps both Ada (8A) and Ada (8B), works via legacy /.netlify/functions/* alias
  const globRes = await worker.fetch(req("/.netlify/functions/get-top-scores"), env);
  assert.equal(globRes.status, 200);
  const globRows = await globRes.json();
  assert.equal(globRows.length, 8);
  assert.equal(globRows[0].points, 200);
  assert.equal(globRows[0].className, "8A");
  assert.equal(globRows[1].points, 180);
  assert.equal(globRows[1].className, "8B");
});

test("admin-api fails closed and supports filtering and deletions", async () => {
  const unsetEnv = createEnv("");
  assert.equal((await worker.fetch(req("/api/admin-api"), unsetEnv)).status, 401);

  const env = createEnv("super-secret");
  assert.equal((await worker.fetch(req("/api/admin-api"), env)).status, 401);
  assert.equal(
    (
      await worker.fetch(req("/api/admin-api", { headers: { "x-admin-token": "wrong" } }), env)
    ).status,
    401
  );

  await submit(env, { playerId: "u1", name: "Kari Nord", className: "9a", points: 100 });
  await submit(env, { playerId: "u1", name: "Kari Nord", className: "9a", points: 150 });
  await submit(env, { playerId: "u2", name: "Per", className: "9A", points: 120 });
  await submit(env, { playerId: "u3", name: "Lise", className: "10B", points: 130 });

  const adminHeaders = {
    "x-admin-token": "super-secret",
    "Content-Type": "application/json",
  };

  // Filter by className (case-insensitive)
  const list9a = await (
    await worker.fetch(req("/api/admin-api?className=9A", { headers: adminHeaders }), env)
  ).json();
  assert.equal(list9a.length, 3);

  // Filter by name substring
  const listKari = await (
    await worker.fetch(req("/api/admin-api?name=kari", { headers: adminHeaders }), env)
  ).json();
  assert.equal(listKari.length, 2);

  // Unknown action -> 400
  const badAct = await worker.fetch(
    req("/api/admin-api", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ action: "nope" }),
    }),
    env
  );
  assert.equal(badAct.status, 400);

  // deleteScore
  const delOne = await (
    await worker.fetch(
      req("/api/admin-api", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ action: "deleteScore", id: listKari[0].id }),
      }),
      env
    )
  ).json();
  assert.deepEqual(delOne, { ok: true, deleted: 1 });

  // deleteUser
  const delUser = await (
    await worker.fetch(
      req("/api/admin-api", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ action: "deleteUser", playerId: "u1" }),
      }),
      env
    )
  ).json();
  assert.deepEqual(delUser, { ok: true, deleted: 1 });

  // deleteClass (case-insensitive)
  const delClass = await (
    await worker.fetch(
      req("/api/admin-api", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ action: "deleteClass", className: "9a" }),
      }),
      env
    )
  ).json();
  assert.deepEqual(delClass, { ok: true, deleted: 1 });

  const remaining = await (
    await worker.fetch(req("/api/admin-api", { headers: adminHeaders }), env)
  ).json();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].playerId, "u3");
});

test("routes unknown API paths to 404 and static paths to ASSETS", async () => {
  const env = createEnv();

  const nf = await worker.fetch(req("/api/does-not-exist"), env);
  assert.equal(nf.status, 404);

  const assetRes = await worker.fetch(req("/highscores.html"), env);
  assert.equal(assetRes.status, 200);
  assert.equal(await assetRes.text(), "ASSET:/highscores.html");
  assert.deepEqual(env._assetsCalls, ["/highscores.html"]);
});

test("redirects legacy and alias routes and serves /klasse from /index.html", async () => {
  const env = createEnv();

  for (const [from, expected] of [
    ["/index_mobile.html", "/"],
    ["/index_mobile", "/"],
    ["/skole", "/klasse"],
    ["/skole/", "/klasse"],
  ]) {
    const res = await worker.fetch(req(from), env);
    assert.equal(res.status, 302, `${from} should return 302`);
    assert.equal(res.headers.get("Location"), expected);
  }

  for (const path of ["/klasse", "/klasse/"]) {
    const res = await worker.fetch(req(path), env);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "ASSET:/");
  }
  assert.deepEqual(env._assetsCalls, ["/", "/"]);
});

test("leaderboard returns empty baseline, deduplicates global, and computes class averages", async () => {
  const env = createEnv();

  // Empty DB baseline
  const emptyRes = await worker.fetch(req("/api/leaderboard"), env);
  assert.equal(emptyRes.status, 200);
  const emptyData = await emptyRes.json();
  assert.deepEqual(emptyData.global, []);
  assert.deepEqual(emptyData.classes, []);
  assert.equal(emptyData.minPlayersPerClass, 8);
  assert.equal(typeof emptyData.updatedAt, "number");

  // Seed class 8A with 9 unique players (top 8 average used) + duplicate lower score for one player
  for (let i = 1; i <= 9; i++) {
    await submit(env, {
      playerId: `8a-${i}`,
      name: `Elev${i}`,
      className: "8A",
      points: i * 10, // 10..90 -> top 8 are 20..90, avg = 55.0
      accuracy: 90,
      bestStreak: 4,
    });
  }
  await submit(env, {
    playerId: "8a-9-dup",
    name: "elev9",
    className: "8a",
    points: 5, // lower duplicate should be ignored
    accuracy: 50,
    bestStreak: 1,
  });

  // Seed class 9B with 8 unique players (points 100 each -> avg 100.0)
  for (let i = 1; i <= 8; i++) {
    await submit(env, {
      playerId: `9b-${i}`,
      name: `Student${i}`,
      className: "9B",
      points: 100,
      accuracy: 95,
      bestStreak: 6,
    });
  }

  // Seed class 10C with only 3 players (below minPlayers=8 -> excluded)
  for (let i = 1; i <= 3; i++) {
    await submit(env, {
      playerId: `10c-${i}`,
      name: `Small${i}`,
      className: "10C",
      points: 500,
      accuracy: 100,
      bestStreak: 10,
    });
  }

  // Seed "Ukjent" with 8 players -> excluded from class averages
  for (let i = 1; i <= 8; i++) {
    await submit(env, {
      playerId: `unk-${i}`,
      name: `Anon${i}`,
      className: "Ukjent",
      points: 300,
      accuracy: 90,
      bestStreak: 5,
    });
  }

  const res = await worker.fetch(req("/api/leaderboard"), env);
  assert.equal(res.status, 200);
  const data = await res.json();

  assert.equal(data.global.length, 5);
  assert.equal(data.global[0].points, 500);
  assert.equal(data.classes.length, 2);
  assert.deepEqual(data.classes[0], { className: "9B", avg: 100, playerCount: 8 });
  assert.deepEqual(data.classes[1], { className: "8A", avg: 55, playerCount: 9 });
});
