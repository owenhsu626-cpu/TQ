// 工作人員後台 API（需登入）
import {
  nowTw,
  json,
  HttpError,
  readJson,
  getSettings,
  parseQuestions,
  safeEqual,
  randomToken,
  normName,
  SETTING_KEYS,
  parseTime,
} from './util.js';
import { parseAttendeeCsv, toCsv } from './csv.js';
import { redeemMeal, redeemGift, giftRemaining } from './redeem.js';

const COOKIE = 'bs_admin';
const SESSION_HOURS = 16;

// ---------- 登入 ----------

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function sessionSecret(env) {
  // 密碼變更後舊的登入自動失效
  return 'bs-session:' + (env.ENV_NAME || '') + ':' + env.ADMIN_PASSWORD;
}

async function makeSession(env) {
  const exp = Date.now() + SESSION_HOURS * 3600e3;
  return exp + '.' + (await hmac(sessionSecret(env), 'admin:' + exp));
}

async function isAuthed(request, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const cookie = request.headers.get('cookie') || '';
  const m = cookie.match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]+)'));
  if (!m) return false;
  const [exp, sig] = m[1].split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return safeEqual(sig, await hmac(sessionSecret(env), 'admin:' + exp));
}

function cookieHeader(request, value, maxAge) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${COOKIE}=${value}; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

// ---------- 路由 ----------

export async function handleAdmin(request, env, path) {
  const db = env.DB;
  const method = request.method;

  if (path === '/api/admin/login' && method === 'POST') {
    const body = await readJson(request);
    if (!env.ADMIN_PASSWORD) throw new HttpError(503, '尚未設定後台密碼（ADMIN_PASSWORD）');
    if (!safeEqual(String(body.password ?? ''), env.ADMIN_PASSWORD)) {
      await new Promise((r) => setTimeout(r, 800)); // 減緩暴力嘗試
      throw new HttpError(401, '密碼錯誤');
    }
    return json({ ok: true }, 200, { 'set-cookie': cookieHeader(request, await makeSession(env), SESSION_HOURS * 3600) });
  }
  if (path === '/api/admin/logout' && method === 'POST') {
    return json({ ok: true }, 200, { 'set-cookie': cookieHeader(request, '', 0) });
  }

  if (!(await isAuthed(request, env))) throw new HttpError(401, '請先登入');

  if (path === '/api/admin/dashboard' && method === 'GET') return dashboard(db, env, new URL(request.url));
  if (path === '/api/admin/checkin' && method === 'POST') return staffCheckin(db, await readJson(request));
  if (path === '/api/admin/undo' && method === 'POST') return undo(db, await readJson(request));
  if (path === '/api/admin/attendee/save' && method === 'POST') return saveAttendee(db, await readJson(request));
  if (path === '/api/admin/attendee/delete' && method === 'POST') return deleteAttendee(db, await readJson(request));
  if (path === '/api/admin/scan' && method === 'POST') return scan(db, await readJson(request));
  if (path === '/api/admin/redeem' && method === 'POST') return staffRedeem(db, await readJson(request));
  if (path === '/api/admin/settings' && method === 'GET') return json({ ok: true, settings: await getSettings(db) });
  if (path === '/api/admin/settings' && method === 'PUT') return saveSettings(db, await readJson(request));
  if (path === '/api/admin/import' && method === 'POST') return importCsv(db, env, await readJson(request));
  if (path === '/api/admin/export' && method === 'GET') return exportCsv(db, new URL(request.url).searchParams.get('type'));
  if (path === '/api/admin/reset' && method === 'POST') return resetRecords(db, env, await readJson(request));
  if (path === '/api/admin/survey-unlock' && method === 'POST') return surveyUnlock(db, await readJson(request));
  if (path === '/api/admin/seating-chart' && method === 'PUT') return saveSeatingChart(db, await readJson(request));
  if (path === '/api/admin/seating-chart' && method === 'DELETE') {
    await db.prepare("DELETE FROM files WHERE key = 'seating_chart'").run();
    return json({ ok: true });
  }
  throw new HttpError(404, '找不到此功能');
}

