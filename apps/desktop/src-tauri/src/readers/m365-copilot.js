(() => {
  if (window.top !== window || location.protocol !== 'https:') return;
  const report = payload => {
    location.href = 'https://augur.invalid/report?data=' + encodeURIComponent(JSON.stringify(payload));
  };
  if (location.hostname === 'login.microsoftonline.com') {
    const deadline = Date.now() + 20000;
    const check = () => {
      const control = document.querySelector('input[type="email"], input[type="password"], input[autocomplete="one-time-code"]');
      if (control && control.getClientRects().length) report({ signedIn: false, reason: 'signin' });
      else if (Date.now() < deadline) setTimeout(check, 500);
    };
    setTimeout(check, 1000);
    return;
  }
  if (location.hostname !== 'copilot.cloud.microsoft') return;
  const deadline = Date.now() + 25000;
  const check = () => {
    const workAccount = Array.from(document.querySelectorAll('[aria-label]'))
      .some(node => /\bwork account$/i.test(node.getAttribute('aria-label')?.trim() ?? ''));
    const workIq = document.querySelector('[role="switch"][aria-label="Work IQ"]');
    const temporaryChat = document.querySelector('[aria-label="Temporary chat"]');
    if (workAccount && workIq?.getAttribute('aria-checked') === 'true' &&
        (temporaryChat?.getAttribute('aria-checked') ?? temporaryChat?.getAttribute('aria-pressed')) === 'false') {
      report({ signedIn: true });
    } else if (Date.now() < deadline) {
      setTimeout(check, 500);
    } else {
      report({ signedIn: false, reason: 'unknown' });
    }
  };
  check();
})();
