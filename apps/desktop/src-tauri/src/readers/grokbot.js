// Runs on each page load in a hidden cursor.com window because the Grok CLI billing endpoint does not report the weekly Grok Bot limit,
// which the cursor.com dashboard answers from one same-origin call. Only the fields Augur shows are reported.
(() => {
  if (window.top !== window) return;
  const report = (payload) => { location.href = 'https://augur.invalid/report?data=' + encodeURIComponent(JSON.stringify(payload)); };
  const challenged = () => /just a moment|attention required/i.test(document.title)
    || !!document.querySelector('#challenge-form, #challenge-running, #challenge-stage, .cf-turnstile, iframe[src*="challenges.cloudflare.com"]');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const text = (v) => (typeof v === 'string' ? v.slice(0, 120) : null);

  const run = async () => {
    const deadline = Date.now() + 25000;
    if (location.hostname !== 'cursor.com') {
      // A still-valid sign-in redirects through the sign-in host and back, which unloads this page before the wait ends, so only a page that is really signed out reports.
      await wait(8000);
      report({ signedIn: false, reason: 'signin' });
      return;
    }
    while (challenged() && Date.now() < deadline) await wait(500);
    if (challenged()) { report({ signedIn: false, reason: 'challenge' }); return; }
    let answer;
    try {
      answer = await fetch('/api/dashboard/get-sand-usage-status', { method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' }, body: '{}' });
    } catch (e) { report({ signedIn: false, reason: 'unread' }); return; }
    if (answer.status === 401 || answer.status === 403) { report({ signedIn: false, reason: 'signin' }); return; }
    const status = answer.ok ? await answer.json().catch(() => null) : null;
    if (!status || typeof status !== 'object') { report({ signedIn: false, reason: 'unread' }); return; }
    report({ signedIn: true, status: {
      usagePercent: typeof status.usagePercent === 'number' ? status.usagePercent : null,
      periodStart: text(status.currentPeriodStart),
      resetsAt: text(status.nextResetTimestampUtc),
      hasLimit: status.hasNonZeroIncludedLimit === true,
      plan: text(status.grokPlanLabel),
      doubled: status.holidayDoubleUsage === true,
    } });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run); else run();
})();
