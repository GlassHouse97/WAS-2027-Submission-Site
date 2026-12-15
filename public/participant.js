const submissionForm = document.querySelector('#submission-form');
const submissionFields = document.querySelector('#submission-fields');
const lookupForm = document.querySelector('#lookup-form');
const fileInput = document.querySelector('#files');
const dropZone = document.querySelector('#drop-zone');
const pickedFiles = document.querySelector('#picked-files');
const fileError = document.querySelector('#file-error');
const fileHelp = document.querySelector('#file-help');
const submitError = document.querySelector('#submission-error');
const lookupError = document.querySelector('#lookup-error');
const submitButton = document.querySelector('#submit-button');
const editButton = document.querySelector('#edit-entry');
const reviewDialog = document.querySelector('#submission-review');
const reviewFileCount = document.querySelector('#review-file-count');
const reviewFiles = document.querySelector('#review-files');
const lookupButton = document.querySelector('#lookup-button');
const successPanel = document.querySelector('#submission-success');
const statusResult = document.querySelector('#status-result');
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
    submissionForm.hidden = !config.submissionsOpen;
    setMessage(intakeNotice, config.submissionsOpen ? '' : 'Submissions are closed. You can still check the status of a previous entry.');
  } catch (error) {
    setMessage(intakeNotice, error.message);
  }
}

function fileLabel(file) {
  const size = file.size < MiB
    ? `${Math.max(1, Math.round(file.size / 1024))} KiB`
    : `${(file.size / MiB).toFixed(1)} MiB`;
  return `${file.name} (${size})`;
}

function renderFiles() {
  pickedFiles.replaceChildren();
  pickedFiles.hidden = files.length === 0;
  reviewFiles.replaceChildren();
  reviewFileCount.textContent = `${files.length} ${files.length === 1 ? 'file' : 'files'} selected`;
  files.forEach((file, index) => {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = fileLabel(file);
    const reviewItem = document.createElement('li');
    reviewItem.textContent = label.textContent;
    reviewFiles.append(reviewItem);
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
      (pickedFiles.querySelectorAll('button')[Math.min(index, files.length - 1)] || fileInput).focus();
    });
    item.append(label, remove);
    pickedFiles.append(item);
  });
}

function totalSize(chosenFiles) {
  return chosenFiles.reduce((total, file) => total + file.size, 0);
}

function fitsUploadLimit(chosenFiles) {
  return chosenFiles.length <= maxFiles && totalSize(chosenFiles) <= maxBytes;
}

function addFiles(incoming) {
  const combined = [...files];
  for (const file of incoming) {
    const extension = /\.[^.]+$/.exec(file.name)?.[0].toLowerCase();
    if (!supportedExtensions.has(extension) || file.size === 0) {
      setMessage(fileError, `${file.name} is empty or uses an unsupported file type.`);
      return;
    }
    const duplicate = combined.some((current) => current.name === file.name
      && current.size === file.size && current.lastModified === file.lastModified);
    if (!duplicate) combined.push(file);
  }
  if (!fitsUploadLimit(combined)) {
    setMessage(fileError, `Choose up to ${uploadLimit()}.`);
    return;
  }
  files = combined;
  setMessage(fileError);
  renderFiles();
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
  return postJson('/api/uploads', { ...Object.fromEntries(details), files: manifest });
}

function progressPercent(upload) {
  return Math.floor(upload.completedBytes * 100 / upload.totalBytes);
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
  updateProgress('Files uploaded. Saving your entry…', 100);
  const manifest = upload.files.map(({ id, parts }) => ({ id, parts }));
  return retryUploadRequest(() => postJson(`${root}/complete`, { files: manifest }));
}

function resetUploadControls() {
  submissionFields.disabled = Boolean(pendingUpload);
  editButton.hidden = !pendingUpload || pendingUpload.finishing;
  submitButton.setAttribute('aria-haspopup', pendingUpload ? 'false' : 'dialog');
  const label = pendingUpload?.finishing ? 'Finish submission' : pendingUpload ? 'Retry upload' : 'Submit entry';
  setBusy(submitButton, false, label, 'Uploading…');
}

