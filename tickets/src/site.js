// BYO Tickets — сайт для браузера и поисковиков.
// Сайт = тот же mini-app (public/index.html: дизайн, анимации, заставка), но воркер дописывает в страницу
// заголовки, описание, разметку schema.org и готовый HTML со списком событий, чтобы Google и Яндекс
// видели содержимое без JavaScript. После загрузки приложение заменяет этот HTML своим интерфейсом.
//
// Адреса:
//   /                     главная: приложение + ссылки на афиши городов
//   /city/<город>         афиша города: все события, цена «от»
//   /e/<id>-<название>    событие в городе: даты, площадки, все кассы с ценами (одна страница на событие+город)
//   /sitemap.xml          индекс карт сайта, /sitemap-cities.xml, /sitemap-events-<n>.xml
//   /robots.txt
// Домен для ссылок и canonical: переменная SITE_URL (например https://byotickets.by), пусто = текущий адрес.
import { CATEGORIES, familyEvents, attachOffers, famKey, norm, today, esc } from "./worker.js";

const SITE_NAME = "BYO Tickets";
const PAGE_TTL = 1800;     // сек: сколько край Cloudflare держит готовую страницу
const SITEMAP_TTL = 6 * 3600;
const SITEMAP_CHUNK = 10000;

export async function site(request, env, ctx, url) {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const p = url.pathname;
  if (p === "/robots.txt") return text(robots(env, url), "text/plain");
  if (p === "/" || p === "/sitemap.xml" || p === "/sitemap-cities.xml" || /^\/sitemap-events-\d+\.xml$/.test(p) ||
      /^\/e\/\d+/.test(p) || /^\/city\/[^/]+\/?$/.test(p)) {
    return cached(request, ctx, p.startsWith("/sitemap") ? SITEMAP_TTL : PAGE_TTL, () => render(request, env, url));
  }
  return null;
}

async function render(request, env, url) {
  const p = url.pathname;
  if (p === "/sitemap.xml") return sitemapIndex(env, url);
  if (p === "/sitemap-cities.xml") return sitemapCities(env, url);
  let m = p.match(/^\/sitemap-events-(\d+)\.xml$/);
  if (m) return sitemapEvents(env, url, Number(m[1]));
  m = p.match(/^\/e\/(\d+)/);
  if (m) return eventPage(request, env, url, Number(m[1]));
  m = p.match(/^\/city\/([^/]+)\/?$/);
  if (m) return cityPage(request, env, url, decodeURIComponent(m[1]));
  return homePage(request, env, url);
}

// ---------- Страницы ----------

async function homePage(request, env, url) {
  const cities = (await cityList(env)).slice(0, 80);
  const body = `<article class="ssr">
<h1>Билеты на концерты, театр, кино и спорт в России и Беларуси</h1>
<p>BYO Tickets сравнивает цены на билеты во всех кассах: Афиша, Кассир, Тикетпро, Kvitki, кинотеатры и площадки. Самые дешёвые сверху, покупка на сайте продавца. Есть барахолка: билеты от людей не дороже номинала.</p>
<h2>Афиша по городам</h2>
<ul class="ssr-cities">${cities.map((c) => `<li><a href="/city/${slug(c.city)}">${esc(c.city)}</a></li>`).join("")}</ul>
</article>`;
  return page(request, env, url, {
    title: `${SITE_NAME}: все кассы России и Беларуси в одном окне`,
    description: "Сравнение цен на билеты на концерты, спектакли, кино, стендап и спорт во всех кассах России и Беларуси. Самые дешёвые сверху.",
    canonical: base(env, url) + "/",
    body,
    ld: [{ "@context": "https://schema.org", "@type": "WebSite", name: SITE_NAME, url: base(env, url) + "/",
      potentialAction: { "@type": "SearchAction", target: base(env, url) + "/?q={search_term_string}", "query-input": "required name=search_term_string" } }],
  });
}