// ---------- 監控 ----------

// 共用一個中文排序器（每次呼叫 localeCompare 帶語系都會重建排序器，很耗 CPU）
const ZH = new Intl.Collator('zh-TW').compare;

async function dataRev(db) {
  const r = await db.prepare("SELECT value FROM settings WHERE key = 'data_rev'").first();
  return r ? String(r.value) : '0';
}

/**
 * 後台監控資料。?rev=N 與目前資料版本相同時只回 { unchanged: true }（讀 1 列），
 * 避免多台裝置每 5 秒重讀整份名單而耗盡 D1 每日讀取額度。
 */
async function dashboard(db, env, url) {
  const rev = await dataRev(db);
  const now = nowTw();
  if (url.searchParams.get('rev') === rev) return json({ ok: true, unchanged: true, rev, now });

  // 同一資料版本的完整名單在邊緣快取 30 秒：多台後台同時刷新只讀一次 D1
  // （快取鍵為內部網址，僅 Worker 程式可讀，不會直接對外提供；workers.dev 上 Cache API 不作用）
  const cacheKey = new Request(`${url.origin}/__internal/dashboard/${encodeURIComponent(env.ENV_NAME || '')}/${rev}`);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return new Response(hit.body, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  }
  const res = await buildDashboard(db, env, rev, now);
  if (cache) {
    const copy = new Response(res.clone().body, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'max-age=30' } });
    await cache.put(cacheKey, copy).catch(() => {});
  }
  return res;
}

async function buildDashboard(db, env, rev, now) {

  // 不用 JOIN／相關子查詢：各表各讀一次，在程式內組合（讀取列數約等於資料列數）
  const [att, stores, surveys, gift, chart] = await Promise.all([
    db
      .prepare(
        `SELECT id, name, store_id, room, transport, buffet_eligible, note,
                checked_in_at, checkin_method, meal_redeemed_at, meal_redeemed_by FROM attendees`
      )
      .all(),
    db
      .prepare(
        `SELECT id, name, is_staff, gift_redeemed_at, gift_redeemed_by, survey_lock_by, survey_lock_until FROM stores`
      )
      .all(),
    db.prepare('SELECT store_id, attendee_id, submitted_at FROM surveys').all(),
    giftRemaining(db),
    db.prepare("SELECT updated_at, length(data) AS bytes FROM files WHERE key = 'seating_chart'").first(),
  ]);
  const storeById = new Map(stores.results.map((s) => [s.id, s]));
  const nameById = new Map(att.results.map((x) => [x.id, x.name]));
  const surveyByStore = new Map(surveys.results.map((v) => [v.store_id, v]));
  const members = new Map();
  const checked = new Map();
  const a = att.results
    .map((x) => {
      const s = storeById.get(x.store_id) || {};
      members.set(x.store_id, (members.get(x.store_id) || 0) + 1);
      if (x.checked_in_at) checked.set(x.store_id, (checked.get(x.store_id) || 0) + 1);
      return { ...x, store: s.name, is_staff: s.is_staff };
    })
    .sort((p, q) => (p.store === q.store ? ZH(p.name, q.name) : ZH(String(p.store), String(q.store))));
  // 問卷／贈品只計一般店家（公司人員不填問卷、不領贈品）
  const st = stores.results
    .filter((s) => !s.is_staff)
    .map((s) => {
      const v = surveyByStore.get(s.id);
      const locked = !v && s.survey_lock_until && s.survey_lock_until > now;
      return {
        ...s,
        members: members.get(s.id) || 0,
        checked: checked.get(s.id) || 0,
        survey_at: v ? v.submitted_at : null,
        survey_by: v ? nameById.get(v.attendee_id) : null,
        lock_name: locked ? nameById.get(s.survey_lock_by) || null : null,
      };
    })
    .sort((p, q) => ZH(p.name, q.name));
  return json({
    ok: true,
    rev,
    env: env.ENV_NAME || 'dev',
    seating_chart: chart || null,
    now,
    totals: {
      attendees: a.length,
      checked_in: a.filter((x) => x.checked_in_at).length,
      meal: a.filter((x) => x.meal_redeemed_at).length,
      buffet_eligible: a.filter((x) => x.buffet_eligible).length,
      buffet_ready: a.filter((x) => x.buffet_eligible && x.checked_in_at).length,
      stores: st.length,
      surveys: st.filter((s) => s.survey_at).length,
      gift_stock: gift.stock,
      gift_used: gift.used,
      gift_remaining: gift.remaining,
    },
    attendees: a,
    stores: st,
  });
}

