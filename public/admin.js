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
const eventCodeSettings = byId('event-code-settings');
const eventCodeForm = byId('event-code-form');
const eventCodeStatusLabels = {
  managed: 'An event code set here is active.',
  legacy: 'The previously configured event code is active.',
  none: 'No event code is active.',
};

let authenticated = false;
let records = [];
let selected = null;
let pageOffset = 0;
let rosterRequest;
let searchTimer;
let mutating = false;
let deleteTarget = null;
let eventCodeRequest = null;
let eventCodeState = null;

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
    const error = new Error(data.error || 'The request failed. Please try again.');
    error.status = response.status;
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
  if (isAuthenticated) return;

  if (deleteDialog.open) deleteDialog.close();
  clearEventCodeSettings();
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

function renderQueue() {
  const rows = records.map((record) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'admin-row';
    button.dataset.receipt = record.receipt;
    button.setAttribute('aria-pressed', String(selected?.receipt === record.receipt));
    button.setAttribute('aria-controls', 'detail');

    const summary = document.createElement('span');
    const name = document.createElement('span');
    name.className = 'admin-row-name';
    name.textContent = record.name;
    const meta = document.createElement('span');
    meta.className = 'admin-row-meta';
    meta.textContent = [record.team, stamp(entryDate, record.submittedAt)].filter(Boolean).join(' · ');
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
  if (search) query.set('q', search);
  if (status) query.set('status', status);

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
    if (refreshed && refreshed.updatedAt !== selected.updatedAt) {
      selectSubmission(refreshed);
    }
    renderQueue();
    if (records.length) {
      const last = pageOffset + records.length;
      byId('queue-message').textContent = `${pageOffset + 1}–${last} of ${result.total} ${result.total === 1 ? 'submission' : 'submissions'}`;
    } else {
      byId('queue-message').textContent = search || status ? 'No submissions match these filters.' : 'No submissions yet.';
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

function draftFor(entry) {
  return {
    score: entry.score == null ? '' : String(entry.score),
    feedback: entry.feedback || '',
    reviewNotes: entry.reviewNotes || '',
    updatedAt: entry.updatedAt,
  };
}

function selectSubmission(entry) {
  selected = entry;
  byId('detail-empty').hidden = Boolean(entry);
  byId('detail-content').hidden = !entry;
  setMessage('review-message');
  setMessage('review-error');
  byId('load-latest').hidden = true;
  if (!entry) {
    for (const id of ['selected-name', 'selected-status', 'selected-email', 'selected-team', 'selected-date', 'selected-receipt', 'selected-notes', 'maximum-score']) byId(id).textContent = '';
    byId('selected-files').replaceChildren();
    byId('review-form').reset();
    return;
  }

  byId('selected-name').textContent = entry.name;
  showStatus(byId('selected-status'), entry);
  byId('selected-email').textContent = entry.email;
  byId('selected-team').textContent = entry.team || '—';
  byId('selected-date').textContent = stamp(easternTime, entry.submittedAt);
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
    setMessage('review-error', 'Another grader changed this entry. Load the saved version to discard your draft and continue.');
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
  syncEventCodeActions();
}

function syncEventCodeActions() {
  const busy = mutating || Boolean(eventCodeRequest);
  byId('save-event-code').disabled = busy || !eventCodeState;
  byId('refresh-event-code-status').disabled = busy;
}

function clearEventCodeSettings() {
  eventCodeRequest?.abort();
  eventCodeRequest = null;
  eventCodeState = null;
  eventCodeSettings.open = false;
  eventCodeForm.reset();
  byId('event-code-status').textContent = '';
  setMessage('event-code-message');
  setMessage('event-code-error');
  syncEventCodeActions();
}

function showEventCodeState({ source, revision }) {
  if (!Object.hasOwn(eventCodeStatusLabels, source) || !(revision === null || Number.isSafeInteger(revision))) {
    throw new Error('Invalid event code status.');
  }
  eventCodeState = { revision };
  byId('event-code-status').textContent = eventCodeStatusLabels[source];
}

async function loadEventCodeStatus() {
  if (!authenticated || eventCodeRequest || byId('event-code-fields').disabled) return;
  const request = new AbortController();
  eventCodeRequest = request;
  eventCodeState = null;
  syncEventCodeActions();
  setMessage('event-code-error');
  setMessage('event-code-message');
  byId('event-code-status').textContent = 'Checking event code status…';
  try {
    const status = await api('/api/admin/event-code', { signal: request.signal });
    if (!request.signal.aborted && authenticated) showEventCodeState(status);
  } catch (error) {
    if (request.signal.aborted) return;
    if (error.status === 401) {
      reportError(error, 'event-code-error');
    } else {
      byId('event-code-status').textContent = 'Event code status unavailable.';
      setMessage('event-code-error', 'Refresh code status to try again.');
    }
  } finally {
    if (eventCodeRequest === request) {
      eventCodeRequest = null;
      syncEventCodeActions();
    }
  }
}

async function saveEventCode(event) {
  event.preventDefault();
  if (!authenticated || mutating || deleteDialog.open || byId('signout').disabled || !eventCodeState || eventCodeRequest) return;
  const input = byId('event-code-value');
  const code = input.value.trim();
  setMessage('event-code-message');
  setMessage('event-code-error');
  if (code.length < 12 || code.length > 256 || /[\u0000-\u001f\u007f]/.test(code)) {
    setMessage('event-code-error', 'Use 12 to 256 characters without tabs or other control characters.');
    input.focus();
    return;
  }

  const { revision } = eventCodeState;
  const saveButton = byId('save-event-code');
  byId('event-code-fields').disabled = true;
  saveButton.textContent = 'Saving…';
  setMutating(true);
  try {
    const result = await api('/api/admin/event-code', { method: 'PUT', body: { code, revision } });
    if (!authenticated) return;
    if (result.source !== 'managed') throw new Error('Could not verify event code status.');
    showEventCodeState(result);
    eventCodeForm.reset();
    setMessage('event-code-message', 'Event submission code saved.');
  } catch (error) {
    if (!authenticated) return;
    if (error.status === 401) {
      reportError(error, 'event-code-error');
    } else if (error.status === 409 || !error.status || error.status >= 500) {
      eventCodeState = null;
      byId('event-code-status').textContent = 'Refresh code status to continue.';
      const message = error.status === 409
        ? 'Another staff member changed the event code. Refresh code status and review it before saving again.'
        : 'The portal could not confirm whether the code was saved. Refresh code status before trying again.';
      setMessage('event-code-error', message);
    } else if (error.status === 400) {
      setMessage('event-code-error', 'Use 12 to 256 characters and choose a code that differs from the staff passphrase.');
    } else {
      setMessage('event-code-error', 'The portal could not save the event code. Try again.');
    }
  } finally {
    byId('event-code-fields').disabled = false;
    saveButton.textContent = 'Save event code';
    setMutating(false);
  }
}

async function saveReview(event) {
  event.preventDefault();
  if (!selected || mutating || deleteDialog.open || byId('signout').disabled) return;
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
          if (!drafts.has(entry.receipt)) setMessage('review-error', 'Another grader changed this entry. The latest saved version is now open.');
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

function openDeleteDialog() {
  if (!selected || mutating || deleteDialog.open || byId('signout').disabled) return;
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
  pageOffset = 0;
  selectSubmission(null);
  records = [];
  renderQueue();
  void loadSubmissions();
}

function changePage(delta) {
  pageOffset = Math.max(0, pageOffset + delta);
  selectSubmission(null);
  records = [];
  renderQueue();
  void loadSubmissions();
}

byId('queue-list').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-receipt]');
  if (!button) return;
  const record = records.find((item) => item.receipt === button.dataset.receipt);
  if (!record) return;
  byId('queue-list').querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
  button.setAttribute('aria-pressed', 'true');
  selectSubmission(record);
  if (window.matchMedia('(max-width: 47rem)').matches) byId('selected-name').focus();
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
  if (mutating || deleteDialog.open) return;
  byId('signout').disabled = true;
  clearEventCodeSettings();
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

eventCodeSettings.addEventListener('toggle', () => {
  if (eventCodeSettings.open) void loadEventCodeStatus();
});
eventCodeForm.addEventListener('submit', saveEventCode);
byId('refresh-event-code-status').addEventListener('click', () => { void loadEventCodeStatus(); });
byId('filter-form').addEventListener('submit', (event) => {
  event.preventDefault();
  resetQueue();
});
byId('search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(resetQueue, 275);
});
byId('status-filter').addEventListener('change', resetQueue);
byId('refresh').addEventListener('click', () => { void loadSubmissions(); });
byId('previous-page').addEventListener('click', () => changePage(-pageSize));
byId('next-page').addEventListener('click', () => changePage(pageSize));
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
