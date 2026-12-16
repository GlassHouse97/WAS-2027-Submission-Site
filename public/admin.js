const byId = (id) => document.getElementById(id);
const statusLabels = {
  submitted: 'Waiting to be graded',
  in_review: 'Grading in progress',
  published: 'Score visible to contestant',
};
const easternTime = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'America/New_York',
  timeZoneName: 'short',
});
const entryDate = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  timeZone: 'America/New_York',
});
const pageSize = 12;
const drafts = new Map();
const deleteDialog = byId('delete-dialog');
const eventDeleteIntro = byId('event-delete-intro');
const eventDeleteConfirmation = byId('event-delete-confirmation');
const eventDeleteNameInput = byId('event-delete-name-input');
const eventSettings = byId('event-settings');
const eventForm = byId('event-form');
const submissionHistory = byId('submission-history');

let authenticated = false;
let records = [];
let selected = null;
let pageOffset = 0;
let rosterRequest;
let openRequest;
let historyRequest;
let historyLoaded = false;
let searchTimer;
let mutating = false;
let deleteTarget = null;
let eventDeleteTarget = null;
let eventsRequest = null;
let events = null;
let editedEvent = null;
let eventEditorStale = false;

async function api(path, { method = 'GET', body, signal } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data?.error || 'The request failed. Please try again.');
    error.status = response.status;
    error.reason = data?.reason;
    throw error;
  }
  return data;
}

function setMessage(id, message = '') {
  const element = byId(id);
  element.textContent = message;
  element.hidden = !message;
}

function showSession(isAuthenticated) {
  authenticated = isAuthenticated;
  byId('session-message').hidden = true;
  byId('login-panel').hidden = isAuthenticated;
  byId('dashboard').hidden = !isAuthenticated;
  byId('signout').hidden = !isAuthenticated;
  if (isAuthenticated) {
    void loadEvents();
    return;
  }

  if (deleteDialog.open) deleteDialog.close();
  if (eventDeleteIntro.open) eventDeleteIntro.close();
  if (eventDeleteConfirmation.open) eventDeleteConfirmation.close();
  clearEventDeleteConfirmation();
  clearEventSettings();
  clearPendingOpen();
  rosterRequest?.abort();
  clearTimeout(searchTimer);
  records = [];
  drafts.clear();
  pageOffset = 0;
  byId('filter-form').reset();
  byId('queue-list').replaceChildren();
  byId('queue-message').textContent = '';
  byId('pagination').hidden = true;
  setMessage('dashboard-error');
  byId('dashboard-message').textContent = '';
  selectSubmission(null);
}

function reportError(error, id) {
  if (error.status === 401 && id !== 'login-error') {
    showSession(false);
    setMessage('login-error', 'Your staff session expired. Sign in again to continue.');
    byId('password').focus();
    return;
  }
  setMessage(id, error.message);
}

function stamp(format, time) {
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? 'Date unavailable' : format.format(date);
}

function showStatus(element, { status, feedback }) {
  element.dataset.status = status;
  if (status === 'scored') {
    element.textContent = feedback?.trim() ? 'Draft score · Ready to publish' : 'Draft score · Needs feedback';
    return;
  }
  element.textContent = statusLabels[status] || 'Unknown status';
}

function submissionEventName({ eventId, eventName }) {
  if (eventName) return eventName;
  return eventId == null ? 'No event recorded' : `Event ${eventId}`;
}

function renderQueue() {
  const rows = records.map((record) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'admin-row';
    button.dataset.receipt = record.receipt;
    button.setAttribute('aria-pressed', String(selected?.receipt === record.receipt));
    button.setAttribute('aria-controls', 'detail');
    button.setAttribute('aria-describedby', 'queue-open-help');

    const summary = document.createElement('span');
    const name = document.createElement('span');
    name.className = 'admin-row-name';
    name.textContent = record.name;
    const meta = document.createElement('span');
    meta.className = 'admin-row-meta';
    const edits = record.editCount > 0 ? `${record.editCount} ${record.editCount === 1 ? 'edit' : 'edits'}` : '';
    meta.textContent = [submissionEventName(record), record.team, stamp(entryDate, record.submittedAt), edits].filter(Boolean).join(' · ');
    summary.append(name, meta);

    const status = document.createElement('span');
    status.className = 'admin-status';
    showStatus(status, record);
    button.append(summary, status);
    item.append(button);
    return item;
  });
  byId('queue-list').replaceChildren(...rows);
}

