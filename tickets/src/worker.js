// BYO Tickets — API для Telegram mini-app (афиша + барахолка билетов).
// Cloudflare Worker + база D1 (binding DB). Статика mini-app лежит в ../public.
//
// Вход: mini-app присылает Telegram.WebApp.initData в заголовке X-Init-Data,
// воркер проверяет подпись токеном бота (секрет BOT_TOKEN) и берёт оттуда id и @username.

import { site } from "./site.js";
import * as seats from "./seats.js";

// Тип события (group) -> разделы (category). Фильтр в mini-app: сначала тип, потом раздел.
export const GROUPS = [
  { id: "music", name: "Музыка" },
  { id: "biz", name: "Бизнес и финансы" },
  { id: "tech", name: "IT и хакатоны" },
  { id: "show", name: "Шоу и юмор" },
  { id: "sport", name: "Спорт и игры" },
  { id: "cinema", name: "Кино" },
  { id: "culture", name: "Культура" },
  { id: "life", name: "Город и тусовки" },
];
export const CATEGORIES = [
  { id: "rap", group: "music", name: "Рэп и хип-хоп" },
  { id: "pop", group: "music", name: "Поп и эстрада" },
  { id: "rock", group: "music", name: "Рок и альтернатива" },
  { id: "electro", group: "music", name: "Электроника и DJ" },
  { id: "fest", group: "music", name: "Фестивали" },
  { id: "finance", group: "biz", name: "Финансы и инвестиции" },
  { id: "business", group: "biz", name: "Бизнес и предпринимательство" },
  { id: "marketing", group: "biz", name: "Маркетинг и SMM" },
  { id: "crypto", group: "biz", name: "Крипта и Web3" },
  { id: "it", group: "tech", name: "IT-конференции" },
  { id: "hackathon", group: "tech", name: "Хакатоны" },
  { id: "ai", group: "tech", name: "AI и нейросети" },
  { id: "startup", group: "tech", name: "Стартапы и питчи" },
  { id: "standup", group: "show", name: "Стендап" },
  { id: "show", group: "show", name: "Шоу и ТВ-съёмки" },
  { id: "blogers", group: "show", name: "Блогеры и встречи" },
  { id: "esports", group: "sport", name: "Киберспорт" },
  { id: "sport", group: "sport", name: "Спорт и матчи" },
  { id: "fight", group: "sport", name: "Бои и MMA" },
  { id: "movie", group: "cinema", name: "Премьеры в кино" },
  { id: "filmfest", group: "cinema", name: "Кинофестивали и спецпоказы" },
  { id: "theatre", group: "culture", name: "Театр и мюзиклы" },
  { id: "expo", group: "culture", name: "Выставки" },
  { id: "lecture", group: "culture", name: "Лекции и мастер-классы" },
  { id: "party", group: "life", name: "Вечеринки" },
  { id: "food", group: "life", name: "Гастро и маркеты" },
  { id: "kids", group: "life", name: "Детям" },
];
const CURRENCIES = ["BYN", "RUB", "EUR", "USD"];

// ---------- Монетизация (цены в Telegram Stars) ----------
const FREE_THEMES = ["cream", "coral", "plum", "blue"];
const PAID_THEMES = { "black-red": 50, "black-gray": 50, "white-pink": 50 }; // тема навсегда
const BOOST = { stars: 50, days: 3 };      // лот вверху барахолки
const HIGHLIGHT = { stars: 30, days: 7 };  // лот выделен цветом
const DAY = 24 * 3600 * 1000;
// Рефералка: за каждого нового друга по ссылке — бесплатный буст лота, за 1/3/10 друзей — бейдж.
const REF_BADGES = [
  { min: 10, id: "legend", name: "Легенда BYO" },
  { min: 3, id: "ambassador", name: "Амбассадор" },
  { min: 1, id: "friend", name: "Свой человек" },
];
const MAX_ACTIVE_LOTS = 10; // на одного пользователя
const MAX_SEAT_REQUESTS = 5; // активных заявок на места на одного пользователя
const INIT_DATA_TTL = 24 * 3600; // сек