editButton.addEventListener('click', () => {
  pendingUpload = undefined;
  uploadProgress.hidden = true;
  setMessage(submitError);
  resetUploadControls();
  submissionForm.elements.name.focus();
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

  if (pendingUpload) uploadEntry();
  else reviewDialog.showModal();
});

document.querySelector('#back-to-entry').addEventListener('click', () => reviewDialog.close());
document.querySelector('#confirm-entry').addEventListener('click', () => {
  if (!reviewDialog.open || submitButton.disabled) return;
  reviewDialog.close();
  uploadEntry();
});

async function uploadEntry() {
  const details = pendingUpload ? undefined : new FormData(submissionForm);
  submissionFields.disabled = true;
  editButton.hidden = true;
  setBusy(submitButton, true, 'Submit entry', 'Uploading…');
  try {
    let result;
    if (pendingUpload || multipartUploads) {
      if (!pendingUpload) {
        updateProgress('Preparing your upload…');
        const session = await startUpload(details, files);
        if (typeof session.receipt !== 'string' || !session.receipt
          || !Number.isSafeInteger(session.partSize) || session.partSize < 1
          || !Array.isArray(session.files) || session.files.length !== files.length
          || session.files.some((file) => typeof file?.id !== 'string' || !file.id)) {
          throw new Error('The portal could not start the upload. Try again.');
        }
        pendingUpload = {
          receipt: session.receipt,
          partSize: session.partSize,
          files: files.map((file, index) => ({ file, id: session.files[index].id, parts: [] })),
          totalBytes: totalSize(files),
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
    if (typeof receipt !== 'string' || !receipt) throw new Error('The portal did not return a receipt code. Try again.');
    pendingUpload = undefined;
    uploadProgress.hidden = true;
    receiptOutput.textContent = receipt;
    receiptInput.value = receipt;
    statusResult.hidden = true;
    setMessage(lookupError);
    submissionForm.reset();
    files = [];
    renderFiles();
    setMessage(fileError);
    copyMessage.textContent = '';
    submissionForm.hidden = true;
    successPanel.hidden = false;
    document.querySelector('#copy-receipt').focus();
  } catch (error) {
    let errorMessage = error.message;
    if (error.status === 410) pendingUpload = undefined;
    if (error.status === 409 && pendingUpload?.finishing) {
      pendingUpload = undefined;
      errorMessage = 'The portal could not finish saving the upload. Your files are still selected. Submit again to restart the upload.';
    }
    if (pendingUpload) {
      const progress = progressPercent(pendingUpload);
      const message = pendingUpload.finishing ? 'Files uploaded. Finish submission to get your receipt.' : `Upload paused at ${progress}%. Retry to continue.`;
      updateProgress(message, progress);
    } else {
      uploadProgress.hidden = true;
    }
    setMessage(submitError, errorMessage);
  } finally {
    resetUploadControls();
    if (!submissionForm.hidden && document.activeElement === document.body) submitButton.focus();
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

document.querySelector('#new-entry').addEventListener('click', async () => {
  successPanel.hidden = true;
  await loadConfig();
  if (!submissionForm.hidden) submissionForm.elements.name.focus();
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
  statusResult.replaceChildren(heading, received);

  if (result.status === 'published') {
    const score = document.createElement('strong');
    score.className = 'published-score';
    score.textContent = `${result.score} / ${result.maxScore}`;
    statusResult.append(score);
    if (result.feedback) {
      const feedback = document.createElement('p');
      feedback.className = 'score-feedback';
      feedback.textContent = result.feedback;
      statusResult.append(feedback);
    }
  } else {
    const message = document.createElement('p');
    message.textContent = 'Check back here after the data team publishes scores.';
    statusResult.append(message);
  }
  statusResult.hidden = false;
}

lookupForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  setMessage(lookupError);
  statusResult.hidden = true;
  const receipt = receiptInput.value.trim().toLowerCase();
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(receipt)) {
    setMessage(lookupError, 'Enter the receipt code you received after submitting.');
    return;
  }
  setBusy(lookupButton, true, 'Check status', 'Checking…');
  try {
    showStatus(await getJson(`/api/submissions/${encodeURIComponent(receipt)}`));
  } catch (error) {
    setMessage(lookupError, error.message);
  } finally {
    setBusy(lookupButton, false, 'Check status', 'Checking…');
  }
});

loadConfig();
