const MAX_FILES = 5;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_MULTIPART_BYTES = MAX_FILE_BYTES + 256 * 1024;
const SESSION_SECONDS = 8 * 60 * 60;
const MAX_PAGE_SIZE = 100;
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const FILE_EXTENSION = /\.(xlsx|xls|csv|tsv|pdf|docx|pptx|zip|txt|pbix|png|jpg|jpeg)$/i;
const STATUSES = new Set(["submitted", "in_review", "scored", "published"]);
const encoder = new TextEncoder();

const API_HEADERS = {
  "Cache-Control": "private, no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

class ApiError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function json(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers: { ...API_HEADERS, ...headers } });
}

function isLocal(url) {
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
}

function requireSameOrigin(request, url) {
  const origin = request.headers.get("Origin");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if ((origin && origin !== url.origin) || (fetchSite && !["same-origin", "none"].includes(fetchSite))) {
    throw new ApiError(403, "Use the submission site to make this request.");
  }
}

function requireMethod(request, method) {
  if (request.method !== method) {
    throw new ApiError(405, "Method not allowed.", { Allow: method });
  }
}

function config(env) {
  const scoreMax = Number(env.SCORE_MAX);
  let wasUrl = "";
  if (env.WAS_URL) {
    try {
      const url = new URL(env.WAS_URL);
      if (url.protocol === "https:" && !url.username && !url.password) wasUrl = url.href;
    } catch {
      // The optional link is omitted until it is configured with a valid URL.
    }
  }

  return {
    submissionsOpen: String(env.SUBMISSIONS_OPEN).trim().toLowerCase() === "true" && Boolean(env.SUBMISSION_CODE),
    scoreMax: Number.isInteger(scoreMax) && scoreMax >= 1 && scoreMax <= 10000 ? scoreMax : 100,
    wasUrl,
  };
}

async function rateLimit(request, limiter) {
  if (!limiter) return;
  const address = request.headers.get("CF-Connecting-IP") || "local";
  const { success } = await limiter.limit({ key: address });
  if (!success) {
    throw new ApiError(429, "Too many attempts. Wait a minute and try again.", { "Retry-After": "60" });
  }
}

async function readBody(request, mediaType, maxBytes, parse) {
  const contentType = request.headers.get("Content-Type") || "";
  if (contentType.split(";")[0].trim().toLowerCase() !== mediaType) {
    throw new ApiError(415, "Unsupported request format.");
  }
  if (Number(request.headers.get("Content-Length")) > maxBytes) {
    throw new ApiError(413, "This request is too large.");
  }
  if (!request.body) throw new ApiError(400, "The request body is required.");

  let bytes = 0;
  const body = request.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) {
        controller.error(new Error("Request body exceeded its limit."));
        return;
      }
      controller.enqueue(chunk);
    },
  }));

  try {
    const response = new Response(body, { headers: { "Content-Type": contentType } });
    return await parse(response);
  } catch {
    if (bytes > maxBytes) throw new ApiError(413, "This request is too large.");
    throw new ApiError(400, "The request body could not be read.");
  }
}

async function readJson(request, maxBytes) {
  const body = await readBody(request, "application/json", maxBytes, (response) => response.json());
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "A JSON object is required.");
  }
  return body;
}

function checkText(value, label, max, required = false) {
  if (typeof value !== "string") throw new ApiError(400, `Enter a valid ${label}.`);
  const cleaned = value.trim();
  if (required && !cleaned) throw new ApiError(400, `Enter a ${label}.`);
  if (cleaned.length > max) throw new ApiError(400, `The ${label} must be ${max} characters or fewer.`);
  return cleaned;
}

async function equalSecrets(candidate, expected) {
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(candidate)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(left, right);
  }

  const candidateBytes = new Uint8Array(left);
  const expectedBytes = new Uint8Array(right);
  let mismatch = 0;
  for (let i = 0; i < expectedBytes.length; i++) mismatch |= candidateBytes[i] ^ expectedBytes[i];
  return mismatch === 0;
}