// ---------- 代報到 / 取消 ----------

async function staffCheckin(db, body) {
  const id = Number(body.id);
  const now = nowTw();
  const res = await db
    .prepare(
      `UPDATE attendees SET checked_in_at = ?1, checkin_method = 'staff', rules_agreed_at = ?1
       WHERE id = ?2 AND checked_in_at IS NULL`
    )
    .bind(now, id)
    .run();
  const a = await db.prepare('SELECT id, name, checked_in_at FROM attendees WHERE id = ?1').bind(id).first();
  if (!a) throw new HttpError(404, '查無此人');
  return json({ ok: true, status: res.meta.changes ? 'checked_in' : 'already', at: a.checked_in_at, name: a.name });
}

/** 取消誤操作：kind = checkin | meal | gift */
async function undo(db, body) {
  const id = Number(body.id);
  if (body.kind === 'checkin') {
    const a = await db.prepare('SELECT meal_redeemed_at FROM attendees WHERE id = ?1').bind(id).first();
    if (!a) throw new HttpError(404, '查無此人');
    if (a.meal_redeemed_at) throw new HttpError(409, '此人已兌換 Buffet，請先取消 Buffet 兌換');
    // 換發新的個人 token：誤報到者手機上存的舊連結／QR Code 立即失效，本人重新報到後也不會被看到
    await db
      .prepare(
        'UPDATE attendees SET checked_in_at = NULL, checkin_method = NULL, rules_agreed_at = NULL, manual_fail_count = 0, token = ?2 WHERE id = ?1'
      )
      .bind(id, randomToken())
      .run();
    await db.prepare('UPDATE stores SET survey_lock_by = NULL, survey_lock_until = NULL WHERE survey_lock_by = ?1').bind(id).run();
  } else if (body.kind === 'meal') {
    await db.prepare('UPDATE attendees SET meal_redeemed_at = NULL, meal_redeemed_by = NULL WHERE id = ?1').bind(id).run();
  } else if (body.kind === 'gift') {
    await db.prepare('UPDATE stores SET gift_redeemed_at = NULL, gift_redeemed_by = NULL WHERE id = ?1').bind(id).run();
  } else throw new HttpError(400, '項目錯誤');
  return json({ ok: true });
}

async function surveyUnlock(db, body) {
  await db.prepare('UPDATE stores SET survey_lock_by = NULL, survey_lock_until = NULL WHERE id = ?1').bind(Number(body.id)).run();
  return json({ ok: true });
}

// ---------- 名單編輯 ----------

/** 店家沒人、沒問卷、沒兌換時刪除（改店名或刪人後的空店） */
async function cleanupStore(db, storeId) {
  await db
    .prepare(
      `DELETE FROM stores WHERE id = ?1 AND gift_redeemed_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM attendees WHERE store_id = ?1)
         AND NOT EXISTS (SELECT 1 FROM surveys WHERE store_id = ?1)`
    )
    .bind(storeId)
    .run();
}

/**
 * 新增或修改一位參加者。body: { id?, name, store, room, transport, buffet_eligible, note, staff }
 * 身分（公司人員）以店為單位：改了會套用到同店所有人。
 */
