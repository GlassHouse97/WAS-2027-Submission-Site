import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const BASE = 'http://127.0.0.1';
const STAFF_PASSWORD = 'fixture-only-staff-passphrase';
const EVENT_CODE = 'fixture-competing-teams';
const OTHER_EVENT_CODE = 'fixture-other-event';
const SHORT_RECEIPT = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const FILE_LIMIT = 125 * 1024 * 1024;
const encoder = new TextEncoder();

function workerOptions(submissionsOpen, legacyCode) {
  return convertV4MiniflareOptions({
    modules: true,
    scriptPath: fileURLToPath(new URL('../src/index.js', import.meta.url)),
    compatibilityDate: '2026-11-30',
    cf: false,
    d1Databases: { DB: 'submission-edits-test' },
    r2Buckets: { FILES: 'submission-edits-test' },
    bindings: {
      ADMIN_PASSWORD: STAFF_PASSWORD,
      SUBMISSIONS_OPEN: String(submissionsOpen),
      ...(legacyCode ? { SUBMISSION_CODE: legacyCode } : {}),
    },
  });
}

async function applyMigrations(db) {
  const directory = new URL('../migrations/', import.meta.url);
  const names = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
  for (const name of names) {
    const sql = await readFile(new URL(name, directory), 'utf8');
    const statements = sql.replace(/^\s*--[^\r\n]*/gm, '').split(';').map((part) => part.trim()).filter(Boolean);
    await db.batch(statements.map((statement) => db.prepare(statement)));
  }
}

function fileMetadata(files) {
  return files.map(({ name, contents }) => ({ name, size: encoder.encode(contents).byteLength }));
}

function contestantDetails(name, notes, code = EVENT_CODE) {
  return { name, email: 'entrant@example.invalid', team: 'Fixture Team', code, notes };
}

async function setup(t) {
  const worker = new Miniflare(workerOptions(true));
  t.after(() => worker.dispose());
  const db = await worker.getD1Database('DB');
  await applyMigrations(db);
  let staffCookie;

  async function request(method, path, { body, staff = false, contentType, status = 200 } = {}) {
    const headers = new Headers();
    if (staff) headers.set('Cookie', staffCookie);
    if (contentType) headers.set('Content-Type', contentType);
    if (body instanceof FormData) {
      const encoded = new Request(BASE, { method, body });
      headers.set('Content-Type', encoded.headers.get('Content-Type'));
      body = await encoded.arrayBuffer();
    } else if (body?.constructor === Object) {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(body);
    }
    const response = await worker.dispatchFetch(BASE + path, { method, headers, body });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    const isJson = response.headers.get('Content-Type')?.includes('application/json');
    return { data: isJson ? JSON.parse(text) : text, headers: response.headers };
  }

  async function admin(method, path, body, status = 200) {
    return (await request(method, '/api/admin' + path, { body, staff: true, status })).data;
  }

  const login = await request('POST', '/api/admin/login', { body: { password: STAFF_PASSWORD } });
  staffCookie = login.headers.get('Set-Cookie').split(';')[0];
  const { event } = await admin('POST', '/events', { name: 'Fixture event', code: EVENT_CODE }, 201);
  await admin('POST', '/events', { name: 'Other event', code: OTHER_EVENT_CODE }, 201);

  async function newLegacy(name, notes, files) {
    const form = new FormData();
    for (const [field, value] of Object.entries(contestantDetails(name, notes))) form.append(field, value);
    for (const file of files) form.append('files', new File([file.contents], file.name));
    const { data } = await request('POST', '/api/submissions', { body: form, status: 201 });
    assert.match(data.receipt, SHORT_RECEIPT);
    return data.receipt;
  }

  async function start(body, status = 201) {
    const { data } = await request('POST', '/api/uploads', { body, status });
    if (status === 201) {
      assert.match(data.receipt, UUID);
      assert.equal(data.files.length, body.files.length);
    }
    return data;
  }

  async function uploadParts(upload, files) {
    const manifest = [];
    for (const [index, { id }] of upload.files.entries()) {
      const body = encoder.encode(files[index].contents);
      assert.ok(body.byteLength <= upload.partSize, 'Test fixtures should fit into one upload part each.');
      const { data } = await request('PUT', `/api/uploads/${upload.receipt}/${id}/1`, {
        body, contentType: 'application/octet-stream',
      });
      manifest.push({ id, parts: [data] });
    }
    return { files: manifest };
  }

  async function complete(upload, manifest, status = 200) {
    return (await request('POST', `/api/uploads/${upload.receipt}/complete`, {
      body: manifest, status,
    })).data;
  }

  async function getEdit(receipt, code = EVENT_CODE, status = 200) {
    return (await request('POST', `/api/submissions/${receipt}/edit`, { body: { code }, status })).data;
  }

  async function publicStatus(receipt, status = 200) {
    return (await request('GET', `/api/submissions/${receipt}`, { status })).data;
  }

  async function rowFor(receipt) {
    const { submissions } = await admin('GET', `/submissions?q=${encodeURIComponent(receipt)}`);
    const row = submissions.find((entry) => entry.receipt === receipt);
    assert.ok(row, `Missing roster entry for ${receipt}.`);
    return row;
  }

  return {
    worker, db, event, request, admin, newLegacy, start, uploadParts, complete, getEdit, publicStatus, rowFor,
  };
}

