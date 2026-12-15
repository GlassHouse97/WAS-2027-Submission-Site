const MAX_FILES = 5;
const MAX_EVENT_REQUEST_BYTES = 64 * 1024;
// Leave room for contestant details and file names alongside any code staff can save.
const MAX_UPLOAD_START_BYTES = MAX_EVENT_REQUEST_BYTES + 64 * 1024;
const LEGACY_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_LEGACY_BODY_BYTES = LEGACY_UPLOAD_BYTES + 256 * 1024;
const MAX_UPLOAD_BYTES = 125 * 1024 * 1024;
const UPLOAD_PART_BYTES = 8 * 1024 * 1024;
const UPLOAD_TTL_MS = 2 * 60 * 60 * 1000;
const UPLOAD_GRACE_MS = 15 * 60 * 1000;
const CLEANUP_BATCH_SIZE = 4;
const FILE_DELETION_BATCH_SIZE = 10;
const UPLOAD_EXPIRED = "This upload session expired. Start a new submission.";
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
  constructor(status, message, headers = {}, reason) {
    super(message);
    this.status = status;
    this.headers = headers;
    this.reason = reason;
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

function requireMethod(request, ...methods) {
  if (!methods.includes(request.method)) {
    throw new ApiError(405, "Method not allowed.", { Allow: methods.join(", ") });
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
    submissionsOpen: String(env.SUBMISSIONS_OPEN).trim().toLowerCase() === "true",
    scoreMax: Number.isInteger(scoreMax) && scoreMax >= 1 && scoreMax <= 10000 ? scoreMax : 100,
    wasUrl,
  };
}

async function uploadSchemaAvailable(database) {
  try {
    await database.prepare("SELECT 1 FROM upload_sessions LIMIT 1").first();
    return true;
  } catch {
    return false;
  }
}

async function publicConfig(env) {
  const settings = config(env);
  const submissionsOpen = settings.submissionsOpen && Boolean(await env.DB.prepare(`
    SELECT 1 FROM submission_events
    WHERE active = 1 AND (code_digest IS NOT NULL OR (id = 1 AND ? = 1))
    LIMIT 1
  `).bind(Number(Boolean(env.SUBMISSION_CODE))).first());
  const multipartUploads = submissionsOpen && await uploadSchemaAvailable(env.DB);
  return {
    ...settings,
    submissionsOpen,
    maxFiles: MAX_FILES,
    maxUploadBytes: multipartUploads ? MAX_UPLOAD_BYTES : LEGACY_UPLOAD_BYTES,
    multipartUploads,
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

function requireMediaType(request, mediaType) {
  const contentType = request.headers.get("Content-Type") || "";
  if (contentType.split(";")[0].trim().toLowerCase() !== mediaType) {
    throw new ApiError(415, "Unsupported request format.");
  }
  return contentType;
}

async function readBody(request, mediaType, maxBytes, parse) {
  const contentType = requireMediaType(request, mediaType);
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
  return equalDigests(new Uint8Array(left), new Uint8Array(right));
}

function equalDigests(left, right) {
  if (left.length !== right.length) return false;
  if (typeof crypto.subtle.timingSafeEqual === "function") return crypto.subtle.timingSafeEqual(left, right);
  let mismatch = 0;
  for (let i = 0; i < right.length; i++) mismatch |= left[i] ^ right[i];
  return mismatch === 0;
}

async function eventCodeDigest(database, code) {
  const settings = await database.prepare("SELECT salt FROM submission_event_settings WHERE id = 1").first();
  if (!settings) throw new Error("Submission event settings are missing.");
  const { salt } = settings;
  const bytes = encoder.encode(JSON.stringify(["was-event-code-v1", salt, code]));
  return toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

async function matchesLegacyCode(code, env) {
  return Boolean(env.SUBMISSION_CODE) && await equalSecrets(code, env.SUBMISSION_CODE);
}

async function findSubmissionEvent(value, env) {
  const code = typeof value === "string" ? value.trim() : "";
  if (code) {
    const [digest, legacy] = await Promise.all([eventCodeDigest(env.DB, code), matchesLegacyCode(code, env)]);
    // A direct primary query resolves the active event at the time the application admits an upload.
    const { results } = await env.DB.prepare(`
      SELECT id FROM submission_events
      WHERE active = 1 AND (code_digest = ? OR (id = 1 AND code_digest IS NULL AND ? = 1))
      LIMIT 2
    `).bind(digest, Number(legacy)).all();
    if (results.length === 1) return results[0].id;
  }
  throw new ApiError(403, "Check your submission code and try again.");
}

async function checkEventCode(value, env) {
  const code = typeof value === "string" ? value.trim() : "";
  if (!code) throw new ApiError(400, "Enter a submission code.");
  if (/[\x00-\x1f\x7f]/.test(code)) {
    throw new ApiError(400, "Use an event code without line breaks or other control characters.");
  }
  if (await equalSecrets(code, env.ADMIN_PASSWORD.trim())) {
    throw new ApiError(400, "Choose an event code that is different from the staff passphrase.");
  }
  const [digest, legacy] = await Promise.all([eventCodeDigest(env.DB, code), matchesLegacyCode(code, env)]);
  return { digest, legacy: Number(legacy) };
}

function serializeEvent(row, env) {
  return {
    id: row.id,
    name: row.name,
    active: Boolean(row.active),
    hasCode: row.code_digest !== null || (row.id === 1 && Boolean(env.SUBMISSION_CODE)),
    revision: row.revision,
  };
}

function eventConflict(reason) {
  const messages = {
    duplicate_name: "That event name is already in use.",
    duplicate_code: "That submission code is already assigned to an event.",
    stale_revision: "This event changed. Refresh its settings before saving.",
  };
  return new ApiError(409, messages[reason], {}, reason);
}

async function writeEvent(statement) {
  try {
    return await statement.first();
  } catch (error) {
    if (/UNIQUE constraint failed:\s*submission_events\.name\b/i.test(error?.message)) {
      throw eventConflict("duplicate_name");
    }
    if (/UNIQUE constraint failed:\s*submission_events\.code_digest\b/i.test(error?.message)) {
      throw eventConflict("duplicate_code");
    }
    throw error;
  }
}

function checkEventName(value) {
  const name = checkText(value, "event name", 120, true);
  if (/[\x00-\x1f\x7f]/.test(name)) {
    throw new ApiError(400, "Use an event name without line breaks or other control characters.");
  }
  return name.normalize("NFC");
}

function validEventId(value) {
  const id = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(id)) throw new ApiError(404, "Event not found.");
  return id;
}

async function listEvents(env) {
  const { results } = await env.DB.prepare(`
    SELECT id, name, active, code_digest, revision FROM submission_events ORDER BY id
  `).all();
  return json({ events: results.map((event) => serializeEvent(event, env)) });
}

async function createEvent(request, env) {
  const body = await readJson(request, MAX_EVENT_REQUEST_BYTES);
  const name = checkEventName(body.name);
  const { digest, legacy } = await checkEventCode(body.code, env);
  // Reserve the fallback even while the default event is paused.
  const created = await writeEvent(env.DB.prepare(`
    INSERT INTO submission_events (name, code_digest)
    SELECT ?, ?
    WHERE ? = 0 OR NOT EXISTS (SELECT 1 FROM submission_events WHERE id = 1 AND code_digest IS NULL)
    RETURNING id, name, active, code_digest, revision
  `).bind(name, digest, legacy));
  if (!created) throw eventConflict("duplicate_code");
  return json({ event: serializeEvent(created, env) }, 201);
}

async function updateEvent(request, env, rawId) {
  const id = validEventId(rawId);
  const body = await readJson(request, MAX_EVENT_REQUEST_BYTES);
  const name = checkEventName(body.name);
  const { active, revision } = body;
  if (typeof active !== "boolean") throw new ApiError(400, "Choose whether this event is accepting submissions.");
  if (!Number.isSafeInteger(revision) || revision < 1) throw new ApiError(400, "A valid event revision is required.");
  const { digest, legacy } = Object.hasOwn(body, "code")
    ? await checkEventCode(body.code, env)
    : { digest: null, legacy: 0 };
  const updated = await writeEvent(env.DB.prepare(`
    UPDATE submission_events
    SET name = ?, active = ?, code_digest = COALESCE(?, code_digest), revision = revision + 1
    WHERE id = ? AND revision = ?
    AND (? = 0 OR id = 1 OR NOT EXISTS (SELECT 1 FROM submission_events WHERE id = 1 AND code_digest IS NULL))
    RETURNING id, name, active, code_digest, revision
  `).bind(name, Number(active), digest, id, revision, legacy));
  if (updated) return json({ event: serializeEvent(updated, env) });

  const current = await env.DB.prepare("SELECT revision FROM submission_events WHERE id = ?").bind(id).first();
  if (!current) throw new ApiError(404, "Event not found.");
  throw eventConflict(current.revision === revision ? "duplicate_code" : "stale_revision");
}

function checkFiles(files, maxBytes) {
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_FILES) {
    throw new ApiError(400, "Attach between 1 and 5 files.");
  }
  let totalBytes = 0;
  return files.map((file) => {
    if (typeof file?.name !== "string" || !Number.isSafeInteger(file.size) || file.size <= 0) {
      throw new ApiError(400, "Each attachment must be a nonempty file.");
    }
    const name = file.name.normalize("NFC").replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\\/:*?"<>|]/g, "_").trim();
    if (name.length > 180) throw new ApiError(400, "Use attachment names of 180 characters or fewer.");
    if (!FILE_EXTENSION.test(name)) throw new ApiError(400, `The file type for “${name}” is unsupported.`);

    totalBytes += file.size;
    if (totalBytes > maxBytes) throw new ApiError(413, `Attachments must total ${maxBytes / (1024 * 1024)} MiB or less.`);
    return { name, size: file.size, id: crypto.randomUUID() };
  });
}

async function checkDetails(details, env) {
  const eventId = await findSubmissionEvent(details.code, env);
  const name = checkText(details.name ?? "", "name", 120, true);
  const email = checkText(details.email ?? "", "email address", 254, true);
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) throw new ApiError(400, "Enter a valid email address.");
  const team = checkText(details.team ?? "", "team name", 120);
  const notes = checkText(details.notes ?? "", "submission notes", 2000);
  return { name, email, team, notes, eventId };
}

function attachmentKey(receipt, id) {
  return `submissions/${receipt}/${id}`;
}

async function findSavedSubmission(database, receipt) {
  return database.prepare("SELECT receipt FROM submissions WHERE receipt = ?").bind(receipt).first();
}

async function saveSubmission(database, receipt, details, files, sessionPayload) {
  const now = new Date().toISOString();
  const guard = sessionPayload === undefined ? "" : `WHERE EXISTS (
    SELECT 1 FROM upload_sessions WHERE receipt = ? AND payload = ? AND expires_at > ?
  )`;
  const values = sessionPayload === undefined ? [] : [receipt, sessionPayload, Date.now()];
  const statements = [
    database.prepare(`
      INSERT INTO submissions (receipt, name, email, team, notes, submitted_at, updated_at, max_score, event_id)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? ${guard}
    `).bind(receipt, details.name, details.email, details.team, details.notes, now, now, details.maxScore, details.eventId ?? null, ...values),
    ...files.map(({ id, name, size }, position) => database.prepare(`
      INSERT INTO submission_files (id, receipt, position, name, size, object_key)
      SELECT ?, ?, ?, ?, ?, ? ${guard}
    `).bind(id, receipt, position, name, size, attachmentKey(receipt, id), ...values)),
  ];
  if (sessionPayload !== undefined) {
    // Only a session that also inserted its submission row can be removed by completion.
    statements.push(database.prepare(`
      DELETE FROM upload_sessions WHERE receipt = ? AND payload = ?
      AND EXISTS (SELECT 1 FROM submissions WHERE receipt = ?)
    `).bind(receipt, sessionPayload, receipt));
  }

  try {
    const [insert] = await database.batch(statements);
    if (insert.meta.changes === 1) return true;
  } catch (error) {
    // A timed-out write may still commit. Keep private objects so a committed row never loses its files.
    if (await findSavedSubmission(database, receipt)) return true;
    throw error;
  }
  return Boolean(await findSavedSubmission(database, receipt));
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

  const form = await readBody(request, "multipart/form-data", MAX_LEGACY_BODY_BYTES, (response) => response.formData());
  const details = await checkDetails({
    code: form.get("code"),
    name: form.get("name"),
    email: form.get("email"),
    team: form.get("team"),
    notes: form.get("notes"),
  }, env);
  const rawFiles = form.getAll("files");
  if (rawFiles.some((file) => !(file instanceof File))) throw new ApiError(400, "Each attachment must be a nonempty file.");
  const files = checkFiles(rawFiles, LEGACY_UPLOAD_BYTES);
  const receipt = crypto.randomUUID();

  try {
    for (const [position, file] of rawFiles.entries()) {
      await storeFile(env.FILES, attachmentKey(receipt, files[position].id), file);
    }
  } catch (error) {
    try {
      await env.FILES.delete(files.map(({ id }) => attachmentKey(receipt, id)));
    } catch {
      console.error("Could not clean up an incomplete upload.");
    }
    throw error;
  }

  await saveSubmission(env.DB, receipt, { ...details, maxScore: settings.scoreMax }, files);
  return json({ receipt }, 201);
}

function resumeUpload(env, receipt, file) {
  return env.FILES.resumeMultipartUpload(attachmentKey(receipt, file.id), file.uploadId);
}

function missingMultipart(error) {
  return /\b10024\b|NoSuchUpload|multipart upload.*(?:does not exist|not found)/i.test(error?.message);
}

async function abortUpload(env, receipt, file) {
  try {
    await resumeUpload(env, receipt, file).abort();
  } catch (error) {
    if (!missingMultipart(error)) throw error;
  }
}

async function startUpload(request, env) {
  const settings = config(env);
  if (!settings.submissionsOpen) throw new ApiError(403, "Submissions are currently closed.");
  await rateLimit(request, env.UPLOAD_RATE_LIMITER);
  const body = await readJson(request, MAX_UPLOAD_START_BYTES);
  const details = await checkDetails(body, env);
  const files = checkFiles(body.files, MAX_UPLOAD_BYTES);
  if (!await uploadSchemaAvailable(env.DB)) {
    throw new ApiError(503, "Large uploads are temporarily unavailable. Refresh the page and try again.");
  }

  const receipt = crypto.randomUUID();
  const uploads = [];
  try {
    for (const file of files) {
      const upload = await env.FILES.createMultipartUpload(attachmentKey(receipt, file.id), {
        httpMetadata: { contentType: "application/octet-stream" },
      });
      uploads.push({ ...file, uploadId: upload.uploadId });
    }
  } catch (error) {
    await Promise.allSettled(uploads.map((file) => abortUpload(env, receipt, file)));
    throw error;
  }

  const payload = JSON.stringify({ ...details, maxScore: settings.scoreMax, files: uploads });
  const expiresAt = Date.now() + UPLOAD_TTL_MS;
  try {
    await env.DB.prepare("INSERT INTO upload_sessions (receipt, payload, expires_at) VALUES (?, ?, ?)")
      .bind(receipt, payload, expiresAt).run();
  } catch (error) {
    // Leave an uncertain write recoverable. Unstarted R2 uploads age out through R2's own lifecycle.
    if (!await readUploadSession(env.DB, receipt)) throw error;
  }
  return json({ receipt, partSize: UPLOAD_PART_BYTES, files: files.map(({ id }) => ({ id })) }, 201);
}

async function readUploadSession(database, receipt) {
  const row = await database.prepare("SELECT payload FROM upload_sessions WHERE receipt = ? AND expires_at > ?")
    .bind(receipt, Date.now()).first();
  if (!row) return null;
  const details = JSON.parse(row.payload);
  return details.cleaning ? null : { payload: row.payload, details };
}

async function putUploadPart(request, env, rawReceipt, rawFile, rawPartNumber) {
  requireMediaType(request, "application/octet-stream");
  const receipt = validId(rawReceipt, "Upload not found.");
  const id = validId(rawFile, "Attachment not found.");
  const partNumber = Number(rawPartNumber);
  const session = await readUploadSession(env.DB, receipt);
  if (!session) throw new ApiError(410, UPLOAD_EXPIRED);
  const file = session.details.files.find((attachment) => attachment.id === id);
  if (!file) throw new ApiError(404, "Attachment not found.");
  if (!/^\d+$/.test(rawPartNumber) || !Number.isInteger(partNumber) ||
      partNumber < 1 || partNumber > Math.ceil(file.size / UPLOAD_PART_BYTES)) {
    throw new ApiError(400, "The attachment part number is invalid.");
  }

  const size = Math.min(UPLOAD_PART_BYTES, file.size - (partNumber - 1) * UPLOAD_PART_BYTES);
  const contentLength = request.headers.get("Content-Length");
  const sizeError = "The attachment part did not contain the expected number of bytes.";
  if (!request.body || (contentLength !== null && Number(contentLength) !== size)) {
    throw new ApiError(400, sizeError);
  }

  let received = 0;
  let wrongSize = false;
  const body = request.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > size) {
        wrongSize = true;
        controller.error(new Error(sizeError));
      } else {
        controller.enqueue(chunk);
      }
    },
    flush(controller) {
      if (received !== size) {
        wrongSize = true;
        controller.error(new Error(sizeError));
      }
    },
  }));
  const stream = new FixedLengthStream(size);
  const upload = resumeUpload(env, receipt, file);
  try {
    const [part] = await Promise.all([
      upload.uploadPart(partNumber, stream.readable),
      body.pipeTo(stream.writable),
    ]);
    return json({ partNumber: part.partNumber, etag: part.etag });
  } catch (error) {
    if (wrongSize) throw new ApiError(400, sizeError);
    if (missingMultipart(error)) throw new ApiError(410, UPLOAD_EXPIRED);
    throw error;
  }
}