async function saveAttendee(db, body) {
  const id = body.id ? Number(body.id) : null;
  const name = normName(body.name);
  const store = String(body.store ?? '').trim();
  if (!name) throw new HttpError(400, '請輸入姓名');
  if (!store) throw new HttpError(400, '請輸入店名');
  if (name.length > 50 || store.length > 100) throw new HttpError(400, '姓名或店名過長');
  const room = String(body.room ?? '').trim().slice(0, 50);
  const transport = String(body.transport ?? '').trim().slice(0, 50);
  const note = String(body.note ?? '').trim().slice(0, 200);
  const buffet = body.buffet_eligible ? 1 : 0;
  const staff = body.staff ? 1 : 0;

  const cur = id ? await db.prepare('SELECT * FROM attendees WHERE id = ?1').bind(id).first() : null;
  if (id && !cur) throw new HttpError(404, '查無此人，可能已被刪除');

  let target = await db.prepare('SELECT id, is_staff FROM stores WHERE name = ?1').bind(store).first();
  if (target && target.is_staff !== staff) {
    if (staff) {
      const used = await db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM surveys WHERE store_id = ?1) AS sv,
                  (SELECT gift_redeemed_at FROM stores WHERE id = ?1) AS gift`
        )
        .bind(target.id)
        .first();
      if (used.sv || used.gift) throw new HttpError(409, `「${store}」已填問卷或已兌換贈品，不能改為公司人員`);
    }
  }

  // 換店：已代表原店填寫問卷者不可換店
  if (cur && (!target || target.id !== cur.store_id)) {
    const filled = await db.prepare('SELECT 1 FROM surveys WHERE attendee_id = ?1').bind(id).first();
    if (filled) throw new HttpError(409, '此人已代表原店填寫問卷，不能更換店名');
  }

  if (!target) {
    await db.prepare('INSERT INTO stores (name, gift_token, is_staff) VALUES (?1, ?2, ?3)').bind(store, randomToken(), staff).run();
    target = await db.prepare('SELECT id, is_staff FROM stores WHERE name = ?1').bind(store).first();
  } else if (target.is_staff !== staff) {
    await db.prepare('UPDATE stores SET is_staff = ?1, survey_lock_by = NULL, survey_lock_until = NULL WHERE id = ?2').bind(staff, target.id).run();
  }

  try {
    if (cur) {
      await db
        .prepare(
          `UPDATE attendees SET name = ?1, store_id = ?2, room = ?3, transport = ?4, buffet_eligible = ?5, note = ?6
           WHERE id = ?7`
        )
        .bind(name, target.id, room, transport, buffet, note, id)
        .run();
      if (cur.store_id !== target.id) {
        await db
          .prepare('UPDATE stores SET survey_lock_by = NULL, survey_lock_until = NULL WHERE id = ?1 AND survey_lock_by = ?2')
          .bind(cur.store_id, id)
          .run();
        await cleanupStore(db, cur.store_id);
      }
    } else {
      await db
        .prepare(
          `INSERT INTO attendees (name, store_id, room, transport, buffet_eligible, note, token)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
        )
        .bind(name, target.id, room, transport, buffet, note, randomToken())
        .run();
    }
  } catch (e) {
    if (String(e.message || e).includes('UNIQUE')) {
      if (!cur) await cleanupStore(db, target.id);
      throw new HttpError(409, `「${store}」已經有一位「${name}」`);
    }
    throw e;
  }
  return json({ ok: true, created: !cur });
}

/** 刪除參加者：只限未報到、未兌換、沒有填問卷的人 */
async function deleteAttendee(db, body) {
  const id = Number(body.id);
  const a = await db.prepare('SELECT * FROM attendees WHERE id = ?1').bind(id).first();
  if (!a) throw new HttpError(404, '查無此人');
  const res = await db
    .prepare(
      `DELETE FROM attendees WHERE id = ?1 AND checked_in_at IS NULL AND meal_redeemed_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM surveys WHERE attendee_id = ?1)`
    )
    .bind(id)
    .run();
  if (!res.meta.changes) throw new HttpError(409, '此人已有報到、兌換或問卷紀錄，不能刪除（可先取消報到與兌換）');
  await db.prepare('UPDATE stores SET survey_lock_by = NULL, survey_lock_until = NULL WHERE survey_lock_by = ?1').bind(id).run();
  await cleanupStore(db, a.store_id);
  return json({ ok: true });
}