function editRequest(original, options = {}) {
  return {
    editReceipt: original.receipt,
    updatedAt: original.updatedAt,
    code: EVENT_CODE,
    notes: original.notes,
    keepFileIds: original.files.map(({ id }) => id),
    files: [],
    ...options,
  };
}

test('public receipts and contestant edits against local D1 and R2', async (t) => {
  const app = await setup(t);
  const originalFiles = [
    { name: 'analysis.txt', contents: 'Original analysis' },
    { name: 'summary.txt', contents: 'Original summary' },
  ];
  const receipt = await app.newLegacy('Receipt test', 'Initial submission notes', originalFiles);
  const initial = await app.getEdit(receipt);

  await t.test('issues a short legacy receipt and accepts existing UUID receipts', async () => {
    const listed = await app.publicStatus(receipt);
    assert.equal(listed.receipt, receipt);
    assert.equal(listed.canEdit, true);
    assert.equal(listed.editedAt, null);
    const groupedLowercase = `${receipt.slice(0, 4)}-${receipt.slice(4)}`.toLowerCase();
    assert.equal((await app.publicStatus(groupedLowercase)).receipt, receipt);
    assert.equal(Object.hasOwn(listed, 'notes'), false);
    assert.equal(Object.hasOwn(listed, 'files'), false);
    const row = await app.rowFor(receipt);
    assert.equal(row.editCount, 0);
    assert.equal(row.editedAt, null);
    await app.getEdit(receipt, OTHER_EVENT_CODE, 403);
    await app.getEdit(receipt, 'wrong-code', 403);
    assert.equal(initial.receipt, receipt);
    assert.equal(initial.notes, 'Initial submission notes');
    assert.equal(typeof initial.updatedAt, 'string');
    assert.deepEqual(initial.files.map(({ name, size }) => ({ name, size })), fileMetadata(originalFiles));

    const historical = randomUUID();
    const savedAt = '2026-11-30T12:00:00.000Z';
    await app.db.prepare(`
      INSERT INTO submissions (receipt, name, email, submitted_at, updated_at, max_score)
      VALUES (?, 'Historical entry', 'historical@example.invalid', ?, ?, 100)
    `).bind(historical, savedAt, savedAt).run();
    const old = await app.publicStatus(historical);
    assert.equal(old.receipt, historical);
    assert.equal(old.canEdit, false);
    await app.getEdit(historical, EVENT_CODE, 403);
    assert.equal((await app.rowFor(historical)).name, 'Historical entry');
  });

  await t.test('issues a short receipt only after multipart completion and replays the same result', async () => {
    const upload = await app.start({
      ...contestantDetails('Multipart test', ''), files: fileMetadata(originalFiles),
    });
    await app.publicStatus(upload.receipt, 404);
    const manifest = await app.uploadParts(upload, originalFiles);
    const saved = await app.complete(upload, manifest);
    assert.match(saved.receipt, SHORT_RECEIPT);
    assert.equal((await app.complete(upload, manifest)).receipt, saved.receipt);
    assert.equal((await app.publicStatus(saved.receipt)).canEdit, true);
    assert.notEqual(saved.receipt, receipt);
  });

  await t.test('an older upload that was already in progress finishes with its original UUID', async () => {
    const upload = await app.start({
      ...contestantDetails('Pre-upgrade upload', ''), files: fileMetadata(originalFiles),
    });
    // Previous Worker sessions had no shortReceipt flag. A client that started
    // on that version still expects the upload UUID to be its public receipt.
    await app.db.prepare(`
      UPDATE upload_sessions SET payload = json_remove(payload, '$.shortReceipt') WHERE receipt = ?
    `).bind(upload.receipt).run();
    const manifest = await app.uploadParts(upload, originalFiles);
    const completed = await app.complete(upload, manifest);
    assert.equal(completed.receipt, upload.receipt);
    assert.deepEqual(await app.complete(upload, manifest), completed);
    const opened = await app.getEdit(completed.receipt);
    assert.equal(opened.files.length, 2);
    assert.equal((await app.publicStatus(completed.receipt)).canEdit, true);
  });

  await t.test('rejects invalid retention lists, different event codes and combined limits', async () => {
    const other = await app.newLegacy('Attachment ownership test', '', [originalFiles[0]]);
    const otherFile = (await app.getEdit(other)).files[0];
    await app.start(editRequest(initial, { code: OTHER_EVENT_CODE }), 403);
    await app.start(editRequest(initial, { keepFileIds: [otherFile.id] }), 400);
    await app.start(editRequest(initial, { keepFileIds: [] }), 400);
    await app.start(editRequest(initial, { keepFileIds: [initial.files[0].id, initial.files[0].id] }), 400);
    const fiveNew = Array.from({ length: 5 }, (_, index) => ({ name: `extra-${index}.txt`, size: 1 }));
    await app.start(editRequest(initial, { files: fiveNew }), 400);
    const retainedSize = initial.files.reduce((total, file) => total + file.size, 0);
    await app.start(editRequest(initial, { files: [{ name: 'exact-limit.zip', size: FILE_LIMIT - retainedSize }] }));
    await app.start(editRequest(initial, { files: [{ name: 'too-large.zip', size: FILE_LIMIT }] }), 413);
  });

  await t.test('replaces a file, preserves originals, records notes-only edits and rejects stale edits', async () => {
    const files = [{ name: 'summary-revised.txt', contents: 'Updated summary' }];
    const upload = await app.start(editRequest(initial, {
      notes: 'Updated submission notes',
      keepFileIds: [initial.files[0].id],
      files: fileMetadata(files),
    }));
    const stale = await app.start(editRequest(initial, { notes: 'Conflicting notes' }));
    const manifest = await app.uploadParts(upload, files);
    const simultaneous = await Promise.all([
      app.complete(upload, manifest),
      app.complete(upload, manifest),
    ]);
    assert.deepEqual(simultaneous, [{ receipt }, { receipt }]);
    assert.deepEqual(await app.complete(upload, manifest), { receipt });
    await app.complete(stale, { files: [] }, 409);
    await app.start(editRequest(initial), 409);

    const edited = await app.getEdit(receipt);
    assert.notEqual(edited.updatedAt, initial.updatedAt);
    assert.equal(edited.notes, 'Updated submission notes');
    assert.deepEqual(edited.files.map(({ name }) => name), ['analysis.txt', 'summary-revised.txt']);
    assert.equal(edited.files[0].id, initial.files[0].id);
    const { history } = await app.admin('GET', `/submissions/${receipt}/history`);
    assert.equal(history.length, 1);
    assert.equal(history[0].version, 1);
    assert.ok(Number.isFinite(Date.parse(history[0].savedAt)));
    assert.equal(history[0].notes, initial.notes);
    assert.deepEqual(history[0].files, initial.files);
    assert.equal(await app.admin('GET', `/files/${initial.files[1].id}`), originalFiles[1].contents);
    assert.equal(await app.admin('GET', `/files/${edited.files[1].id}`), files[0].contents);
    await app.request('GET', `/api/admin/submissions/${receipt}/history`, { status: 401 });

    const notesOnly = await app.start(editRequest(edited, { notes: 'Final submission notes' }));
    assert.deepEqual(await app.complete(notesOnly, { files: [] }), { receipt });
    const current = await app.rowFor(receipt);
    assert.equal(current.notes, 'Final submission notes');
    assert.deepEqual(current.files, edited.files);
    assert.equal(current.editCount, 2);
    assert.ok(Number.isFinite(Date.parse(current.editedAt)));
    assert.equal((await app.publicStatus(receipt)).editedAt, current.editedAt);
    const previous = (await app.admin('GET', `/submissions/${receipt}/history`)).history;
    assert.deepEqual(previous.map(({ version, notes }) => ({ version, notes })), [
      { version: 2, notes: 'Updated submission notes' },
      { version: 1, notes: 'Initial submission notes' },
    ]);
  });

  await t.test('rejects edits after global or event closure and after a code rotates', async () => {
    const current = await app.getEdit(receipt);
    const inProgress = await app.start(editRequest(current, { notes: 'Edit before pause' }));
    await app.worker.setOptions(workerOptions(false));
    try {
      assert.equal((await app.publicStatus(receipt)).canEdit, false);
      await app.getEdit(receipt, EVENT_CODE, 403);
      await app.start(editRequest(current), 403);
      await app.complete(inProgress, { files: [] }, 403);
    } finally {
      await app.worker.setOptions(workerOptions(true));
    }

    const patch = `/events/${app.event.id}`;
    const { event: paused } = await app.admin('PATCH', patch, {
      name: app.event.name, revision: app.event.revision, active: false,
    });
    await app.getEdit(receipt, EVENT_CODE, 403);
    await app.complete(inProgress, { files: [] }, 403);
    const rotatedCode = 'fixture-replacement-event-code';
    const { event: rotated } = await app.admin('PATCH', patch, {
      name: paused.name, revision: paused.revision, active: true, code: rotatedCode,
    });
    await app.getEdit(receipt, EVENT_CODE, 403);
    await app.complete(inProgress, { files: [] }, 403);
    assert.equal((await app.getEdit(receipt, rotatedCode)).notes, current.notes);
    await app.admin('PATCH', patch, {
      name: rotated.name, revision: rotated.revision, active: true, code: EVENT_CODE,
    });
  });

  await t.test('opening the latest version locks even an in-flight edit, then deletion removes prior links', async () => {
    const current = await app.getEdit(receipt);
    const files = [{ name: 'too-late.txt', contents: 'This edit should never be applied' }];
    const inProgress = await app.start(editRequest(current, { files: fileMetadata(files) }));
    const manifest = await app.uploadParts(inProgress, files);
    const open = `/submissions/${receipt}/open`;
    await app.request('POST', '/api/admin' + open, { body: {}, status: 401 });
    assert.equal((await app.rowFor(receipt)).status, 'submitted');
    assert.equal((await app.publicStatus(receipt)).canEdit, true);
    const { submission: reviewed } = await app.admin('POST', open, {});
    assert.equal(reviewed.status, 'in_review');
    assert.notEqual(reviewed.updatedAt, current.updatedAt);
    assert.deepEqual(reviewed.files, current.files);
    assert.equal((await app.admin('POST', open, {})).submission.updatedAt, reviewed.updatedAt);
    assert.equal((await app.publicStatus(receipt)).canEdit, false);
    await app.getEdit(receipt, EVENT_CODE, 409);
    await app.start(editRequest(current, { notes: 'Blocked even with the correct code' }), 409);
    const refusal = await app.complete(inProgress, manifest, 409);
    assert.equal(refusal.reason, 'edit_locked');
    const locked = await app.rowFor(receipt);
    assert.equal(locked.editCount, 2);
    assert.equal(locked.notes, current.notes);
    assert.deepEqual(locked.files, current.files);
    await app.admin('PATCH', `/submissions/${receipt}`, { updatedAt: reviewed.updatedAt, status: 'submitted' }, 400);
    await app.admin('DELETE', `/submissions/${receipt}`, { updatedAt: current.updatedAt }, 409);
    assert.deepEqual(await app.admin('DELETE', `/submissions/${receipt}`, { updatedAt: reviewed.updatedAt }), {
      deleted: true,
    });
    await app.publicStatus(receipt, 404);
    await app.admin('GET', `/submissions/${receipt}/history`, undefined, 404);
    await app.admin('GET', `/files/${initial.files[1].id}`, undefined, 404);
    await app.admin('GET', `/files/${current.files[1].id}`, undefined, 404);
  });

  await t.test('a saved grade locks a legacy entry and reopening leaves published results intact', async () => {
    const legacy = randomUUID();
    const savedAt = new Date().toISOString();
    const database = await app.worker.getD1Database('DB');
    await database.prepare(`
      INSERT INTO submissions (receipt, name, email, submitted_at, updated_at, max_score, event_id)
      VALUES (?, 'Existing team', 'old@example.invalid', ?, ?, 100, ?)
    `).bind(legacy, savedAt, savedAt, app.event.id).run();
    const old = await app.getEdit(legacy);
    const files = [{ name: 'added.csv', contents: 'team,total\nA,123' }];
    const pending = await app.start(editRequest(old, { files: fileMetadata(files) }));
    assert.deepEqual(await app.complete(pending, await app.uploadParts(pending, files)), { receipt: legacy });
    const entry = await app.rowFor(legacy);
    const review = `/submissions/${legacy}`;
    const { submission: draft } = await app.admin('PATCH', review, {
      updatedAt: entry.updatedAt, status: 'scored', score: 91, feedback: 'Well done', reviewNotes: 'Private',
    });
    assert.equal((await app.publicStatus(legacy)).score, null);
    await app.getEdit(legacy, EVENT_CODE, 409);
    const { submission: published } = await app.admin('PATCH', review, {
      updatedAt: draft.updatedAt, status: 'published',
    });
    const reopened = (await app.admin('POST', review + '/open', {})).submission;
    assert.equal(reopened.status, 'published');
    assert.equal(reopened.updatedAt, published.updatedAt);
    const result = await app.publicStatus(legacy);
    assert.equal(result.score, 91);
    assert.equal(result.feedback, 'Well done');
    assert.equal(result.canEdit, false);
    assert.ok(!Object.hasOwn(result, 'reviewNotes'));
  });
});