function partsByFile(manifest, files) {
  const invalid = "Every attachment must include all of its uploaded parts.";
  if (!Array.isArray(manifest) || manifest.length !== files.length) throw new ApiError(400, invalid);
  const entries = new Map(manifest.map((entry) => [entry?.id, entry?.parts]));
  return files.map((file) => {
    const parts = entries.get(file.id);
    if (!Array.isArray(parts) || parts.length !== Math.ceil(file.size / UPLOAD_PART_BYTES)) {
      throw new ApiError(400, invalid);
    }
    const result = new Map();
    for (const part of parts) {
      if (!Number.isInteger(part?.partNumber) || part.partNumber < 1 || part.partNumber > parts.length ||
          result.has(part.partNumber) || typeof part?.etag !== "string" || !/^[!-~]{1,512}$/.test(part.etag)) {
        throw new ApiError(400, invalid);
      }
      result.set(part.partNumber, { partNumber: part.partNumber, etag: part.etag });
    }
    return [...result.values()].sort((left, right) => left.partNumber - right.partNumber);
  });
}

async function finishObject(env, receipt, file, parts) {
  let stored;
  try {
    stored = await resumeUpload(env, receipt, file).complete(parts);
  } catch (error) {
    // Retrying a partially finalized entry, or completing it concurrently, can encounter finished files.
    stored = await env.FILES.head(attachmentKey(receipt, file.id));
    if (!stored) {
      if (/\b(?:10025|10048)\b|InvalidPart/i.test(error?.message)) {
        throw new ApiError(409, "An attachment is missing an uploaded part. Retry the upload.");
      }
      throw error;
    }
  }
  if (stored.size !== file.size) throw new Error("Finalized attachment size does not match the manifest.");
}