async function cityPage(request, env, url, s) {
  const city = (await cityList(env)).find((c) => slug(c.city) === s.toLowerCase());
  if (!city) return notFound(request, env, url);
  const { results } = await env.DB.prepare(
    `SELECT id, title, category, city, venue, date, image, description, promoted_until, ext_key, offers_json, clicks
     FROM events WHERE date >= ? AND city_key = ? ORDER BY date ASC LIMIT 1500`
  ).bind(today(), city.key).all();
  await attachOffers(env, results);
  // Одна строка на событие (пачку), ссылка на страницу события с самым маленьким id в этом городе.
  const fams = new Map();
  for (const e of results) {
    const k = e.category + "|" + famKey(e.title);
    const f = fams.get(k) || { title: e.title, category: e.category, id: e.id, dates: new Set(), venues: new Set(), best: null };
    f.id = Math.min(f.id, e.id); f.dates.add(e.date); if (e.venue) f.venues.add(e.venue);
    for (const o of e.offers) if (o.price_from != null && (!f.best || o.price_from < f.best.price_from)) f.best = o;
    fams.set(k, f);
  }
  const byCat = new Map();
  for (const f of fams.values()) { if (!byCat.has(f.category)) byCat.set(f.category, []); byCat.get(f.category).push(f); }
  const order = CATEGORIES.map((c) => c.id).filter((id) => byCat.has(id));
  const sections = order.map((cat) => `<h2>${esc(catName(cat))}</h2><ul>${byCat.get(cat).slice(0, 120).map((f) => {
    const dates = [...f.dates].sort();
    const when = f.category === "movie" ? "в кино" : dates.length > 1 ? `${ruDate(dates[0])} – ${ruDate(dates[dates.length - 1])}` : ruDate(dates[0]);
    const where = f.venues.size === 1 ? " · " + esc([...f.venues][0]) : f.venues.size > 1 ? ` · ${f.venues.size} площадки` : "";
    return `<li><a href="/e/${f.id}-${slug(f.title)}">${esc(f.title)}</a> <span class="meta">${when}${where}${f.best ? " · от " + money(f.best.price_from, f.best.currency) : ""}</span></li>`;
  }).join("")}</ul>`).join("\n");
  const body = `<article class="ssr">
<nav class="meta"><a href="/">${SITE_NAME}</a> / ${esc(city.city)}</nav>
<h1>Афиша: ${esc(city.city)}</h1>
<p>${fams.size} ${plural(fams.size, "событие", "события", "событий")}: концерты, театр, кино, стендап, спорт. Цены во всех кассах, самые дешёвые сверху.</p>
${sections || "<p>Скоро здесь появятся события.</p>"}
</article>`;
  return page(request, env, url, {
    title: `Афиша ${city.city}: билеты на концерты, театр и кино, сравнение цен | ${SITE_NAME}`,
    description: `Все события ${city.city}: ${fams.size} ${plural(fams.size, "событие", "события", "событий")}, цены на билеты во всех кассах и площадках, самые дешёвые первыми.`,
    canonical: `${base(env, url)}/city/${slug(city.city)}`,
    body,
    boot: { city: city.city },
    ld: [breadcrumbs(env, url, [[city.city, `/city/${slug(city.city)}`]])],
  });
}

