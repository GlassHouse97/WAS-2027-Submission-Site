const submissionForm = document.querySelector('#submission-form');
const submissionFields = document.querySelector('#submission-fields');
const entrantFields = document.querySelector('#entrant-fields');
const notes = submissionForm.elements.notes;
const lookupForm = document.querySelector('#lookup-form');
const fileInput = document.querySelector('#files');
const replacementInput = document.querySelector('#replacement-file');
const dropZone = document.querySelector('#drop-zone');
const pickedFiles = document.querySelector('#picked-files');
const fileError = document.querySelector('#file-error');
const fileHelp = document.querySelector('#file-help');
const submitError = document.querySelector('#submission-error');
const lookupError = document.querySelector('#lookup-error');
const submitButton = document.querySelector('#submit-button');
const editButton = document.querySelector('#edit-entry');
const editSubmission = document.querySelector('#edit-submission');
const cancelEdit = document.querySelector('#cancel-edit');
const accessDialog = document.querySelector('#edit-access');
const accessForm = document.querySelector('#access-form');
const accessError = document.querySelector('#access-error');
const openEditorButton = document.querySelector('#open-editor');
const reviewDialog = document.querySelector('#submission-review');
const reviewFileCount = document.querySelector('#review-file-count');
const reviewFiles = document.querySelector('#review-files');
const confirmButton = document.querySelector('#confirm-entry');
const lookupButton = document.querySelector('#lookup-button');
const successPanel = document.querySelector('#submission-success');
const newEntry = document.querySelector('#new-entry');
const statusResult = document.querySelector('#status-result');
const statusSummary = document.querySelector('#status-summary');
const intakeNotice = document.querySelector('#intake-notice');
const receiptOutput = document.querySelector('#receipt-output');
const copyMessage = document.querySelector('#copy-message');
const uploadProgress = document.querySelector('#upload-progress');
const uploadMeter = document.querySelector('#upload-meter');
const uploadStatus = document.querySelector('#upload-status');
const receiptInput = lookupForm.elements.receipt;
const supportedExtensions = new Set(fileInput.accept.split(','));
const MiB = 1024 * 1024;
const legacyMaxBytes = 20 * MiB;
let maxBytes = legacyMaxBytes;
let maxFiles = 5;
let multipartUploads = false;
let pendingUpload;
let editing;
let files = [];
let dragDepth = 0;

function setMessage(element, message = '') {
  element.textContent = message;
  element.hidden = !message;
}

function setBusy(button, busy, label, busyLabel) {
  button.disabled = busy;
  button.textContent = busy ? busyLabel : label;
}

async function getJson(url, options) {
  let response;
  try {
    response = await fetch(url, { cache: 'no-store', ...options });
  } catch {
    throw Object.assign(new Error('The portal could not connect. Check your connection and try again.'), { status: 0 });
  }
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) {
    throw Object.assign(new Error(body?.error || 'The portal is temporarily unavailable. Try again in a moment.'), {
      status: response.ok ? 0 : response.status,
      reason: body?.reason,
      retryAfter: Number(response.headers.get('Retry-After')),
    });
  }
  return body;
}