async function loadSubmissions() {
  rosterRequest?.abort();
  const request = new AbortController();
  rosterRequest = request;
  const query = new URLSearchParams({ limit: pageSize, offset: pageOffset });
  const search = byId('search').value.trim();
  const status = byId('status-filter').value;
  const event = byId('event-filter').value;
  if (search) query.set('q', search);
  if (status) query.set('status', status);
  if (event) query.set('event', event);

  setMessage('dashboard-error');
  byId('queue-list').setAttribute('aria-busy', 'true');
  byId('queue-message').textContent = 'Loading submissions…';
  byId('previous-page').disabled = true;
  byId('next-page').disabled = true;

  try {
    const result = await api(`/api/admin/submissions?${query}`, { signal: request.signal });
    if (request.signal.aborted || !authenticated) return;
    if (pageOffset && !result.submissions.length) {
      pageOffset = Math.floor(Math.max(0, result.total - 1) / pageSize) * pageSize;
      await loadSubmissions();
      return;
    }
    records = result.submissions;
    const refreshed = records.find((entry) => entry.receipt === selected?.receipt);
    if (refreshed && (refreshed.updatedAt !== selected.updatedAt || refreshed.eventName !== selected.eventName
      || refreshed.editedAt !== selected.editedAt || refreshed.editCount !== selected.editCount)) {
      selectSubmission(refreshed);
    }
    renderQueue();
    if (records.length) {
      const last = pageOffset + records.length;
      byId('queue-message').textContent = `${pageOffset + 1}–${last} of ${result.total} ${result.total === 1 ? 'submission' : 'submissions'}`;
    } else {
      byId('queue-message').textContent = search || status || event ? 'No submissions match these filters.' : 'No submissions yet.';
    }
    byId('pagination').hidden = !pageOffset && !result.hasMore;
    byId('previous-page').disabled = pageOffset === 0;
    byId('next-page').disabled = !result.hasMore;
  } catch (error) {
    if (request.signal.aborted) return;
    byId('queue-message').textContent = records.length ? 'Showing the last loaded submissions.' : 'The queue could not load.';
    reportError(error, 'dashboard-error');
  } finally {
    if (rosterRequest === request) byId('queue-list').removeAttribute('aria-busy');
  }
}

function submittedFile(file) {
  const item = document.createElement('li');
  const link = document.createElement('a');
  link.className = 'admin-file-link';
  link.href = `/api/admin/files/${encodeURIComponent(file.id)}`;
  link.download = '';
  const name = document.createElement('span');
  name.className = 'admin-file-name';
  name.textContent = file.name;
  const size = document.createElement('span');
  size.className = 'admin-file-size';
  const kb = file.size / 1024;
  size.textContent = kb < 1 ? '<1 KB' : kb < 1024 ? `${Math.round(kb)} KB` : `${(kb / 1024).toFixed(1)} MB`;
  link.append(name, size);
  item.append(link);
  return item;
}

function historyVersion({ version, savedAt, notes, files }) {
  const item = document.createElement('li');
  item.className = 'admin-history-version';
  const heading = document.createElement('h4');
  heading.textContent = `Version ${version}`;
  const saved = document.createElement('p');
  saved.className = 'admin-field-help';
  saved.textContent = `Saved ${stamp(easternTime, savedAt)}`;
  item.append(heading, saved);

  if (notes) {
    const details = document.createElement('dl');
    details.className = 'admin-history-notes';
    const label = document.createElement('dt');
    label.textContent = 'Submission notes';
    const value = document.createElement('dd');
    value.textContent = notes;
    details.append(label, value);
    item.append(details);
  }

  const attachments = document.createElement('ul');
  attachments.append(...files.map(submittedFile));
  item.append(attachments);
  return item;
}

function clearHistory() {
  historyRequest?.abort();
  historyRequest = undefined;
  historyLoaded = false;
  submissionHistory.open = false;
  byId('history-status').textContent = '';
  setMessage('history-error');
  byId('retry-history').hidden = true;
  byId('history-versions').replaceChildren();
}

async function loadHistory() {
  if (!authenticated || !submissionHistory.open || !(selected?.editCount > 0) || historyRequest || historyLoaded) return;
  const entry = selected;
  const request = new AbortController();
  historyRequest = request;
  byId('history-status').textContent = 'Loading previous versions…';
  setMessage('history-error');
  byId('retry-history').hidden = true;
  try {
    const result = await api(`/api/admin/submissions/${encodeURIComponent(entry.receipt)}/history`, { signal: request.signal });
    if (request.signal.aborted || !authenticated) return;
    if (result.history.length !== entry.editCount) {
      byId('history-status').textContent = '';
      setMessage('history-error', 'This submission changed. Refresh the review queue to see its latest files and history.');
      return;
    }
    byId('history-versions').replaceChildren(...result.history.map(historyVersion));
    byId('history-status').textContent = '';
    historyLoaded = true;
  } catch (error) {
    if (request.signal.aborted) return;
    byId('history-status').textContent = '';
    reportError(error, 'history-error');
    if (authenticated) byId('retry-history').hidden = false;
  } finally {
    if (historyRequest === request) historyRequest = undefined;
  }
}

