for (const button of document.querySelectorAll('[data-passcode-toggle]')) {
  const input = document.getElementById(button.getAttribute('aria-controls'));
  if (!(input instanceof HTMLInputElement)) continue;

  function setVisible(visible) {
    input.type = visible ? 'text' : 'password';
    button.dataset.visible = String(visible);
    const label = `${visible ? 'Hide' : 'Show'} ${button.dataset.passcodeToggle}`;
    button.setAttribute('aria-label', label);
    button.title = label;
  }

  button.hidden = false;
  button.addEventListener('click', () => setVisible(input.type === 'password'));
  input.form?.addEventListener('reset', () => setVisible(false));
}
