export function site(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw new Error('Use HTTPS, or HTTP for a local development site.');
  }
  return { url: url.href, origin: url.origin, permission: `${url.protocol}//${url.hostname}/*` };
}

export function captureVisiblePage(expectedOrigin) {
  if (location.origin !== expectedOrigin) return null;
  const text = document.body?.innerText ?? '';
  const links = [...document.links]
    .filter(link => link.getClientRects().length && link.textContent?.trim())
    .slice(0, 60)
    .map(link => ({ text: link.textContent.trim().slice(0, 150), href: link.href.slice(0, 300) }));
  return { title: document.title.slice(0, 200), origin: location.origin, text: text.slice(0, 18_000), links };
}