function postJson(url, body) {
  return getJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function retryUploadRequest(send) {
  const retryDelays = [400, 1000];
  for (const delay of retryDelays) {
    try {
      return await send();
    } catch (error) {
      const retryable = [0, 408, 429, 500, 502, 503, 504].includes(error.status);
      const wait = Math.max(delay, (error.retryAfter || 0) * 1000);
      if (!retryable || wait > 2000) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  return send();
}

function uploadLimit() {
  return `${maxFiles} ${maxFiles === 1 ? 'file' : 'files'} and ${maxBytes / MiB} MiB total`;
}

async function loadConfig() {
  try {
    const config = await getJson('/api/config');
    multipartUploads = config.multipartUploads === true;
    maxBytes = multipartUploads && Number.isSafeInteger(config.maxUploadBytes) && config.maxUploadBytes > 0
      ? config.maxUploadBytes
      : legacyMaxBytes;
    maxFiles = Number.isSafeInteger(config.maxFiles) && config.maxFiles > 0 ? Math.min(5, config.maxFiles) : 5;
    fileHelp.textContent = `or drag them here. Up to ${uploadLimit()}.`;
    if (config.wasUrl) {
      const url = new URL(config.wasUrl);
      if (url.protocol === 'https:') {
        document.querySelectorAll('[data-was-link]').forEach((link) => { link.href = url.href; });
      }
    }
    if (!editing && successPanel.hidden) {
      submissionForm.hidden = !config.submissionsOpen;
      setMessage(intakeNotice, config.submissionsOpen ? '' : 'Submissions are closed. You can still check the status of a previous entry.');
    }
  } catch (error) {
    if (!editing) setMessage(intakeNotice, error.message);
  }
}

function fileLabel(file) {
  const size = file.size < MiB
    ? `${Math.max(1, Math.round(file.size / 1024))} KiB`
    : `${(file.size / MiB).toFixed(1)} MiB`;
  return `${file.name} (${size})`;
}

function replaceFile(file) {
  replacementInput.onchange = () => {
    if (!submissionFields.disabled && files.includes(file) && replacementInput.files.length) {
      addFiles(replacementInput.files, file);
    }
    replacementInput.value = '';
  };
  replacementInput.click();
}

function renderFiles() {
  pickedFiles.replaceChildren();
  pickedFiles.hidden = files.length === 0;
  reviewFiles.replaceChildren();
  reviewFileCount.textContent = editing
    ? `Files after saving (${files.length})`
    : `${files.length} ${files.length === 1 ? 'file' : 'files'} selected`;
  files.forEach((file, index) => {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = fileLabel(file);
    if (editing) label.textContent += file.id ? ' · Saved' : ' · New';
    const reviewItem = document.createElement('li');
    reviewItem.textContent = label.textContent;
    reviewFiles.append(reviewItem);
    item.append(label);
    const actions = document.createElement('span');
    actions.className = 'file-actions';
    if (editing) {
      const replace = document.createElement('button');
      replace.type = 'button';
      replace.className = 'button button-secondary';
      replace.textContent = 'Replace';
      replace.setAttribute('aria-label', `Replace ${file.name}`);
      replace.addEventListener('click', () => replaceFile(file));
      actions.append(replace);
    }
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'button button-secondary';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Remove ${file.name}`);
    remove.addEventListener('click', () => {
      if (submissionFields.disabled) return;
      files.splice(index, 1);
      renderFiles();
      setMessage(fileError);
      (pickedFiles.children[Math.min(index, files.length - 1)]?.querySelector('button') || fileInput).focus();
    });
    actions.append(remove);
    item.append(actions);
    pickedFiles.append(item);
  });
}

function totalSize(chosenFiles) {
  return chosenFiles.reduce((total, file) => total + file.size, 0);
}

function fitsUploadLimit(chosenFiles) {
  return chosenFiles.length <= maxFiles && totalSize(chosenFiles) <= maxBytes;
}

replacementInput.accept = fileInput.accept;

function addFiles(incoming, replaced) {
  const combined = files.filter((file) => file !== replaced);
  for (const file of incoming) {
    const extension = /\.[^.]+$/.exec(file.name)?.[0].toLowerCase();
    if (!supportedExtensions.has(extension) || file.size === 0) {
      setMessage(fileError, `${file.name} is empty or uses an unsupported file type.`);
      return;
    }
    const duplicate = combined.some((current) => current.name === file.name
      && current.size === file.size && current.lastModified === file.lastModified);
    if (duplicate && replaced) {
      setMessage(fileError, `${file.name} is already selected. Choose a different replacement.`);
      return;
    }
    if (!duplicate) combined.push(file);
  }
  if (!fitsUploadLimit(combined)) {
    setMessage(fileError, `Choose up to ${uploadLimit()}.`);
    return;
  }
  files = combined;
  setMessage(fileError);
  renderFiles();
  if (replaced) pickedFiles.lastElementChild.querySelector('button').focus();
}

fileInput.addEventListener('change', () => {
  if (!submissionFields.disabled) addFiles(fileInput.files);
  fileInput.value = '';
});

dropZone.addEventListener('dragenter', (event) => {
  event.preventDefault();
  if (submissionFields.disabled) return;
  if (++dragDepth === 1) dropZone.classList.add('is-dragging');
});
dropZone.addEventListener('dragover', (event) => event.preventDefault());
dropZone.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) dropZone.classList.remove('is-dragging');
});
dropZone.addEventListener('drop', (event) => {
  event.preventDefault();
  dragDepth = 0;
  dropZone.classList.remove('is-dragging');
  if (!submissionFields.disabled) addFiles(event.dataTransfer.files);
});

function updateProgress(message, percentage) {
  uploadProgress.hidden = false;
  if (percentage === undefined) uploadMeter.removeAttribute('value');
  else uploadMeter.value = percentage;
  uploadStatus.textContent = message;
}

function startUpload(details, chosenFiles) {
  const manifest = chosenFiles.map(({ name, size }) => ({ name, size }));
  if (editing) {
    return postJson('/api/uploads', {
      editReceipt: editing.receipt,
      updatedAt: editing.updatedAt,
      code: editing.code,
      notes: details.get('notes'),
      keepFileIds: files.filter((file) => file.id).map((file) => file.id),
      files: manifest,
    });
  }
  return postJson('/api/uploads', { ...Object.fromEntries(details), files: manifest });
}

function progressPercent(upload) {
  return upload.totalBytes ? Math.floor(upload.completedBytes * 100 / upload.totalBytes) : 100;
}

async function sendFiles(upload) {
  const { receipt, partSize } = upload;
  const root = `/api/uploads/${encodeURIComponent(receipt)}`;
  for (const [index, entry] of upload.files.entries()) {
    const { file, id, parts } = entry;
    const partCount = Math.ceil(file.size / partSize);
    const message = `Uploading file ${index + 1} of ${upload.files.length}`;
    for (let partNumber = parts.length + 1; partNumber <= partCount; partNumber++) {
      const progress = progressPercent(upload);
      updateProgress(`${message} (${progress}% complete)…`, progress);
      const offset = (partNumber - 1) * partSize;
      const chunk = file.slice(offset, offset + partSize);
      const part = await retryUploadRequest(() => getJson(`${root}/${encodeURIComponent(id)}/${partNumber}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: chunk,
      }));
      if (part.partNumber !== partNumber || typeof part.etag !== 'string' || !part.etag) {
        throw new Error('The portal did not confirm this part of the file. Retry the upload.');
      }
      parts.push({ partNumber, etag: part.etag });
      upload.completedBytes += chunk.size;
    }
  }
  upload.finishing = true;
  updateProgress(editing ? 'Saving your changes…' : 'Files uploaded. Saving your entry…', 100);
  const manifest = upload.files.map(({ id, parts }) => ({ id, parts }));
  return retryUploadRequest(() => postJson(`${root}/complete`, { files: manifest }));
}