export default {
  // Cron (wrangler.jsonc → triggers): еженедельная подборка событий в каналы.
  // Один cron на всё (у бесплатного аккаунта Cloudflare лимит на число cron-триггеров), время UTC:
  // пн 07:00 — «Топ-5 событий недели», чт 07:00 — «Куда сходить на выходных»;
  // 09:00 и 13:00 — «Где дешевле», 16:00 — «Горящие билеты» (если AUTO_POSTS = "1");
  // пт 15:00 — реклама в основном канале BYO (MAIN_CHANNELS);
  // каждые 15 минут — проверка заявок на места.
  async scheduled(event, env, ctx) {
    const d = new Date(event.scheduledTime || Date.now()), h = d.getUTCHours(), wd = d.getUTCDay();
    const run = (p) => ctx.waitUntil(p.catch((e) => console.error(e)));
    run(watchSeats(env));
    if (d.getUTCMinutes() !== 0) return; // посты — только в начале часа
    if (h === 7 && wd === 1) run(postList(env, null, "top"));
    if (h === 7 && wd === 4) run(postList(env, null, "weekend"));
    if (h === 15 && wd === 5) run(postMainAd(env));
    if ((h === 9 || h === 13) && env.AUTO_POSTS === "1") run(postSpotlight(env, null, "cheap"));
    if (h === 16 && env.AUTO_POSTS === "1") run(postList(env, null, "burning"));
    // Разовый первый пост в основной канал 15.12.2026 (одобренный вариант 0).
    if (h === 13 && d.toISOString().slice(0, 10) === "2026-12-15") run(postMainAd(env, null, 0));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Сайт: страницы для поисковиков (/, /e/<id>, /city/<город>, sitemap, robots) — в site.js, остальное статика.
    if (!url.pathname.startsWith("/api/")) {
      try {
        return (await site(request, env, ctx, url)) || env.ASSETS.fetch(request);
      } catch (e) {
        console.error(e);
        return env.ASSETS.fetch(request);
      }
    }
    // Мобильное приложение (Capacitor) ходит в API со своего адреса: разрешаем CORS только ему.
    const origin = request.headers.get("origin") || "";
    const cors = APP_ORIGINS.includes(origin);
    if (cors && request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
    let res;
    try {
      res = await route(request, env, url);
    } catch (e) {
      if (e instanceof HttpError) res = json({ error: e.message }, e.status);
      else { console.error(e); res = json({ error: "Ошибка сервера" }, 500); }
    }
    if (cors) {
      res = new Response(res.body, res);
      for (const [k, v] of Object.entries(corsHeaders(origin))) res.headers.set(k, v);
    }
    return res;
  },
};

// Адреса, с которых открывается страница внутри приложения: iOS (capacitor://localhost) и Android (https://localhost).
const APP_ORIGINS = ["capacitor://localhost", "https://localhost", "http://localhost"];
function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, x-init-data, x-tg-login",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

async function route(request, env, url) {
  const path = url.pathname.replace(/\/+$/, "");
  const method = request.method;

  // Вебхук бота: оплаты Stars и /start. Telegram подписывает запросы секретом из /api/setup.
  if (path === "/api/tg/webhook" && method === "POST") return webhook(request, env, url);
  // Один раз после деплоя: подключает вебхук и кнопку меню с mini-app.
  if (path === "/api/setup" && method === "GET") return setup(env, url);

  // Переход к продавцу: считаем клик и уводим по (партнёрской) ссылке.
  // Ссылка из автосбора: продавцы лежат в events.offers_json, /api/go/a/<событие>/<номер>
  const ga = path.match(/^\/api\/go\/a\/(\d+)\/(\d+)$/);
  if (ga) {
    const ev = await env.DB.prepare("SELECT offers_json FROM events WHERE id = ?").bind(Number(ga[1])).first();
    const o = ev && ev.offers_json ? JSON.parse(ev.offers_json)[Number(ga[2])] : null;
    if (!o) throw new HttpError(404, "Ссылка не найдена");
    await env.DB.prepare("UPDATE events SET clicks = clicks + 1 WHERE id = ?").bind(Number(ga[1])).run();
    return Response.redirect(o.url, 302);
  }
  // Сборщик афиши (scraper/, GitHub Actions) присылает события сюда, вход по OIDC-токену GitHub.
  if (path === "/api/ingest" && method === "POST") return ingest(request, env);
  if (path === "/api/ingest/finish" && method === "POST") return ingestFinish(request, env);
  // Покупка на выбранный сеанс (заявка на место): /api/go/s/<событие>/<сеанс>
  const gs = path.match(/^\/api\/go\/s\/(\d+)\/(\d{1,12})$/);
  if (gs) {
    const ref = await seatEvent(env, Number(gs[1]));
    await env.DB.prepare("UPDATE events SET clicks = clicks + 1 WHERE id = ?").bind(Number(gs[1])).run();
    return Response.redirect(seats.buyUrl(ref, gs[2]), 302);
  }
  let go = path.match(/^\/api\/go\/(\d+)$/);
  if (go) {
    const o = await env.DB.prepare("SELECT url FROM offers WHERE id = ?").bind(Number(go[1])).first();
    if (!o) throw new HttpError(404, "Ссылка не найдена");
    await env.DB.prepare("UPDATE offers SET clicks = clicks + 1 WHERE id = ?").bind(Number(go[1])).run();
    return Response.redirect(o.url, 302);
  }
  const user = await auth(request, env); // null: не из Telegram и не вошёл на сайте
  const admin = !!user && adminIds(env).includes(user.id);

  if (path === "/api/config" && method === "GET") {
    let referral = null;
    if (user) {
      try { await registerUser(env, user, user._start); referral = await referralInfo(env, user.id); }
      catch (e) { console.error("referral", e.message); } // без таблицы users (миграция 0007) приложение работает как раньше
    }
    return json({
      groups: GROUPS,
      categories: CATEGORIES,
      currencies: CURRENCIES,
      allowAboveFace: env.ALLOW_ABOVE_FACE === "1",
      paidThemes: PAID_THEMES,
      ownedThemes: user ? await ownedThemes(env, user.id) : [],
      boost: BOOST,
      highlight: HIGHLIGHT,
      channelUrl: env.CHANNEL_URL || "",
      payments: !!env.BOT_TOKEN,
      user: user && { id: user.id, username: user.username || "", first_name: user.first_name || "" },
      botUsername: await botUsername(env),
      admin,
      referral,
    });
  }

  // ---------- Рефералка: бесплатный буст лота за приглашённого друга ----------
  let rb = path.match(/^\/api\/lots\/(\d+)\/free-boost$/);
  if (rb && method === "POST") {
    if (!user) throw new HttpError(401, "Откройте приложение в Telegram");
    const lot = await env.DB.prepare("SELECT user_id, status FROM lots WHERE id = ?").bind(Number(rb[1])).first();
    if (!lot) throw new HttpError(404, "Лот не найден");
    if (lot.user_id !== user.id) throw new HttpError(403, "Это не ваш лот");
    if (lot.status !== "active") throw new HttpError(400, "Лот уже продан");
    const r = await env.DB.prepare("UPDATE users SET boost_credits = boost_credits - 1 WHERE id = ? AND boost_credits > 0")
      .bind(user.id).run();
    if (!r.meta.changes) throw new HttpError(400, "Бесплатных бустов нет: пригласите друга");
    await applyPurchase(env, "boost:" + Number(rb[1]), user.id);
    return json({ ok: true });
  }

  // ---------- Поддержка ----------
  if (path === "/api/support" && method === "GET") {
    if (!user) throw new HttpError(401, "Войдите через Telegram");
    return json({ messages: await supportThread(env, user.id) });
  }
  if (path === "/api/support" && method === "POST") {
    if (!user) throw new HttpError(401, "Войдите через Telegram");
    const b = await body(request);
    const text = String(b.text || "").trim().slice(0, 2000);
    if (text.length < 3) throw new HttpError(400, "Напишите чуть подробнее");
    const recent = await env.DB.prepare("SELECT COUNT(*) n FROM support WHERE user_id = ? AND from_admin = 0 AND created_at > ?")
      .bind(user.id, Date.now() - 3600 * 1000).first();
    if (recent.n >= 10) throw new HttpError(429, "Слишком много сообщений, попробуйте через час");
    await supportIn(env, user, text, "приложение");
    return json({ messages: await supportThread(env, user.id) }, 201);
  }

  // ---------- Заявка на место ----------
  if (path.startsWith("/api/seats/")) {
    try { return await seatsRoute(request, env, url, path.slice("/api/seats/".length), method, user); }
    catch (e) { if (e instanceof seats.SeatError) throw new HttpError(502, e.message); throw e; }
  }

  // ---------- Афиша ----------
  // Одно событие во всех городах: «Человек-паук» в кино Минска, Москвы, Казани…
  // Пачку собираем по категории и нормализованному названию (famKey), внутри выбирают город, дату, площадку.
  if (path === "/api/events/family" && method === "GET") {
    const title = (url.searchParams.get("title") || "").trim();
    const cat = url.searchParams.get("cat") || "";
    return json({ events: await familyEvents(env, title, cat, await visibleFrom(env)) });
  }
  if (path === "/api/events" && method === "GET") {
    const q = (url.searchParams.get("q") || "").trim();
    const cat = url.searchParams.get("cat") || "";
    const group = url.searchParams.get("group") || "";
    const city = (url.searchParams.get("city") || "").trim();
    const country = url.searchParams.get("country") || "";
    // «Вся Россия» / «Вся Беларусь»: показываем только при городе своей страны (или без города).
    const nationwide = (c) => NATIONWIDE.test(c) && (!country || (country === "BY" ? /беларус/i : /росси/i).test(c));
    const from = await visibleFrom(env);
    const where = ["date >= ?"];
    const args = [from];
    if (cat) { where.push("category = ?"); args.push(cat); }
    else if (group) {
      const ids = CATEGORIES.filter((c) => c.group === group).map((c) => c.id);
      if (ids.length) { where.push(`category IN (${ids.map(() => "?").join(",")})`); args.push(...ids); }
    }
    // Событий из автосбора десятки тысяч: город и текст фильтруем в SQL (city_key, search),
    // ручные события (ext_key IS NULL) по-прежнему фильтруются в JS.
    if (city) { where.push("(city_key = ? OR ext_key IS NULL)"); args.push(norm(city).trim()); }
    if (q) { where.push("(ext_key IS NULL OR search LIKE ?)"); args.push("%" + norm(q).trim().slice(0, 20) + "%"); }
    if (!city && !q) where.push("ext_key IS NULL");
    const { results: all } = await env.DB.prepare(
      `SELECT id, title, category, city, venue, date, image, description, promoted_until, ext_key, offers_json, clicks
       FROM events WHERE ${where.join(" AND ")} ORDER BY date < ?, date ASC LIMIT 1500`
    ).bind(...args, today()).all();
    const t = today();
    const events = all
      .filter((e) => e.ext_key ? true : match(q, e.title, e.venue, e.description) && (match(city, e.city) || (city && nationwide(e.city)) || (!city && NATIONWIDE.test(e.city))))
      .map((e) => ({ ...e, promoted: !!e.promoted_until && e.promoted_until >= t, past: isPast(e, t) }))
      .sort((a, b) => (b.promoted - a.promoted) || (a.past - b.past) || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
      .slice(0, 300);
    await attachOffers(env, events);
    return json({ events });
  }

  if (path === "/api/events" && method === "POST") {
    if (!admin) throw new HttpError(403, "Только для администратора");
    const b = await body(request);
    const ev = cleanEvent(b);
    const offers = cleanOffers(b.offers);
    const now = Date.now();
    const row = await env.DB.prepare(
      `INSERT INTO events (title, category, city, venue, date, image, description, promoted_until, created_at, city_key)
       VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING id`
    ).bind(ev.title, ev.category, ev.city, ev.venue, ev.date, ev.image, ev.description, ev.promoted_until, now, norm(ev.city).trim()).first();
    await insertOffers(env, row.id, offers, now);
    return json({ id: row.id }, 201);
  }

  let m = path.match(/^\/api\/events\/(\d+)$/);
  if (m && method === "PUT") {
    if (!admin) throw new HttpError(403, "Только для администратора");
    const id = Number(m[1]);
    const b = await body(request);
    const ev = cleanEvent(b);
    const offers = cleanOffers(b.offers);
    const now = Date.now();
    const r = await env.DB.prepare(
      // Правка админом «забирает» событие у автосбора: дальше сборщик его не перезаписывает.
      `UPDATE events SET title=?, category=?, city=?, venue=?, date=?, image=?, description=?, promoted_until=?,
       city_key=?, ext_key=NULL, offers_json=NULL, hash=NULL WHERE id=?`
    ).bind(ev.title, ev.category, ev.city, ev.venue, ev.date, ev.image, ev.description, ev.promoted_until, norm(ev.city).trim(), id).run();
    if (!r.meta.changes) throw new HttpError(404, "Событие не найдено");
    await env.DB.prepare("DELETE FROM offers WHERE event_id = ?").bind(id).run();
    await insertOffers(env, id, offers, now);
    return json({ ok: true });
  }
  if (m && method === "DELETE") {
    if (!admin) throw new HttpError(403, "Только для администратора");
    const id = Number(m[1]);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM offers WHERE event_id = ?").bind(id),
      env.DB.prepare("DELETE FROM events WHERE id = ?").bind(id),
    ]);
    return json({ ok: true });
  }

  m = path.match(/^\/api\/events\/(\d+)$/);
  if (m && method === "GET") {
    const ev = await env.DB.prepare("SELECT id, title, city, category, venue, date FROM events WHERE id = ?").bind(Number(m[1])).first();
    if (!ev) throw new HttpError(404, "Событие не найдено");
    return json(ev);
  }

  m = path.match(/^\/api\/events\/(\d+)\/post$/);
  if (m && method === "POST") {
    if (!admin) throw new HttpError(403, "Только для администратора");
    if (!env.CHANNEL_ID) throw new HttpError(400, "Не задан CHANNEL_ID (канал, куда бот публикует подборки)");
    const ev = await env.DB.prepare("SELECT * FROM events WHERE id = ?").bind(Number(m[1])).first();
    if (!ev) throw new HttpError(404, "Событие не найдено");
    const offers = await eventOffers(env, ev);
    const origin = url.origin;
    const lines = [
      `<b>${esc(ev.title)}</b>`,
      esc([ev.date.split("-").reverse().join("."), ev.city, ev.venue].filter(Boolean).join(" · ")),
      ev.description ? "\n" + esc(ev.description) : "",
      "",
      ...offers.map((o) => `• <a href="${esc(origin + "/api/go/" + o.id)}">${esc(o.seller)}</a>${o.price_from != null ? " — от " + o.price_from + " " + o.currency : ""}`),
    ].filter((x, i) => x !== "" || i === 3);
    const botUser = await tg(env, "getMe", {});
    await tg(env, "sendMessage", {
      chat_id: env.CHANNEL_ID, text: lines.join("\n"), parse_mode: "HTML", link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [[{ text: "Все билеты в BYO Tickets", url: `https://t.me/${botUser.username}?startapp=e${ev.id}` }]] },
    });
    return json({ ok: true });
  }

  // ---------- Продвижение в каналах ----------
  if (path === "/api/promo" && method === "POST") {
    if (!admin) throw new HttpError(403, "Только для администратора");
    const b = await body(request);
    // preview: пост приходит только админу в чат с ботом, в канал не уходит.
    const sent = b.kind === "digest" ? await postDigest(env)
      : b.kind === "main" ? await postMainAd(env, b.preview ? [user.id] : null)
      : LIST_KINDS[b.kind] ? await postList(env, b.preview ? [user.id] : null, b.kind)
      : b.kind === "cheap" || b.kind === "hot" ? await postSpotlight(env, b.preview ? [user.id] : null, b.kind)
      : await postPromo(env, b.pin !== false);
    return json({ ok: true, sent });
  }

  // ---------- Оплата Stars ----------
  if (path === "/api/pay" && method === "POST") {
    if (!user) throw new HttpError(401, "Войдите через Telegram");
    const b = await body(request);
    const item = await priceItem(env, String(b.item || ""), user, true);
    const link = await tg(env, "createInvoiceLink", {
      title: item.title, description: item.description,
      payload: `${item.item}|${user.id}`, currency: "XTR",
      prices: [{ label: item.title, amount: item.stars }],
    });
    return json({ link });
  }

  // ---------- Барахолка ----------
  if (path === "/api/lots" && method === "GET") {
    const q = (url.searchParams.get("q") || "").trim();
    const city = (url.searchParams.get("city") || "").trim();
    const mine = url.searchParams.get("mine") === "1";
    const where = [];
    const args = [];
    if (mine) {
      if (!user) throw new HttpError(401, "Войдите через Telegram");
      where.push("user_id = ?"); args.push(user.id);
    } else {
      where.push("status = 'active'");
      where.push("(date = '' OR date >= ?)"); args.push(today());
    }
    const { results } = await env.DB.prepare(
      `SELECT l.id, l.user_id, l.username, l.title, l.city, l.date, l.price, l.face, l.currency, l.qty, l.note,
              l.status, l.created_at, l.boosted_until, l.highlight_until,
              (SELECT ROUND(AVG(stars), 1) FROM reviews r WHERE r.seller_id = l.user_id) AS rating,
              (SELECT COUNT(*) FROM reviews r WHERE r.seller_id = l.user_id) AS reviews
       FROM lots l WHERE ${where.join(" AND ")}
       ORDER BY (status = 'active' AND boosted_until > ${Date.now()}) DESC, created_at DESC LIMIT 1000`
    ).bind(...args).all();
    await attachBadges(env, results);
    const blocked = user && !mine ? await blockedIds(env, user.id) : new Set();
    return json({ lots: results.filter((l) => !blocked.has(l.user_id) && match(q, l.title, l.note) && match(city, l.city)).slice(0, 200) });
  }

  if (path === "/api/lots" && method === "POST") {
    if (!user) throw new HttpError(401, "Войдите через Telegram, чтобы продать билет");
    if (!user.username) throw new HttpError(400, "Задайте username в настройках Telegram: по нему покупатели вам напишут");
    const b = await body(request);
    if (b.agree !== true) throw new HttpError(400, "Подтвердите, что продаёте билет как физическое лицо и отвечаете за него");
    const lot = cleanLot(b, env);
    const cnt = await env.DB.prepare("SELECT COUNT(*) AS n FROM lots WHERE user_id = ? AND status = 'active'")
      .bind(user.id).first();
    if (cnt.n >= MAX_ACTIVE_LOTS) throw new HttpError(429, `Не больше ${MAX_ACTIVE_LOTS} активных лотов`);
    const row = await env.DB.prepare(
      `INSERT INTO lots (user_id, username, title, city, date, price, face, currency, qty, note, status, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?, 'active', ?) RETURNING id`
    ).bind(user.id, user.username, lot.title, lot.city, lot.date, lot.price, lot.face, lot.currency, lot.qty, lot.note, Date.now()).first();
    return json({ id: row.id }, 201);
  }

  m = path.match(/^\/api\/lots\/(\d+)$/);
  if (m && (method === "PATCH" || method === "DELETE")) {
    if (!user) throw new HttpError(401, "Войдите через Telegram");
    const id = Number(m[1]);
    const lot = await env.DB.prepare("SELECT user_id, status FROM lots WHERE id = ?").bind(id).first();
    if (!lot) throw new HttpError(404, "Лот не найден");
    if (lot.user_id !== user.id && !admin) throw new HttpError(403, "Это не ваш лот");
    if (method === "PATCH" && lot.status === "hidden" && !admin) throw new HttpError(403, "Лот скрыт по жалобам, напишите в поддержку");
    if (method === "DELETE") {
      await env.DB.prepare("DELETE FROM lots WHERE id = ?").bind(id).run();
    } else {
      const b = await body(request);
      const status = b.status === "sold" ? "sold" : "active";
      await env.DB.prepare("UPDATE lots SET status = ? WHERE id = ?").bind(status, id).run();
    }
    return json({ ok: true });
  }

  // ---------- Модерация (нужна App Store 1.2 и Google Play): жалобы, блокировка, удаление аккаунта ----------
  m = path.match(/^\/api\/lots\/(\d+)\/report$/);
  if (m && method === "POST") {
    if (!user) throw new HttpError(401, "Войдите, чтобы пожаловаться");
    const id = Number(m[1]);
    const lot = await env.DB.prepare("SELECT id, user_id, username, title, price, currency FROM lots WHERE id = ?").bind(id).first();
    if (!lot) throw new HttpError(404, "Лот не найден");
    if (lot.user_id === user.id) throw new HttpError(400, "Это ваш лот");
    const b = await body(request);
    const reason = REPORT_REASONS.includes(b.reason) ? b.reason : "другое";
    const r = await env.DB.prepare("INSERT OR IGNORE INTO reports (lot_id, seller_id, reporter_id, reason, created_at) VALUES (?,?,?,?,?)")
      .bind(id, lot.user_id, user.id, reason, Date.now()).run();
    if (r.meta.changes) {
      const n = (await env.DB.prepare("SELECT COUNT(*) n FROM reports WHERE lot_id = ?").bind(id).first()).n;
      const hide = n >= REPORTS_TO_HIDE;
      if (hide) await env.DB.prepare("UPDATE lots SET status = 'hidden' WHERE id = ? AND status = 'active'").bind(id).run();
      await notifyAdmins(env, `🚩 Жалоба на лот #${id} (${reason})\n«${lot.title}» · ${lot.price} ${lot.currency} · @${lot.username}\n` +
        `Жалоб: ${n}${hide ? " — лот скрыт" : ""}. Удалить лот можно в барахолке (кнопка «Удалить» видна админу).`);
    }
    return json({ ok: true });
  }
  if (path === "/api/blocks" && method === "GET") {
    if (!user) throw new HttpError(401, "Войдите");
    const { results } = await env.DB.prepare("SELECT blocked_id FROM blocks WHERE user_id = ?").bind(user.id).all();
    return json({ blocked: results.map((r) => r.blocked_id) });
  }
  m = path.match(/^\/api\/blocks\/(\d+)$/);
  if (m && (method === "POST" || method === "DELETE")) {
    if (!user) throw new HttpError(401, "Войдите, чтобы скрыть продавца");
    const bid = Number(m[1]);
    if (bid === user.id) throw new HttpError(400, "Нельзя скрыть себя");
    if (method === "POST") await env.DB.prepare("INSERT OR IGNORE INTO blocks (user_id, blocked_id, created_at) VALUES (?,?,?)").bind(user.id, bid, Date.now()).run();
    else await env.DB.prepare("DELETE FROM blocks WHERE user_id = ? AND blocked_id = ?").bind(user.id, bid).run();
    return json({ ok: true });
  }
  if (path === "/api/account" && method === "DELETE") {
    if (!user) throw new HttpError(401, "Войдите");
    await deleteAccount(env, user.id);
    return json({ ok: true });
  }

  // ---------- Рейтинг продавцов ----------
  // Оценка 1–5 и короткий отзыв. Один отзыв от одного человека одному продавцу (можно изменить).
  m = path.match(/^\/api\/sellers\/(\d+)$/);
  if (m && method === "GET") {
    const sid = Number(m[1]);
    const stat = await env.DB.prepare(
      "SELECT ROUND(AVG(stars), 1) AS rating, COUNT(*) AS reviews FROM reviews WHERE seller_id = ?"
    ).bind(sid).first();
    const { results: reviews } = await env.DB.prepare(
      `SELECT id, author_id, author_username, stars, text, created_at FROM reviews
       WHERE seller_id = ? ORDER BY created_at DESC LIMIT 50`
    ).bind(sid).all();
    const last = await env.DB.prepare(
      "SELECT username FROM lots WHERE user_id = ? ORDER BY created_at DESC LIMIT 1"
    ).bind(sid).first();
    const deals = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM lots WHERE user_id = ? AND status = 'sold'"
    ).bind(sid).first();
    const mineReview = user ? reviews.find((r) => r.author_id === user.id) || null : null;
    return json({
      id: sid,
      username: last ? last.username : "",
      rating: stat.rating,
      reviews: stat.reviews,
      sold: deals.n,
      list: reviews.map((r) => ({ id: r.id, author: r.author_username, stars: r.stars, text: r.text, created_at: r.created_at })),
      mine: mineReview && { stars: mineReview.stars, text: mineReview.text },
    });
  }

  m = path.match(/^\/api\/sellers\/(\d+)\/reviews$/);
  if (m && method === "POST") {
    if (!user) throw new HttpError(401, "Войдите через Telegram, чтобы оценить продавца");
    if (!user.username) throw new HttpError(400, "Задайте username в настройках Telegram, чтобы оставлять отзывы");
    const sid = Number(m[1]);
    if (sid === user.id) throw new HttpError(400, "Нельзя оценить самого себя");
    const seller = await env.DB.prepare("SELECT 1 FROM lots WHERE user_id = ? LIMIT 1").bind(sid).first();
    if (!seller) throw new HttpError(404, "Продавец не найден");
    const b = await body(request);
    const stars = Math.round(Number(b.stars));
    if (!(stars >= 1 && stars <= 5)) throw new HttpError(400, "Оценка от 1 до 5");
    const text = String(b.text || "").trim().slice(0, 500);
    await env.DB.prepare(
      `INSERT INTO reviews (seller_id, author_id, author_username, stars, text, created_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(seller_id, author_id) DO UPDATE SET stars = excluded.stars, text = excluded.text,
         author_username = excluded.author_username, created_at = excluded.created_at`
    ).bind(sid, user.id, user.username, stars, text, Date.now()).run();
    return json({ ok: true });
  }

  m = path.match(/^\/api\/reviews\/(\d+)$/);
  if (m && method === "DELETE") {
    if (!user) throw new HttpError(401, "Войдите через Telegram");
    const r = await env.DB.prepare("SELECT author_id FROM reviews WHERE id = ?").bind(Number(m[1])).first();
    if (!r) throw new HttpError(404, "Отзыв не найден");
    if (r.author_id !== user.id && !admin) throw new HttpError(403, "Это не ваш отзыв");
    await env.DB.prepare("DELETE FROM reviews WHERE id = ?").bind(Number(m[1])).run();
    return json({ ok: true });
  }

  throw new HttpError(404, "Не найдено");
}