async function completeUpload(request, env, rawReceipt) {
  const receipt = validId(rawReceipt, "Upload not found.");
  const manifest = await readJson(request, 64 * 1024);
  const session = await readUploadSession(env.DB, receipt);
  if (!session) {
    if (await findSavedSubmission(env.DB, receipt)) return json({ receipt });
    throw new ApiError(410, UPLOAD_EXPIRED);
  }
  const { payload, details } = session;
  const parts = partsByFile(manifest.files, details.files);
  const now = Date.now();
  // Keep the session clear of cleanup while R2 assembles the files. Simultaneous requests can all finalize.
  const extension = await env.DB.prepare(`
    UPDATE upload_sessions SET expires_at = MAX(expires_at, ?)
    WHERE receipt = ? AND payload = ? AND expires_at > ?
  `).bind(now + UPLOAD_GRACE_MS, receipt, payload, now).run();
  if (extension.meta.changes === 1) {
    for (const [index, file] of details.files.entries()) {
      await finishObject(env, receipt, file, parts[index]);
    }
    if (await saveSubmission(env.DB, receipt, details, details.files, payload)) return json({ receipt });
  }
  if (await findSavedSubmission(env.DB, receipt)) return json({ receipt });
  throw new ApiError(410, UPLOAD_EXPIRED);
}

