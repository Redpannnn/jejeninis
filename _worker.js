/**
 * ─────────────────────────────────────────────────────────────────
 *  JEJE & NINIS — Cloudflare Pages Advanced Mode Worker
 *  The Wedding of Jeje & Ninis
 * ─────────────────────────────────────────────────────────────────
 *  Menangani semua request /api/* dan memakai database Turso (libSQL)
 *  lewat HTTP API v2 (/v2/pipeline) — TANPA npm dependency, jadi
 *  bundle-nya kecil dan aman untuk drag & drop di dashboard Cloudflare.
 *
 *  Request selain /api/* dilayani sebagai static asset oleh Pages.
 *
 *  ENVIRONMENT VARIABLES (set di Pages → Settings → Variables):
 *    DATABASE_URL         libsql://... (atau https://...)
 *    DATABASE_AUTH_TOKEN  token dari `turso db tokens create`
 *
 *  Tabel Guest & Rsvp dibuat otomatis saat request pertama
 *  (self-healing, pola sama dengan repo Redpannnn/ariflathifa).
 */

const JSON_HDR = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HDR });
}

function errMsg(err) {
  return err instanceof Error ? err.message : String(err);
}

/* ── Turso HTTP helper ─────────────────────────────────────────── */

function tursoBase(env) {
  const raw = String(env?.DATABASE_URL ?? "").trim();
  if (!raw) return null;
  const url = raw.replace(/^libsql:\/\//, "https://").replace(/\/+$/, "");
  return { url, token: String(env?.DATABASE_AUTH_TOKEN ?? "") };
}

/**
 * Konversi nilai JS → Value Hrana v2.
 * ATURAN TURSO HTTP API (/v2/pipeline):
 *   1. Argumen WAJIB bertipe {"type":"text|integer|float|null","value":...}
 *      — nilai mentah ditolak: "expected internally tagged enum Value".
 *   2. Field "value" WAJIB berupa STRING untuk SEMUA tipe (termasuk
 *      integer & float!) — kalau dikirim sebagai JSON number, ditolak:
 *      "invalid type: integer 0, expected a borrowed string".
 *      Jadi 0 → { type: "integer", value: "0" } (bukan value: 0).
 */
function toValue(v) {
  if (v === null || v === undefined) return { type: "null" };
  if (typeof v === "number") {
    return Number.isInteger(v)
      ? { type: "integer", value: String(v) }
      : { type: "float", value: String(v) };
  }
  if (typeof v === "boolean") return { type: "integer", value: v ? "1" : "0" };
  return { type: "text", value: String(v) };
}

/** Jalankan 1 statement ke Turso via /v2/pipeline. */
async function exec(env, sqlStr, args = []) {
  const db = tursoBase(env);
  if (!db) {
    throw new Error(
      "Database belum dikonfigurasi (DATABASE_URL kosong). Set DATABASE_URL & DATABASE_AUTH_TOKEN di Cloudflare Pages → Settings → Variables, lalu buat deployment baru."
    );
  }
  const res = await fetch(db.url + "/v2/pipeline", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + db.token,
    },
    body: JSON.stringify({
      requests: [
        { type: "execute", stmt: { sql: sqlStr, args: (args ?? []).map(toValue) } },
        { type: "close" },
      ],
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error("Turso HTTP " + res.status + (detail ? ": " + detail.slice(0, 200) : ""));
  }
  const data = await res.json();
  const r = data && data.results && data.results[0];
  if (!r || r.type !== "ok") {
    const m = (r && r.error && r.error.message) || "Turso pipeline error";
    throw new Error(m);
  }
  return r.response && r.response.result;
}

/** Ambil nilai mentah dari cell {type,value} Turso. */
function rowsOf(result) {
  const rows = (result && result.rows) || [];
  return rows.map((row) =>
    row.map((c) => (c && typeof c === "object" && "value" in c ? c.value : c))
  );
}

/* ── Self-healing tables (idempotent, cache per isolate) ───────── */

let readyKey = null;
async function ensureTables(env) {
  const key = String(env?.DATABASE_URL ?? "") + "|" + (env?.DATABASE_AUTH_TOKEN ? "1" : "0");
  if (readyKey === key) return;
  await exec(
    env,
    `CREATE TABLE IF NOT EXISTS "Rsvp" (
      "id"         TEXT NOT NULL PRIMARY KEY,
      "name"       TEXT NOT NULL,
      "attendance" TEXT NOT NULL,
      "count"      INTEGER NOT NULL DEFAULT 1,
      "message"    TEXT,
      "createdAt"  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`
  );
  await exec(
    env,
    `CREATE TABLE IF NOT EXISTS "Guest" (
      "id"        TEXT NOT NULL PRIMARY KEY,
      "code"      TEXT NOT NULL,
      "name"      TEXT NOT NULL,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`
  );
  await exec(env, `CREATE UNIQUE INDEX IF NOT EXISTS "Guest_code_key" ON "Guest"("code")`);
  readyKey = key;
}

/* ── Helper identik dengan src/lib/db.ts ───────────────────────── */

function genId() {
  return "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function slugifyName(name) {
  const slug = String(name)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return slug || "tamu";
}

async function uniqueCode(env, base, taken = new Set()) {
  let attempt = 1;
  let final = base;
  for (;;) {
    if (!taken.has(final)) {
      const res = await exec(env, "SELECT 1 FROM Guest WHERE code = ?", [final]);
      if (rowsOf(res).length === 0) break;
    }
    attempt++;
    final = base + "-" + attempt;
  }
  taken.add(final);
  return final;
}

/* ── Handlers (kontrak identik dengan src/app/api/*) ───────────── */

/** GET /api/guests */
async function guestsGet(env) {
  await ensureTables(env);
  const result = await exec(env, "SELECT id, code, name, createdAt FROM Guest ORDER BY createdAt DESC");
  const rows = rowsOf(result).map((r) => ({
    id: String(r[0]),
    code: String(r[1]),
    name: String(r[2]),
    createdAt: String(r[3]),
  }));
  return json({ ok: true, rows });
}

/** POST /api/guests — { name, code? } atau { guests: [{name, code?}] } */
async function guestsPost(env, body) {
  await ensureTables(env);

  if (Array.isArray(body && body.guests)) {
    const added = [];
    const errors = [];
    const taken = new Set();
    const list = body.guests.slice(0, 500);
    for (let i = 0; i < list.length; i++) {
      const g = list[i];
      const name = typeof (g && g.name) === "string" ? g.name.trim() : "";
      if (!name) {
        errors.push("Baris " + (i + 1) + ": nama kosong");
        continue;
      }
      const base =
        typeof (g && g.code) === "string" && g.code.trim()
          ? slugifyName(g.code)
          : slugifyName(name);
      const code = await uniqueCode(env, base, taken);
      const id = genId();
      await exec(env, "INSERT INTO Guest (id, code, name, createdAt) VALUES (?, ?, ?, ?)", [
        id, code, name, new Date().toISOString(),
      ]);
      added.push({ id, code, name });
    }
    return json({ ok: true, added: added.length, errors, guests: added });
  }

  const name = typeof (body && body.name) === "string" ? body.name.trim() : "";
  const codeRaw = typeof (body && body.code) === "string" ? body.code.trim() : "";
  if (!name) return json({ ok: false, error: "Nama wajib diisi." }, 400);
  const base = codeRaw ? slugifyName(codeRaw) : slugifyName(name);
  const code = await uniqueCode(env, base);
  const id = genId();
  await exec(env, "INSERT INTO Guest (id, code, name, createdAt) VALUES (?, ?, ?, ?)", [
    id, code, name, new Date().toISOString(),
  ]);
  return json({ ok: true, guest: { id, code, name } });
}

/** PUT /api/guests?id=xxx — { name, code? } */
async function guestsPut(env, url, body) {
  const id = url.searchParams.get("id");
  if (!id) return json({ ok: false, error: "ID wajib diisi." }, 400);
  const name = typeof (body && body.name) === "string" ? body.name.trim() : "";
  const newCodeRaw = typeof (body && body.code) === "string" ? body.code.trim() : "";
  if (!name) return json({ ok: false, error: "Nama wajib diisi." }, 400);

  await ensureTables(env);
  const existing = await exec(env, "SELECT id, code FROM Guest WHERE id = ?", [id]);
  const exRows = rowsOf(existing);
  if (exRows.length === 0) return json({ ok: false, error: "Tamu tidak ditemukan." }, 404);
  const oldCode = String(exRows[0][1]);

  if (newCodeRaw) {
    const newCode = slugifyName(newCodeRaw);
    if (newCode !== oldCode) {
      const dup = await exec(env, "SELECT 1 FROM Guest WHERE code = ? AND id != ?", [newCode, id]);
      if (rowsOf(dup).length > 0) {
        return json({ ok: false, error: 'Kode "' + newCode + '" sudah dipakai tamu lain.' }, 409);
      }
      await exec(env, "UPDATE Guest SET name = ?, code = ? WHERE id = ?", [name, newCode, id]);
      return json({ ok: true, guest: { id, name, code: newCode } });
    }
  }

  await exec(env, "UPDATE Guest SET name = ? WHERE id = ?", [name, id]);
  return json({ ok: true, guest: { id, name, code: oldCode } });
}

/** DELETE /api/guests?id=xxx */
async function guestsDelete(env, url) {
  const id = url.searchParams.get("id");
  if (!id) return json({ ok: false, error: "ID wajib diisi." }, 400);
  await ensureTables(env);
  await exec(env, "DELETE FROM Guest WHERE id = ?", [id]);
  return json({ ok: true });
}

/** GET /api/guests/lookup?code=xxx → { ok, name | null } */
async function guestsLookup(env, url) {
  const code = (url.searchParams.get("code") ?? "").trim().toLowerCase();
  if (!code) return json({ ok: true, name: null });
  try {
    await ensureTables(env);
    const result = await exec(env, "SELECT name FROM Guest WHERE code = ?", [code]);
    const rows = rowsOf(result);
    const name = rows.length > 0 ? String(rows[0][0]) : null;
    return json({ ok: true, name });
  } catch (err) {
    return json({ ok: false, error: errMsg(err), name: null }, 500);
  }
}

/** GET /api/rsvp — daftar terbaru */
async function rsvpGet(env) {
  await ensureTables(env);
  const result = await exec(
    env,
    "SELECT id, name, attendance, count, message, createdAt FROM Rsvp ORDER BY createdAt DESC LIMIT 200"
  );
  const rows = rowsOf(result).map((r) => ({
    id: String(r[0]),
    name: String(r[1]),
    attendance: String(r[2]),
    count: Number(r[3]),
    message: r[4] === null || r[4] === undefined ? null : String(r[4]),
    createdAt: String(r[5]),
  }));
  return json({ ok: true, rows });
}

/** POST /api/rsvp — simpan konfirmasi + doa */
async function rsvpPost(env, body) {
  const name = typeof (body && body.name) === "string" ? body.name.trim() : "";
  const attendanceRaw = typeof (body && body.attendance) === "string" ? body.attendance : "";
  const message =
    typeof (body && body.message) === "string" ? body.message.trim().slice(0, 500) : null;

  if (!name) return json({ ok: false, error: "Nama wajib diisi." }, 400);
  const allowed = ["hadir", "tidak", "ragu"];
  const attendance = allowed.includes(attendanceRaw) ? attendanceRaw : "ragu";
  // Tidak hadir → count 0; selain itu minimal 1, maksimal 20
  const count =
    attendance === "tidak"
      ? 0
      : typeof (body && body.count) === "number" && Number.isFinite(body.count)
        ? Math.max(1, Math.min(20, Math.floor(body.count)))
        : 1;

  await ensureTables(env);
  const id = genId();
  await exec(
    env,
    "INSERT INTO Rsvp (id, name, attendance, count, message, createdAt) VALUES (?, ?, ?, ?, ?, ?)",
    [id, name, attendance, count, message, new Date().toISOString()]
  );
  return json({ ok: true, rsvp: { id, name, attendance, count, message } });
}

/* ── Router ────────────────────────────────────────────────────── */

async function handleApi(request, env, url, path) {
  const method = request.method;

  let body = null;
  if (method === "POST" || method === "PUT") {
    try {
      body = await request.json();
    } catch {
      body = null;
    }
  }

  try {
    if (path === "/api/guests") {
      if (method === "GET") return await guestsGet(env);
      if (method === "POST") return await guestsPost(env, body);
      if (method === "PUT") return await guestsPut(env, url, body);
      if (method === "DELETE") return await guestsDelete(env, url);
      return json({ ok: false, error: "Method tidak diizinkan." }, 405);
    }
    if (path === "/api/guests/lookup") {
      if (method === "GET") return await guestsLookup(env, url);
      return json({ ok: false, error: "Method tidak diizinkan." }, 405);
    }
    if (path === "/api/rsvp") {
      if (method === "GET") return await rsvpGet(env);
      if (method === "POST") return await rsvpPost(env, body);
      return json({ ok: false, error: "Method tidak diizinkan." }, 405);
    }
    return json({ ok: false, error: "Not found" }, 404);
  } catch (err) {
    return json({ ok: false, error: errMsg(err) }, 500);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path.startsWith("/api/")) {
      return handleApi(request, env, url, path.replace(/\/+$/, "") || path);
    }
    // Semua request lain → static asset (dikelola Cloudflare Pages).
    return env.ASSETS.fetch(request);
  },
};