// ---------- Заявка на место (src/seats.js) ----------
async function seatEvent(env, id) {
  const ev = await env.DB.prepare("SELECT title, offers_json FROM events WHERE id = ?").bind(id).first();
  const ref = ev && ev.offers_json ? JSON.parse(ev.offers_json).map((o) => seats.seatRef(o.url)).find(Boolean) : null;
  if (!ref) throw new HttpError(404, "Для этого события выбор места пока недоступен");
  return { ...ref, title: ev.title };
}
const noTable = (e) => /no such table/i.test(e.message);

async function seatsRoute(request, env, url, path, method, user) {
  const int = (v, name) => { const n = Number(v); if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, "Неверный параметр: " + name); return n; };
  const q = url.searchParams;
  if (path === "schedule" && method === "GET") return json(await seats.schedule(await seatEvent(env, int(q.get("event"), "event"))));
  if (path === "hall" && method === "GET") return json(await seats.hall(int(q.get("sid"), "sid")));
  if (path === "places" && method === "GET") return json(await seats.places(int(q.get("sid"), "sid"), int(q.get("sec"), "sec")));

  // Мои заявки
  if (path === "requests" && method === "GET") {
    if (!user) throw new HttpError(401, "Войдите через Telegram");
    try {
      const { results } = await env.DB.prepare(
        "SELECT id, title, venue, hall, starts, seat_text, status FROM seat_requests WHERE user_id = ? AND until > ? ORDER BY id DESC LIMIT 20"
      ).bind(user.id, Date.now()).all();
      return json({ requests: results });
    } catch (e) { if (noTable(e)) return json({ requests: [] }); throw e; }
  }
  const del = path.match(/^requests\/(\d+)$/);
  if (del && method === "DELETE") {
    if (!user) throw new HttpError(401, "Войдите через Telegram");
    await env.DB.prepare("DELETE FROM seat_requests WHERE id = ? AND user_id = ?").bind(Number(del[1]), user.id).run();
    return json({ ok: true });
  }

  if ((path === "check" || path === "requests") && method === "POST") {
    if (path === "requests" && !user) throw new HttpError(401, "Войдите через Telegram: бот напишет вам, когда места освободятся");
    const b = await body(request);
    const ref = await seatEvent(env, int(b.event, "event"));
    const sid = int(b.sid, "sid"), sec = int(b.sec, "sec");
    const ids = [...new Set((Array.isArray(b.seats) ? b.seats : []).map(String))];
    if (!ids.length || ids.length > seats.MAX_SEATS || !ids.every((x) => seats.SEAT_ID.test(x))) throw new HttpError(400, `Выберите от 1 до ${seats.MAX_SEATS} мест`);
    if (path === "check") return json(await seats.check(ref, { sid, sec, seats: ids, mode: ["time", "only"].includes(b.mode) ? b.mode : "near" }));

    // Следить за местами: бот напишет, когда освободятся все сразу.
    const [plan, h, now] = await Promise.all([seats.schedule(ref), seats.hall(sid), seats.seatsNow(sid, sec, ids)]);
    const s = plan.sessions.find((x) => x.sid === sid);
    if (!s) throw new HttpError(400, "Продажа на этот сеанс закончилась");
    if (now.wanted.every((x) => x.free)) throw new HttpError(409, "Эти места уже свободны, их можно купить");
    const venue = plan.venues.find((v) => v.id === s.venue);
    try {
      const text = seats.seatText(now.wanted), key = JSON.stringify(ids.sort());
      const mine = await env.DB.prepare("SELECT sid, seats FROM seat_requests WHERE user_id = ? AND status = 'active' AND until > ?").bind(user.id, Date.now()).all();
      if (mine.results.some((r) => r.sid === sid && r.seats === key)) return json({ ok: true });
      if (mine.results.length >= MAX_SEAT_REQUESTS) throw new HttpError(429, `Не больше ${MAX_SEAT_REQUESTS} активных заявок. Удалите лишние в профиле.`);
      await env.DB.prepare(
        `INSERT INTO seat_requests (user_id, title, venue, hall, starts, until, sid, sec, seats, seat_text, url, status, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?, 'active', ?)`
      ).bind(user.id, ref.title, venue ? venue.name : "", h.hall, s.date + " " + s.time, s.until, sid, sec, key, text, seats.buyUrl(ref, sid), Date.now()).run();
    } catch (e) { if (noTable(e)) throw new HttpError(503, "Слежение за местами ещё не включено"); throw e; }
    return json({ ok: true }, 201);
  }
  throw new HttpError(404, "Не найдено");
}