function checkFiles(files) {
  if (files.length < 1 || files.length > MAX_FILES) {
    throw new ApiError(400, "Attach between 1 and 5 files.");
  }
  let totalBytes = 0;
  return files.map((file) => {
    if (!(file instanceof File) || file.size === 0) throw new ApiError(400, "Each attachment must be a nonempty file.");
    const name = file.name.normalize("NFC").replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\\/:*?"<>|]/g, "_").trim();
    if (name.length > 180) throw new ApiError(400, "Use attachment names of 180 characters or fewer.");
    if (!FILE_EXTENSION.test(name)) throw new ApiError(400, `The file type for “${name}” is unsupported.`);

    totalBytes += file.size;
    if (totalBytes > MAX_FILE_BYTES) throw new ApiError(413, "Attachments must total 20 MB or less.");
    return { file, name, id: crypto.randomUUID() };
  });
}

async function storeFile(bucket, key, file) {
  // R2 requires a known length when writing a stream.
  const stream = new FixedLengthStream(file.size);
  await Promise.all([
    file.stream().pipeTo(stream.writable),
    bucket.put(key, stream.readable, { httpMetadata: { contentType: "application/octet-stream" } }),
  ]);
}

async function createSubmission(request, env) {
  const settings = config(env);
  if (!settings.submissionsOpen) throw new ApiError(403, "Submissions are currently closed.");
  await rateLimit(request, env.UPLOAD_RATE_LIMITER);

  const form = await readBody(request, "multipart/form-data", MAX_MULTIPART_BYTES, (response) => response.formData());
  const code = form.get("code");
  if (typeof code !== "string" || code.length > 256 || !await equalSecrets(code.trim(), env.SUBMISSION_CODE)) {
    throw new ApiError(403, "Check your submission code and try again.");
  }
  const name = checkText(form.get("name") ?? "", "name", 120, true);
  const email = checkText(form.get("email") ?? "", "email address", 254, true);
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) throw new ApiError(400, "Enter a valid email address.");
  const team = checkText(form.get("team") ?? "", "team name", 120);
  const notes = checkText(form.get("notes") ?? "", "submission notes", 2000);
  const files = checkFiles(form.getAll("files"));
  const receipt = crypto.randomUUID();
  const now = new Date().toISOString();
  const attachments = files.map((attachment) => ({
    ...attachment,
    key: `submissions/${receipt}/${attachment.id}`,
  }));

  try {
    for (const { key, file } of attachments) await storeFile(env.FILES, key, file);
  } catch (error) {
    try {
      await env.FILES.delete(attachments.map(({ key }) => key));
    } catch {
      console.error("Could not clean up an incomplete upload.");
    }
    throw error;
  }

  try {
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO submissions (receipt, name, email, team, notes, submitted_at, updated_at, max_score)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(receipt, name, email, team, notes, now, now, settings.scoreMax),
      ...attachments.map(({ id, name: fileName, file, key }, position) => env.DB.prepare(`
        INSERT INTO submission_files (id, receipt, position, name, size, object_key)
        VALUES (?, ?, ?, ?, ?, ?)
      `).bind(id, receipt, position, fileName, file.size, key)),
    ]);
  } catch (error) {
    // A timed-out write may still commit. Keep private objects so a committed row never loses its files.
    const saved = await env.DB.prepare("SELECT receipt FROM submissions WHERE receipt = ?").bind(receipt).first();
    if (!saved) throw error;
  }

  return json({ receipt }, 201);
}

function validId(id, message) {
  if (!ID_PATTERN.test(id)) throw new ApiError(404, message);
  return id.toLowerCase();
}

async function getReceipt(env, rawReceipt) {
  const missing = "No submission matches that receipt.";
  const receipt = validId(rawReceipt, missing);
  const row = await env.DB.prepare(`
    SELECT receipt, submitted_at, status, max_score, score, feedback
    FROM submissions WHERE receipt = ?
  `).bind(receipt).first();
  if (!row) throw new ApiError(404, missing);

  const published = row.status === "published";
  return json({
    receipt: row.receipt,
    submittedAt: row.submitted_at,
    status: row.status,
    score: published ? row.score : null,
    maxScore: row.max_score,
    feedback: published ? row.feedback : null,
  });
}

