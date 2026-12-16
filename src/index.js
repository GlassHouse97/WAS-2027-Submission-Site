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
const RECEIPT_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const RECEIPT_LENGTH = 8;
const EDIT_CONFLICT = "This entry was updated elsewhere. Check its status to load the latest version.";
const EDIT_GRADED = "A reviewer has started grading this entry. Your last confirmed submission is the version being reviewed.";
const EDIT_CLOSED = "Edits are unavailable. Check that the event is open and the event code is current.";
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
      SELECT id, code_digest FROM submission_events
      WHERE active = 1 AND (code_digest = ? OR (id = 1 AND code_digest IS NULL AND ? = 1))
      LIMIT 2
    `).bind(digest, Number(legacy)).all();
    if (results.length === 1) return { id: results[0].id, digest, legacy: results[0].code_digest === null };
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

function eventDeletionText(name) {
  return name.replace(/\s/g, "_");
}

function serializeEvent(row, env) {
  return {
    id: row.id,
    name: row.name,
    deleteConfirmation: eventDeletionText(row.name),
    active: Boolean(row.active),
    hasCode: row.code_digest !== null || (row.id === 1 && Boolean(env.SUBMISSION_CODE)),
    hasSubmissions: Boolean(row.has_submissions),
    hasUploads: Boolean(row.has_uploads),
    revision: row.revision,
  };
}

function eventConflict(reason) {
  const messages = {
    duplicate_name: "That event name is already in use.",
    duplicate_code: "That submission code is already assigned to an event.",
    stale_revision: "This event changed. Refresh its settings before saving.",
    event_has_submissions: "This event has submissions. Pause it to stop new submissions and keep its records.",
    event_has_uploads: "This event has an upload in progress. Wait for it to finish or expire, then refresh events.",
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

// Use the very same predicates for the dashboard and the atomic delete. New
// submissions and edits store their event ID in different session fields.
const EVENT_HAS_SUBMISSIONS = "EXISTS (SELECT 1 FROM submissions WHERE event_id = submission_events.id)";
const EVENT_HAS_UPLOADS = `EXISTS (
  SELECT 1 FROM upload_sessions
  WHERE expires_at > ? AND json_extract(payload, '$.cleaning') IS NOT 1
    AND COALESCE(json_extract(payload, '$.eventId'), json_extract(payload, '$.event.id')) = submission_events.id
)`;
const EVENT_FIELDS = `id, name, active, code_digest, revision,
  ${EVENT_HAS_SUBMISSIONS} AS has_submissions, ${EVENT_HAS_UPLOADS} AS has_uploads`;

async function listEvents(env) {
  const { results } = await env.DB.prepare(`
    SELECT ${EVENT_FIELDS} FROM submission_events ORDER BY id
  `).bind(Date.now()).all();
  return json({ events: results.map((event) => serializeEvent(event, env)) });
}

async function createEvent(request, env) {
  const body = await readJson(request, MAX_EVENT_REQUEST_BYTES);
  const name = checkEventName(body.name);
  const { digest, legacy } = await checkEventCode(body.code, env);
  // Reserve the fallback even while the default event is paused.
  // SQLite reuses deleted row IDs. Give new events random 52-bit IDs so stale
  // admin pages cannot target a replacement event and ID 1 stays reserved.
  const created = await writeEvent(env.DB.prepare(`
    INSERT INTO submission_events (id, name, code_digest)
    SELECT 2 + abs(random() % 4503599627370496), ?, ?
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
    RETURNING ${EVENT_FIELDS}
  `).bind(name, Number(active), digest, id, revision, legacy, Date.now()));
  if (updated) return json({ event: serializeEvent(updated, env) });

  const current = await env.DB.prepare("SELECT revision FROM submission_events WHERE id = ?").bind(id).first();
  if (!current) throw new ApiError(404, "Event not found.");
  throw eventConflict(current.revision === revision ? "duplicate_code" : "stale_revision");
}

async function deleteEvent(request, env, rawId) {
  const id = validEventId(rawId);
  const { revision, confirmName } = await readJson(request, 4096);
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new ApiError(400, "A valid event revision is required.");
  }
  const mismatch = "Type the confirmation text with underscores and leave out the quotation marks.";
  if (typeof confirmName !== "string" || !confirmName) throw new ApiError(400, mismatch);

  const event = await env.DB.prepare("SELECT name, revision FROM submission_events WHERE id = ?").bind(id).first();
  if (!event) throw new ApiError(404, "Event not found.");
  if (event.revision !== revision) throw eventConflict("stale_revision");
  if (eventDeletionText(event.name) !== confirmName) throw new ApiError(400, mismatch);

  // Different names can produce the same confirmation text. Keep the final
  // check tied to the original event, spelling and revision.
  const deleted = await env.DB.prepare(`
    DELETE FROM submission_events
    WHERE id = ? AND revision = ? AND name = ? COLLATE BINARY
      AND NOT ${EVENT_HAS_SUBMISSIONS} AND NOT ${EVENT_HAS_UPLOADS}
    RETURNING id
  `).bind(id, revision, event.name, Date.now()).first();
  if (deleted) return json({ deleted: true });

  const current = await env.DB.prepare(`SELECT ${EVENT_FIELDS} FROM submission_events WHERE id = ?`)
    .bind(Date.now(), id).first();
  if (!current) throw new ApiError(404, "Event not found.");
  if (current.revision !== revision) throw eventConflict("stale_revision");
  if (current.has_submissions) throw eventConflict("event_has_submissions");
  if (current.has_uploads) throw eventConflict("event_has_uploads");
  throw eventConflict("stale_revision");
}

function checkFiles(files, maxBytes, retained = []) {
  if (!Array.isArray(files) || files.length + retained.length < 1 || files.length + retained.length > MAX_FILES) {
    throw new ApiError(400, "Attach between 1 and 5 files.");
  }
  let totalBytes = retained.reduce((sum, file) => sum + file.size, 0);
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
  const { id: eventId } = await findSubmissionEvent(details.code, env);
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

function newReceipt() {
  // 32 symbols, 5 independent bits per character. Exclude I, O, 0 and 1.
  const bytes = crypto.getRandomValues(new Uint8Array(RECEIPT_LENGTH));
  return Array.from(bytes, (byte) => RECEIPT_ALPHABET[byte & 31]).join("");
}

function validReceipt(value, message = "No submission matches that receipt.") {
  if (typeof value === "string") {
    const code = value.trim();
    if (ID_PATTERN.test(code)) return code.toLowerCase();
    const compact = code.replace(/[\s-]/g, "").toUpperCase();
    if (compact.length === RECEIPT_LENGTH && [...compact].every((char) => RECEIPT_ALPHABET.includes(char))) return compact;
  }
  throw new ApiError(404, message);
}

async function findSavedSubmission(database, uploadId) {
  // A completion can be retried even after a later edit. Pre-upgrade uploads
  // used the receipt itself as the session identifier.
  return database.prepare(`
    SELECT receipt FROM submissions WHERE initial_upload_id = ? OR receipt = ?
    UNION ALL SELECT receipt FROM submission_history WHERE upload_id = ?
    LIMIT 1
  `).bind(uploadId, uploadId, uploadId).first();
}

async function saveSubmission(database, uploadId, details, files, sessionPayload) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const receipt = details.shortReceipt ? newReceipt() : uploadId;
    try {
      const saved = await insertSubmission(database, uploadId, receipt, details, files, sessionPayload);
      if (saved) return receipt;
      return (await findSavedSubmission(database, uploadId))?.receipt;
    } catch (error) {
      // Resolve an ambiguous write by upload ID, never by a potentially colliding code.
      const existing = await findSavedSubmission(database, uploadId);
      if (existing) return existing.receipt;
      if (!/UNIQUE constraint failed: submissions\.receipt\b/.test(error.message)) throw error;
    }
  }
  throw new ApiError(503, "Could not assign a receipt. Try again.");
}

async function insertSubmission(database, uploadId, receipt, details, files, sessionPayload) {
  const now = new Date().toISOString();
  const guard = `WHERE EXISTS (
    SELECT 1 FROM upload_sessions WHERE receipt = ? AND payload = ? AND expires_at > ?
  )`;
  const values = [uploadId, sessionPayload, Date.now()];
  const statements = [
    database.prepare(`
      INSERT INTO submissions (receipt, initial_upload_id, name, email, team, notes, submitted_at, updated_at, max_score, event_id)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? ${guard}
    `).bind(receipt, uploadId, details.name, details.email, details.team, details.notes, now, now, details.maxScore, details.eventId ?? null, ...values),
    ...files.map(({ id, name, size }, position) => database.prepare(`
      INSERT INTO submission_files (id, receipt, position, name, size, object_key)
      SELECT ?, ?, ?, ?, ?, ? ${guard}
    `).bind(id, receipt, position, name, size, attachmentKey(uploadId, id), ...values)),
    // Only a session that also inserted its submission row can be removed by completion.
    database.prepare(`
      DELETE FROM upload_sessions WHERE receipt = ? AND payload = ?
      AND EXISTS (SELECT 1 FROM submissions WHERE receipt = ?)
    `).bind(uploadId, sessionPayload, receipt),
  ];

  const [insert] = await database.batch(statements);
  return insert.meta.changes === 1;
}

async function storeFile(bucket, key, file) {
  // R2 requires a known length when writing a stream.
  const stream = new FixedLengthStream(file.size);
  await Promise.all([
    file.stream().pipeTo(stream.writable),
    bucket.put(key, stream.readable, { httpMetadata: { contentType: "application/octet-stream" } }),
  ]);
}

// Claim the event in the same statement that checks it still exists. Either
// deletion wins and the upload stops, or this session prevents deletion.
async function registerUpload(database, uploadId, details) {
  const payload = JSON.stringify(details);
  const eventId = details.eventId ?? details.event.id;
  let result;
  try {
    result = await database.prepare(`
      INSERT INTO upload_sessions (receipt, payload, expires_at)
      SELECT ?, ?, ? FROM submission_events WHERE id = ?
    `).bind(uploadId, payload, Date.now() + UPLOAD_TTL_MS, eventId).run();
  } catch (error) {
    // A timed-out insert may have committed. Keep that session recoverable.
    const existing = await database.prepare("SELECT payload FROM upload_sessions WHERE receipt = ?").bind(uploadId).first();
    if (existing?.payload !== payload) throw error;
    return payload;
  }
  if (!result.meta.changes) throw new ApiError(409, "This event is no longer available.", {}, "event_removed");
  return payload;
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
  const uploadId = crypto.randomUUID();
  // Protect even a single-request upload while its files are being saved to R2.
  const entry = { ...details, maxScore: settings.scoreMax, shortReceipt: true, singleRequest: true, files };
  const payload = await registerUpload(env.DB, uploadId, entry);

  try {
    for (const [position, file] of rawFiles.entries()) {
      await storeFile(env.FILES, attachmentKey(uploadId, files[position].id), file);
    }
  } catch (error) {
    try {
      await env.FILES.delete(files.map(({ id }) => attachmentKey(uploadId, id)));
      await env.DB.prepare("DELETE FROM upload_sessions WHERE receipt = ? AND payload = ?").bind(uploadId, payload).run();
    } catch {
      console.error("Could not clean up an incomplete upload.");
    }
    throw error;
  }

  const receipt = await saveSubmission(env.DB, uploadId, entry, files, payload);
  if (!receipt) throw new ApiError(410, UPLOAD_EXPIRED);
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

// The same eligibility rules apply to status, unlocking the editor and committing changes.
const BEFORE_GRADING = "s.status = 'submitted' AND s.score IS NULL AND s.feedback = '' AND s.review_notes = ''";
const EVENT_MATCH = "e.active = 1 AND (e.code_digest = ? OR (e.id = 1 AND e.code_digest IS NULL AND ? = 1))";

async function editableEntry(env, rawReceipt, code) {
  if (!config(env).submissionsOpen) throw new ApiError(403, EDIT_CLOSED);
  const receipt = validReceipt(rawReceipt);
  const event = await findSubmissionEvent(code, env);
  // Read a single consistent version, including only attachments that belong to this receipt.
  const [entry, attachments] = await env.DB.batch([
    env.DB.prepare(`
      SELECT s.updated_at, s.notes, (${BEFORE_GRADING}) AS eligible
      FROM submissions s JOIN submission_events e ON e.id = s.event_id
      WHERE s.receipt = ? AND s.event_id = ? AND ${EVENT_MATCH}
    `).bind(receipt, event.id, event.digest, Number(event.legacy)),
    env.DB.prepare(`
      SELECT id, name, size, object_key FROM submission_files WHERE receipt = ? ORDER BY position
    `).bind(receipt),
  ]);
  const row = entry.results[0];
  if (!row) throw new ApiError(403, "Check your receipt and the event code for this entry.");
  if (!row.eligible) throw new ApiError(409, EDIT_GRADED, {}, "edit_locked");
  return { receipt, event, updatedAt: row.updated_at, notes: row.notes, files: attachments.results };
}

async function openEditor(request, env, rawReceipt) {
  const { code } = await readJson(request, MAX_UPLOAD_START_BYTES);
  const { receipt, updatedAt, notes, files } = await editableEntry(env, rawReceipt, code);
  return json({ receipt, updatedAt, notes, files: files.map(({ id, name, size }) => ({ id, name, size })) });
}

async function prepareEdit(body, env) {
  const entry = await editableEntry(env, body.editReceipt, body.code);
  if (entry.updatedAt !== body.updatedAt) throw new ApiError(409, EDIT_CONFLICT, {}, "edit_stale");
  const ids = body.keepFileIds;
  if (!Array.isArray(ids) || ids.length > MAX_FILES || new Set(ids).size !== ids.length) {
    throw new ApiError(400, "Choose which of the saved files to keep.");
  }
  const retained = ids.map((id) => {
    const file = entry.files.find((item) => item.id === id);
    if (!file) throw new ApiError(400, "A selected file does not belong to this submission.");
    return file;
  });
  const notes = checkText(body.notes ?? entry.notes, "submission notes", 2000);
  return { editReceipt: entry.receipt, event: entry.event, updatedAt: entry.updatedAt, notes, retained };
}

async function startUpload(request, env) {
  const settings = config(env);
  if (!settings.submissionsOpen) throw new ApiError(403, "Submissions are currently closed.");
  await rateLimit(request, env.UPLOAD_RATE_LIMITER);
  const body = await readJson(request, MAX_UPLOAD_START_BYTES);
  const details = Object.hasOwn(body, "editReceipt")
    ? await prepareEdit(body, env)
    : { ...await checkDetails(body, env), maxScore: settings.scoreMax, shortReceipt: true };
  const files = checkFiles(body.files, MAX_UPLOAD_BYTES, details.retained);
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

  try {
    await registerUpload(env.DB, receipt, { ...details, files: uploads });
  } catch (error) {
    if (error.reason === "event_removed") {
      await Promise.allSettled(uploads.map((file) => abortUpload(env, receipt, file)));
    }
    throw error;
  }
  return json({ receipt, partSize: UPLOAD_PART_BYTES, files: files.map(({ id }) => ({ id })) }, 201);
}

async function readUploadSession(database, receipt) {
  const row = await database.prepare("SELECT payload FROM upload_sessions WHERE receipt = ? AND expires_at > ?")
    .bind(receipt, Date.now()).first();
  if (!row) return null;
  const details = JSON.parse(row.payload);
  return details.cleaning || details.singleRequest ? null : { payload: row.payload, details };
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

async function saveEdit(env, uploadId, { payload, details }) {
  const { editReceipt: receipt, updatedAt, event, retained, files, notes } = details;
  if (!config(env).submissionsOpen) throw new ApiError(403, EDIT_CLOSED);
  const db = env.DB;
  // The legacy fallback is a Worker setting, so re-check it as well as the D1 code.
  const legacy = event.legacy && Boolean(env.SUBMISSION_CODE)
    && await eventCodeDigest(db, env.SUBMISSION_CODE) === event.digest;
  const now = Date.now();
  const savedAt = new Date(Math.max(now, Date.parse(updatedAt) + 1)).toISOString();
  const attachments = [...retained, ...files.map(({ id, name, size }) => ({
    id, name, size, object_key: attachmentKey(uploadId, id),
  }))];

  // The archive row is the claim on this revision. It can only be created while
  // the event, staff lock, entry version, and unexpired session all still match.
  // Every operation in this D1 transaction requires that claim AND its session,
  // so a duplicate completion cannot overwrite a newer edit.
  const claimed = `EXISTS (
    SELECT 1 FROM submission_history h JOIN upload_sessions u ON u.receipt = h.upload_id
    WHERE h.upload_id = ?
  )`;
  const [archive] = await db.batch([
    db.prepare(`
      INSERT INTO submission_history (upload_id, receipt, version, saved_at, notes)
      SELECT ?, s.receipt, s.edit_count + 1, COALESCE(s.edited_at, s.submitted_at), s.notes
      FROM submissions s JOIN submission_events e ON e.id = s.event_id
      WHERE s.receipt = ? AND s.updated_at = ? AND s.event_id = ?
        AND ${BEFORE_GRADING} AND ${EVENT_MATCH}
        AND EXISTS (SELECT 1 FROM upload_sessions WHERE receipt = ? AND payload = ? AND expires_at > ?)
    `).bind(uploadId, receipt, updatedAt, event.id, event.digest, Number(legacy), uploadId, payload, now),
    db.prepare(`
      INSERT INTO submission_history_files (upload_id, position, id, name, size, object_key)
      SELECT ?, position, id, name, size, object_key FROM submission_files
      WHERE receipt = ? AND ${claimed}
    `).bind(uploadId, receipt, uploadId),
    db.prepare(`DELETE FROM submission_files WHERE receipt = ? AND ${claimed}`).bind(receipt, uploadId),
    ...attachments.map((file, position) => db.prepare(`
      INSERT INTO submission_files (id, receipt, position, name, size, object_key)
      SELECT ?, ?, ?, ?, ?, ? WHERE ${claimed}
    `).bind(file.id, receipt, position, file.name, file.size, file.object_key, uploadId)),
    db.prepare(`
      UPDATE submissions SET notes = ?, edited_at = ?, updated_at = ?, edit_count = edit_count + 1
      WHERE receipt = ? AND ${claimed}
    `).bind(notes, savedAt, savedAt, receipt, uploadId),
    db.prepare(`DELETE FROM upload_sessions WHERE receipt = ? AND ${claimed}`).bind(uploadId, uploadId),
  ]);
  if (archive.meta.changes === 1) return receipt;
  const saved = await findSavedSubmission(db, uploadId);
  if (saved) return saved.receipt;
  const current = await db.prepare(`
    SELECT (${BEFORE_GRADING}) AS eligible FROM submissions s
    JOIN submission_events e ON e.id = s.event_id
    WHERE s.receipt = ? AND e.id = ? AND ${EVENT_MATCH}
  `).bind(receipt, event.id, event.digest, Number(legacy)).first();
  if (!current) throw new ApiError(403, EDIT_CLOSED);
  if (!current.eligible) throw new ApiError(409, EDIT_GRADED, {}, "edit_locked");
  throw new ApiError(409, EDIT_CONFLICT, {}, "edit_stale");
}

async function completeUpload(request, env, rawReceipt) {
  const receipt = validId(rawReceipt, "Upload not found.");
  const manifest = await readJson(request, 64 * 1024);
  const session = await readUploadSession(env.DB, receipt);
  if (!session) {
    const saved = await findSavedSubmission(env.DB, receipt);
    if (saved) return json(saved);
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
    const savedReceipt = details.editReceipt
      ? await saveEdit(env, receipt, session)
      : await saveSubmission(env.DB, receipt, details, details.files, payload);
    if (savedReceipt) return json({ receipt: savedReceipt });
  }
  const saved = await findSavedSubmission(env.DB, receipt);
  if (saved) return json(saved);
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
      if (details.files.length && !await findSavedSubmission(env.DB, receipt)) {
        if (!details.singleRequest) {
          for (const file of details.files) await abortUpload(env, receipt, file);
        }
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
  const receipt = validReceipt(rawReceipt, missing);
  const row = await env.DB.prepare(`
    SELECT s.receipt, s.submitted_at, s.edited_at, s.status, s.max_score, s.score, s.feedback,
      (${BEFORE_GRADING} AND e.active = 1 AND (e.code_digest IS NOT NULL OR (e.id = 1 AND ? = 1))) AS eligible
    FROM submissions s LEFT JOIN submission_events e ON e.id = s.event_id WHERE s.receipt = ?
  `).bind(Number(Boolean(env.SUBMISSION_CODE)), receipt).first();
  if (!row) throw new ApiError(404, missing);

  const published = row.status === "published";
  return json({
    receipt: row.receipt,
    submittedAt: row.submitted_at,
    editedAt: row.edited_at,
    canEdit: config(env).submissionsOpen && Boolean(row.eligible),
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
    editedAt: row.edited_at,
    editCount: row.edit_count,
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

async function openReview(database, rawReceipt) {
  const receipt = validReceipt(rawReceipt, "Submission not found.");
  // Claim the newest committed entry before showing its files. Reopening a
  // review must not invalidate another grader's draft or unpublish a score.
  const [, entry, attachments] = await database.batch([
    database.prepare(`
      UPDATE submissions SET status = 'in_review',
        updated_at = MAX(?, strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds'))
      WHERE receipt = ? AND status = 'submitted'
    `).bind(new Date().toISOString(), receipt),
    database.prepare(`
      SELECT s.*, e.name AS event_name FROM submissions s
      LEFT JOIN submission_events e ON e.id = s.event_id WHERE s.receipt = ?
    `).bind(receipt),
    database.prepare("SELECT id, name, size FROM submission_files WHERE receipt = ? ORDER BY position").bind(receipt),
  ]);
  if (!entry.results.length) throw new ApiError(404, "Submission not found.");
  return json({ submission: serializeSubmission(entry.results[0], attachments.results) });
}

async function getHistory(database, rawReceipt) {
  const missing = "Submission not found.";
  const receipt = validReceipt(rawReceipt, missing);
  const [current, versions, attachments] = await database.batch([
    database.prepare("SELECT 1 FROM submissions WHERE receipt = ?").bind(receipt),
    database.prepare(`
      SELECT version, saved_at AS savedAt, notes
      FROM submission_history WHERE receipt = ? ORDER BY version DESC
    `).bind(receipt),
    database.prepare(`
      SELECT h.version, f.id, f.name, f.size
      FROM submission_history_files f JOIN submission_history h ON h.upload_id = f.upload_id
      WHERE h.receipt = ? ORDER BY h.version DESC, f.position
    `).bind(receipt),
  ]);
  if (!current.results.length) throw new ApiError(404, missing);
  const files = new Map(versions.results.map(({ version }) => [version, []]));
  for (const { version, ...file } of attachments.results) files.get(version).push(file);
  return json({ history: versions.results.map((row) => ({ ...row, files: files.get(row.version) })) });
}

async function updateSubmission(request, database, rawReceipt) {
  const missing = "Submission not found.";
  const receipt = validReceipt(rawReceipt, missing);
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
  if (status === "submitted" && (row.status !== "submitted" || score !== null || feedback || reviewNotes)) {
    throw new ApiError(400, "Start grading before saving review work. Graded entries cannot return to the waiting queue.");
  }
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
    // Prior versions can reference many files. Scheduled cleanup drains any remainder.
    const batch = keys.slice(0, FILE_DELETION_BATCH_SIZE);
    await env.FILES.delete(batch);
    const placeholders = batch.map(() => "?").join(", ");
    await env.DB.prepare(`DELETE FROM pending_file_deletions WHERE object_key IN (${placeholders})`)
      .bind(...batch).run();
  } catch {
    console.error("Could not clean up deleted submission files.");
  }
}

async function deleteSubmission(request, env, context, rawReceipt) {
  const receipt = validReceipt(rawReceipt, "Submission not found.");
  const { updatedAt } = await readJson(request, 4096);
  const revision = typeof updatedAt === "string" ? Date.parse(updatedAt) : NaN;
  if (!Number.isFinite(revision) || new Date(revision).toISOString() !== updatedAt) {
    throw new ApiError(400, "A valid submission revision is required.");
  }

  const [queued, , , remaining] = await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO pending_file_deletions (object_key)
      SELECT f.object_key FROM (
        SELECT object_key FROM submission_files WHERE receipt = ?
        UNION
        SELECT old.object_key FROM submission_history_files old
        JOIN submission_history h ON h.upload_id = old.upload_id WHERE h.receipt = ?
      ) f
      WHERE EXISTS (SELECT 1 FROM submissions WHERE receipt = ? AND updated_at = ?)
      ON CONFLICT(object_key) DO NOTHING
      RETURNING object_key
    `).bind(receipt, receipt, receipt, updatedAt),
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
  const file = await env.DB.prepare(`
    SELECT name, object_key FROM submission_files WHERE id = ?
    UNION ALL SELECT name, object_key FROM submission_history_files WHERE id = ? LIMIT 1
  `).bind(id, id).first();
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
      row.edit_count, row.edited_at,
    ])).join(""),
  };
}