function resetUploadControls() {
  const locked = Boolean(editing?.locked);
  submissionFields.disabled = Boolean(pendingUpload) || locked;
  editSubmission.disabled = Boolean(pendingUpload);
  cancelEdit.disabled = false;
  cancelEdit.textContent = locked || pendingUpload?.finishing ? 'Check saved entry' : 'Cancel edits';
  editButton.hidden = !pendingUpload || pendingUpload.finishing;
  submitButton.setAttribute('aria-haspopup', pendingUpload ? 'false' : 'dialog');
  let label = editing ? 'Review changes' : 'Submit entry';
  if (pendingUpload) label = pendingUpload.finishing ? 'Finish submission' : 'Retry upload';
  submitButton.hidden = locked;
  submitButton.disabled = locked;
  submitButton.textContent = label;
}

editButton.addEventListener('click', () => {
  pendingUpload = undefined;
  uploadProgress.hidden = true;
  setMessage(submitError);
  resetUploadControls();
  (editing ? fileInput : submissionForm.elements.name).focus();
});

submissionForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (submitButton.disabled || reviewDialog.open) return;
  setMessage(submitError);
  if (files.length === 0) {
    setMessage(fileError, 'Choose at least one result file.');
    fileInput.focus();
    return;
  }
  if (!pendingUpload && !fitsUploadLimit(files)) {
    setMessage(fileError, `Choose up to ${uploadLimit()}.`);
    fileInput.focus();
    return;
  }

  if (pendingUpload) {
    uploadEntry();
    return;
  }
  if (editing && editing.notes === notes.value.trim() && editing.files.length === files.length
    && files.every((file) => file.id)) {
    setMessage(submitError, 'Change a file or your notes before saving.');
    return;
  }
  document.querySelector('#review-heading').textContent = editing ? 'Save changes?' : 'Ready to submit?';
  document.querySelector('#review-message').textContent = editing
    ? 'Your receipt stays the same.'
    : 'Nothing has been sent yet.';
  confirmButton.textContent = editing ? 'Save changes' : 'Submit now';
  reviewDialog.showModal();
});