function draftFor(entry) {
  return {
    score: entry.score == null ? '' : String(entry.score),
    feedback: entry.feedback || '',
    reviewNotes: entry.reviewNotes || '',
    updatedAt: entry.updatedAt,
  };
}

function selectSubmission(entry) {
  if (!entry || entry.receipt !== selected?.receipt || entry.editedAt !== selected?.editedAt
    || entry.editCount !== selected?.editCount) clearHistory();
  selected = entry;
  submissionHistory.hidden = !(entry?.editCount > 0);
  byId('detail-empty').hidden = Boolean(entry);
  byId('detail-content').hidden = !entry;
  setMessage('review-message');
  setMessage('review-error');
  byId('load-latest').hidden = true;
  if (!entry) {
    for (const id of ['selected-name', 'selected-status', 'selected-email', 'selected-team', 'selected-event', 'selected-date', 'selected-edit-count', 'selected-edited-at', 'selected-receipt', 'selected-notes', 'maximum-score']) byId(id).textContent = '';
    byId('selected-edit-time').hidden = true;
    byId('selected-files').replaceChildren();
    byId('review-form').reset();
    return;
  }

  byId('selected-name').textContent = entry.name;
  showStatus(byId('selected-status'), entry);
  byId('selected-email').textContent = entry.email;
  byId('selected-team').textContent = entry.team || '—';
  byId('selected-event').textContent = submissionEventName(entry);
  byId('selected-date').textContent = stamp(easternTime, entry.submittedAt);
  byId('selected-edit-count').textContent = String(entry.editCount ?? 0);
  byId('selected-edit-time').hidden = !entry.editedAt;
  byId('selected-edited-at').textContent = entry.editedAt ? stamp(easternTime, entry.editedAt) : '';
  byId('selected-receipt').textContent = entry.receipt;
  byId('entrant-notes').hidden = !entry.notes;
  byId('selected-notes').textContent = entry.notes || '';
  byId('selected-files').replaceChildren(...entry.files.map(submittedFile));
  byId('maximum-score').textContent = `out of ${entry.maxScore}`;
  byId('score').max = String(entry.maxScore);
  byId('save-draft').hidden = entry.status === 'published';
  byId('save-draft').disabled = entry.status === 'published';
  byId('publish-score').textContent = entry.status === 'published' ? 'Update published score' : 'Publish score';
  const draft = drafts.get(entry.receipt) || draftFor(entry);
  byId('score').value = draft.score;
  byId('feedback').value = draft.feedback;
  byId('review-notes').value = draft.reviewNotes;
  byId('unsaved').hidden = !drafts.has(entry.receipt);

  const conflicts = draft.updatedAt !== entry.updatedAt;
  byId('review-fields').disabled = mutating || conflicts;
  if (conflicts) {
    setMessage('review-error', 'This submission changed. Load the saved version to discard your draft and continue.');
    byId('load-latest').hidden = false;
  }
}

function captureDraft() {
  if (!selected) return;
  const saved = draftFor(selected);
  const draft = {
    score: byId('score').value,
    feedback: byId('feedback').value,
    reviewNotes: byId('review-notes').value,
    updatedAt: drafts.get(selected.receipt)?.updatedAt || saved.updatedAt,
  };
  if (saved.score === draft.score && saved.feedback === draft.feedback && saved.reviewNotes === draft.reviewNotes && !byId('score').validity.badInput) {
    drafts.delete(selected.receipt);
  } else {
    drafts.set(selected.receipt, draft);
  }
  byId('unsaved').hidden = !drafts.has(selected.receipt);
  setMessage('review-message');
  setMessage('review-error');
}

function setMutating(busy) {
  mutating = busy;
  byId('signout').disabled = busy;
  byId('delete-submission').disabled = busy;
  const draft = selected && drafts.get(selected.receipt);
  byId('review-fields').disabled = busy || Boolean(draft && draft.updatedAt !== selected.updatedAt);
  syncEventActions();
}

function adminDialogOpen() {
  return deleteDialog.open || eventDeleteIntro.open || eventDeleteConfirmation.open;
}

function eventDeletionBlock(entry) {
  if (entry?.hasSubmissions) return 'This event has submissions. Pausing stops new entries and keeps existing submissions.';
  if (entry?.hasUploads) return 'This event has uploads in progress. Pause it to stop new entries, then refresh events after the uploads finish or expire.';
  return '';
}

