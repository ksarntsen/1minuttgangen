function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function badRequest(message) {
  return jsonResponse({ error: message }, 400);
}

function unauthorized() {
  return new Response("Unauthorized", {
    status: 401,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function methodNotAllowed() {
  return new Response("Method Not Allowed", {
    status: 405,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function clampInt(n, min, max) {
  const x = Number(n);
  if (!Number.isFinite(x)) return min;
  return Math.max(min, Math.min(max, Math.trunc(x)));
}

function clampFloat(n, min, max) {
  const x = Number(n);
  if (!Number.isFinite(x)) return min;
  return Math.max(min, Math.min(max, x));
}

function safeText(s, maxLen) {
  return String(s ?? "").trim().slice(0, maxLen);
}

function safeArray(x, maxLen = 200) {
  if (!Array.isArray(x)) return [];
  return x.slice(0, maxLen);
}

function parseJsonArray(val) {
  if (Array.isArray(val)) return val;
  if (typeof val !== "string" || !val) return [];
  try {
    const parsed = JSON.parse(val);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function timingSafeEqualStr(a, b) {
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(bytesA, bytesB);
  }
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

function mapScoreRow(r) {
  return {
    playerId: r.player_id,
    name: r.name,
    className: r.class_name,
    points: Number(r.points) || 0,
    attempts: Number(r.attempts) || 0,
    correct: Number(r.correct) || 0,
    accuracy: Number(r.accuracy) || 0,
    bestStreak: Number(r.best_streak) || 0,
    maxFactor: Number(r.max_factor) || 10,
    elapsedSec: Number(r.elapsed_sec) || 0,
    avgSec: Number(r.avg_sec) || 0,
    reasonText: r.reason_text || "Tidligere runde",
    mistakes: parseJsonArray(r.mistakes),
    slowestCorrect: parseJsonArray(r.slowest_correct),
    ts: Number(r.ts) || Date.now(),
  };
}

async function handleSubmitScore(request, env) {
  if (request.method !== "POST") return methodNotAllowed();

  let body;
  try {
    body = await request.json();
  } catch {
    return badRequest("Invalid JSON");
  }
  if (!body || typeof body !== "object") {
    return badRequest("Invalid JSON");
  }

  const playerId = safeText(body.playerId, 80);
  const name = safeText(body.name, 40) || "Ukjent";
  const className = safeText(body.className, 40) || "Ukjent";

  if (!playerId) return badRequest("Missing playerId");

  const points = clampInt(body.points, 0, 1000000);
  const attempts = clampInt(body.attempts, 0, 1000000);
  const correct = clampInt(body.correct, 0, 1000000);
  const accuracy = clampInt(body.accuracy, 0, 100);
  const bestStreak = clampInt(body.bestStreak, 0, 1000000);
  const maxFactor = clampInt(body.maxFactor, 1, 12);
  const elapsedSec = clampFloat(body.elapsedSec, 0, 600);
  const avgSec = clampFloat(body.avgSec, 0, 60);
  const reasonText = safeText(body.reasonText, 80) || "Ferdig";

  const mistakesJson = JSON.stringify(safeArray(body.mistakes, 80));
  const slowestJson = JSON.stringify(safeArray(body.slowestCorrect, 10));

  const nowMs = Date.now();
  const createdAt = new Date(nowMs).toISOString();

  await env.DB.prepare(
    `
      INSERT INTO scores (
        player_id, name, class_name,
        points, attempts, correct, accuracy,
        best_streak, max_factor,
        elapsed_sec, avg_sec,
        reason_text, mistakes, slowest_correct,
        created_at, created_ms
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `
  )
    .bind(
      playerId,
      name,
      className,
      points,
      attempts,
      correct,
      accuracy,
      bestStreak,
      maxFactor,
      elapsedSec,
      avgSec,
      reasonText,
      mistakesJson,
      slowestJson,
      createdAt,
      nowMs
    )
    .run();

  return jsonResponse({ ok: true });
}

async function handleGetMyScores(request, env, url) {
  if (request.method !== "GET") return methodNotAllowed();

  const playerId = (url.searchParams.get("playerId") || "").trim();
  if (!playerId) return badRequest("Missing playerId");

  const { results } = await env.DB.prepare(
    `
      SELECT
        player_id,
        name,
        class_name,
        points,
        attempts,
        correct,
        accuracy,
        best_streak,
        max_factor,
        elapsed_sec,
        avg_sec,
        reason_text,
        mistakes,
        slowest_correct,
        created_ms AS ts
      FROM scores
      WHERE player_id = ?
      ORDER BY points DESC, accuracy DESC, best_streak DESC, created_ms DESC, id DESC
      LIMIT 10
    `
  )
    .bind(playerId)
    .all();

  return jsonResponse((results || []).map(mapScoreRow));
}

async function handleGetTopScores(request, env, url) {
  if (request.method !== "GET") return methodNotAllowed();

  const className = (url.searchParams.get("className") || "").trim();
  const isClass = Boolean(className);

  const defaultLimit = isClass ? 5 : 25;
  let limit = defaultLimit;

  if (url.searchParams.has("limit")) {
    const raw = (url.searchParams.get("limit") || "").trim();
    const parsed = parseInt(raw, 10);
    if (Number.isFinite(parsed)) {
      limit = Math.max(1, Math.min(isClass ? 200 : 500, parsed));
    }
  }

  const stmt = isClass
    ? env.DB.prepare(
        `
          WITH ranked AS (
            SELECT
              player_id,
              name,
              class_name,
              points,
              attempts,
              correct,
              accuracy,
              best_streak,
              max_factor,
              elapsed_sec,
              avg_sec,
              reason_text,
              mistakes,
              slowest_correct,
              created_ms AS ts,
              id,
              ROW_NUMBER() OVER (
                PARTITION BY LOWER(name)
                ORDER BY points DESC, accuracy DESC, best_streak DESC, created_ms DESC, id DESC
              ) AS rn
            FROM scores
            WHERE class_name = ?
          )
          SELECT
            player_id,
            name,
            class_name,
            points,
            attempts,
            correct,
            accuracy,
            best_streak,
            max_factor,
            elapsed_sec,
            avg_sec,
            reason_text,
            mistakes,
            slowest_correct,
            ts
          FROM ranked
          WHERE rn = 1
          ORDER BY points DESC, accuracy DESC, best_streak DESC, ts DESC, id DESC
          LIMIT ?
        `
      ).bind(className, limit)
    : env.DB.prepare(
        `
          WITH ranked AS (
            SELECT
              player_id,
              name,
              class_name,
              points,
              attempts,
              correct,
              accuracy,
              best_streak,
              max_factor,
              elapsed_sec,
              avg_sec,
              reason_text,
              mistakes,
              slowest_correct,
              created_ms AS ts,
              id,
              ROW_NUMBER() OVER (
                PARTITION BY LOWER(name), class_name
                ORDER BY points DESC, accuracy DESC, best_streak DESC, created_ms DESC, id DESC
              ) AS rn
            FROM scores
            WHERE class_name IS NOT NULL
          )
          SELECT
            player_id,
            name,
            class_name,
            points,
            attempts,
            correct,
            accuracy,
            best_streak,
            max_factor,
            elapsed_sec,
            avg_sec,
            reason_text,
            mistakes,
            slowest_correct,
            ts
          FROM ranked
          WHERE rn = 1
          ORDER BY points DESC, accuracy DESC, best_streak DESC, ts DESC, id DESC
          LIMIT ?
        `
      ).bind(limit);

  const { results } = await stmt.all();
  return jsonResponse((results || []).map(mapScoreRow));
}

async function handleLeaderboard(request, env, url) {
  if (request.method !== "GET") return methodNotAllowed();

  const globalLimit = clampInt(url.searchParams.get("globalLimit") ?? 5, 1, 50);
  const classLimit = clampInt(url.searchParams.get("classLimit") ?? 5, 1, 20);
  const minPlayers = clampInt(url.searchParams.get("minPlayers") ?? 8, 1, 50);

  const globalStmt = env.DB.prepare(
    `
      WITH ranked AS (
        SELECT
          player_id,
          name,
          class_name,
          points,
          attempts,
          correct,
          accuracy,
          best_streak,
          max_factor,
          elapsed_sec,
          avg_sec,
          reason_text,
          mistakes,
          slowest_correct,
          created_ms AS ts,
          id,
          ROW_NUMBER() OVER (
            PARTITION BY LOWER(name), class_name
            ORDER BY points DESC, accuracy DESC, best_streak DESC, created_ms DESC, id DESC
          ) AS rn
        FROM scores
        WHERE class_name IS NOT NULL
      )
      SELECT
        player_id,
        name,
        class_name,
        points,
        attempts,
        correct,
        accuracy,
        best_streak,
        max_factor,
        elapsed_sec,
        avg_sec,
        reason_text,
        mistakes,
        slowest_correct,
        ts
      FROM ranked
      WHERE rn = 1
      ORDER BY points DESC, accuracy DESC, best_streak DESC, ts DESC, id DESC
      LIMIT ?
    `
  ).bind(globalLimit);

  const classesStmt = env.DB.prepare(
    `
      WITH player_best AS (
        SELECT
          UPPER(TRIM(class_name)) AS class_name,
          LOWER(TRIM(name)) AS name_key,
          points,
          accuracy,
          best_streak,
          created_ms AS ts,
          id,
          ROW_NUMBER() OVER (
            PARTITION BY UPPER(TRIM(class_name)), LOWER(TRIM(name))
            ORDER BY points DESC, accuracy DESC, best_streak DESC, created_ms DESC, id DESC
          ) AS prn
        FROM scores
        WHERE TRIM(COALESCE(class_name, '')) != ''
          AND LOWER(TRIM(COALESCE(class_name, ''))) != 'ukjent'
          AND TRIM(COALESCE(name, '')) != ''
      ),
      class_ranked AS (
        SELECT
          class_name,
          points,
          ROW_NUMBER() OVER (
            PARTITION BY class_name
            ORDER BY points DESC, accuracy DESC, best_streak DESC, ts DESC, id DESC
          ) AS rn,
          COUNT(*) OVER (PARTITION BY class_name) AS player_count
        FROM player_best
        WHERE prn = 1
      )
      SELECT
        class_name,
        AVG(points) AS avg_points,
        MAX(player_count) AS player_count
      FROM class_ranked
      WHERE rn <= ?
      GROUP BY class_name
      HAVING COUNT(*) >= ?
      ORDER BY avg_points DESC, player_count DESC, class_name ASC
      LIMIT ?
    `
  ).bind(minPlayers, minPlayers, classLimit);

  const [globalRes, classesRes] = await Promise.all([
    globalStmt.all(),
    classesStmt.all(),
  ]);

  const global = (globalRes.results || []).map(mapScoreRow);
  const classes = (classesRes.results || []).map((r) => ({
    className: r.class_name,
    avg: Math.round((Number(r.avg_points) || 0) * 10) / 10,
    playerCount: Number(r.player_count) || 0,
  }));

  return jsonResponse({
    global,
    classes,
    minPlayersPerClass: minPlayers,
    updatedAt: Date.now(),
  });
}

async function handleAdminApi(request, env, url) {
  if (request.method !== "GET" && request.method !== "POST") {
    return methodNotAllowed();
  }

  const expected = String(env.ADMIN_TOKEN || "").trim();
  const got = (request.headers.get("x-admin-token") || "").trim();
  if (!expected || !got || !(await timingSafeEqualStr(got, expected))) {
    return unauthorized();
  }

  if (request.method === "GET") {
    const className = (url.searchParams.get("className") || "").trim();
    const playerId = (url.searchParams.get("playerId") || "").trim();
    const name = (url.searchParams.get("name") || "").trim();
    const limit = clampInt(url.searchParams.get("limit") || 200, 1, 1000);

    const where = [];
    const params = [];

    if (className) {
      where.push("UPPER(class_name) = UPPER(?)");
      params.push(className);
    }
    if (playerId) {
      where.push("player_id = ?");
      params.push(playerId);
    }
    if (name) {
      where.push("LOWER(name) LIKE LOWER(?)");
      params.push(`%${name}%`);
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    params.push(limit);

    const { results } = await env.DB.prepare(
      `
        SELECT
          id,
          player_id,
          name,
          class_name,
          points,
          attempts,
          correct,
          accuracy,
          best_streak,
          max_factor,
          elapsed_sec,
          avg_sec,
          reason_text,
          mistakes,
          slowest_correct,
          created_at,
          created_ms AS ts
        FROM scores
        ${whereSql}
        ORDER BY created_ms DESC, id DESC
        LIMIT ?
      `
    )
      .bind(...params)
      .all();

    const out = (results || []).map((r) => ({
      id: Number(r.id),
      playerId: r.player_id,
      name: r.name,
      className: r.class_name,
      points: Number(r.points) || 0,
      attempts: Number(r.attempts) || 0,
      correct: Number(r.correct) || 0,
      accuracy: Number(r.accuracy) || 0,
      bestStreak: Number(r.best_streak) || 0,
      maxFactor: Number(r.max_factor) || 10,
      elapsedSec: Number(r.elapsed_sec) || 0,
      avgSec: Number(r.avg_sec) || 0,
      reasonText: r.reason_text || "",
      mistakes: parseJsonArray(r.mistakes),
      slowestCorrect: parseJsonArray(r.slowest_correct),
      createdAt: r.created_at,
      ts: Number(r.ts) || Date.now(),
    }));

    return jsonResponse(out);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return badRequest("Invalid JSON");
  }
  if (!body || typeof body !== "object") {
    return badRequest("Invalid JSON");
  }

  const action = String(body.action || "").trim();

  if (action === "deleteScore") {
    const id = Number(body.id);
    if (!Number.isFinite(id) || id <= 0) return badRequest("Missing/invalid id");
    const res = await env.DB.prepare("DELETE FROM scores WHERE id = ?")
      .bind(Math.trunc(id))
      .run();
    return jsonResponse({ ok: true, deleted: Number(res.meta?.changes || 0) });
  }

  if (action === "deleteUser") {
    const playerId = String(body.playerId || "").trim();
    if (!playerId) return badRequest("Missing playerId");
    const res = await env.DB.prepare("DELETE FROM scores WHERE player_id = ?")
      .bind(playerId)
      .run();
    return jsonResponse({ ok: true, deleted: Number(res.meta?.changes || 0) });
  }

  if (action === "deleteClass") {
    const className = String(body.className || "").trim();
    if (!className) return badRequest("Missing className");
    const res = await env.DB.prepare(
      "DELETE FROM scores WHERE UPPER(class_name) = UPPER(?)"
    )
      .bind(className)
      .run();
    return jsonResponse({ ok: true, deleted: Number(res.meta?.changes || 0) });
  }

  return badRequest("Unknown action");
}

function getApiRoute(pathname) {
  if (pathname.startsWith("/api/")) {
    return pathname.slice("/api/".length);
  }
  if (pathname.startsWith("/.netlify/functions/")) {
    return pathname.slice("/.netlify/functions/".length);
  }
  return null;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (
      (request.method === "GET" || request.method === "HEAD") &&
      (url.pathname === "/index_mobile.html" || url.pathname === "/index_mobile")
    ) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: "/",
          "Cache-Control": "no-store",
        },
      });
    }

    if (
      (request.method === "GET" || request.method === "HEAD") &&
      (url.pathname === "/skole" || url.pathname === "/skole/")
    ) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: "/klasse",
          "Cache-Control": "no-store",
        },
      });
    }

    if (
      (request.method === "GET" || request.method === "HEAD") &&
      (url.pathname === "/klasse" || url.pathname === "/klasse/")
    ) {
      const assetUrl = new URL("/", request.url);
      return env.ASSETS.fetch(new Request(assetUrl.toString(), request));
    }

    const route = getApiRoute(url.pathname);

    if (route !== null) {
      try {
        switch (route) {
          case "submit-score":
            return await handleSubmitScore(request, env);
          case "get-my-scores":
            return await handleGetMyScores(request, env, url);
          case "get-top-scores":
            return await handleGetTopScores(request, env, url);
          case "leaderboard":
            return await handleLeaderboard(request, env, url);
          case "admin-api":
            return await handleAdminApi(request, env, url);
          default:
            return new Response("Not Found", {
              status: 404,
              headers: {
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
              },
            });
        }
      } catch (err) {
        console.error("API error:", route, err?.message || err);
        return jsonResponse({ error: "Internal Server Error" }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  },
};
