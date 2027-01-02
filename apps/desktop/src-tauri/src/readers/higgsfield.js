(() => {
  if (window.top !== window) return;
  const report = (payload) => { location.href = 'https://augur.invalid/report?data=' + encodeURIComponent(JSON.stringify(payload)); };
  const challenged = () => /just a moment|attention required/i.test(document.title)
    || !!document.querySelector('#challenge-form, #challenge-running, #challenge-stage, .cf-turnstile, iframe[src*="challenges.cloudflare.com"]');
  const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
  const read = () => {
    const table = [...document.querySelectorAll('table')].find(t => /Model Name/i.test(t.innerText) && /Expires/i.test(t.innerText) && /Status/i.test(t.innerText));
    if (!table) return null;
    let block = table;
    while (block && !/Active unlimited models/i.test(block.innerText)) block = block.parentElement;
    if (!block) return null;
    const count = /Active unlimited models\s+(\d+)\s+models?/i.exec(block.innerText);
    const total = count ? Number(count[1]) : null;
    const offers = [...table.querySelectorAll('tr')].map(row => [...row.querySelectorAll('td')].map(cell => cell.innerText.trim().slice(0, 240)))
      .filter(cells => cells.length === 4 && /^active$/i.test(cells[3]))
      .map(cells => ({ name: cells[0], starts: cells[1], expires: cells[2], status: cells[3] }));
    if (!Number.isSafeInteger(total) || total < 1 || !offers.length) return null;
    return { signedIn: true, offers, complete: total === offers.length, total };
  };
  const run = async () => {
    if (location.hostname !== 'higgsfield.ai') { await wait(8000); report({ signedIn: false, reason: 'signin' }); return; }
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      if (challenged()) { await wait(500); continue; }
      const result = read();
      if (result) { await wait(1500); const again = read(); if (again) { report(again); return; } }
      await wait(500);
    }
    if (challenged()) report({ signedIn: false, reason: 'challenge' });
    else if (/sign in|log in/i.test(document.body?.innerText || '') && !/sign out/i.test(document.body?.innerText || '')) report({ signedIn: false, reason: 'signin' });
    else if (/sign out/i.test(document.body?.innerText || '')) report({ signedIn: true, offers: null, complete: false });
    else report({ signedIn: false, reason: 'unread' });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run); else run();
})();