async function sessionKey(password) {
  const bytes = encoder.encode(password);
  return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

function toBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function signaturePayload(expires, nonce) {
  return encoder.encode(`was-admin-v1:${expires}.${nonce}`);
}

function cookieName(url) {
  return url.protocol === "https:" ? "__Secure-was_admin" : "was_admin";
}

function sessionCookie(url, token, lifetime) {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${cookieName(url)}=${token}; Path=/api/admin; Max-Age=${lifetime}; HttpOnly; SameSite=Strict${secure}`;
}

async function isAuthenticated(request, url, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const prefix = `${cookieName(url)}=`;
  const value = request.headers.get("Cookie")?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(prefix))?.slice(prefix.length);
  if (!value) return false;

  const match = /^(\d{1,12})\.([\da-f-]{36})\.([\w-]{43})$/.exec(value);
  if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false;
  const [, expires, nonce, encoded] = match;
  const decoded = atob(encoded.replace(/-/g, "+").replace(/_/g, "/") + "=");
  const signature = Uint8Array.from(decoded, (character) => character.charCodeAt(0));
  const key = await sessionKey(env.ADMIN_PASSWORD);
  return crypto.subtle.verify("HMAC", key, signature, signaturePayload(expires, nonce));
}

async function login(request, url, env) {
  if (!env.ADMIN_PASSWORD) throw new ApiError(503, "Admin sign-in is unavailable.");
  await rateLimit(request, env.AUTH_RATE_LIMITER);
  const { password } = await readJson(request, 4096);
  if (typeof password !== "string" || password.length > 512 || !await equalSecrets(password, env.ADMIN_PASSWORD)) {
    throw new ApiError(401, "The admin password is incorrect.");
  }

  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const nonce = crypto.randomUUID();
  const key = await sessionKey(env.ADMIN_PASSWORD);
  const signature = await crypto.subtle.sign("HMAC", key, signaturePayload(expires, nonce));
  const token = `${expires}.${nonce}.${toBase64Url(new Uint8Array(signature))}`;
  return json({ authenticated: true }, 200, { "Set-Cookie": sessionCookie(url, token, SESSION_SECONDS) });
}

function serializeSubmission(row, files) {
  return {
    receipt: row.receipt,
    name: row.name,
    email: row.email,
    team: row.team,
    notes: row.notes,
    submittedAt: row.submitted_at,
    status: row.status,
    score: row.score,
    maxScore: row.max_score,
    feedback: row.feedback,
    reviewNotes: row.review_notes,
    updatedAt: row.updated_at,
    files: files.map(({ id, name, size }) => ({ id, name, size })),
  };
}

async function filesFor(database, rows) {
  const filesByReceipt = new Map(rows.map(({ receipt }) => [receipt, []]));
  if (!rows.length) return filesByReceipt;

  const placeholders = rows.map(() => "?").join(",");
  const { results } = await database.prepare(`
    SELECT receipt, id, name, size FROM submission_files
    WHERE receipt IN (${placeholders}) ORDER BY position
  `).bind(...filesByReceipt.keys()).all();
  for (const file of results) filesByReceipt.get(file.receipt).push(file);
  return filesByReceipt;
}

function pageNumber(params, key, fallback, min, max) {
  const value = params.get(key) ?? fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new ApiError(400, "The requested page is invalid.");
  }
  return number;
}

async function listSubmissions(url, database) {
  const params = url.searchParams;
  const limit = pageNumber(params, "limit", MAX_PAGE_SIZE, 1, MAX_PAGE_SIZE);
  const offset = pageNumber(params, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
  const status = params.get("status");
  const search = checkText(params.get("q") ?? "", "search term", 180);
  const conditions = [];
  const bindings = [];

  if (status) {
    if (!STATUSES.has(status)) throw new ApiError(400, "The requested status is invalid.");
    conditions.push("status = ?");
    bindings.push(status);
  }
  if (search) {
    const pattern = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
    conditions.push("(name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR team LIKE ? ESCAPE '\\' OR receipt LIKE ? ESCAPE '\\')");
    bindings.push(pattern, pattern, pattern, pattern);
  }

  const filter = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const [{ results }, count] = await database.batch([
    database.prepare(`
      SELECT * FROM submissions ${filter} ORDER BY submitted_at DESC, receipt DESC LIMIT ? OFFSET ?
    `).bind(...bindings, limit, offset),
    database.prepare(`SELECT COUNT(*) AS total FROM submissions ${filter}`).bind(...bindings),
  ]);
  const files = await filesFor(database, results);
  const total = count.results[0].total;
  return json({
    submissions: results.map((row) => serializeSubmission(row, files.get(row.receipt))),
    total,
    hasMore: offset + results.length < total,
  });
}

async function updateSubmission(request, database, rawReceipt) {
  const missing = "Submission not found.";
  const receipt = validId(rawReceipt, missing);
  const body = await readJson(request, 64 * 1024);
  const row = await database.prepare("SELECT * FROM submissions WHERE receipt = ?").bind(receipt).first();
  if (!row) throw new ApiError(404, missing);
  const conflict = "This submission changed. Refresh it before saving.";
  if (body.updatedAt !== row.updated_at) throw new ApiError(409, conflict);

  const status = Object.hasOwn(body, "status") ? body.status : row.status;
  const score = Object.hasOwn(body, "score") ? body.score : row.score;
  const feedback = checkText(Object.hasOwn(body, "feedback") ? body.feedback : row.feedback, "feedback", 4000);
  const reviewNotes = checkText(Object.hasOwn(body, "reviewNotes") ? body.reviewNotes : row.review_notes, "review notes", 4000);
  if (!STATUSES.has(status)) throw new ApiError(400, "Choose a valid review status.");
  if (score !== null && (
    typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > row.max_score
    || Number(score.toFixed(2)) !== score
  )) {
    throw new ApiError(400, `Enter a score from 0 to ${row.max_score} with up to two decimal places.`);
  }
  if ((status === "scored" || status === "published") && score === null) {
    throw new ApiError(400, "Enter a score before marking the submission scored or published.");
  }

  const updatedAt = new Date(Math.max(Date.now(), Date.parse(row.updated_at) + 1)).toISOString();
  const updated = await database.prepare(`
    UPDATE submissions SET status = ?, score = ?, feedback = ?, review_notes = ?, updated_at = ?
    WHERE receipt = ? AND updated_at = ?
    RETURNING *
  `).bind(status, score, feedback, reviewNotes, updatedAt, receipt, body.updatedAt).first();
  if (!updated) throw new ApiError(409, conflict);
  const files = await filesFor(database, [updated]);
  return json({ submission: serializeSubmission(updated, files.get(receipt)) });
}

function attachmentHeader(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

async function downloadFile(env, rawId) {
  const missing = "Attachment not found.";
  const id = validId(rawId, missing);
  const file = await env.DB.prepare("SELECT name, object_key FROM submission_files WHERE id = ?").bind(id).first();
  if (!file) throw new ApiError(404, missing);
  const stored = await env.FILES.get(file.object_key);
  if (!stored) throw new ApiError(404, missing);

  return new Response(stored.body, {
    headers: {
      ...API_HEADERS,
      "Content-Type": "application/octet-stream",
      "Content-Disposition": attachmentHeader(file.name),
      "Content-Length": String(stored.size),
    },
  });
}

function csvRow(values) {
  return values.map((field) => {
    let text = String(field ?? "");
    if (/^[\t\r\n]|^[\s\u0000-\u0020]*[=+\-@＝＋－＠]/u.test(text)) text = `'${text}`;
    return `"${text.replaceAll('"', '""')}"`;
  }).join(",") + "\r\n";
}