function syncEventActions() {
  const loading = Boolean(eventsRequest);
  const current = events?.find((entry) => entry.id === editedEvent?.id);
  const deletionBlock = eventDeletionBlock(current);
  byId('event-fields').disabled = mutating || eventEditorStale;
  byId('save-event').disabled = mutating || loading || !events || eventEditorStale;
  byId('refresh-events').disabled = mutating || loading;
  byId('new-event').disabled = mutating;
  byId('delete-event').disabled = mutating || loading || eventEditorStale || !current || Boolean(deletionBlock);
  if (byId('event-delete-unavailable').textContent !== deletionBlock) setMessage('event-delete-unavailable', deletionBlock);
}

function eventMetadata({ id, name, active, hasCode, revision, hasSubmissions, hasUploads, deleteConfirmation }) {
  if (!Number.isSafeInteger(id) || typeof name !== 'string' || typeof active !== 'boolean'
    || typeof deleteConfirmation !== 'string' || !deleteConfirmation
    || typeof hasCode !== 'boolean' || !Number.isSafeInteger(revision)) {
    throw new Error('Invalid event details.');
  }
  return { id, name, active, hasCode, revision, deleteConfirmation, hasSubmissions: hasSubmissions === true, hasUploads: hasUploads === true };
}

function renderEvents() {
  const list = byId('event-list');
  const filter = byId('event-filter');
  const previousFilter = filter.value;
  list.replaceChildren();
  for (const option of [...filter.options].slice(2)) option.remove();

  for (const entry of events || []) {
    const id = String(entry.id);
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.className = 'admin-row';
    button.type = 'button';
    button.dataset.eventId = id;
    button.setAttribute('aria-pressed', String(entry.id === editedEvent?.id));
    button.setAttribute('aria-controls', 'event-form');
    const name = document.createElement('span');
    name.className = 'admin-row-name';
    name.textContent = entry.name;
    const status = document.createElement('span');
    status.className = 'admin-status';
    if (!entry.hasCode) {
      status.dataset.eventState = 'needs-code';
      status.textContent = entry.active ? 'Needs code' : 'Paused · Needs code';
    } else {
      status.dataset.eventState = entry.active ? 'active' : 'paused';
      status.textContent = entry.active ? 'Active' : 'Paused';
    }
    button.append(name, status);
    item.append(button);
    list.append(item);

    const option = document.createElement('option');
    option.value = id;
    option.textContent = entry.name;
    filter.append(option);
  }
  filter.value = [...filter.options].some((option) => option.value === previousFilter) ? previousFilter : '';
}

function selectEvent(entry) {
  editedEvent = entry;
  eventEditorStale = false;
  eventForm.reset();
  byId('new-event').hidden = !entry;
  byId('event-delete-controls').hidden = !entry;
  byId('event-editor-heading').textContent = entry ? 'Edit event' : 'Create event';
  byId('event-name').value = entry?.name || '';
  byId('event-active-control').hidden = !entry;
  byId('event-active').checked = entry?.active || false;
  byId('event-start-help').hidden = Boolean(entry);
  byId('event-code-value').required = !entry;
  const codeHelp = entry?.hasCode
    ? 'Leave this field blank to keep the current code. A replacement takes effect for new submissions.'
    : 'This event needs a code before it can accept submissions.';
  setMessage('event-code-keep', entry ? codeHelp : '');
  byId('save-event').textContent = entry ? 'Save event' : 'Create event';
  byId('event-list').querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
  if (entry) byId('event-list').querySelector(`[data-event-id="${entry.id}"]`)?.setAttribute('aria-pressed', 'true');
  setMessage('event-message');
  setMessage('event-error');
  syncEventActions();
}

function clearEventSettings() {
  eventsRequest?.abort();
  eventsRequest = null;
  events = null;
  eventSettings.open = false;
  selectEvent(null);
  renderEvents();
  byId('events-status').textContent = '';
  setMessage('events-error');
}

async function loadEvents() {
  if (!authenticated || eventsRequest) return;
  const request = new AbortController();
  eventsRequest = request;
  syncEventActions();
  setMessage('events-error');
  byId('events-status').textContent = 'Loading events…';
  try {
    const result = await api('/api/admin/events', { signal: request.signal });
    if (request.signal.aborted || !authenticated) return;
    events = result.events.map(eventMetadata).sort((a, b) => a.name.localeCompare(b.name));
    renderEvents();
    byId('events-status').textContent = events.length ? '' : 'No events yet.';
    if (editedEvent && events.find((entry) => entry.id === editedEvent.id)?.revision !== editedEvent.revision) {
      eventEditorStale = true;
      setMessage('event-error', 'This event changed. Select it again to load its latest settings before saving.');
    }
  } catch (error) {
    if (request.signal.aborted) return;
    byId('events-status').textContent = '';
    if (error.status === 401) reportError(error, 'events-error');
    else setMessage('events-error', 'Events could not load. Refresh events to try again.');
  } finally {
    if (eventsRequest === request) {
      eventsRequest = null;
      syncEventActions();
    }
  }
}