// Cron: проверяем активные заявки. Одинаковый сеанс и сектор спрашиваем у кассы один раз.
async function watchSeats(env) {
  let rows;
  try {
    await env.DB.prepare("UPDATE seat_requests SET status = 'expired' WHERE status = 'active' AND until <= ?").bind(Date.now()).run();
    rows = (await env.DB.prepare("SELECT * FROM seat_requests WHERE status = 'active' ORDER BY until ASC LIMIT 200").all()).results;
  } catch (e) { if (noTable(e)) return; throw e; }
  const groups = new Map();
  for (const r of rows) { const k = r.sid + "/" + r.sec; (groups.get(k) || groups.set(k, []).get(k)).push(r); }
  let asked = 0;
  for (const list of groups.values()) {
    if (++asked > 12) break; // лимит запросов на один запуск у бесплатного воркера
    for (const r of list) {
      let ok;
      try { ok = (await seats.seatsNow(r.sid, r.sec, JSON.parse(r.seats))).wanted.every((s) => s.free); } catch { break; }
      if (!ok) continue;
      // Сначала помечаем: если Telegram не примет сообщение, не будем слать его каждые 15 минут.
      const u = await env.DB.prepare("UPDATE seat_requests SET status = 'found' WHERE id = ? AND status = 'active'").bind(r.id).run();
      if (!u.meta.changes) continue;
      const [d, t] = r.starts.split(" ");
      try {
        await tg(env, "sendMessage", { chat_id: r.user_id, parse_mode: "HTML",
          text: `🎟 <b>Ваши места освободились!</b>\n\n<b>${esc(r.title)}</b>\n${esc([r.venue, r.hall].filter(Boolean).join(" · "))}\n${ruDate(d)}, ${t}\n<b>${esc(r.seat_text)}</b>\n\n` +
            "Откройте кассу и нажмите эти места на схеме. Их может купить кто-то другой, поэтому не откладывайте.",
          reply_markup: { inline_keyboard: [[{ text: "Купить билеты", url: r.url }]] } });
      } catch (e) { console.error("seat notify", e.message); }
    }
  }
}

// ---------- Проверка данных ----------
function cleanEvent(b) {
  const ev = {
    title: str(b.title, 120),
    category: str(b.category, 20),
    city: str(b.city, 60),
    venue: str(b.venue, 120),
    date: str(b.date, 10),
    image: str(b.image, 500),
    description: str(b.description, 1000),
    promoted_until: str(b.promoted_until, 10),
  };
  if (ev.promoted_until && !isDate(ev.promoted_until)) throw new HttpError(400, "«Рекомендуем до»: дата ГГГГ-ММ-ДД");
  if (!ev.title) throw new HttpError(400, "Укажите название события");
  if (!CATEGORIES.some((c) => c.id === ev.category)) throw new HttpError(400, "Неизвестная категория");
  if (!ev.city) throw new HttpError(400, "Укажите город");
  if (!isDate(ev.date)) throw new HttpError(400, "Дата в формате ГГГГ-ММ-ДД");
  if (ev.image && !isHttpUrl(ev.image)) throw new HttpError(400, "Картинка должна быть ссылкой https://");
  return ev;
}

function cleanOffers(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 10).map((o) => {
    const offer = {
      seller: str(o.seller, 60),
      url: str(o.url, 1000),
      price_from: o.price_from === "" || o.price_from == null ? null : num(o.price_from),
      currency: CURRENCIES.includes(o.currency) ? o.currency : "BYN",
    };
    if (!offer.seller || !isHttpUrl(offer.url)) throw new HttpError(400, "У каждого продавца нужны название и ссылка https://");
    if (offer.price_from !== null && !(offer.price_from >= 0)) throw new HttpError(400, "Неверная цена у продавца");
    return offer;
  });
}

async function insertOffers(env, eventId, offers, now) {
  if (!offers.length) return;
  await env.DB.batch(offers.map((o) =>
    env.DB.prepare("INSERT INTO offers (event_id, seller, url, price_from, currency, updated_at) VALUES (?,?,?,?,?,?)")
      .bind(eventId, o.seller, o.url, o.price_from, o.currency, now)
  ));
}

function cleanLot(b, env) {
  const lot = {
    title: str(b.title, 120),
    city: str(b.city, 60),
    date: str(b.date, 10),
    price: num(b.price),
    face: b.face === "" || b.face == null ? null : num(b.face),
    currency: CURRENCIES.includes(b.currency) ? b.currency : "BYN",
    qty: Math.round(num(b.qty || 1)),
    note: str(b.note, 300),
  };
  if (!lot.title) throw new HttpError(400, "Напишите, на что билет. Например: «Билет на концерт Big Baby Tape»");
  if (badText(lot.title + " " + lot.note)) throw new HttpError(400, "Уберите ссылки и грубые слова из объявления");
  if (lot.date && !isDate(lot.date)) throw new HttpError(400, "Дата в формате ГГГГ-ММ-ДД");
  if (!(lot.price > 0) || lot.price > 1e7) throw new HttpError(400, "Укажите цену");
  if (!(lot.qty >= 1 && lot.qty <= 20)) throw new HttpError(400, "Количество от 1 до 20");
  if (env.ALLOW_ABOVE_FACE !== "1") {
    if (!(lot.face > 0)) throw new HttpError(400, "Укажите номинал: цену, за которую билет был куплен");
    if (lot.price > lot.face) throw new HttpError(400, "Цена не может быть выше номинала");
  }
  return lot;
}

// ---------- Автосбор афиши: приём данных от сборщика (tickets/scraper, GitHub Actions) ----------
// Сборщик идёт по сайтам билетов и шлёт события пачками. Вход без секретов: GitHub Actions выдаёт
// OIDC-токен, мы проверяем подпись GitHub и что он выписан для main ветки нашего репозитория.
const INGEST_REPO = "nikitashubich/byo-tickets";
const INGEST_AUDIENCE = "byo-tickets";
let jwksCache = null;
async function verifyGithubOidc(request, env) {
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const [h, p, sig] = token.split(".");
  // Только для локальной проверки (wrangler dev + .dev.vars), в проде переменная не задана.
  if (env.INGEST_TEST_TOKEN && token === env.INGEST_TEST_TOKEN) return {};
  if (!h || !p || !sig) throw new HttpError(401, "Нет токена");
  const dec = (x) => JSON.parse(new TextDecoder().decode(b64url(x)));
  const header = dec(h), claims = dec(p);
  if (header.alg !== "RS256") throw new HttpError(401, "alg");
  if (!jwksCache || jwksCache.at < Date.now() - 3600e3) {
    const r = await fetch("https://token.actions.githubusercontent.com/.well-known/jwks");
    jwksCache = { at: Date.now(), keys: (await r.json()).keys || [] };
  }
  const jwk = jwksCache.keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new HttpError(401, "Неизвестный ключ");
  const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(sig), new TextEncoder().encode(h + "." + p));
  const now = Date.now() / 1000;
  if (!ok || claims.iss !== "https://token.actions.githubusercontent.com" || claims.aud !== INGEST_AUDIENCE
      || String(claims.repository || "").toLowerCase() !== INGEST_REPO || claims.ref !== "refs/heads/main"
      || !(claims.exp > now) || !(claims.nbf === undefined || claims.nbf <= now + 60)) throw new HttpError(401, "Токен не подходит");
  return claims;
}
function b64url(s) {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

async function ingest(request, env) {
  await verifyGithubOidc(request, env);
  const b = await body(request);
  const list = Array.isArray(b.events) ? b.events.slice(0, 300) : [];
  const cat = new Set(CATEGORIES.map((c) => c.id));
  const rows = [];
  for (const e of list) {
    const ev = {
      k: str(e.k, 40), title: str(e.title, 140), category: str(e.category, 20), city: str(e.city, 60), venue: str(e.venue, 120),
      date: str(e.date, 10), image: /^https:\/\//.test(e.image || "") ? str(e.image, 500) : "", description: str(e.description, 300),
      offers: (Array.isArray(e.offers) ? e.offers : []).slice(0, 60).map((o) => ({
        seller: str(o.seller, 80), url: str(o.url, 1000), price: o.price == null || !(Number(o.price) >= 0) ? null : Number(o.price),
        currency: CURRENCIES.includes(o.currency) ? o.currency : "RUB",
      })).filter((o) => o.seller && isHttpUrl(o.url)),
    };
    if (!ev.k || !ev.title || !ev.city || !isDate(ev.date) || !cat.has(ev.category) || !ev.offers.length) continue;
    const offersJson = JSON.stringify(ev.offers);
    const hash = hex(new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(
      [ev.title, ev.category, ev.city, ev.venue, ev.date, ev.image, ev.description, offersJson].join("\u0001"))))).slice(0, 16);
    rows.push({ ...ev, offersJson, hash });
  }
  if (!rows.length) return json({ received: list.length, written: 0 });
  // Что уже лежит в базе с тем же отпечатком, не трогаем: экономим записи D1.
  const { results: have } = await env.DB.prepare(
    "SELECT ext_key, hash FROM events WHERE ext_key IN (SELECT value FROM json_each(?))"
  ).bind(JSON.stringify(rows.map((r) => r.k))).all();
  const same = new Map(have.map((r) => [r.ext_key, r.hash]));
  const now = Date.now();
  const stmts = rows.filter((r) => same.get(r.k) !== r.hash).map((r) => env.DB.prepare(
    `INSERT INTO events (ext_key, hash, title, category, city, city_key, search, venue, date, image, description, offers_json, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(ext_key) DO UPDATE SET hash=excluded.hash, title=excluded.title, category=excluded.category, city=excluded.city,
       city_key=excluded.city_key, search=excluded.search, venue=excluded.venue, date=excluded.date, image=excluded.image,
       description=excluded.description, offers_json=excluded.offers_json`
  ).bind(r.k, r.hash, r.title, r.category, r.city, norm(r.city).trim(), norm(r.title + " " + r.venue), r.venue, r.date, r.image,
    r.description, r.offersJson, now));
  if (stmts.length) await env.DB.batch(stmts);
  return json({ received: list.length, valid: rows.length, written: stmts.length });
}