async function exportPage(database, cursor) {
  const filter = cursor ? "WHERE (submitted_at, receipt) < (?, ?)" : "";
  const bindings = cursor ? [cursor.submitted_at, cursor.receipt] : [];
  const { results } = await database.prepare(`
    SELECT * FROM submissions ${filter}
    ORDER BY submitted_at DESC, receipt DESC LIMIT ?
  `).bind(...bindings, MAX_PAGE_SIZE).all();
  const files = await filesFor(database, results);
  return {
    rows: results,
    csv: results.map((row) => csvRow([
      row.receipt, row.name, row.email, row.team, row.submitted_at, row.status,
      row.score, row.max_score, row.feedback, row.review_notes, row.notes,
      files.get(row.receipt).map(({ name }) => name).join(" | "), row.updated_at,
    ])).join(""),
  };
}

async function exportSubmissions(database) {
  const header = csvRow([
    "Receipt", "Name", "Email", "Team", "Submitted at (UTC)", "Status", "Score", "Maximum score",
    "Contestant feedback", "Internal review notes", "Contestant notes", "Attachments", "Updated at (UTC)",
  ]);
  let page = await exportPage(database);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode("\uFEFF" + header + page.csv));
      if (page.rows.length < MAX_PAGE_SIZE) controller.close();
    },
    async pull(controller) {
      page = await exportPage(database, page.rows.at(-1));
      if (page.csv) controller.enqueue(encoder.encode(page.csv));
      if (page.rows.length < MAX_PAGE_SIZE) controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      ...API_HEADERS,
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": attachmentHeader("was-2027-submissions.csv"),
    },
  });
}