document.querySelector('#back-to-entry').addEventListener('click', () => reviewDialog.close());
confirmButton.addEventListener('click', () => {
  if (!reviewDialog.open || submitButton.disabled) return;
  reviewDialog.close();
  uploadEntry();
});

async function uploadEntry() {
  const details = pendingUpload ? undefined : new FormData(submissionForm);
  submissionFields.disabled = true;
  editSubmission.disabled = true;
  cancelEdit.disabled = true;
  editButton.hidden = true;
  setBusy(submitButton, true, 'Submit entry', editing ? 'Saving…' : 'Uploading…');
  try {
    let result;
    if (pendingUpload || multipartUploads || editing) {
      if (!pendingUpload) {
        // Saved files already live in storage. A notes-only edit has no new parts to upload.
        const newFiles = files.filter((file) => !file.id);
        updateProgress(editing ? 'Preparing your changes…' : 'Preparing your upload…');
        const session = await startUpload(details, newFiles);
        if (typeof session.receipt !== 'string' || !session.receipt
          || !Number.isSafeInteger(session.partSize) || session.partSize < 1
          || !Array.isArray(session.files) || session.files.length !== newFiles.length
          || session.files.some((file) => typeof file?.id !== 'string' || !file.id)) {
          throw new Error('The portal could not start the upload. Try again.');
        }
        pendingUpload = {
          receipt: session.receipt,
          partSize: session.partSize,
          files: newFiles.map((file, index) => ({ file, id: session.files[index].id, parts: [] })),
          totalBytes: totalSize(newFiles),
          completedBytes: 0,
          finishing: false,
        };
      }
      result = await sendFiles(pendingUpload);
    } else {
      files.forEach((file) => details.append('files', file));
      result = await getJson('/api/submissions', { method: 'POST', body: details });
    }
    const { receipt } = result;
    if (typeof receipt !== 'string' || !receipt || (editing && receipt !== editing.receipt)) {
      throw new Error('The portal could not confirm the receipt code. Try again.');
    }
    pendingUpload = undefined;
    uploadProgress.hidden = true;
    receiptOutput.textContent = receipt;
    receiptInput.value = receipt;
    statusResult.hidden = true;
    setMessage(lookupError);
    document.querySelector('#success-heading').textContent = editing ? 'Changes saved' : 'Entry received';
    document.querySelector('#success-message').textContent = editing
      ? 'Your updated entry is saved under the same private receipt code.'
      : 'Keep this receipt code private. You’ll need it to check your score or make changes with your event code.';
    if (editing) {
      leaveEditor();
    } else {
      submissionForm.reset();
      files = [];
      renderFiles();
      newEntry.textContent = 'Submit another entry';
    }
    setMessage(fileError);
    copyMessage.textContent = '';
    submissionForm.hidden = true;
    successPanel.hidden = false;
    document.querySelector('#copy-receipt').focus();
  } catch (error) {
    let errorMessage = error.message;
    if (editing && ([403, 404].includes(error.status) || ['edit_stale', 'edit_locked'].includes(error.reason))) {
      editing.locked = true;
      editing.code = '';
      pendingUpload = undefined;
    } else if (editing && [409, 410].includes(error.status)) {
      pendingUpload = undefined;
      errorMessage = error.status === 410
        ? 'The upload expired. Review your changes to try again.'
        : error.message;
    } else if (error.status === 410) {
      pendingUpload = undefined;
    } else if (error.status === 409 && pendingUpload?.finishing) {
      pendingUpload = undefined;
      errorMessage = 'The portal could not finish saving the upload. Your files are still selected. Submit again to restart the upload.';
    }
    if (pendingUpload) {
      const progress = progressPercent(pendingUpload);
      const message = pendingUpload.finishing ? 'Use Finish submission to confirm your entry.' : `Upload paused at ${progress}%. Retry to continue.`;
      updateProgress(message, progress);
    } else {
      uploadProgress.hidden = true;
    }
    setMessage(submitError, errorMessage);
  } finally {
    resetUploadControls();
    if (!submissionForm.hidden && document.activeElement === document.body) {
      (editing?.locked ? cancelEdit : submitButton).focus();
    }
  }
}