async function saveEvent(event) {
  event.preventDefault();
  if (!authenticated || mutating || adminDialogOpen() || byId('signout').disabled || !events || eventsRequest || eventEditorStale) return;
  const nameInput = byId('event-name');
  const codeInput = byId('event-code-value');
  const name = nameInput.value.trim();
  const code = codeInput.value.trim();
  const active = byId('event-active').checked;
  const entry = editedEvent;
  setMessage('event-message');
  setMessage('event-error');
  if (!name || name.length > 120) {
    setMessage('event-error', 'Enter an event name of up to 120 characters.');
    nameInput.focus();
    return;
  }
  if (!entry && !code) {
    setMessage('event-error', 'Enter a submission code.');
    codeInput.focus();
    return;
  }
  if (/[\u0000-\u001f\u007f]/.test(code)) {
    setMessage('event-error', 'Remove tabs and other control characters from the submission code.');
    codeInput.focus();
    return;
  }
  if (entry && !entry.active && active && !entry.hasCode && !code) {
    setMessage('event-error', 'Enter a submission code to open this event.');
    codeInput.focus();
    return;
  }

  const body = entry ? { name, active, revision: entry.revision } : { name };
  if (code) body.code = code;
  const saveButton = byId('save-event');
  saveButton.textContent = 'Saving…';
  setMutating(true);
  try {
    const result = await api(entry ? `/api/admin/events/${entry.id}` : '/api/admin/events', {
      method: entry ? 'PATCH' : 'POST',
      body,
    });
    if (!authenticated) return;
    const saved = eventMetadata(result.event);
    events = [...events.filter((item) => item.id !== saved.id), saved].sort((a, b) => a.name.localeCompare(b.name));
    renderEvents();
    selectEvent(saved);
    setMessage('event-message', entry ? 'Event settings saved.' : 'Event created.');
    void loadSubmissions();
  } catch (error) {
    if (!authenticated) return;
    if (error.status === 401) {
      reportError(error, 'event-error');
    } else if (error.status === 409 && error.reason === 'stale_revision') {
      eventEditorStale = true;
      setMessage('event-error', 'This event changed. Select it again after the list refreshes to review its latest settings.');
      void loadEvents();
    } else if (error.status === 409 && ['duplicate_name', 'duplicate_code'].includes(error.reason)) {
      setMessage('event-error', error.message);
    } else if (error.status === 400) {
      setMessage('event-error', 'Check the event name and code. Choose a code that differs from the staff passphrase.');
    } else if (error.status === 413) {
      setMessage('event-error', 'The event details are too large to save. Shorten the submission code and try again.');
    } else {
      setMessage('event-error', 'The portal could not confirm the save. Refresh events to check before trying again.');
    }
  } finally {
    saveButton.textContent = editedEvent ? 'Save event' : 'Create event';
    setMutating(false);
  }
}

function syncEventDeleteConfirmation() {
  byId('confirm-event-delete').disabled = mutating || !eventDeleteConfirmation.open
    || !eventDeleteTarget || eventDeleteNameInput.value !== eventDeleteTarget.deleteConfirmation;
}

function clearEventDeleteConfirmation() {
  eventDeleteTarget = null;
  byId('event-delete-intro-name').textContent = '';
  byId('event-delete-confirm-name').textContent = '';
  eventDeleteNameInput.value = '';
  eventDeleteNameInput.disabled = false;
  setMessage('event-delete-error');
  syncEventDeleteConfirmation();
}

function openEventDelete() {
  if (!authenticated || !editedEvent || adminDialogOpen() || byId('delete-event').disabled || byId('signout').disabled) return;
  eventDeleteTarget = editedEvent;
  byId('event-delete-intro-name').textContent = eventDeleteTarget.name;
  eventDeleteIntro.showModal();
  byId('cancel-event-delete-intro').focus();
}

function continueEventDelete() {
  if (!eventDeleteIntro.open || !eventDeleteTarget || mutating) return;
  eventDeleteNameInput.value = '';
  byId('event-delete-confirm-name').textContent = eventDeleteTarget.deleteConfirmation;
  setMessage('event-delete-error');
  eventDeleteIntro.close();
  eventDeleteConfirmation.showModal();
  syncEventDeleteConfirmation();
  byId('cancel-event-delete-confirmation').focus();
}

function removeEventFromList(id) {
  const wasFiltered = byId('event-filter').value === String(id);
  events = events.filter((entry) => entry.id !== id);
  renderEvents();
  selectEvent(null);
  byId('events-status').textContent = events.length ? '' : 'No events yet.';
  if (wasFiltered) resetQueue();
}