test('staff event deletion against local D1 and R2', async (t) => {
  const app = await setup(t);
  const files = [{ name: 'fixture.txt', contents: 'Fixture submission' }];

  function deleteEvent(event, status = 200, confirmation = {}) {
    return app.admin('DELETE', `/events/${event.id}`, {
      revision: event.revision,
      confirmName: event.deleteConfirmation,
      ...confirmation,
    }, status);
  }

  async function getEvent(id) {
    const { events } = await app.admin('GET', '/events');
    return events.find((event) => event.id === id);
  }

  await t.test('requires staff, the exact confirmation and current revision, and never reuses a deleted ID', async () => {
    const code = 'fixture-event-to-delete';
    const name = 'Empty  _Fixture\u00a0\u2009Round';
    const confirmation = 'Empty___Fixture__Round';
    const { event } = await app.admin('POST', '/events', { name, code }, 201);
    assert.equal(event.name, name);
    assert.equal(event.deleteConfirmation, confirmation);
    await app.request('DELETE', `/api/admin/events/${event.id}`, {
      body: { revision: event.revision, confirmName: confirmation },
      status: 401,
    });
    await deleteEvent(event, 400, { confirmName: undefined });
    await deleteEvent(event, 400, { confirmName: name });
    await deleteEvent(event, 400, { confirmName: `"${confirmation}"` });
    await deleteEvent(event, 400, { confirmName: `'${confirmation}'` });
    await deleteEvent(event, 400, { confirmName: confirmation.toLowerCase() });
    await deleteEvent(event, 400, { confirmName: confirmation + ' ' });
    await deleteEvent(event, 400, { confirmName: 'Empty__Fixture__Round' });
    await deleteEvent(event, 400, { confirmName: 'Empty___Fixture_Round' });
    assert.deepEqual(await getEvent(event.id), event);

    const renamed = 'Renamed\u2003Fixture';
    const { event: current } = await app.admin('PATCH', `/events/${event.id}`, {
      name: renamed, revision: event.revision, active: false,
    });
    assert.equal(current.deleteConfirmation, 'Renamed_Fixture');
    const stale = await deleteEvent(event, 409, { confirmName: 'Renamed_Fixture' });
    assert.equal(stale.reason, 'stale_revision');
    await deleteEvent(current, 400, { confirmName: confirmation });
    assert.deepEqual(await getEvent(event.id), current);
    assert.deepEqual(await deleteEvent(current), { deleted: true });
    assert.equal(await getEvent(event.id), undefined);

    const { event: replacement } = await app.admin('POST', '/events', { name: renamed, code }, 201);
    assert.notEqual(replacement.id, event.id);
    assert.equal(replacement.deleteConfirmation, 'Renamed_Fixture');
    await deleteEvent(current, 404);
    assert.deepEqual(await getEvent(replacement.id), replacement);
  });

  await t.test('allows deletion of the empty default event and frees its legacy fallback code', async () => {
    const legacyCode = 'fixture-default-legacy-code';
    await app.worker.setOptions(workerOptions(true, legacyCode));
    try {
      const defaultEvent = await getEvent(1);
      assert.ok(defaultEvent?.hasCode);
      assert.equal(defaultEvent.name, 'Default event');
      assert.equal(defaultEvent.deleteConfirmation, 'Default_event');
      const reserved = await app.admin('POST', '/events', {
        name: 'Uses the legacy code', code: legacyCode,
      }, 409);
      assert.equal(reserved.reason, 'duplicate_code');
      await deleteEvent(defaultEvent, 400, { confirmName: 'Default event' });
      await deleteEvent(defaultEvent, 400, { confirmName: '"Default_event"' });
      assert.deepEqual(await deleteEvent(defaultEvent, 200, { confirmName: 'Default_event' }), { deleted: true });
      assert.equal(await getEvent(1), undefined);

      const { event } = await app.admin('POST', '/events', {
        name: defaultEvent.name, code: legacyCode,
      }, 201);
      assert.notEqual(event.id, 1);
      assert.equal(event.hasCode, true);
    } finally {
      await app.worker.setOptions(workerOptions(true));
    }
  });

  await t.test('protects an event with a completed submission', async () => {
    const code = 'fixture-protected-submission';
    const { event } = await app.admin('POST', '/events', { name: 'Completed fixture', code }, 201);
    const upload = await app.start({
      ...contestantDetails('Completed fixture entrant', '', code),
      files: fileMetadata(files),
    });
    const { receipt } = await app.complete(upload, await app.uploadParts(upload, files));
    const refusal = await deleteEvent(event, 409);
    assert.equal(refusal.reason, 'event_has_submissions');
    assert.deepEqual(await getEvent(event.id), { ...event, hasSubmissions: true });
    const { event: paused } = await app.admin('PATCH', `/events/${event.id}`, {
      name: event.name, revision: event.revision, active: false,
    });
    assert.equal(paused.hasSubmissions, true);
    assert.equal((await deleteEvent(paused, 409)).reason, 'event_has_submissions');
    assert.equal((await app.rowFor(receipt)).eventId, event.id);
  });

  await t.test('protects an event with an unexpired upload and allows deletion after expiry', async () => {
    const code = 'fixture-protected-upload';
    const { event } = await app.admin('POST', '/events', { name: 'Pending fixture', code }, 201);
    const upload = await app.start({
      ...contestantDetails('Pending fixture entrant', '', code),
      files: fileMetadata(files),
    });
    const refusal = await deleteEvent(event, 409);
    assert.equal(refusal.reason, 'event_has_uploads');
    assert.deepEqual(await getEvent(event.id), { ...event, hasUploads: true });

    const db = await app.worker.getD1Database('DB');
    await db.prepare('UPDATE upload_sessions SET expires_at = ? WHERE receipt = ?')
      .bind(Date.now() - 1_000, upload.receipt).run();
    assert.deepEqual(await deleteEvent(event), { deleted: true });
    assert.equal(await getEvent(event.id), undefined);
    await app.complete(upload, { files: [] }, 410);
  });
});