// В конце прогона: убираем прошедшие события автосбора (ручные не трогаем).
async function ingestFinish(request, env) {
  await verifyGithubOidc(request, env);
  const d = new Date(Date.now() + 3 * 3600e3 - 2 * DAY).toISOString().slice(0, 10);
  const r = await env.DB.prepare("DELETE FROM events WHERE ext_key IS NOT NULL AND date < ?").bind(d).run();
  const c = await env.DB.prepare("SELECT count(*) n, count(DISTINCT city_key) cities FROM events WHERE ext_key IS NOT NULL AND date >= ?").bind(today()).first();
  return json({ deleted: r.meta.changes, events: c.n, cities: c.cities });
}

// ---------- Продвижение: подборка и рекламный пост ----------
const promoChannels = (env) =>
  String(env.PROMO_CHANNELS || env.CHANNEL_ID || "").split(",").map((x) => x.trim()).filter(Boolean);

// ---------- Рефералка ----------
// Новый пользователь (впервые открыл приложение или бота) по ссылке r<id> засчитывается пригласившему:
// +1 бесплатный буст лота и прогресс к бейджу. Старых пользователей (уже были лоты, отзывы, покупки,
// обращения) не засчитываем, себя пригласить нельзя.
async function registerUser(env, user, start, origin) {
  const m = /^r(\d+)$/.exec(String(start || ""));
  let ref = m ? Number(m[1]) : null;
  if (ref === user.id) ref = null;
  if (ref && !(await env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(ref).first())) ref = null;
  if (ref) {
    const old = await env.DB.prepare(
      `SELECT (SELECT 1 FROM lots WHERE user_id = ?1 LIMIT 1) OR (SELECT 1 FROM reviews WHERE author_id = ?1 LIMIT 1)
           OR (SELECT 1 FROM purchases WHERE user_id = ?1 LIMIT 1) OR (SELECT 1 FROM support WHERE user_id = ?1 LIMIT 1) AS old`
    ).bind(user.id).first();
    if (old && old.old) ref = null;
  }
  const r = await env.DB.prepare(
    "INSERT OR IGNORE INTO users (id, username, first_seen, ref_by) VALUES (?,?,?,?)"
  ).bind(user.id, user.username || null, Date.now(), ref).run();
  if (!r.meta.changes || !ref) return;
  await env.DB.prepare("UPDATE users SET boost_credits = boost_credits + 1 WHERE id = ?").bind(ref).run();
  if (!env.BOT_TOKEN) return;
  try {
    const info = await referralInfo(env, ref);
    const name = user.username ? "@" + user.username : (user.first_name || "Ваш друг");
    const web = origin ? origin.origin : null;
    await tg(env, "sendMessage", {
      chat_id: ref,
      text: `🎉 ${name} пришёл в BYO Tickets по вашей ссылке!\n\n+1 бесплатный буст лота (наверх барахолки на ${BOOST.days} дн.). ` +
        `Приглашено друзей: ${info.invited}` + (info.next ? `. До бейджа «${info.next.name}» осталось ${info.next.min - info.invited}.` : "."),
      ...(web ? { reply_markup: { inline_keyboard: [[{ text: "Открыть BYO Tickets", web_app: { url: web } }]] } } : {}),
    });
  } catch (e) { console.error("referral notify", e.message); }
}

// Бейдж рефералки у продавцов барахолки.
async function attachBadges(env, lots) {
  const ids = [...new Set(lots.map((l) => l.user_id))].slice(0, 90);
  if (!ids.length) return;
  try {
    const { results } = await env.DB.prepare(
      `SELECT ref_by, COUNT(*) AS n FROM users WHERE ref_by IN (${ids.map(() => "?").join(",")}) GROUP BY ref_by`
    ).bind(...ids).all();
    const cnt = Object.fromEntries(results.map((r) => [r.ref_by, r.n]));
    for (const l of lots) { const b = refBadge(cnt[l.user_id] || 0); if (b) l.badge = b.name; }
  } catch (e) { console.error("badges", e.message); }
}

function refBadge(n) { return REF_BADGES.find((b) => n >= b.min) || null; }

let botName = "";
async function referralInfo(env, id) {
  const u = await env.DB.prepare(
    "SELECT boost_credits, (SELECT COUNT(*) FROM users r WHERE r.ref_by = ?1) AS invited FROM users WHERE id = ?1"
  ).bind(id).first();
  const invited = u ? u.invited : 0;
  if (!botName && env.BOT_TOKEN) { try { botName = (await tg(env, "getMe", {})).username; } catch {} }
  const badge = refBadge(invited);
  const next = [...REF_BADGES].reverse().find((b) => b.min > invited) || null;
  return {
    link: botName ? `https://t.me/${botName}?startapp=r${id}` : "",
    invited, credits: u ? u.boost_credits : 0,
    badge: badge && badge.name, next: next && { name: next.name, min: next.min },
    levels: [...REF_BADGES].reverse().map((b) => ({ name: b.name, min: b.min })),
    boostDays: BOOST.days,
  };
}

async function appLink(env) {
  const me = await tg(env, "getMe", {});
  return `https://t.me/${me.username}?startapp`;
}

// Продавцы события: у ручных — таблица offers, у автосбора — events.offers_json. Дешёвые первыми.
async function eventOffers(env, ev) {
  if (ev.offers_json) {
    return cinemasOnly(ev, JSON.parse(ev.offers_json).map((o, i) => ({ id: `a/${ev.id}/${i}`, seller: o.seller, url: o.url,
      price_from: o.price, currency: o.currency })))
      .sort((a, b) => (a.price_from == null) - (b.price_from == null) || (a.price_from || 0) - (b.price_from || 0));
  }
  const { results } = await env.DB.prepare(
    "SELECT * FROM offers WHERE event_id = ? ORDER BY price_from IS NULL, price_from ASC").bind(ev.id).all();
  return results;
}

// Подборка ближайших событий (2 недели) в больших городах, «Рекомендуем» первыми, без кино
// и без повторов названий. Возвращает число каналов, куда ушло.
const DIGEST_CITIES = ["минск", "москва", "санкт-петербург"];
async function postDigest(env) {
  const chats = promoChannels(env);
  if (!chats.length) throw new HttpError(400, "Не заданы PROMO_CHANNELS или CHANNEL_ID");
  const from = today();
  const to = new Date(Date.now() + 3 * 3600 * 1000 + 14 * DAY).toISOString().slice(0, 10);
  const { results: rows } = await env.DB.prepare(
    `SELECT * FROM events WHERE date >= ? AND date <= ? AND category NOT IN ('movie','filmfest')
       AND (promoted_until >= ? OR city_key IN (${DIGEST_CITIES.map(() => "?").join(",")}) OR ext_key IS NULL)
     ORDER BY (promoted_until >= ?) DESC, date ASC LIMIT 400`
  ).bind(from, to, from, ...DIGEST_CITIES, from).all();
  // По очереди из каждого города, чтобы в подборке были и Минск, и Москва, и Питер.
  const seen = new Set(), byCity = {};
  for (const e of rows) {
    const k = e.title.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    (byCity[e.promoted_until >= from ? "" : e.city] ||= []).push(e);
  }
  const events = [...(byCity[""] || [])];
  const queues = Object.keys(byCity).filter(Boolean).map((c) => byCity[c]);
  while (events.length < 9 && queues.some((q) => q.length)) for (const q of queues) if (q.length && events.length < 9) events.push(q.shift());
  if (!events.length) return 0;
  for (const e of events) {
    const o = (await eventOffers(env, e)).find((x) => x.price_from != null);
    if (o) { e.min_price = o.price_from; e.cur = o.currency; }
  }
  events.sort((a, b) => (b.promoted_until >= from) - (a.promoted_until >= from) || (a.date < b.date ? -1 : 1));
  const link = await appLink(env);
  const text = [
    "<b>Куда пойти в ближайшие две недели</b>",
    "",
    ...events.map((e) => `• <b>${esc(e.title)}</b> · ${e.date.slice(8)}.${e.date.slice(5, 7)} · ${esc(e.city)}` +
      (e.min_price != null ? ` · от ${e.min_price} ${e.cur || ""}` : "")),
    "",
    "Цены у всех продавцов и билеты от людей в BYO Tickets 👇",
  ].join("\n");
  return sendAll(env, chats, { text, parse_mode: "HTML", link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [[{ text: "Открыть BYO Tickets", url: link }]] } }, false);
}