async function confirmEventDelete() {
  const confirm = byId('confirm-event-delete');
  const cancel = byId('cancel-event-delete-confirmation');
  if (!authenticated || !eventDeleteTarget || !eventDeleteConfirmation.open || mutating
    || confirm.disabled || eventDeleteNameInput.value !== eventDeleteTarget.deleteConfirmation) return;
  const { id, revision, name } = eventDeleteTarget;
  const confirmName = eventDeleteNameInput.value;
  setMutating(true);
  syncEventDeleteConfirmation();
  cancel.disabled = true;
  eventDeleteNameInput.disabled = true;
  confirm.textContent = 'Deleting…';
  setMessage('event-delete-error');

  try {
    const result = await api(`/api/admin/events/${id}`, {
      method: 'DELETE',
      body: { revision, confirmName },
    });
    if (!authenticated) return;
    if (result?.deleted !== true) throw new Error('The portal could not verify the deletion.');
    removeEventFromList(id);
    setMessage('event-message', `Deleted ${name}.`);
    eventDeleteConfirmation.close();
  } catch (error) {
    if (!authenticated) return;
    if (error.status === 401) {
      reportError(error, 'event-delete-error');
    } else if (error.status === 409 && (error.reason === 'event_has_submissions' || error.reason === 'event_has_uploads')) {
      const flag = error.reason === 'event_has_submissions' ? 'hasSubmissions' : 'hasUploads';
      events = events.map((entry) => entry.id === id ? { ...entry, [flag]: true } : entry);
      setMessage('event-delete-error', eventDeletionBlock({ [flag]: true }));
      eventDeleteTarget = null;
      void loadEvents();
    } else if (error.status === 409 && error.reason === 'stale_revision') {
      eventEditorStale = true;
      eventDeleteTarget = null;
      setMessage('event-delete-error', 'This event changed. Cancel and select it again to review the latest settings.');
      setMessage('event-error', 'This event changed. Select it again to load its latest settings.');
      void loadEvents();
    } else if (error.status === 404) {
      eventDeleteTarget = null;
      removeEventFromList(id);
      setMessage('event-delete-error', 'This event is no longer available. Cancel to return to the event list.');
      void loadEvents();
    } else if (error.status === 400) {
      eventDeleteNameInput.value = '';
      setMessage('event-delete-error', 'Match the text between the quotes, including capitalization and underscores.');
    } else {
      setMessage('event-delete-error', 'The portal could not confirm the deletion. Try again or cancel and refresh events.');
    }
  } finally {
    setMutating(false);
    confirm.textContent = 'Delete event';
    cancel.disabled = false;
    eventDeleteNameInput.disabled = eventDeleteConfirmation.open && !eventDeleteTarget;
    syncEventDeleteConfirmation();
    if (eventDeleteConfirmation.open) cancel.focus();
  }
}

async function saveReview(event) {
  event.preventDefault();
  if (!selected || mutating || adminDialogOpen() || byId('signout').disabled) return;
  const entry = selected;
  const draft = drafts.get(entry.receipt) || draftFor(entry);
  const publish = event.submitter === byId('publish-score');
  if (draft.updatedAt !== entry.updatedAt || (!publish && entry.status === 'published')) return;
  if (publish && draft.score === '') {
    setMessage('review-error', 'Enter a score before publishing.');
    byId('score').focus();
    return;
  }
  const score = draft.score === '' ? null : Number(draft.score);
  let status = score === null ? 'in_review' : 'scored';
  if (publish) status = 'published';

  setMutating(true);
  setMessage('review-error');
  setMessage('review-message');

  try {
    const { submission } = await api(`/api/admin/submissions/${encodeURIComponent(entry.receipt)}`, {
      method: 'PATCH',
      body: { ...draft, score, status },
    });
    drafts.delete(entry.receipt);
    if (selected?.receipt === entry.receipt) {
      selectSubmission(submission);
      setMessage('review-message', publish ? 'Published. The participant can now see this result.' : 'Draft saved.');
    }
    void loadSubmissions();
  } catch (error) {
    if (error.status === 409 && selected?.receipt === entry.receipt) {
      try {
        const query = new URLSearchParams({ q: entry.receipt });
        const latest = await api(`/api/admin/submissions?${query}`);
        const match = latest.submissions.find((record) => record.receipt === entry.receipt);
        if (match && selected?.receipt === entry.receipt) {
          selectSubmission(match);
          if (!drafts.has(entry.receipt)) setMessage('review-error', 'This submission changed. Review the latest version before saving.');
        } else {
          reportError(error, 'dashboard-error');
        }
      } catch (refreshError) {
        reportError(refreshError, 'dashboard-error');
      }
    } else {
      reportError(error, selected?.receipt === entry.receipt ? 'review-error' : 'dashboard-error');
    }
  } finally {
    setMutating(false);
  }
}

