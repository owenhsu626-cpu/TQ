// 靜態檔案（由 scripts/build-assets.mjs 打包進 Worker）
import ASSETS from './static-assets.gen.js';

const cache = new Map();

function body(path) {
  let b = cache.get(path);
  if (!b) {
    const a = ASSETS[path];
    b = a.text !== undefined ? new TextEncoder().encode(a.text) : new Uint8Array(a.bin);
    cache.set(path, b);
  }
  return b;
}

/** URL 路徑 → 檔案路徑（/ → /index.html、/me → /me.html、/admin/ → /admin/index.html） */
function resolve(pathname) {
  if (ASSETS[pathname] && !pathname.endsWith('/index.html')) return { file: pathname };
  if (pathname.endsWith('/')) {
    const f = pathname + 'index.html';
    if (ASSETS[f]) return { file: f };
  } else {
    if (ASSETS[pathname + '.html']) return { file: pathname + '.html' };
    if (ASSETS[pathname + '/index.html']) return { redirect: pathname + '/' };
  }
  if (pathname.endsWith('/index.html')) return { redirect: pathname.slice(0, -10) };
  if (pathname.endsWith('.html') && ASSETS[pathname]) return { redirect: pathname.slice(0, -5) };
  return null;
}

export function serveStatic(request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }
  const url = new URL(request.url);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    pathname = url.pathname;
  }
  const r = resolve(pathname);
  if (!r) return new Response('找不到此頁面', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  if (r.redirect) return Response.redirect(new URL(r.redirect + url.search, url).toString(), 301);

  const a = ASSETS[r.file];
  const isHtml = r.file.endsWith('.html');
  const headers = {
    'content-type': a.type,
    etag: a.etag,
    // HTML 每次確認更新；css／js 由 HTML 帶 ?v=版本，換版即換網址，可長期快取；
    // 未帶版本號的請求（舊頁面）只快取 60 秒
    'cache-control': isHtml ? 'no-cache' : url.searchParams.get('v') ? 'public, max-age=31536000, immutable' : 'public, max-age=60',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  };
  if (isHtml) headers['x-frame-options'] = 'DENY';
  if (request.headers.get('if-none-match') === a.etag) return new Response(null, { status: 304, headers });
  return new Response(request.method === 'HEAD' ? null : body(r.file), { headers });
}