// Пост об одном событии с двумя кнопками: «Купить билеты» (самый дешёвый продавец) и «Открыть BYO Tickets».
// cheap — где одно и то же дешевле всего (большая разница цен у продавцов);
// hot — ближайшее интересное событие в Минске / Москве / Питере, «Рекомендуем» первыми.
const fmtPrice = (n, cur) => n.toLocaleString("ru-RU").replace(/\u00a0/g, " ") + " " + ({ RUB: "₽", BYN: "Br" }[cur] || cur || "");
const RU_MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
const ruDate = (d) => Number(d.slice(8)) + " " + RU_MONTHS[Number(d.slice(5, 7)) - 1];
async function postSpotlight(env, chatsOverride, kind) {
  const chats = chatsOverride || promoChannels(env);
  if (!chats.length) throw new HttpError(400, "Не заданы PROMO_CHANNELS или CHANNEL_ID");
  const from = today();
  const to = new Date(Date.now() + 3 * 3600 * 1000 + 10 * DAY).toISOString().slice(0, 10);
  const { results } = await env.DB.prepare(
    `SELECT * FROM events e WHERE date >= ? AND date <= ? AND title NOT LIKE 'Расписание %'
       AND (promoted_until >= ? OR city_key IN (${DIGEST_CITIES.map(() => "?").join(",")}))
       AND NOT EXISTS (SELECT 1 FROM channel_posts p WHERE p.event_id = e.id AND p.posted_at > ?)
       ${kind === "cheap" ? "AND json_array_length(offers_json) >= 3" : "AND category NOT IN ('movie','filmfest')"}
     ORDER BY (promoted_until >= ?) DESC, date ASC LIMIT 300`
  ).bind(from, to, from, ...DIGEST_CITIES, Date.now() - 30 * DAY, from).all();
  let best = null;
  for (const e of results) {
    const offers = (await eventOffers(env, e)).filter((o) => o.price_from > 0);
    if (!offers.length) continue;
    const lo = offers[0], hi = offers[offers.length - 1];
    const score = e.promoted_until >= from ? 1e9 : kind === "cheap" ? Math.min(hi.price_from / lo.price_from, 5) * 100 + offers.length : Math.random();
    if (kind === "cheap" && hi.price_from < lo.price_from * 2) continue;
    if (!best || score > best.score) best = { e, lo, hi, n: offers.length, score };
  }
  if (!best) return 0;
  const { e, lo, hi, n } = best;
  const where = [ruDate(e.date), e.city, e.venue].filter(Boolean).map(esc).join(" · ");
  const text = kind === "cheap" ? [
    `💸 <b>Одно и то же, а цена отличается в ${Math.floor(hi.price_from / lo.price_from)} раз</b>`,
    "",
    `<b>${esc(e.title)}</b>`,
    where,
    "",
    `Дешевле всего: ${esc(lo.seller)} — <b>${fmtPrice(lo.price_from, lo.currency)}</b>`,
    `Дороже всего: ${esc(hi.seller)} — ${fmtPrice(hi.price_from, hi.currency)}`,
    "",
    `В BYO Tickets цены ${n} продавцов рядом, самые дешёвые сверху 👇`,
  ] : [
    `🔥 <b>${esc(e.title)}</b>`,
    where,
    "",
    `Билеты от <b>${fmtPrice(lo.price_from, lo.currency)}</b>` + (n > 1 ? ` · сравнили ${n} продавцов` : ""),
    "",
    "Все билеты и цены в одном месте, плюс барахолка билетов от людей 👇",
  ];
  const me = await tg(env, "getMe", {});
  const origin = env.PUBLIC_ORIGIN || "https://byo-tickets.byo-bot.workers.dev";
  const sent = await sendAll(env, chats, { text: text.join("\n"), parse_mode: "HTML", link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [
      [{ text: `Купить билеты от ${fmtPrice(lo.price_from, lo.currency)}`, url: `${origin}/api/go/${lo.id}` }],
      [{ text: "Открыть BYO Tickets", url: `https://t.me/${me.username}?startapp=e${e.id}` }],
    ] } }, false);
  if (sent && !chatsOverride) await env.DB.prepare("INSERT INTO channel_posts (event_id, kind, posted_at) VALUES (?,?,?)")
    .bind(e.id, kind, Date.now()).run();
  return sent;
}

// Списки для канала: «Топ-5 событий недели» (пн), «Куда сходить на выходных» (чт), «Горящие билеты» (каждый вечер).
// В каждом пункте название — ссылка прямо в шторку события в BYO Tickets (startapp=e<id>).
// Отбор: «Рекомендуем» первыми, потом по кликам и числу продавцов; разные города и разделы, без повторов названий.
const GROUP_EMOJI = { music: "🎵", biz: "💼", tech: "💻", show: "🎤", sport: "🏟", cinema: "🎬", culture: "🎭", life: "🎉" };
const LIST_KINDS = {
  top: { title: "🗓 <b>Топ-5 событий недели</b>", lead: "Самое интересное в Минске, Москве и Петербурге на ближайшие 7 дней." },
  weekend: { title: "🎉 <b>Куда сходить на выходных</b>", lead: "Пять идей на пятницу, субботу и воскресенье." },
  burning: { title: "🔥 <b>Горящие билеты: сегодня и завтра</b>", lead: "Ещё можно успеть. Цены сравнили у всех продавцов." },
};
function listRange(kind) {
  const now = new Date(Date.now() + 3 * 3600 * 1000), wd = now.getUTCDay();
  const day = (n) => new Date(now.getTime() + n * DAY).toISOString().slice(0, 10);
  if (kind === "burning") return [day(0), day(1)];
  if (kind === "weekend") return wd === 0 ? [day(0), day(0)] : wd === 6 ? [day(0), day(1)] : [day(5 - wd), day(7 - wd)];
  return [day(0), day(6)];
}
const whenLabel = (d) => d === today() ? "Сегодня" : d === new Date(Date.now() + 3 * 3600 * 1000 + DAY).toISOString().slice(0, 10) ? "Завтра" : ruDate(d);
async function postList(env, chatsOverride, kind) {
  const chats = chatsOverride || promoChannels(env);
  if (!chats.length) throw new HttpError(400, "Не заданы PROMO_CHANNELS или CHANNEL_ID");
  const k = LIST_KINDS[kind];
  const [from, to] = listRange(kind);
  const t = today();
  const { results } = await env.DB.prepare(
    `SELECT * FROM events e WHERE date >= ? AND date <= ? AND title NOT LIKE 'Расписание %'
       AND (promoted_until >= ? OR city_key IN (${DIGEST_CITIES.map(() => "?").join(",")}) OR ext_key IS NULL)
       AND NOT EXISTS (SELECT 1 FROM channel_posts p WHERE p.event_id = e.id AND p.kind = ? AND p.posted_at > ?)
     ORDER BY (promoted_until >= ?) DESC, clicks DESC, json_array_length(COALESCE(offers_json, '[]')) DESC, date ASC LIMIT 400`
  ).bind(from, to, t, ...DIGEST_CITIES, kind, Date.now() - (kind === "burning" ? 3 : 6) * DAY, t).all();
  const groupOf = Object.fromEntries(CATEGORIES.map((c) => [c.id, c.group]));
  const cands = [];
  for (const e of results) {
    const offers = (await eventOffers(env, e)).filter((o) => o.price_from > 0);
    if (!offers.length) continue;
    const promoted = e.promoted_until >= t;
    cands.push({ e, lo: offers[0], n: offers.length, group: groupOf[e.category] || "life",
      score: (promoted ? 1e9 : 0) + (e.clicks || 0) * 10 + Math.min(offers.length, 8) * 3 + Math.random() * 4 });
    if (cands.length >= 120) break;
  }
  cands.sort((a, b) => b.score - a.score);
  // Сначала строго: по 2 на город и раздел, кино не больше одного; потом добираем без ограничений.
  const picked = [], fams = new Set();
  for (const strict of [true, false]) {
    for (const c of cands) {
      if (picked.length >= 5) break;
      const fk = famKey(c.e.title);
      if (fams.has(fk)) continue;
      if (strict && (picked.filter((p) => p.e.city === c.e.city).length >= 2
        || picked.filter((p) => p.group === c.group).length >= (c.group === "cinema" ? 1 : 2))) continue;
      fams.add(fk); picked.push(c);
    }
  }
  if (!picked.length) return 0;
  picked.sort((a, b) => (a.e.date < b.e.date ? -1 : a.e.date > b.e.date ? 1 : 0));
  const me = await tg(env, "getMe", {});
  const open = (id) => `https://t.me/${me.username}?startapp=e${id}`;
  const text = [k.title, k.lead, ""];
  picked.forEach((c, i) => {
    const e = c.e, where = [e.city, e.venue].filter(Boolean).join(", ");
    text.push(`${i + 1}. ${GROUP_EMOJI[c.group] || "🎟"} <a href="${esc(open(e.id))}"><b>${esc(e.title)}</b></a>`);
    text.push(`${whenLabel(e.date)} · ${esc(where)} · от <b>${fmtPrice(c.lo.price_from, c.lo.currency)}</b>` +
      (c.n > 1 ? ` (${c.n} продавц${c.n < 5 ? "а" : "ов"})` : ""));
    text.push("");
  });
  text.push("Жми на название: откроется событие с ценами всех касс, самые дешёвые сверху 👇");
  const sent = await sendAll(env, chats, { text: text.join("\n"), parse_mode: "HTML", link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [[{ text: "Открыть BYO Tickets", url: `https://t.me/${me.username}?startapp` }]] } }, false);
  if (sent && !chatsOverride) await env.DB.batch(picked.map((c) =>
    env.DB.prepare("INSERT INTO channel_posts (event_id, kind, posted_at) VALUES (?,?,?)").bind(c.e.id, kind, Date.now())));
  return sent;
}

// Еженедельная реклама BYO Tickets в основном канале BYO (MAIN_CHANNELS), пятница 18:00 по Минску.
// Текст меняется по неделям (4 варианта), пример цены берётся из живой афиши.
async function postMainAd(env, chatsOverride, variant) {
  const chats = chatsOverride || String(env.MAIN_CHANNELS || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!chats.length) return 0;
  const me = await tg(env, "getMe", {});
  const app = `https://t.me/${me.username}?startapp`;
  const chan = String(env.CHANNEL_ID || "").replace(/^@/, "");
  const from = today();
  const { results } = await env.DB.prepare(
    `SELECT * FROM events WHERE date >= ? AND date <= ? AND title NOT LIKE 'Расписание %'
       AND city_key IN (${DIGEST_CITIES.map(() => "?").join(",")}) AND json_array_length(offers_json) >= 3 LIMIT 300`
  ).bind(from, new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10), ...DIGEST_CITIES).all();
  let ex = null;
  for (const e of results) {
    const o = JSON.parse(e.offers_json).filter((x) => x.price > 0).sort((a, b) => a.price - b.price);
    if (o.length < 3) continue;
    const r = Math.min(o[o.length - 1].price / o[0].price, 5) * 100 + o.length;
    if (!ex || r > ex.r) ex = { e, lo: o[0], hi: o[o.length - 1], r };
  }
  const c = await env.DB.prepare("SELECT count(DISTINCT city_key) n FROM events WHERE date >= ?").bind(from).first();
  const cities = Math.floor(c.n / 100) * 100;
  const a = (href, t) => `<a href="${esc(href)}">${esc(t)}</a>`;
  const hook = ex
    ? `«${esc(ex.e.title)}» в ${esc(ex.e.city === "Москва" ? "Москве" : ex.e.city === "Минск" ? "Минске" : "Петербурге")} стоит от ${fmtPrice(ex.lo.price, ex.lo.currency)} до ${fmtPrice(ex.hi.price, ex.hi.currency)}, всё зависит от того, где покупать.`
    : "Один и тот же билет в разных кассах может стоить в разы дороже.";
  const tail = [
    "",
    `👉 ${a(app, "Открыть BYO Tickets")}`,
    chan ? `📣 Самые дешёвые билеты каждый день: ${a("https://t.me/" + chan, "@" + chan)}` : "",
  ];
  const week = Math.floor(Date.now() / (7 * DAY));
  const variants = [
    ["🎟 <b>BYO Tickets: билеты дешевле, прямо в Telegram</b>", "", hook + " Мы собрали цены всех касс и кинотеатров России и Беларуси в одном месте, самые дешёвые идут первыми.", "",
      "• Концерты, кино, хоккей, бои, стендап, театр, форумы", `• Больше ${cities} городов РФ и РБ`, "• Барахолка: продай лишний билет или купи у людей напрямую"],
    ["💸 <b>Не переплачивай за билеты на выходные</b>", "", hook, "",
      "BYO Tickets сравнивает цены у всех продавцов: открываешь, выбираешь город и сразу видишь, где дешевле. Без регистрации, прямо в Telegram."],
    ["🎫 <b>Купил билет и не можешь пойти?</b>", "", "В BYO Tickets есть барахолка: выставь билет за пару секунд, покупатель напишет тебе в Telegram. А если ищешь билет, там же цены всех касс, самые дешёвые сверху.", "",
      hook],
    ["🔥 <b>Куда сходить на этой неделе и не переплатить</b>", "", `Концерты, кино, спорт и стендап в ${cities}+ городах России и Беларуси, у каждого события цены всех касс рядом.`, "",
      hook],
  ];
  const text = [...variants[variant ?? week % variants.length], ...tail].filter((x, i, arr) => x !== "" || arr[i - 1] !== "").join("\n");
  const sent = await sendAll(env, chats, { text, parse_mode: "HTML", link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [[{ text: "Открыть BYO Tickets", url: app }]] } }, false);
  if (sent && !chatsOverride) await env.DB.prepare("INSERT INTO channel_posts (event_id, kind, posted_at) VALUES (0,'main',?)").bind(Date.now()).run();
  return sent;
}