function clearPendingOpen() {
  openRequest?.controller.abort();
  openRequest = undefined;
  byId('detail-instruction').hidden = false;
  byId('open-status').textContent = '';
  setMessage('open-error');
}

async function openSubmission(button) {
  const receipt = button.dataset.receipt;
  if (!authenticated || mutating || adminDialogOpen() || byId('signout').disabled || openRequest?.receipt === receipt) return;

  clearPendingOpen();
  selectSubmission(null);
  byId('queue-list').querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
  byId('detail-instruction').hidden = true;
  byId('open-status').textContent = 'Opening submission for review…';
  const controller = new AbortController();
  const request = { receipt, controller };
  openRequest = request;

  try {
    const result = await api(`/api/admin/submissions/${encodeURIComponent(receipt)}/open`, {
      method: 'POST',
      body: {},
      signal: controller.signal,
    });
    if (controller.signal.aborted || !authenticated) return;
    const submission = result?.submission;
    if (submission?.receipt !== receipt || submission.status === 'submitted' || !Array.isArray(submission.files)) {
      throw new Error('The portal could not verify that the submission is ready for review.');
    }
    const moveFocus = document.activeElement === button || document.activeElement === document.body;
    selectSubmission(submission);
    records = records.map((entry) => entry.receipt === receipt ? submission : entry);
    renderQueue();
    if (moveFocus) byId('selected-name').focus();
    void loadSubmissions();
  } catch (error) {
    if (controller.signal.aborted) return;
    if (error.status === 401) {
      reportError(error, 'open-error');
    } else if (error.status === 404) {
      setMessage('open-error', 'This submission is no longer available.');
      void loadSubmissions();
    } else {
      setMessage('open-error', 'The portal could not open this submission. Select it again to retry.');
    }
  } finally {
    if (openRequest === request) {
      openRequest = undefined;
      byId('detail-instruction').hidden = false;
      byId('open-status').textContent = '';
    }
  }
}

function openDeleteDialog() {
  if (!selected || mutating || adminDialogOpen() || byId('signout').disabled) return;
  clearTimeout(searchTimer);
  deleteTarget = selected;
  byId('delete-name').textContent = deleteTarget.name;
  byId('dashboard-message').textContent = '';
  byId('confirm-delete').disabled = false;
  setMessage('delete-error');
  deleteDialog.showModal();
  byId('cancel-delete').focus();
}

function refreshAfterDelete(receipt) {
  if (selected?.receipt === receipt) selectSubmission(null);
  records = records.filter((entry) => entry.receipt !== receipt);
  renderQueue();
  void loadSubmissions();
}

async function deleteSubmission(event) {
  event.preventDefault();
  const confirm = byId('confirm-delete');
  const cancel = byId('cancel-delete');
  if (!deleteTarget || !deleteDialog.open || mutating || confirm.disabled) return;
  const { receipt, updatedAt, name } = deleteTarget;
  let retry = true;
  setMutating(true);
  confirm.disabled = true;
  cancel.disabled = true;
  confirm.textContent = 'Deleting…';
  setMessage('delete-error');

  try {
    const result = await api(`/api/admin/submissions/${encodeURIComponent(receipt)}`, {
      method: 'DELETE',
      body: { updatedAt },
    });
    if (result.deleted !== true) throw new Error('The portal could not confirm the deletion.');
    drafts.delete(receipt);
    refreshAfterDelete(receipt);
    deleteDialog.close();
    byId('dashboard-message').textContent = `Submission deleted for ${name}.`;
  } catch (error) {
    if (error.status === 409 || error.status === 404) {
      retry = false;
      const message = error.status === 409
        ? 'This submission changed. Cancel and select it again from the queue to review the latest version.'
        : 'The portal could not find this submission. Cancel to return to the refreshed queue.';
      setMessage('delete-error', message);
      refreshAfterDelete(receipt);
    } else {
      reportError(error, 'delete-error');
    }
  } finally {
    setMutating(false);
    confirm.textContent = 'Delete submission';
    confirm.disabled = !retry;
    cancel.disabled = false;
    if (deleteDialog.open) (retry ? confirm : cancel).focus();
  }
}

function resetQueue() {
  clearTimeout(searchTimer);
  clearPendingOpen();
  pageOffset = 0;
  selectSubmission(null);
  records = [];
  renderQueue();
  void loadSubmissions();
}

function changePage(delta) {
  clearPendingOpen();
  pageOffset = Math.max(0, pageOffset + delta);
  selectSubmission(null);
  records = [];
  renderQueue();
  void loadSubmissions();
}