document.querySelector('#copy-receipt').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(receiptOutput.textContent);
    copyMessage.textContent = 'Receipt code copied.';
  } catch {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(receiptOutput);
    selection.removeAllRanges();
    selection.addRange(range);
    copyMessage.textContent = 'The receipt code is selected. Use your device’s copy command.';
  }
});

newEntry.addEventListener('click', async () => {
  successPanel.hidden = true;
  await loadConfig();
  if (!submissionForm.hidden) submissionForm.elements.name.focus();
});

document.querySelector('#check-entry').addEventListener('click', () => {
  receiptInput.value = receiptOutput.textContent;
  lookupForm.requestSubmit();
  document.querySelector('#check-status').scrollIntoView({ block: 'center' });
});

function setEditorView(active) {
  entrantFields.hidden = active;
  entrantFields.disabled = active;
  document.querySelector('#submission-title').textContent = active ? 'Edit your submission' : 'Submit your entry';
  document.querySelector('#submission-description').hidden = active;
  document.querySelector('#editor-description').hidden = !active;
  document.querySelector('#receipt-help').hidden = active;
  cancelEdit.hidden = !active;
  lookupForm.hidden = active;
  document.querySelector('#lookup-title').textContent = active ? 'Your receipt' : 'Check status or edit';
  document.querySelector('#lookup-description').hidden = active;
  setMessage(document.querySelector('#editing-receipt'), editing?.receipt);
  editSubmission.hidden = active;
  statusSummary.querySelector('.edit-hint')?.remove();
  uploadProgress.hidden = true;
  setMessage(submitError);
  setMessage(fileError);
  renderFiles();
  resetUploadControls();
}

function beginEditing(entry, code) {
  // Keep a separate new-entry draft when someone checks a receipt mid-form.
  editing = {
    ...entry,
    code,
    draftFiles: files,
    draftNotes: notes.value,
    fromSuccess: !successPanel.hidden,
  };
  files = [...entry.files];
  notes.value = entry.notes;
  successPanel.hidden = true;
  submissionForm.hidden = false;
  setMessage(intakeNotice);
  setEditorView(true);
  document.querySelector('#submission-title').focus();
}

function leaveEditor() {
  files = editing.draftFiles;
  notes.value = editing.draftNotes;
  editing = undefined;
  pendingUpload = undefined;
  replacementInput.onchange = null;
  setEditorView(false);
  const hasDraft = files.length || [...new FormData(submissionForm).values()].some(Boolean);
  newEntry.textContent = hasDraft ? 'Continue new entry' : 'Submit another entry';
}

cancelEdit.addEventListener('click', () => {
  if (!editing || cancelEdit.disabled) return;
  const { fromSuccess, receipt } = editing;
  leaveEditor();
  submissionForm.hidden = fromSuccess;
  successPanel.hidden = !fromSuccess;
  receiptInput.value = receipt;
  receiptInput.focus();
  lookupForm.requestSubmit();
  if (!fromSuccess) loadConfig();
});

