// Worker 入口：/api/* 由程式處理，其餘為靜態檔案（public/，建置時打包進 Worker）
import { err, HttpError } from './util.js';
import { handlePublic } from './public.js';
import { handleAdmin } from './admin.js';
import { serveStatic } from './static.js';

// 這些 POST 不會改動名單資料，不必遞增資料版本號
const NO_REV = new Set(['/api/identify', '/api/admin/login', '/api/admin/logout']);

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

function withHeaders(res) {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) r.headers.set(k, v);
  return r;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (!path.startsWith('/api/')) return serveStatic(request);

    try {
      if (!env.DB) throw new HttpError(500, '資料庫未設定');
      const res = path.startsWith('/api/admin/') ? await handleAdmin(request, env, path) : await handlePublic(request, env, path);
      // 有寫入的請求成功後遞增資料版本號，後台據此判斷是否需重新讀取名單
      if (request.method !== 'GET' && res.status < 400 && !NO_REV.has(path)) {
        await env.DB.prepare("UPDATE settings SET value = CAST(value AS INTEGER) + 1 WHERE key = 'data_rev'").run();
      }
      return withHeaders(res);
    } catch (e) {
      if (e instanceof HttpError) return withHeaders(err(e.message, e.status, e.extra));
      console.error(e);
      return withHeaders(err('系統忙碌中，請稍後再試', 500));
    }
  },
};