async function cleanupExpiredUploads(env) {
  if (!await uploadSchemaAvailable(env.DB)) return;
  const now = Date.now();
  const { results } = await env.DB.prepare(`
    SELECT receipt, payload FROM upload_sessions WHERE expires_at <= ?
    ORDER BY expires_at LIMIT ?
  `).bind(now, CLEANUP_BATCH_SIZE).all();
  for (const { receipt, payload } of results) {
    try {
      const details = JSON.parse(payload);
      const cleaning = JSON.stringify({ ...details, cleaning: true });
      // Claim cleanup before touching any object. A completion transaction checks this same payload.
      const claimed = await env.DB.prepare(`
        UPDATE upload_sessions SET payload = ?, expires_at = ?
        WHERE receipt = ? AND payload = ? AND expires_at <= ?
      `).bind(cleaning, Date.now() + UPLOAD_GRACE_MS, receipt, payload, now).run();
      if (claimed.meta.changes !== 1) continue;
      if (!await findSavedSubmission(env.DB, receipt)) {
        for (const file of details.files) await abortUpload(env, receipt, file);
        await env.FILES.delete(details.files.map(({ id }) => attachmentKey(receipt, id)));
      }
      await env.DB.prepare("DELETE FROM upload_sessions WHERE receipt = ? AND payload = ?")
        .bind(receipt, cleaning).run();
    } catch {
      // Keep the session so the next cleanup can retry the unfinished work.
      console.error("Could not clean up an expired upload session.");
    }
  }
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

function fromBase64Url(value) {
  const encoded = value.replace(/-/g, "+").replace(/_/g, "/");
  const decoded = atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, "="));
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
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
  const signature = fromBase64Url(encoded);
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
    eventId: row.event_id,
    eventName: row.event_name,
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
  const event = params.get("event");
  const search = checkText(params.get("q") ?? "", "search term", 180);
  const conditions = [];
  const bindings = [];

  if (status) {
    if (!STATUSES.has(status)) throw new ApiError(400, "The requested status is invalid.");
    conditions.push("s.status = ?");
    bindings.push(status);
  }
  if (event === "unassigned") {
    conditions.push("s.event_id IS NULL");
  } else if (event !== null) {
    const eventId = Number(event);
    if (!/^[1-9]\d*$/.test(event) || !Number.isSafeInteger(eventId)) {
      throw new ApiError(400, "The requested event is invalid.");
    }
    conditions.push("s.event_id = ?");
    bindings.push(eventId);
  }
  if (search) {
    const pattern = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
    conditions.push("(s.name LIKE ? ESCAPE '\\' OR s.email LIKE ? ESCAPE '\\' OR s.team LIKE ? ESCAPE '\\' OR s.receipt LIKE ? ESCAPE '\\')");
    bindings.push(pattern, pattern, pattern, pattern);
  }

  const filter = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const [{ results }, count] = await database.batch([
    database.prepare(`
      SELECT s.*, e.name AS event_name FROM submissions AS s
      LEFT JOIN submission_events AS e ON e.id = s.event_id
      ${filter} ORDER BY s.submitted_at DESC, s.receipt DESC LIMIT ? OFFSET ?
    `).bind(...bindings, limit, offset),
    database.prepare(`SELECT COUNT(*) AS total FROM submissions AS s ${filter}`).bind(...bindings),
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
    RETURNING *, (SELECT name FROM submission_events WHERE id = submissions.event_id) AS event_name
  `).bind(status, score, feedback, reviewNotes, updatedAt, receipt, body.updatedAt).first();
  if (!updated) throw new ApiError(409, conflict);
  const files = await filesFor(database, [updated]);
  return json({ submission: serializeSubmission(updated, files.get(receipt)) });
}

async function cleanupDeletedFiles(env, keys) {
  try {
    if (!keys) {
      const { results } = await env.DB.prepare(`
        SELECT object_key FROM pending_file_deletions ORDER BY object_key LIMIT ?
      `).bind(FILE_DELETION_BATCH_SIZE).all();
      keys = results.map(({ object_key }) => object_key);
    }
    if (!keys.length) return;

    // Retain the queue entries until storage confirms deletion. Repeating the R2 delete is safe.
    await env.FILES.delete(keys);
    const placeholders = keys.map(() => "?").join(", ");
    await env.DB.prepare(`DELETE FROM pending_file_deletions WHERE object_key IN (${placeholders})`)
      .bind(...keys).run();
  } catch {
    console.error("Could not clean up deleted submission files.");
  }
}

async function deleteSubmission(request, env, context, rawReceipt) {
  const receipt = validId(rawReceipt, "Submission not found.");
  const { updatedAt } = await readJson(request, 4096);
  const revision = typeof updatedAt === "string" ? Date.parse(updatedAt) : NaN;
  if (!Number.isFinite(revision) || new Date(revision).toISOString() !== updatedAt) {
    throw new ApiError(400, "A valid submission revision is required.");
  }

  const [queued, , , remaining] = await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO pending_file_deletions (object_key)
      SELECT f.object_key FROM submission_files AS f
      JOIN submissions AS s ON s.receipt = f.receipt
      WHERE s.receipt = ? AND s.updated_at = ?
      ON CONFLICT(object_key) DO NOTHING
      RETURNING object_key
    `).bind(receipt, updatedAt),
    env.DB.prepare(`
      DELETE FROM submission_files WHERE receipt = ?
      AND EXISTS (SELECT 1 FROM submissions WHERE receipt = ? AND updated_at = ?)
    `).bind(receipt, receipt, updatedAt),
    env.DB.prepare("DELETE FROM submissions WHERE receipt = ? AND updated_at = ?").bind(receipt, updatedAt),
    env.DB.prepare("SELECT receipt FROM submissions WHERE receipt = ?").bind(receipt),
  ]);
  if (remaining.results.length) throw new ApiError(409, "This submission changed. Refresh it before deleting.");

  if (queued.results.length) {
    context.waitUntil(cleanupDeletedFiles(env, queued.results.map(({ object_key }) => object_key)));
  }
  return json({ deleted: true });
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
  const filter = cursor ? "WHERE (s.submitted_at, s.receipt) < (?, ?)" : "";
  const bindings = cursor ? [cursor.submitted_at, cursor.receipt] : [];
  const { results } = await database.prepare(`
    SELECT s.*, e.name AS event_name FROM submissions AS s
    LEFT JOIN submission_events AS e ON e.id = s.event_id
    ${filter} ORDER BY s.submitted_at DESC, s.receipt DESC LIMIT ?
  `).bind(...bindings, MAX_PAGE_SIZE).all();
  const files = await filesFor(database, results);
  return {
    rows: results,
    csv: results.map((row) => csvRow([
      row.receipt, row.name, row.email, row.team, row.submitted_at, row.status,
      row.score, row.max_score, row.feedback, row.review_notes, row.notes,
      files.get(row.receipt).map(({ name }) => name).join(" | "), row.updated_at, row.event_name,
    ])).join(""),
  };
}