editSubmission.addEventListener('click', () => {
  if (editing || pendingUpload || submitButton.disabled || accessDialog.open || openEditorButton.disabled) return;
  setMessage(accessError);
  accessDialog.showModal();
});

document.querySelector('#cancel-access').addEventListener('click', () => accessDialog.close());
accessDialog.addEventListener('close', () => accessForm.reset());
accessForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!accessDialog.open || openEditorButton.disabled) return;
  const receipt = editSubmission.dataset.receipt;
  const code = accessForm.elements.editCode.value;
  setMessage(accessError);
  setBusy(openEditorButton, true, 'Continue', 'Checking…');
  try {
    const entry = await postJson(`/api/submissions/${encodeURIComponent(receipt)}/edit`, { code });
    if (!multipartUploads) await loadConfig();
    if (!accessDialog.open || editSubmission.dataset.receipt !== receipt || submitButton.disabled || pendingUpload) return;
    if (entry.receipt !== receipt || !entry.updatedAt || !Array.isArray(entry.files)) {
      throw new Error('The portal could not open your entry. Check your status again.');
    }
    accessDialog.close();
    beginEditing(entry, code);
  } catch (error) {
    setMessage(accessError, error.message);
    accessForm.elements.editCode.focus();
  } finally {
    setBusy(openEditorButton, false, 'Continue', 'Checking…');
  }
});

const statusLabels = {
  submitted: 'Received',
  in_review: 'In review',
  scored: 'In review',
  published: 'Score published',
};

function showStatus(result) {
  const heading = document.createElement('h3');
  heading.textContent = statusLabels[result.status] || 'Received';
  const received = document.createElement('p');
  const date = new Date(result.submittedAt);
  const displayDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  received.textContent = `Submitted ${displayDate.format(date)}`;
  statusSummary.replaceChildren(heading, received);
  if (result.editedAt) {
    const edited = document.createElement('p');
    edited.textContent = `Last edited ${displayDate.format(new Date(result.editedAt))}`;
    statusSummary.append(edited);
  }
  editSubmission.hidden = !result.canEdit;
  editSubmission.dataset.receipt = result.receipt;

  if (result.status === 'published') {
    const score = document.createElement('strong');
    score.className = 'published-score';
    score.textContent = `${result.score} / ${result.maxScore}`;
    statusSummary.append(score);
    if (result.feedback) {
      const feedback = document.createElement('p');
      feedback.className = 'score-feedback';
      feedback.textContent = result.feedback;
      statusSummary.append(feedback);
    }
  } else {
    const message = document.createElement('p');
    message.className = 'edit-hint';
    message.textContent = result.canEdit
      ? 'Have your event code ready to update files or notes.'
      : 'Editing is closed for this entry. Check back here when scores are published.';
    statusSummary.append(message);
  }
  statusResult.hidden = false;
}

receiptInput.addEventListener('input', () => {
  statusResult.hidden = true;
  setMessage(lookupError);
});

lookupForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (editing || lookupButton.disabled) return;
  setMessage(lookupError);
  statusResult.hidden = true;
  const entered = receiptInput.value.trim();
  const short = entered.replace(/[\s-]/g, '').toUpperCase();
  const isShort = /^[A-HJ-NP-Z2-9]{8}$/.test(short);
  const receipt = isShort ? short : entered.toLowerCase();
  if (!isShort && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(receipt)) {
    setMessage(lookupError, 'Enter your 8-character receipt code or your original longer receipt.');
    return;
  }
  receiptInput.value = receipt;
  setBusy(lookupButton, true, 'Check status', 'Checking…');
  try {
    const result = await getJson(`/api/submissions/${encodeURIComponent(receipt)}`);
    if (receiptInput.value === receipt) showStatus(result);
  } catch (error) {
    if (receiptInput.value === receipt) setMessage(lookupError, error.message);
  } finally {
    setBusy(lookupButton, false, 'Check status', 'Checking…');
  }
});

loadConfig();