// Рекламный пост BYO Tickets (текст из PROMO_TEXT), по желанию с закреплением.
async function postPromo(env, pin) {
  const chats = promoChannels(env);
  if (!chats.length) throw new HttpError(400, "Не заданы PROMO_CHANNELS или CHANNEL_ID");
  const text = env.PROMO_TEXT ||
    "<b>BYO Tickets</b>: билеты на концерты, форумы и хакатоны в Беларуси и России.\n\n" +
    "• Сравниваем цены у продавцов и показываем, где дешевле\n" +
    "• Барахолка: продай свой билет или купи у людей напрямую\n\nОткрывается прямо в Telegram 👇";
  const link = await appLink(env);
  return sendAll(env, chats, { text, parse_mode: "HTML",
    reply_markup: { inline_keyboard: [[{ text: "Открыть BYO Tickets", url: link }]] } }, pin);
}

async function sendAll(env, chats, msg, pin) {
  let sent = 0;
  for (const chat_id of chats) {
    try {
      const m = await tg(env, "sendMessage", { chat_id, ...msg });
      if (pin) await tg(env, "pinChatMessage", { chat_id, message_id: m.message_id, disable_notification: true });
      sent++;
    } catch (e) {
      console.error("promo", chat_id, e.message);
    }
  }
  return sent;
}

// ---------- Stars: товары, вебхук, настройка ----------
async function ownedThemes(env, userId) {
  const { results } = await env.DB.prepare("SELECT item FROM purchases WHERE user_id = ? AND item LIKE 'theme:%'")
    .bind(userId).all();
  return results.map((r) => r.item.slice(6));
}

// Проверяет товар и возвращает цену. item: theme:<id> | boost:<lotId> | highlight:<lotId>
async function priceItem(env, item, user, strict) {
  const [kind, arg] = item.split(":");
  if (kind === "theme") {
    const stars = PAID_THEMES[arg];
    if (!stars) throw new HttpError(400, "Нет такой темы");
    if (strict && (await ownedThemes(env, user.id)).includes(arg)) throw new HttpError(400, "Тема уже ваша");
    return { item, stars, title: "Тема оформления", description: "Цветовая тема BYO Tickets навсегда" };
  }
  if (kind === "boost" || kind === "highlight") {
    const lot = await env.DB.prepare("SELECT user_id, status, title FROM lots WHERE id = ?").bind(Number(arg)).first();
    if (!lot) throw new HttpError(404, "Лот не найден");
    if (lot.user_id !== user.id) throw new HttpError(403, "Это не ваш лот");
    if (strict && lot.status !== "active") throw new HttpError(400, "Лот уже продан");
    const p = kind === "boost" ? BOOST : HIGHLIGHT;
    return {
      item, stars: p.stars,
      title: kind === "boost" ? "Поднять лот наверх" : "Выделить лот цветом",
      description: `${lot.title.slice(0, 60)}: на ${p.days} дн.`,
    };
  }
  throw new HttpError(400, "Неизвестный товар");
}

async function applyPurchase(env, item, userId) {
  const [kind, arg] = item.split(":");
  if (kind === "boost" || kind === "highlight") {
    const p = kind === "boost" ? BOOST : HIGHLIGHT;
    const col = kind === "boost" ? "boosted_until" : "highlight_until";
    // продлеваем от текущего срока, если он ещё не истёк
    await env.DB.prepare(`UPDATE lots SET ${col} = MAX(${col}, ?) + ? WHERE id = ?`)
      .bind(Date.now(), p.days * DAY, Number(arg)).run();
  }
  // темы: достаточно записи в purchases
}

async function webhookSecret(env) {
  const enc = new TextEncoder();
  return hex(await hmac(enc.encode("byo-tickets-webhook"), enc.encode(env.BOT_TOKEN))).slice(0, 48);
}

async function webhook(request, env, url) {
  if (!env.BOT_TOKEN || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== (await webhookSecret(env)))
    return new Response("forbidden", { status: 403 });
  const u = await request.json();
  try {
    if (u.pre_checkout_query) {
      const q = u.pre_checkout_query;
      const [item, uid] = String(q.invoice_payload).split("|");
      let error = "";
      try {
        if (Number(uid) !== q.from.id) throw new HttpError(400, "Счёт выписан на другого пользователя");
        const p = await priceItem(env, item, q.from, true);
        if (p.stars !== q.total_amount) throw new HttpError(400, "Цена изменилась, откройте счёт заново");
      } catch (e) { error = e.message || "Ошибка"; }
      await tg(env, "answerPreCheckoutQuery", error
        ? { pre_checkout_query_id: q.id, ok: false, error_message: error }
        : { pre_checkout_query_id: q.id, ok: true });
    } else if (u.message && u.message.successful_payment) {
      const sp = u.message.successful_payment;
      const [item, uid] = String(sp.invoice_payload).split("|");
      const r = await env.DB.prepare(
        "INSERT OR IGNORE INTO purchases (user_id, item, stars, charge_id, created_at) VALUES (?,?,?,?,?)"
      ).bind(Number(uid), item, sp.total_amount, sp.telegram_payment_charge_id, Date.now()).run();
      if (r.meta.changes) await applyPurchase(env, item, Number(uid));
      await tg(env, "sendMessage", { chat_id: u.message.chat.id, text: "Оплата прошла, спасибо! Вернитесь в BYO Tickets." });
    } else if (u.message && typeof u.message.text === "string") {
      const text = u.message.text;
      const from = u.message.from || {};
      const reply = u.message.reply_to_message;
      const ticket = reply && typeof reply.text === "string" && reply.text.match(/^🆘 Поддержка · id (\d+)/);
      if (u.message.chat.type === "private" && adminIds(env).includes(from.id) && ticket) {
        // Ответ администратора на обращение: пересылаем пользователю и сохраняем в ленту.
        const to = Number(ticket[1]);
        await env.DB.prepare("INSERT INTO support (user_id, from_admin, text, created_at) VALUES (?,1,?,?)")
          .bind(to, text.slice(0, 4000), Date.now()).run();
        let ok = true;
        try {
          await tg(env, "sendMessage", { chat_id: to, text: "Ответ поддержки BYO Tickets:\n\n" + text,
            reply_markup: { inline_keyboard: [[{ text: "Открыть поддержку", web_app: { url: url.origin } }]] } });
        } catch { ok = false; }
        await tg(env, "sendMessage", { chat_id: from.id, reply_to_message_id: u.message.message_id,
          text: ok ? "✅ Ответ отправлен" : "Ответ сохранён в разделе «Поддержка», но в чат не дошёл: пользователь не запускал бота." });
      } else if (text.startsWith("/paysupport")) {
        await tg(env, "sendMessage", { chat_id: u.message.chat.id,
          text: "Вопрос по оплате? Напишите сюда, что купили и что не так, администратор ответит." + (env.SUPPORT_CONTACT ? " Связь: " + env.SUPPORT_CONTACT : "") });
      } else if (text.startsWith("/start")) {
        // /start r<id> — ссылка-приглашение на бота (t.me/<бот>?start=r<id>)
        if (u.message.chat.type === "private")
          await registerUser(env, from, text.split(/\s+/)[1] || "", url).catch((e) => console.error("referral", e.message));
        await tg(env, "sendMessage", { chat_id: u.message.chat.id, text: WELCOME_TEXT, parse_mode: "HTML",
          reply_markup: { inline_keyboard: [[{ text: "Открыть BYO Tickets", web_app: { url: url.origin } }]] } });
      } else if (u.message.chat.type === "private" && !text.startsWith("/") && !adminIds(env).includes(from.id)) {
        // Любое обычное сообщение боту считаем обращением в поддержку.
        await supportIn(env, from, text.slice(0, 2000), "чат с ботом");
        await tg(env, "sendMessage", { chat_id: u.message.chat.id,
          text: "Передали в поддержку. Ответ придёт сюда и появится в разделе «Поддержка» в приложении." });
      }
    }
  } catch (e) {
    console.error(e);
  }
  return new Response("ok");
}

// ---------- Поддержка: хранение и уведомление админов ----------
async function supportThread(env, userId) {
  const { results } = await env.DB.prepare(
    "SELECT id, from_admin, text, created_at FROM support WHERE user_id = ? ORDER BY id DESC LIMIT 100").bind(userId).all();
  return results.reverse();
}
async function supportIn(env, user, text, via) {
  await env.DB.prepare("INSERT INTO support (user_id, username, from_admin, text, created_at) VALUES (?,?,0,?,?)")
    .bind(user.id, user.username || null, text, Date.now()).run();
  if (!env.BOT_TOKEN) return;
  const who = [user.first_name, user.last_name].filter(Boolean).join(" ") + (user.username ? " @" + user.username : "");
  for (const admin of adminIds(env)) {
    try {
      await tg(env, "sendMessage", { chat_id: admin,
        text: `🆘 Поддержка · id ${user.id}\n${who} · ${via}\n\n${text}\n\nОтветьте на это сообщение (Reply), и ответ уйдёт пользователю.` });
    } catch (e) { console.error("support", admin, e.message); }
  }
}

// ---------- Модерация ----------
const REPORT_REASONS = ["мошенничество", "дороже номинала", "оскорбления", "спам", "другое"];
const REPORTS_TO_HIDE = 3;
// Фильтр объявлений: ссылки (кроме Telegram-контактов) и грубые слова. Короткий список корней, без морфологии.
const BAD_WORDS = /(^|[^а-яё])(ху[йяеёи]|пизд|еба[нлт]|ёба[нлт]|бля[дт]|сук[аи](?![а-яё])|муда[кч]|пидо?р|залуп|гандон)/i;
function badText(t) {
  return BAD_WORDS.test(t) || /(https?:\/\/|www\.)/i.test(t);
}
async function blockedIds(env, userId) {
  try {
    const { results } = await env.DB.prepare("SELECT blocked_id FROM blocks WHERE user_id = ?").bind(userId).all();
    return new Set(results.map((r) => r.blocked_id));
  } catch (e) { return new Set(); } // без миграции 0008 барахолка работает как раньше
}
async function notifyAdmins(env, text) {
  if (!env.BOT_TOKEN) return;
  for (const admin of adminIds(env)) {
    try { await tg(env, "sendMessage", { chat_id: admin, text }); } catch (e) { console.error("notify", admin, e.message); }
  }
}
// Удаление аккаунта (App Store 5.1.1(v)): лоты, отзывы, переписка с поддержкой, жалобы, блокировки, рефералка.
// Покупки за Stars (purchases) оставляем: это учёт платежей, о нём сказано в политике конфиденциальности.
async function deleteAccount(env, id) {
  const q = [
    ["DELETE FROM lots WHERE user_id = ?", [id]],
    ["DELETE FROM reviews WHERE author_id = ? OR seller_id = ?", [id, id]],
    ["DELETE FROM support WHERE user_id = ?", [id]],
    ["DELETE FROM reports WHERE reporter_id = ?", [id]],
    ["DELETE FROM blocks WHERE user_id = ? OR blocked_id = ?", [id, id]],
    ["DELETE FROM seat_requests WHERE user_id = ?", [id]],
    ["DELETE FROM users WHERE id = ?", [id]],
  ];
  for (const [sql, args] of q) {
    try { await env.DB.prepare(sql).bind(...args).run(); } catch (e) { console.error("delete account", sql, e.message); }
  }
}