async function routeAdmin(request, url, env) {
  const { pathname } = url;
  if (pathname === "/api/admin/login") {
    requireMethod(request, "POST");
    return login(request, url, env);
  }
  if (pathname === "/api/admin/logout") {
    requireMethod(request, "POST");
    return json({ authenticated: false }, 200, { "Set-Cookie": sessionCookie(url, "", 0) });
  }

  const authenticated = await isAuthenticated(request, url, env);
  if (pathname === "/api/admin/session") {
    requireMethod(request, "GET");
    return json({ authenticated });
  }
  if (!authenticated) throw new ApiError(401, "Sign in to continue.");

  if (pathname === "/api/admin/submissions") {
    requireMethod(request, "GET");
    return listSubmissions(url, env.DB);
  }
  if (pathname === "/api/admin/export.csv") {
    requireMethod(request, "GET");
    return exportSubmissions(env.DB);
  }
  const review = /^\/api\/admin\/submissions\/([^/]+)$/.exec(pathname);
  if (review) {
    requireMethod(request, "PATCH");
    return updateSubmission(request, env.DB, review[1]);
  }
  const file = /^\/api\/admin\/files\/([^/]+)$/.exec(pathname);
  if (file) {
    requireMethod(request, "GET");
    return downloadFile(env, file[1]);
  }
  throw new ApiError(404, "This endpoint does not exist.");
}

async function routeApi(request, url, env) {
  if (url.protocol !== "https:" && !isLocal(url)) throw new ApiError(403, "Use HTTPS to access the submission site.");
  if (!["GET", "HEAD"].includes(request.method)) requireSameOrigin(request, url);

  const { pathname } = url;
  if (pathname === "/api/config") {
    requireMethod(request, "GET");
    return json(config(env));
  }
  if (pathname === "/api/submissions") {
    requireMethod(request, "POST");
    return createSubmission(request, env);
  }
  if (pathname === "/api/admin" || pathname.startsWith("/api/admin/")) return routeAdmin(request, url, env);
  const receipt = /^\/api\/submissions\/([^/]+)$/.exec(pathname);
  if (receipt) {
    requireMethod(request, "GET");
    return getReceipt(env, receipt[1]);
  }
  throw new ApiError(404, "This endpoint does not exist.");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/api" && !url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    try {
      return await routeApi(request, url, env);
    } catch (error) {
      if (error instanceof ApiError) return json({ error: error.message }, error.status, error.headers);
      console.error("WAS API request failed.", error?.name);
      return json({ error: "The server could not complete this request. Try again shortly." }, 500);
    }
  },
};