async function exportSubmissions(database) {
  const header = csvRow([
    "Receipt", "Name", "Email", "Team", "Submitted at (UTC)", "Status", "Score", "Maximum score",
    "Contestant feedback", "Internal review notes", "Contestant notes", "Attachments", "Updated at (UTC)", "Event",
    "Contestant edits", "Last contestant edit (UTC)",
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
    requireMethod(request, "PATCH", "DELETE");
    if (request.method === "DELETE") return deleteEvent(request, env, event[1]);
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
  const open = /^\/api\/admin\/submissions\/([^/]+)\/open$/.exec(pathname);
  if (open) {
    requireMethod(request, "POST");
    return openReview(env.DB, open[1]);
  }
  const history = /^\/api\/admin\/submissions\/([^/]+)\/history$/.exec(pathname);
  if (history) {
    requireMethod(request, "GET");
    return getHistory(env.DB, history[1]);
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
  const edit = /^\/api\/submissions\/([^/]+)\/edit$/.exec(pathname);
  if (edit) {
    requireMethod(request, "POST");
    await rateLimit(request, env.RECEIPT_RATE_LIMITER);
    return openEditor(request, env, edit[1]);
  }
  const receipt = /^\/api\/submissions\/([^/]+)$/.exec(pathname);
  if (receipt) {
    requireMethod(request, "GET");
    await rateLimit(request, env.RECEIPT_RATE_LIMITER);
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