async function eventPage(request, env, url, id) {
  const ev = await env.DB.prepare("SELECT id, title, category, city, city_key FROM events WHERE id = ?").bind(id).first();
  if (!ev) return notFound(request, env, url);
  const all = await familyEvents(env, ev.title, ev.category);
  const here = all.filter((e) => norm(e.city).trim() === norm(ev.city).trim());
  if (!here.length) return notFound(request, env, url, ev); // прошло
  const canonId = Math.min(...here.map((e) => e.id));
  const title = here[0].title;
  const best = cheapest(here);
  const dates = [...new Set(here.map((e) => e.date))].sort();
  const venues = [...new Set(here.map((e) => e.venue).filter(Boolean))];
  const movie = ev.category === "movie" || ev.category === "filmfest";

  // Тело: дата → площадка → кассы с ценами (как в шторке приложения).
  const byDate = new Map();
  for (const e of here) { const k = movie ? "" : e.date; if (!byDate.has(k)) byDate.set(k, []); byDate.get(k).push(e); }
  const blocks = [...byDate.entries()].sort().map(([d, evs]) => {
    const vens = new Map();
    for (const e of evs) for (const o of e.offers.length ? e.offers : [null]) {
      const name = e.venue || (o && o.seller) || "Площадка уточняется";
      if (!vens.has(name)) vens.set(name, []);
      if (o) vens.get(name).push(o);
    }
    const list = [...vens.entries()].map(([name, offers]) => `<h3>${esc(name)}</h3><ul>${offers.length ? offers.map((o) =>
      `<li><a href="/api/go/${o.id}" rel="nofollow sponsored noopener" target="_blank">${esc(o.seller === name ? "Купить билеты" : o.seller)}</a>${o.price_from != null ? " — " + money(o.price_from, o.currency) : ""}</li>`).join("")
      : "<li>Ссылки скоро появятся</li>"}</ul>`).join("");
    return (d ? `<h2>${esc(ruDateLong(d))}</h2>` : "") + list;
  }).join("\n");
  const others = [...new Map(all.filter((e) => !here.includes(e)).map((e) => [norm(e.city).trim(), e])).values()].slice(0, 60);
  const desc = here.find((e) => e.description)?.description || "";
  const cityLink = `<a href="/city/${slug(ev.city)}">${esc(ev.city)}</a>`;
  const body = `<article class="ssr">
<nav class="meta"><a href="/">${SITE_NAME}</a> / ${cityLink} / ${esc(catName(ev.category))}</nav>
<h1>${esc(title)}</h1>
<p>${esc(ev.city)}${movie ? ", в кино" : ", " + esc(dates.map(ruDate).join(", "))}${venues.length === 1 ? ", " + esc(venues[0]) : ""}.
${best ? `Билеты от ${money(best.price_from, best.currency)}.` : ""} Сравниваем цены во всех кассах, самые дешёвые первыми.</p>
${desc ? `<p>${esc(desc)}</p>` : ""}
${blocks}
${others.length ? `<h2>${esc(title)} в других городах</h2><ul class="ssr-cities">${others.map((e) => `<li><a href="/e/${e.id}-${slug(e.title)}">${esc(e.city)}</a></li>`).join("")}</ul>` : ""}
</article>`;
  const base_ = base(env, url);
  const canonical = `${base_}/e/${canonId}-${slug(title)}`;
  return page(request, env, url, {
    title: `${title} — ${ev.city}: билеты${best ? " от " + money(best.price_from, best.currency) : ""}, все кассы | ${SITE_NAME}`,
    description: `${title}, ${ev.city}${movie ? "" : ", " + dates.slice(0, 3).map(ruDate).join(", ")}. Цены на билеты у ${countOffers(here)} ${plural(countOffers(here), "кассы", "касс", "касс")} и площадок, самые дешёвые первыми.`,
    canonical,
    image: here.find((e) => /^https:\/\//.test(e.image || ""))?.image,
    body,
    boot: { event: id, city: ev.city },
    ld: [breadcrumbs(env, url, [[ev.city, `/city/${slug(ev.city)}`], [title, canonical.slice(base_.length)]]),
      ...here.slice(0, 20).map((e) => eventLd(e, canonical))],
  });
}

function notFound(request, env, url, ev) {
  return page(request, env, url, {
    status: 404, noindex: true,
    title: `Событие не найдено | ${SITE_NAME}`,
    description: "Событие прошло или удалено.",
    canonical: base(env, url) + "/",
    body: `<article class="ssr"><h1>${ev ? esc(ev.title) + ": событие прошло" : "Страница не найдена"}</h1><p><a href="${ev ? "/city/" + slug(ev.city) : "/"}">Смотреть афишу</a></p></article>`,
  });
}

// index.html приложения + SEO-шапка + готовый HTML внутри <main id="list"> (приложение его заменит).
async function page(request, env, url, o) {
  const r = await env.ASSETS.fetch(new Request(new URL("/", url), { headers: { accept: "text/html" } }));
  let html = await r.text();
  const image = o.image || base(env, url) + "/og.png";
  const head = [
    `<meta name="description" content="${esc(o.description)}">`,
    `<link rel="canonical" href="${esc(o.canonical)}">`,
    o.noindex ? `<meta name="robots" content="noindex">` : "",
    `<meta property="og:type" content="website"><meta property="og:site_name" content="${SITE_NAME}">`,
    `<meta property="og:title" content="${esc(o.title)}"><meta property="og:description" content="${esc(o.description)}">`,
    `<meta property="og:url" content="${esc(o.canonical)}"><meta property="og:image" content="${esc(image)}">`,
    `<meta name="twitter:card" content="summary">`,
    ...(o.ld || []).map((x) => `<script type="application/ld+json">${JSON.stringify(x).replace(/</g, "\\u003c")}</script>`),
    `<script>window.BYO_BOOT=${JSON.stringify(o.boot || {}).replace(/</g, "\\u003c")}</script>`,
  ].filter(Boolean).join("\n");
  html = html.replace(/<title>[^<]*<\/title>/, `<title>${esc(o.title)}</title>`)
    .replace("</head>", head + "\n</head>")
    .replace('<main id="list"></main>', `<main id="list">${o.body}</main>`);
  return new Response(request.method === "HEAD" ? null : html, {
    status: o.status || 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": `public, max-age=300, s-maxage=${PAGE_TTL}` },
  });
}

// ---------- Карты сайта ----------

function robots(env, url) {
  return `User-agent: *
Allow: /
Disallow: /api/go/
Disallow: /api/tg/
Disallow: /api/setup

Sitemap: ${base(env, url)}/sitemap.xml
`;
}

// Все будущие события, собранные в страницы «событие + город» (id = canonical id страницы).
async function eventPages(env) {
  const { results } = await env.DB.prepare(
    "SELECT id, title, category, city_key FROM events WHERE date >= ? ORDER BY id ASC").bind(today()).all();
  const seen = new Map();
  for (const e of results) {
    if (/^вся /i.test(e.city_key || "")) continue;
    const k = e.category + "|" + famKey(e.title) + "|" + e.city_key;
    if (!seen.has(k)) seen.set(k, e);
  }
  return [...seen.values()];
}

async function sitemapIndex(env, url) {
  const n = Math.max(1, Math.ceil((await eventPages(env)).length / SITEMAP_CHUNK));
  const b = base(env, url);
  const items = [`${b}/sitemap-cities.xml`, ...Array.from({ length: n }, (_, i) => `${b}/sitemap-events-${i}.xml`)];
  return xml(`<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${items.map((u) => `<sitemap><loc>${u}</loc></sitemap>`).join("\n")}
</sitemapindex>`);
}
async function sitemapCities(env, url) {
  const b = base(env, url);
  const urls = [`${b}/`, ...(await cityList(env)).map((c) => `${b}/city/${slug(c.city)}`)];
  return xml(urlset(urls));
}
async function sitemapEvents(env, url, n) {
  const b = base(env, url);
  const list = (await eventPages(env)).slice(n * SITEMAP_CHUNK, (n + 1) * SITEMAP_CHUNK);
  if (!list.length && n > 0) return new Response("Not found", { status: 404 });
  return xml(urlset(list.map((e) => `${b}/e/${e.id}-${slug(e.title)}`)));
}
const urlset = (urls) => `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `<url><loc>${esc(u)}</loc></url>`).join("\n")}
</urlset>`;

// ---------- Данные ----------

// Города с будущими событиями (без «Вся Россия»), самые насыщенные первыми. Запоминаем на 30 минут.
let citiesMemo = { at: 0, list: [] };
async function cityList(env) {
  if (Date.now() - citiesMemo.at < 30 * 60 * 1000 && citiesMemo.list.length) return citiesMemo.list;
  const { results } = await env.DB.prepare(
    "SELECT city_key AS key, MAX(city) AS city, COUNT(*) AS n FROM events WHERE date >= ? AND city_key IS NOT NULL GROUP BY city_key ORDER BY n DESC"
  ).bind(today()).all();
  const list = results.filter((c) => c.key && !/^вся /i.test(c.key) && slug(c.city));
  // Два названия одного города (Минск / минск) дают один slug: берём первое.
  const seen = new Set();
  citiesMemo = { at: Date.now(), list: list.filter((c) => !seen.has(slug(c.city)) && seen.add(slug(c.city))) };
  return citiesMemo.list;
}

function eventLd(e, url) {
  const offers = e.offers.filter((o) => o.price_from != null).slice(0, 10).map((o) => ({
    "@type": "Offer", price: o.price_from, priceCurrency: o.currency || "BYN", url, availability: "https://schema.org/InStock",
    seller: { "@type": "Organization", name: o.seller },
  }));
  return {
    "@context": "https://schema.org",
    "@type": e.category === "movie" ? "ScreeningEvent" : "Event",
    name: e.title,
    startDate: e.date,
    eventStatus: "https://schema.org/EventScheduled",
    eventAttendanceMode: "https://schema.org/OfflineEventAttendanceMode",
    location: { "@type": "Place", name: e.venue || e.city, address: { "@type": "PostalAddress", addressLocality: e.city } },
    ...(e.image && /^https:\/\//.test(e.image) ? { image: [e.image] } : {}),
    ...(e.description ? { description: e.description.slice(0, 300) } : {}),
    url,
    ...(offers.length ? { offers } : {}),
  };
}
function breadcrumbs(env, url, items) {
  const b = base(env, url);
  return { "@context": "https://schema.org", "@type": "BreadcrumbList",
    itemListElement: [[SITE_NAME, "/"], ...items].map(([name, path], i) => ({ "@type": "ListItem", position: i + 1, name, item: b + path })) };
}

// ---------- Утилиты ----------

const base = (env, url) => String(env.SITE_URL || url.origin).replace(/\/+$/, "");
const catName = (id) => (CATEGORIES.find((c) => c.id === id) || {}).name || "";
const text = (body, type) => new Response(body, { headers: { "content-type": type + "; charset=utf-8", "cache-control": "public, max-age=3600" } });
const xml = (body) => new Response(body, { headers: { "content-type": "application/xml; charset=utf-8", "cache-control": `public, max-age=3600, s-maxage=${SITEMAP_TTL}` } });
const SYM = { BYN: "Br", RUB: "₽", EUR: "€", USD: "$" };
const money = (v, cur) => {
  const s = Number(v).toLocaleString("ru-RU", { maximumFractionDigits: 2 }).replace(/\u00a0/g, " ");
  return cur === "EUR" || cur === "USD" ? SYM[cur] + s : s + " " + (SYM[cur] || cur || "");
};
const RU_MONTHS = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
const RU_DAYS = ["воскресенье", "понедельник", "вторник", "среда", "четверг", "пятница", "суббота"];
const ruDate = (d) => Number(d.slice(8)) + " " + RU_MONTHS[Number(d.slice(5, 7)) - 1];
const ruDateLong = (d) => ruDate(d) + ", " + RU_DAYS[new Date(d + "T12:00:00Z").getUTCDay()];
function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? few : many;
}
function cheapest(evs) {
  let best = null;
  for (const e of evs) for (const o of e.offers) if (o.price_from != null && (!best || o.price_from < best.price_from)) best = o;
  return best;
}
const countOffers = (evs) => evs.reduce((n, e) => n + Math.max(1, e.offers.length), 0);

// Латиница для адресов: «Минск» → minsk, «Человек-паук: Нет пути домой» → chelovek-pauk-net-puti-domoy
const TR = { а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m",
  н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y",
  ь: "", э: "e", ю: "yu", я: "ya", і: "i", ў: "u" };
export function slug(s) {
  return String(s || "").toLowerCase().split("").map((c) => TR[c] ?? c).join("")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
}

// Готовые страницы держим в кэше Cloudflare (на своём домене; на workers.dev кэш не работает и это не страшно).
async function cached(request, ctx, ttl, make) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const u = new URL(request.url);
  const key = new Request(u.origin + u.pathname, { method: "GET" }); // ?q=… и метки рекламы не плодят копии
  if (cache) {
    const hit = await cache.match(key);
    if (hit) return hit;
  }
  const res = await make();
  if (cache && res.status === 200 && request.method === "GET") ctx.waitUntil(cache.put(key, res.clone()));
  return res;
}