// Приветствие на /start (сообщение с кнопкой перед открытием приложения) и описания бота.
const WELCOME_TEXT =
  "🎟 <b>BYO Tickets</b>\n" +
  "Не переплачивай за билеты.\n" +
  "Все кассы России и Беларуси в одном окне.";
// «Что умеет этот бот?» в пустом чате (до 512 символов) и короткое описание в профиле (до 120).
const BOT_DESCRIPTION =
  "🎟 BYO Tickets: не переплачивай за билеты.\n\n" +
  "Все кассы России и Беларуси в одном окне.";
const BOT_SHORT_DESCRIPTION = "Не переплачивай за билеты: все кассы России и Беларуси в одном окне.";

async function setup(env, url) {
  if (!env.BOT_TOKEN) return new Response("Добавьте секрет BOT_TOKEN и откройте /api/setup снова", { status: 400 });
  await tg(env, "setWebhook", {
    url: url.origin + "/api/tg/webhook", secret_token: await webhookSecret(env),
    allowed_updates: ["message", "pre_checkout_query"],
  });
  await tg(env, "setChatMenuButton", { menu_button: { type: "web_app", text: "Билеты", web_app: { url: url.origin } } });
  await tg(env, "setMyDescription", { description: BOT_DESCRIPTION });
  await tg(env, "setMyShortDescription", { short_description: BOT_SHORT_DESCRIPTION });
  const me = await tg(env, "getMe", {});
  return new Response(`✅ Готово: бот @${me.username} подключён, кнопка «Билеты» ведёт на ${url.origin}`, {
    headers: { "content-type": "text/plain; charset=utf-8" } });
}

async function tg(env, method, payload) {
  if (!env.BOT_TOKEN) throw new HttpError(400, "Не задан BOT_TOKEN");
  let r;
  try {
    r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  } catch {
    throw new HttpError(502, "Telegram недоступен, попробуйте ещё раз");
  }
  const d = await r.json();
  if (!d.ok) throw new HttpError(502, "Telegram: " + (d.description || r.status));
  return d.result;
}
export const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// ---------- Telegram initData ----------
async function auth(request, env) {
  const initData = request.headers.get("X-Init-Data");
  if (!initData) return webLogin(request, env);
  if (!env.BOT_TOKEN) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const check = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const enc = new TextEncoder();
  const secret = await hmac(enc.encode("WebAppData"), enc.encode(env.BOT_TOKEN));
  const sig = hex(await hmac(secret, enc.encode(check)));
  if (!timingSafeEqual(sig, hash)) return null;
  const authDate = Number(params.get("auth_date") || 0);
  if (Date.now() / 1000 - authDate > INIT_DATA_TTL) return null;
  try {
    const user = JSON.parse(params.get("user") || "null");
    if (user) user._start = params.get("start_param") || ""; // для рефералки (startapp=r<id>)
    return user;
  } catch {
    return null;
  }
}

// Вход на сайте (вне Telegram): Telegram Login Widget. Браузер присылает данные виджета в X-Tg-Login
// (JSON, encodeURIComponent). Подпись: HMAC-SHA256(строка проверки, SHA256(BOT_TOKEN)).
// Виджет работает только на домене, который указан боту в @BotFather → /setdomain.
const WEB_LOGIN_TTL = 30 * 24 * 3600; // сек
async function webLogin(request, env) {
  const raw = request.headers.get("X-Tg-Login");
  if (!raw || !env.BOT_TOKEN) return null;
  let d;
  try { d = JSON.parse(decodeURIComponent(raw)); } catch { return null; }
  if (!d || typeof d !== "object" || !d.hash || !d.id) return null;
  const check = Object.keys(d).filter((k) => k !== "hash" && d[k] != null).sort().map((k) => `${k}=${d[k]}`).join("\n");
  const enc = new TextEncoder();
  const secret = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(env.BOT_TOKEN)));
  const sig = hex(await hmac(secret, enc.encode(check)));
  if (!timingSafeEqual(sig, String(d.hash))) return null;
  if (Date.now() / 1000 - Number(d.auth_date || 0) > WEB_LOGIN_TTL) return null;
  return { id: Number(d.id), username: d.username || "", first_name: d.first_name || "" };
}

// @username бота (для виджета входа и ссылок «Открыть в Telegram»), запоминаем на время жизни воркера.
let botNameMemo = "";
export async function botUsername(env) {
  if (botNameMemo || !env.BOT_TOKEN) return botNameMemo || env.BOT_USERNAME || "";
  try { botNameMemo = (await tg(env, "getMe", {})).username || ""; } catch { /* без имени */ }
  return botNameMemo || env.BOT_USERNAME || "";
}

async function hmac(keyBytes, data) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// ---------- Утилиты ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });
async function body(request) {
  try { return await request.json(); } catch { throw new HttpError(400, "Неверный JSON"); }
}
const str = (v, max) => String(v ?? "").trim().slice(0, max);
const num = (v) => Number(String(v ?? "").replace(",", "."));
// У фильма продавец = кинотеатр. Касса 24afisha продаёт сразу во все кинотеатры, поэтому рядом с ними её
// не показываем (она нужна для заявки на место) и оставляем, только если других продавцов нет.
function cinemasOnly(ev, list) {
  if (ev.category !== "movie") return list;
  const rest = list.filter((o) => !seats.seatRef(o.url));
  return rest.length ? rest : list;
}
// Продавцы для списка событий: ручные из таблицы offers, автосбор из offers_json. Дешёвые первыми.
export async function attachOffers(env, events) {
  if (!events.length) return;
  const manual = events.filter((e) => !e.offers_json).map((e) => e.id);
  const offers = [];
  for (let i = 0; i < manual.length; i += 90) {
    const ids = manual.slice(i, i + 90);
    const { results } = await env.DB.prepare(
      `SELECT * FROM offers WHERE event_id IN (${ids.map(() => "?").join(",")})
       ORDER BY price_from IS NULL, price_from ASC`
    ).bind(...ids).all();
    offers.push(...results);
  }
  for (const e of events) {
    if (e.offers_json) {
      const all = JSON.parse(e.offers_json).map((o, i) => ({ id: `a/${e.id}/${i}`, event_id: e.id, seller: o.seller, url: o.url,
        price_from: o.price, currency: o.currency, clicks: i === 0 ? e.clicks : 0 }));
      // seats: касса показывает схему зала, бот может проверить места. У остальных заявка без проверки.
      for (const o of all) if (seats.seatRef(o.url)) o.seats = e.seats = true;
      e.offers = cinemasOnly(e, all);
    } else e.offers = offers.filter((o) => o.event_id === e.id);
    delete e.offers_json; delete e.ext_key;
  }
  for (const e of events) e.offers.sort((a, b) => (a.price_from == null) - (b.price_from == null) || (a.price_from || 0) - (b.price_from || 0));
}

// Все будущие события пачки (одно событие во всех городах), с продавцами. Нужны API и страницам сайта.
export async function familyEvents(env, title, cat, from = today()) {
  const key = famKey(title);
  if (!key || !cat) return [];
  // В SQL сужаем по самому длинному слову названия, точное совпадение пачки проверяем famKey.
  const word = key.split(" ").sort((a, b) => b.length - a.length)[0].slice(0, 20);
  const like = "%" + word + "%";
  const { results } = await env.DB.prepare(
    `SELECT id, title, category, city, venue, date, image, description, promoted_until, ext_key, offers_json, clicks
     FROM events WHERE date >= ? AND category = ? AND (ext_key IS NULL OR search LIKE ?) ORDER BY date ASC LIMIT 2000`
  ).bind(from, cat, like).all();
  const t = today();
  const events = results.filter((e) => famKey(e.title) === key).slice(0, 600)
    .map((e) => ({ ...e, promoted: !!e.promoted_until && e.promoted_until >= t, past: isPast(e, t) }));
  await attachOffers(env, events);
  return events;
}

// Пауза автосбора (кончились бесплатные минуты GitHub Actions): владелец попросил ничего не убирать из бота,
// пока сбор не заработает. Прошедшие события остаются в приложении с настоящей датой и пометкой past.
// Пауза кончается сама, как только сбор добавит в базу новое событие; until — предохранитель.
// На сайте для поисковиков и в постах канала прошедших событий нет.
const HOLD = { from: "2026-12-28", until: "2027-01-31", lastScrape: Date.UTC(2026, 11, 25, 16) };
let holdSeen = { at: 0, on: false };
async function visibleFrom(env) {
  const t = today();
  if (t <= HOLD.from || t > HOLD.until) return t;
  if (Date.now() - holdSeen.at > 10 * 60e3) {
    const last = await env.DB.prepare("SELECT created_at FROM events WHERE ext_key IS NOT NULL ORDER BY id DESC LIMIT 1").first();
    holdSeen = { at: Date.now(), on: !!last && last.created_at < HOLD.lastScrape };
  }
  return holdSeen.on ? HOLD.from : t;
}
// У фильма дата техническая (конец киношной недели), прошедшей её не считаем.
const isPast = (e, t) => e.date < t && e.category !== "movie";

// Ключ пачки: регистр, ё, кавычки и знаки, «фильм/концерт/спектакль» в начале, (sub) в конце не важны.
export function famKey(title) {
  return norm(title).replace(/\s*\((sub|субтитры)\)\s*$/i, "").replace(/^(билеты на|концерт группы|концерт|шоу|спектакль|фильм)\s+/, "")
    .replace(/[«»"'`.,:;!?()\[\]–—-]/g, " ").replace(/\s+/g, " ").trim();
}

export const norm = (v) => String(v || "").toLowerCase().replace(/ё/g, "е");
// Событие «Вся Россия» / «Вся Беларусь» (кино в прокате и т.п.) показываем при любом выбранном городе.
const NATIONWIDE = /^вся /i;
const match = (needle, ...fields) => !needle || fields.some((f) => norm(f).includes(norm(needle)));
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);
const isHttpUrl = (s) => /^https:\/\/[^\s]+$/i.test(s);
const adminIds = (env) => String(env.ADMIN_IDS || "").split(",").map((s) => Number(s.trim())).filter(Boolean);
export const today = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10); // Минск/Москва, UTC+3