// ---------- 兌換 ----------

async function scan(db, body) {
  const code = String(body.code ?? '').trim();
  const m = code.match(/^([MG]):([A-Za-z0-9_-]{10,64})$/);
  if (!m) return json({ ok: false, kind: null, status: 'invalid' });
  if (m[1] === 'M') {
    const r = await redeemMeal(db, { token: m[2] }, 'scan');
    return json({ ok: r.status === 'redeemed', kind: 'meal', ...r });
  }
  const r = await redeemGift(db, { token: m[2] }, 'scan');
  return json({ ok: r.status === 'redeemed', kind: 'gift', ...r, ...(await giftRemaining(db)) });
}

async function staffRedeem(db, body) {
  const id = Number(body.id);
  if (body.kind === 'meal') {
    const r = await redeemMeal(db, { id }, 'staff');
    return json({ ok: r.status === 'redeemed', kind: 'meal', ...r });
  }
  if (body.kind === 'gift') {
    const r = await redeemGift(db, { id }, 'staff');
    return json({ ok: r.status === 'redeemed', kind: 'gift', ...r });
  }
  throw new HttpError(400, '項目錯誤');
}

// ---------- 晚宴座位圖 ----------

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_IMAGE_BYTES = 1_900_000; // D1 單筆上限約 2MB；前端上傳前會先壓縮

/** body: { mime, data（base64） } */
async function saveSeatingChart(db, body) {
  const mime = String(body.mime || '');
  if (!IMAGE_TYPES.has(mime)) throw new HttpError(400, '只接受 JPG、PNG、WebP 圖片');
  let bin;
  try {
    bin = Uint8Array.from(atob(String(body.data || '')), (c) => c.charCodeAt(0));
  } catch {
    throw new HttpError(400, '圖片資料格式錯誤');
  }
  if (!bin.length) throw new HttpError(400, '圖片是空的');
  if (bin.length > MAX_IMAGE_BYTES) throw new HttpError(413, '圖片太大（上限約 1.9MB），請縮小後再上傳');
  const now = nowTw();
  await db
    .prepare(
      `INSERT INTO files (key, mime, data, updated_at) VALUES ('seating_chart', ?1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = excluded.updated_at`
    )
    .bind(mime, bin, now)
    .run();
  return json({ ok: true, updated_at: now, bytes: bin.length });
}

// ---------- 設定 ----------

function validTime(v) {
  return v === '' || (parseTime(v) !== null && /\+08:00$/.test(v));
}

function validateQuestions(raw) {
  let q;
  try {
    q = JSON.parse(raw);
  } catch {
    throw new HttpError(400, '問卷題目格式錯誤');
  }
  if (!Array.isArray(q)) throw new HttpError(400, '問卷題目格式錯誤');
  const ids = new Set();
  const out = q.map((x, i) => {
    const type = x.type;
    if (!['rating', 'single', 'text'].includes(type)) throw new HttpError(400, `第 ${i + 1} 題題型錯誤`);
    const label = String(x.label ?? '').trim();
    if (!label) throw new HttpError(400, `第 ${i + 1} 題缺少題目文字`);
    let id = String(x.id || '').trim() || 'q' + (i + 1);
    while (ids.has(id)) id += '_';
    ids.add(id);
    const item = { id, type, label, required: !!x.required };
    if (type === 'single') {
      const options = (x.options || []).map((o) => String(o).trim()).filter(Boolean);
      if (options.length < 2) throw new HttpError(400, `第 ${i + 1} 題至少需要 2 個選項`);
      item.options = [...new Set(options)];
    }
    return item;
  });
  return JSON.stringify(out);
}