byId('queue-list').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-receipt]');
  if (button) void openSubmission(button);
});

byId('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  setMessage('login-error');
  byId('login-button').disabled = true;
  try {
    const result = await api('/api/admin/login', { method: 'POST', body: { password: byId('password').value } });
    if (!result.authenticated) throw new Error('Sign in failed. Please try again.');
    byId('login-form').reset();
    showSession(true);
    byId('search').focus();
    void loadSubmissions();
  } catch (error) {
    reportError(error, 'login-error');
  } finally {
    byId('login-button').disabled = false;
  }
});

byId('signout').addEventListener('click', async () => {
  if (mutating || adminDialogOpen()) return;
  byId('signout').disabled = true;
  clearPendingOpen();
  try {
    await api('/api/admin/logout', { method: 'POST' });
    showSession(false);
    setMessage('login-error');
    byId('password').focus();
  } catch (error) {
    reportError(error, 'dashboard-error');
  } finally {
    byId('signout').disabled = false;
  }
});

eventSettings.addEventListener('toggle', () => {
  if (eventSettings.open && !events) void loadEvents();
});
eventForm.addEventListener('submit', saveEvent);
byId('refresh-events').addEventListener('click', () => { void loadEvents(); });
byId('new-event').addEventListener('click', () => {
  if (mutating) return;
  selectEvent(null);
  byId('event-name').focus();
});
byId('event-list').addEventListener('click', (event) => {
  if (mutating || eventsRequest) return;
  const row = event.target.closest('button[data-event-id]');
  const entry = row && events?.find((item) => item.id === Number(row.dataset.eventId));
  if (!entry) return;
  selectEvent(entry);
  byId('event-name').focus();
});
byId('delete-event').addEventListener('click', openEventDelete);
byId('continue-event-delete').addEventListener('click', continueEventDelete);
byId('event-delete-confirm-form').addEventListener('submit', (event) => event.preventDefault());
eventDeleteNameInput.addEventListener('input', syncEventDeleteConfirmation);
byId('confirm-event-delete').addEventListener('click', confirmEventDelete);
for (const [dialog, cancelId] of [
  [eventDeleteIntro, 'cancel-event-delete-intro'],
  [eventDeleteConfirmation, 'cancel-event-delete-confirmation'],
]) {
  byId(cancelId).addEventListener('click', () => {
    if (!mutating) dialog.close();
  });
  dialog.addEventListener('cancel', (event) => {
    if (mutating) event.preventDefault();
  });
  dialog.addEventListener('close', () => {
    if (eventDeleteIntro.open || eventDeleteConfirmation.open) return;
    clearEventDeleteConfirmation();
    if (!authenticated) return;
    if (!editedEvent) {
      byId('event-name').focus();
    } else if (!byId('delete-event').disabled) {
      byId('delete-event').focus();
    } else {
      byId('event-list').querySelector(`[data-event-id="${editedEvent.id}"]`)?.focus();
    }
  });
}
byId('filter-form').addEventListener('submit', (event) => {
  event.preventDefault();
  resetQueue();
});
byId('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(resetQueue, 275);
});
byId('status-filter').addEventListener('change', resetQueue);
byId('event-filter').addEventListener('change', resetQueue);
byId('refresh').addEventListener('click', () => {
  void loadEvents();
  void loadSubmissions();
});
byId('previous-page').addEventListener('click', () => changePage(-pageSize));
byId('next-page').addEventListener('click', () => changePage(pageSize));
submissionHistory.addEventListener('toggle', () => { void loadHistory(); });
byId('retry-history').addEventListener('click', () => { void loadHistory(); });
byId('review-form').addEventListener('input', captureDraft);
byId('review-form').addEventListener('submit', saveReview);
byId('delete-submission').addEventListener('click', openDeleteDialog);
byId('cancel-delete').addEventListener('click', () => {
  if (!mutating) deleteDialog.close();
});
byId('delete-form').addEventListener('submit', deleteSubmission);
deleteDialog.addEventListener('cancel', (event) => {
  if (mutating) event.preventDefault();
});
deleteDialog.addEventListener('close', () => {
  if (deleteDialog.open) return;
  deleteTarget = null;
  byId('delete-name').textContent = '';
  if (authenticated) byId(selected ? 'delete-submission' : 'search').focus();
});
byId('load-latest').addEventListener('click', () => {
  drafts.delete(selected.receipt);
  selectSubmission(selected);
  byId('score').focus();
});

try {
  const session = await api('/api/admin/session');
  showSession(Boolean(session.authenticated));
  if (authenticated) void loadSubmissions();
} catch (error) {
  showSession(false);
  reportError(error, 'login-error');
}
