const submissionForm = document.querySelector('#submission-form');
const lookupForm = document.querySelector('#lookup-form');
const fileInput = document.querySelector('#files');
const dropZone = document.querySelector('#drop-zone');
const pickedFiles = document.querySelector('#picked-files');
const fileError = document.querySelector('#file-error');
const submitError = document.querySelector('#submission-error');
const lookupError = document.querySelector('#lookup-error');
const submitButton = document.querySelector('#submit-button');
const lookupButton = document.querySelector('#lookup-button');
const successPanel = document.querySelector('#submission-success');
const statusResult = document.querySelector('#status-result');
const intakeNotice = document.querySelector('#intake-notice');
const receiptOutput = document.querySelector('#receipt-output');
const copyMessage = document.querySelector('#copy-message');
const receiptInput = lookupForm.elements.receipt;
const supportedExtensions = new Set(fileInput.accept.split(','));
const maxBytes = 20 * 1024 * 1024;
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
    throw new Error('The portal could not connect. Check your connection and try again.');
  }
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) {
    throw new Error(body?.error || 'The portal is temporarily unavailable. Try again in a moment.');
  }
  return body;
}

async function loadConfig() {
  try {
    const config = await getJson('/api/config');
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
  const size = file.size < 1024 * 1024
    ? `${Math.max(1, Math.round(file.size / 1024))} KB`
    : `${(file.size / (1024 * 1024)).toFixed(1)} MB`;
  return `${file.name} (${size})`;
}

function renderFiles() {
  pickedFiles.replaceChildren();
  pickedFiles.hidden = files.length === 0;
  files.forEach((file, index) => {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = fileLabel(file);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'button button-secondary';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Remove ${file.name}`);
    remove.addEventListener('click', () => {
      files.splice(index, 1);
      renderFiles();
      setMessage(fileError);
      (pickedFiles.querySelectorAll('button')[Math.min(index, files.length - 1)] || fileInput).focus();
    });
    item.append(label, remove);
    pickedFiles.append(item);
  });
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
  if (combined.length > 5 || combined.reduce((total, file) => total + file.size, 0) > maxBytes) {
    setMessage(fileError, 'Choose up to 5 files with a combined size of 20 MB or less.');
    return;
  }
  files = combined;
  setMessage(fileError);
  renderFiles();
}

fileInput.addEventListener('change', () => {
  if (!submitButton.disabled) addFiles(fileInput.files);
  fileInput.value = '';
});

dropZone.addEventListener('dragenter', (event) => {
  event.preventDefault();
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
  if (!submitButton.disabled) addFiles(event.dataTransfer.files);
});

submissionForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  setMessage(submitError);
  if (files.length === 0) {
    setMessage(fileError, 'Choose at least one result file.');
    fileInput.focus();
    return;
  }

  const body = new FormData(submissionForm);
  files.forEach((file) => body.append('files', file));
  setBusy(submitButton, true, 'Submit entry', 'Uploading…');
  try {
    const { receipt } = await getJson('/api/submissions', { method: 'POST', body });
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
    setMessage(submitError, error.message);
  } finally {
    setBusy(submitButton, false, 'Submit entry', 'Uploading…');
  }
});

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