async function saveSettings(db, body) {
  const s = body.settings || {};
  const updates = {};
  for (const k of SETTING_KEYS) {
    if (s[k] === undefined) continue;
    let v = String(s[k]);
    if (k.endsWith('_at')) {
      v = v.trim();
      if (!validTime(v)) throw new HttpError(400, '時間格式錯誤');
    } else if (k === 'gift_stock') {
      if (!/^\d{1,5}$/.test(v.trim())) throw new HttpError(400, '贈品數量需為整數');
      v = String(Number(v));
    } else if (k === 'survey_questions') {
      v = validateQuestions(v);
    }
    updates[k] = v;
  }
  const cur = await getSettings(db);
  const merged = { ...cur, ...updates };
  for (const [a, b, label] of [
    ['checkin_open_at', 'checkin_close_at', '報到'],
    ['survey_open_at', 'survey_close_at', '問卷'],
  ]) {
    if (merged[a] && merged[b] && parseTime(merged[a]) >= parseTime(merged[b])) {
      throw new HttpError(400, `${label}結束時間必須晚於開始時間`);
    }
  }
  const stmts = Object.entries(updates).map(([k, v]) =>
    db.prepare('INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, v)
  );
  if (stmts.length) await db.batch(stmts);
  return json({ ok: true, settings: await getSettings(db) });
}

// ---------- 匯入匯出 ----------

async function importCsv(db, env, body) {
  const { rows, errors } = parseAttendeeCsv(body.csv || '');
  if (errors.length) return json({ ok: false, error: '名單有錯誤，未匯入任何資料', errors }, 400);
  if (!rows.length) throw new HttpError(400, '名單沒有資料');
  if (body.dryRun) {
    return json({ ok: true, dryRun: true, count: rows.length, stores: new Set(rows.map((r) => r.store)).size });
  }

  const mode = body.mode === 'replace' ? 'replace' : 'merge';
  if (mode === 'replace') {
    if (body.confirm !== '確認清空') throw new HttpError(400, '請輸入「確認清空」');
    const c = await db.prepare('SELECT COUNT(*) AS n FROM attendees WHERE checked_in_at IS NOT NULL').first();
    if (env.ENV_NAME === 'production' && c.n > 0) {
      throw new HttpError(409, `正式站已有 ${c.n} 人報到，不能清空名單。請改用「新增 / 更新」模式。`);
    }
    await db.batch([db.prepare('DELETE FROM surveys'), db.prepare('DELETE FROM attendees'), db.prepare('DELETE FROM stores')]);
  }

  const storeNames = [...new Set(rows.map((r) => r.store))];
  const stmts = [];
  for (const name of storeNames) {
    const staff = rows.find((r) => r.store === name).staff;
    stmts.push(db.prepare('INSERT OR IGNORE INTO stores (name, gift_token) VALUES (?1, ?2)').bind(name, randomToken()));
    stmts.push(db.prepare('UPDATE stores SET is_staff = ?1 WHERE name = ?2').bind(staff, name));
  }
  for (const r of rows) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO attendees (name, store_id, room, transport, buffet_eligible, note, token)
           VALUES (?1, (SELECT id FROM stores WHERE name = ?2), ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT(name, store_id) DO UPDATE SET room = excluded.room,
             transport = excluded.transport, buffet_eligible = excluded.buffet_eligible, note = excluded.note`
        )
        .bind(normName(r.name), r.store, r.room, r.transport, r.buffet, r.note, randomToken())
    );
  }
  for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
  const total = await db.prepare('SELECT COUNT(*) AS n FROM attendees').first();
  return json({ ok: true, mode, imported: rows.length, stores: storeNames.length, total: total.n });
}

const METHOD = { self: '自助', staff: '櫃檯', scan: '掃碼', manual: '人工兌換' };
const METHOD_MEAL = { ...METHOD, self: 'Buffet 入口頁' };

async function exportCsv(db, type) {
  let name;
  let csv;
  const stamp = nowTw().slice(0, 16).replace(/[-:T]/g, '');
  if (type === 'attendees') {
    const { results } = await db
      .prepare(
        `SELECT a.*, s.name AS store, s.is_staff FROM attendees a JOIN stores s ON s.id = a.store_id ORDER BY s.is_staff, s.name, a.name`
      )
      .all();
    name = `報到紀錄_${stamp}.csv`;
    csv = toCsv(
      ['姓名', '店名', '房號', '交通方式', 'Buffet資格', '備註', '身分', '報到時間', '報到方式', '住宿規範同意時間', 'Buffet兌換時間', 'Buffet兌換方式'],
      results.map((r) => [
        r.name,
        r.store,
        r.room,
        r.transport,
        r.buffet_eligible ? '有' : '無',
        r.note,
        r.is_staff ? '公司人員' : '',
        r.checked_in_at,
        METHOD[r.checkin_method] || '',
        r.rules_agreed_at,
        r.meal_redeemed_at,
        METHOD_MEAL[r.meal_redeemed_by] || '',
      ])
    );
  } else if (type === 'surveys') {
    const s = await getSettings(db);
    const qs = parseQuestions(s.survey_questions);
    const { results } = await db
      .prepare(
        `SELECT s.name AS store, a.name AS by_name, v.submitted_at, v.answers
         FROM surveys v JOIN stores s ON s.id = v.store_id JOIN attendees a ON a.id = v.attendee_id ORDER BY v.submitted_at`
      )
      .all();
    const known = new Set(qs.map((q) => q.id));
    const extra = new Set();
    const parsed = results.map((r) => {
      let ans = {};
      try {
        ans = JSON.parse(r.answers);
      } catch {}
      Object.keys(ans).forEach((k) => known.has(k) || extra.add(k));
      return { ...r, ans };
    });
    const cols = [...qs.map((q) => ({ id: q.id, label: q.label })), ...[...extra].map((id) => ({ id, label: id }))];
    name = `問卷_${stamp}.csv`;
    csv = toCsv(
      ['店名', '填寫人', '送出時間', ...cols.map((c) => c.label)],
      parsed.map((r) => [r.store, r.by_name, r.submitted_at, ...cols.map((c) => r.ans[c.id] ?? '')])
    );
  } else if (type === 'stores') {
    const { results } = await db
      .prepare(
        `SELECT s.name, s.gift_redeemed_at, s.gift_redeemed_by,
                (SELECT COUNT(*) FROM attendees a WHERE a.store_id = s.id) AS members,
                (SELECT COUNT(*) FROM attendees a WHERE a.store_id = s.id AND a.checked_in_at IS NOT NULL) AS checked,
                v.submitted_at, va.name AS survey_by
         FROM stores s LEFT JOIN surveys v ON v.store_id = s.id LEFT JOIN attendees va ON va.id = v.attendee_id
         WHERE s.is_staff = 0 ORDER BY s.name`
      )
      .all();
    name = `店家兌換紀錄_${stamp}.csv`;
    csv = toCsv(
      ['店名', '名單人數', '已報到人數', '問卷填寫人', '問卷送出時間', '贈品兌換時間', '贈品兌換方式'],
      results.map((r) => [
        r.name,
        r.members,
        r.checked,
        r.survey_by,
        r.submitted_at,
        r.gift_redeemed_at,
        METHOD[r.gift_redeemed_by] || '',
      ])
    );
  } else throw new HttpError(400, '匯出類型錯誤');

  return new Response(csv, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      'cache-control': 'no-store',
    },
  });
}

/** 僅測試站：清空報到、問卷、兌換紀錄（保留名單） */
async function resetRecords(db, env, body) {
  if (env.ENV_NAME === 'production') throw new HttpError(403, '正式站不允許清空紀錄');
  if (body.confirm !== '確認清空') throw new HttpError(400, '請輸入「確認清空」');
  await db.batch([
    db.prepare('DELETE FROM surveys'),
    db.prepare(
      `UPDATE attendees SET checked_in_at = NULL, checkin_method = NULL, rules_agreed_at = NULL,
              meal_redeemed_at = NULL, meal_redeemed_by = NULL, manual_fail_count = 0`
    ),
    db.prepare('UPDATE stores SET gift_redeemed_at = NULL, gift_redeemed_by = NULL, survey_lock_by = NULL, survey_lock_until = NULL'),
  ]);
  return json({ ok: true });
}