async function exportSubmissions(database) {
  const header = csvRow([
    "Receipt", "Name", "Email", "Team", "Submitted at (UTC)", "Status", "Score", "Maximum score",
    "Contestant feedback", "Internal review notes", "Contestant notes", "Attachments", "Updated at (UTC)", "Event",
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

async function routeAdmin(request, url, env, context) {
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

  if (pathname === "/api/admin/events") {
    requireMethod(request, "GET", "POST");
    if (request.method === "POST") return createEvent(request, env);
    return listEvents(env);
  }
  const event = /^\/api\/admin\/events\/([^/]+)$/.exec(pathname);
  if (event) {
    requireMethod(request, "PATCH");
    return updateEvent(request, env, event[1]);
  }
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
    requireMethod(request, "PATCH", "DELETE");
    if (request.method === "DELETE") return deleteSubmission(request, env, context, review[1]);
    return updateSubmission(request, env.DB, review[1]);
  }
  const file = /^\/api\/admin\/files\/([^/]+)$/.exec(pathname);
  if (file) {
    requireMethod(request, "GET");
    return downloadFile(env, file[1]);
  }
  throw new ApiError(404, "This endpoint does not exist.");
}

async function routeApi(request, url, env, context) {
  if (url.protocol !== "https:" && !isLocal(url)) throw new ApiError(403, "Use HTTPS to access the submission site.");
  if (!["GET", "HEAD"].includes(request.method)) requireSameOrigin(request, url);

  const { pathname } = url;
  if (pathname === "/api/config") {
    requireMethod(request, "GET");
    return json(await publicConfig(env));
  }
  if (pathname === "/api/submissions") {
    requireMethod(request, "POST");
    return createSubmission(request, env);
  }
  if (pathname === "/api/uploads") {
    requireMethod(request, "POST");
    return startUpload(request, env);
  }
  const completed = /^\/api\/uploads\/([^/]+)\/complete$/.exec(pathname);
  if (completed) {
    requireMethod(request, "POST");
    return completeUpload(request, env, completed[1]);
  }
  const part = /^\/api\/uploads\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (part) {
    requireMethod(request, "PUT");
    return putUploadPart(request, env, part[1], part[2], part[3]);
  }
  if (pathname === "/api/admin" || pathname.startsWith("/api/admin/")) return routeAdmin(request, url, env, context);
  const receipt = /^\/api\/submissions\/([^/]+)$/.exec(pathname);
  if (receipt) {
    requireMethod(request, "GET");
    return getReceipt(env, receipt[1]);
  }
  throw new ApiError(404, "This endpoint does not exist.");
}

export default {
  scheduled(_controller, env, context) {
    context.waitUntil(cleanupExpiredUploads(env));
    context.waitUntil(cleanupDeletedFiles(env));
  },
  async fetch(request, env, context) {
    const url = new URL(request.url);
    if (url.pathname !== "/api" && !url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    try {
      return await routeApi(request, url, env, context);
    } catch (error) {
      if (error instanceof ApiError) {
        const details = error.reason ? { reason: error.reason } : {};
        return json({ error: error.message, ...details }, error.status, error.headers);
      }
      console.error("WAS API request failed.", error?.name);
      return json({ error: "The server could not complete this request. Try again shortly." }, 500);
    }
  },
};
