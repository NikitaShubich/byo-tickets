// BYO Tickets: сборщик афиши. Обходит сайты билетов по всем городам России и Беларуси,
// собирает события со ссылками и ценами и складывает одно событие = все продавцы/кинотеатры.
// Без зависимостей, Node 20+.
//
//   node scrape.mjs --out events.json            все источники
//   node scrape.mjs --only afisha --cities 5     проба: 5 городов Афиши
//
// Источники (у каждого своя функция ниже): Афиша.ру (все города РФ, концерты/театр/стендап/
// детям/выставки + кино по кинотеатрам), Кассир.ру (крупные города), Тикетпро, BezKassira,
// afisha.me (кино Минска по кинотеатрам), 24afisha (Беларусь: события с выбором места).
import { writeFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => {
  if (x.startsWith("--")) a.push([x.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : "1"]);
  return a;
}, []));
const OUT = args.out || "events.json";
const ONLY = args.only ? args.only.split(",") : null;
const MAX_CITIES = Number(args.cities || 0);
const MAX_FILMS = Number(args.films || 30);
const CONCURRENCY = Number(args.concurrency || 8);
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const TODAY = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10); // Минск/Москва
const log = (...a) => console.error(new Date().toISOString().slice(11, 19), ...a);

// ---------- Города: приводим к написанию из public/cities.js ----------
const CITIES = (() => {
  const s = readFileSync(new URL("../public/cities.js", import.meta.url), "utf8");
  return JSON.parse(s.slice(s.indexOf("{"), s.lastIndexOf("}") + 1));
})();
const ckey = (c) => String(c || "").toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ").trim();
const CITY_CANON = new Map();
for (const cc of ["BY", "RU"]) for (const c of CITIES[cc]) if (!CITY_CANON.has(ckey(c))) CITY_CANON.set(ckey(c), c);
const CITY_ALIAS = { "могилев": "Могилёв", "санкт петербург": "Санкт-Петербург", "спб": "Санкт-Петербург" };
function canonCity(c) {
  c = String(c || "").replace(/[\u0000-\u001f\u00ad\u200b-\u200f]/g, "")
    .replace(/^(г\.\s*|город\s+|п\.\s*|пос\.\s*|пгт\.?\s+|д\.\s*|аг\.\s*|р\.\s*п\.\s*)/i, "")
    .replace(/\s*\(.*\)\s*$/, "").trim();
  const k = ckey(c);
  return CITY_ALIAS[k] || CITY_CANON.get(k) || c;
}
const isKnownCity = (c) => CITY_CANON.has(ckey(c));

// ---------- HTTP с ограничением параллельности ----------
// Защита от зависаний: общий дедлайн (после него новые запросы не идут, сбор сохраняет что успел),
// короткий таймаут и «предохранитель» на сайт: после 12 ошибок подряд сайт пропускается до конца прогона.
const DEADLINE = Date.now() + Number(args.deadline || 80) * 60e3;
const TIMEOUT = Number(args.timeout || 15) * 1000;
let active = 0; const queue = [];
let requests = 0, failures = 0, skipped = 0;
const hosts = new Map(); // host -> {ok, fail, streak, ms, active, pauseUntil}
async function slot() {
  if (active < CONCURRENCY) { active++; return; }
  await new Promise((r) => queue.push(r)); active++;
}
function release() { active--; const n = queue.shift(); if (n) n(); }
// Не больше HOST_LIMIT запросов к одному сайту одновременно: Афиша и Кассир иначе отвечают 429.
const HOST_LIMIT = Number(args.perhost || 4);
const HOST_LIMITS = { "by.kinoafisha.info": 2, "24afisha.by": 2 }; // отвечает 403, если спрашивать чаще
async function hostSlot(h) {
  while (h.active >= (HOST_LIMITS[h.name] || HOST_LIMIT) || Date.now() < h.pauseUntil) await new Promise((r) => setTimeout(r, 200));
  h.active++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url, tries = 3) {
  const host = new URL(url).host;
  const h = hosts.get(host) || hosts.set(host, { name: host, ok: 0, fail: 0, streak: 0, ms: 0, active: 0, pauseUntil: 0 }).get(host);
  // Сайт пропускаем, только если он ни разу не ответил (мёртвый поддомен). Живой сайт при ошибках
  // ставим на паузу и пробуем дальше, а не выкидываем.
  const dead = () => h.ok === 0 && h.streak >= 8;
  if (Date.now() > DEADLINE || dead()) { skipped++; return ""; }
  await hostSlot(h);
  await slot();
  try {
    for (let i = 0; i < tries; i++) {
      if (Date.now() > DEADLINE || dead()) { skipped++; return ""; }
      const t = Date.now();
      try {
        requests++;
        const r = await fetch(url, { headers: { "user-agent": UA, "accept-language": "ru-RU,ru;q=0.9" }, signal: AbortSignal.timeout(TIMEOUT), redirect: "follow" });
        if (r.status === 404 || r.status === 410) { h.ok++; h.streak = 0; h.ms += Date.now() - t; return ""; }
        if (!r.ok) throw new Error("HTTP " + r.status);
        const text = await r.text();
        h.ok++; h.streak = 0; h.ms += Date.now() - t;
        return text;
      } catch (e) {
        h.fail++; h.streak++;
        if (h.streak % 5 === 0) { h.pauseUntil = Date.now() + Math.min(120, 15 * (h.streak / 5)) * 1000; log("pause", host, "after", h.streak, "errors:", e.message); }
        if (i === tries - 1) { failures++; if (h.fail <= 5) log("fail", url, e.message); return ""; }
        await sleep(2000 * (i + 1));
      }
    }
  } finally { release(); h.active--; }
}
const pmap = (list, fn) => Promise.all(list.map(fn));

// ---------- Разбор ----------
const decode = (s) => String(s || "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
  .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&laquo;/g, "«").replace(/&raquo;/g, "»")
  .replace(/&ndash;/g, "–").replace(/&mdash;/g, "—").replace(/&nbsp;/g, " ").replace(/&bull;/g, "•").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n));
const clean = (s, n = 300) => decode(decode(s)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

function jsonLdEvents(html) {
  const out = [];
  const walk = (o) => {
    if (Array.isArray(o)) return o.forEach(walk);
    if (!o || typeof o !== "object") return;
    const t = [].concat(o["@type"] || []).join(",");
    if (/Event\b/.test(t) && o.name) out.push(o);
    for (const v of Object.values(o)) if (v && typeof v === "object") walk(v);
  };
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
    try { walk(JSON.parse(m[1])); } catch {}
  }
  return out;
}
const ldImage = (e) => { const i = [].concat(e.image || [])[0]; return typeof i === "string" ? i : i?.contentUrl || i?.url || ""; };
const ldPrice = (e) => {
  const o = [].concat(e.offers || []);
  const ps = o.map((x) => Number(x.price ?? x.lowPrice)).filter((x) => x > 0);
  return ps.length ? Math.min(...ps) : null;
};
const day = (s) => String(s || "").slice(0, 10);
function pickDate(start, end) {
  const s = day(start), e = day(end);
  if (s >= TODAY) return s;
  if (e && e >= TODAY) return e; // идёт сейчас (выставки, спектакли сериями)
  return "";
}
// Кино: дата = конец текущей кинонедели (среда), фильм виден до неё и обновляется раз в неделю.
function cinemaWeekEnd() {
  const d = new Date(TODAY + "T12:00:00Z");
  const add = (3 - d.getUTCDay() + 7) % 7; // 3 = среда
  d.setUTCDate(d.getUTCDate() + add);
  return d.toISOString().slice(0, 10);
}
const FILM_DATE = cinemaWeekEnd();

// ---------- Разделы ----------
function classify(title, hint = "", desc = "", venue = "") {
  const t = (title + " " + hint).toLowerCase();
  const d = desc.toLowerCase();
  const has = (re) => re.test(t);
  if (hint === "movie") return "movie";
  if (has(/\b(ufc|mma|bfc|aca|hardcore|бои\b|боёв|боев|турнир по (боям|боксу|смешанн)|бокс|кикбоксинг|муай|fight|поп-?мма|top dog|наше дело)/)) return "fight";
  if (has(/хакатон|hackathon/)) return "hackathon";
  if (has(/киберспорт|cs ?2|dota|esports|кибертурнир/)) return "esports";
  if (has(/\b(ai|ии)\b|нейросет|искусственн(ый|ого) интеллект|chatgpt|gpt/)) return "ai";
  if (has(/крипт|блокчейн|web3|биткоин/)) return "crypto";
  if (has(/инвест|финанс|трейдинг|бирж|фондов/)) return "finance";
  if (has(/маркетинг|smm|продвижен|таргет/)) return "marketing";
  if (has(/стартап|питч|startup|венчур/)) return "startup";
  if (has(/\bit\b|айти|разработчик|devops|программир|python|java|frontend|backend|digital-конфер|ит-конфер|it-конфер/)) return "it";
  if (has(/бизнес|предпринимат|форум|конференц|саммит|выставк.{0,20}(франшиз|бизнес)/) || /^(biznes|conference|forum|practicum|business)/.test(hint)) return "business";
  if (has(/стендап|stand ?up|stand-up|открытый микрофон|импровизац|comedy|камеди|юмор/) || hint === "standup") return "standup";
  if (has(/футбол|хоккей|баскетбол|волейбол|гандбол|матч|чемпионат|кубок|теннис|биатлон|фигурн|лига|спорт/) || hint === "sport") return "sport";
  // «Динамо-Минск vs ЦСКА», «Минчанка – Динамо»: матчи без слова «хоккей» в названии
  if (has(/\bvs\.?\s|(^|[\s«"])(динамо|цска|ска|спартак|зенит|локомотив|торпедо|авангард|металлург|ак барс|салават|трактор|сибирь|нефтехимик|амур|адмирал|северсталь|витязь|шахт[её]р|минчанка|бате|неман|гомель|юность|ак-барс|хк|фк|вк|бк)[\s»"-]/)) return "sport";
  if (hint === "kids" || has(/детск|для детей|ёлк|елк|дед мороз|новогоднее представлен|кукольн|сказк|мульт/)) return "kids";
  if (hint === "expo" || has(/выставк|экспозиц|музей|галере/)) return "expo";
  if (has(/лекци|мастер-класс|воркшоп|семинар|тренинг/)) return "lecture";
  if (hint === "theatre" || has(/спектакл|театр|балет|опера|мюзикл|оперетт|постановк|драма|комедия/)) return "theatre";
  if (has(/фестивал|fest\b|фест\b/)) return "fest";
  if (has(/вечеринк|party|dj\b|диджей|техно|house|rave/)) return "party";
  if (has(/шоу|show|цирк|иллюзион|лазерн/)) return "show";
  if (has(/гастро|маркет|ярмарк|фуд|food|дегустац/)) return "food";
  if (has(/рэп|rap|хип-?хоп|hip-?hop|трэп|баста|моргенштерн|мияги|скриптонит|pharaoh|макс корж|big baby tape|kizaru|oxxxymiron|гуф|каста|егор крид|тимати|jony|hammali|navai|miyagi|andy panda|instasamka|мэйби бэйби|bushido zho|og buda|платина|mayot|toxi\$|элджей|feduk|federico|lida\b|клава кока|ramil|xcho/)) return "rap";
  if (has(/рок|rock|метал|metal|панк|punk|король и шут|ария|кипелов|алиса|кино\b|сплин|би-2|чайф|пикник|агата кристи|мумий тролль|nautilus|наутилус|lumen|люмен|stigmata|кукрыникс|звери|three days grace|nirvana|queen|grunge|tribute|трибьют|симфоническ.{0,10}рок/)) return "rock";
  if (has(/электрон|electro|edm|trance|синтвейв|synthwave/)) return "electro";
  if (/драматическ|театр(?! эстрад)|кукол/i.test(venue) && !/концерт/.test(t)) return "theatre";
  if (/цирк/i.test(venue)) return "show";
  return "pop";
}
const SECTION_HINT = { concerts: "", theatre: "theatre", standup: "standup", kids: "kids", exhibitions: "expo" };

// ---------- Сборка: одно событие = все продавцы ----------
const events = new Map();
const normTitle = (s) => ckey(s).replace(/\s*\((sub|субтитры)\)\s*$/i, "").replace(/^(билеты на|концерт|концерт группы|шоу|спектакль|фильм)\s+/, "").replace(/[«»"'`.,:;!?()\[\]–—-]/g, " ").replace(/\s+/g, " ").trim();
// Строки из регулярок и slice() в V8 ссылаются на всю исходную страницу (сотни КБ). Если сохранить
// такую строку в events, вся страница остаётся в памяти до конца прогона — на ~300 городах это 2+ ГБ
// и падение «heap out of memory». own() делает независимую копию строки.
const own = (s) => (typeof s === "string" && s ? Buffer.from(s, "utf8").toString("utf8") : s);
// Один кинотеатр на разных сайтах пишут по-разному («Arena citу» с русской «у», «Кинотеатр Беларусь»)
const LOOK = { а: "a", в: "b", е: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x", ё: "e" };
const sellerKey = (s) => String(s).toLowerCase().replace(/^кинотеатр\s+/, "").replace(/[авекмнорстухё]/g, (c) => LOOK[c]).replace(/[^a-zа-я0-9]/g, "");
function add(ev, offer) {
  if (!ev.title || !ev.city || !ev.date || !offer.url) return;
  for (const f of ["title", "city", "venue", "date", "image", "description", "category"]) ev[f] = own(ev[f]);
  offer = { ...offer, seller: own(offer.seller), url: own(offer.url), currency: own(offer.currency) };
  ev.city = own(canonCity(ev.city));
  if (!/^[А-ЯЁA-Z]/.test(ev.city) || ev.city.length < 2) return;
  const key = own([normTitle(ev.title), ckey(ev.city), ev.category === "movie" ? "film" : ev.date].join("|"));
  let e = events.get(key);
  if (!e) {
    e = { k: createHash("sha1").update(key).digest("hex").slice(0, 20), title: clean(ev.title, 140), category: ev.category, city: ev.city,
      venue: clean(ev.venue, 120), date: ev.date, image: ev.image || "", description: clean(ev.description || "", 300), offers: [] };
    events.set(key, e);
  } else {
    if (!e.image && ev.image) e.image = ev.image;
    if (!e.description && ev.description) e.description = clean(ev.description, 300);
    if (!e.venue && ev.venue) e.venue = clean(ev.venue, 120);
  }
  const price = offer.price > 0 ? Math.round(offer.price * 100) / 100 : null;
  const seller = clean(offer.seller, 80);
  const sk = sellerKey(seller);
  const same = e.offers.find((o) => o.url === offer.url || sellerKey(o.seller) === sk);
  if (same) { if (price != null && (same.price == null || price < same.price)) same.price = price; return; }
  e.offers.push({ seller, url: offer.url, price, currency: offer.currency });
}

// ---------- Афиша.ру ----------
async function afishaCities() {
  const html = await get("https://www.afisha.ru/");
  const seo = html.slice(html.indexOf('data-test="SEO"'));
  const list = [["msk", "Москва"], ["spb", "Санкт-Петербург"]];
  for (const m of seo.matchAll(/<a href="\/([a-z0-9_-]+)\/">([^<]{2,40})<\/a>/g)) list.push([m[1], decode(m[2])]);
  const seen = new Set();
  const out = list.filter(([s]) => !seen.has(s) && seen.add(s));
  // Сначала крупные города (порядок из cities.js = по населению)
  const rank = (n) => { const i = CITIES.RU.findIndex((c) => ckey(c) === ckey(n.replace(/\s*\(.*\)$/, ""))); return i < 0 ? 1e6 : i; };
  return out.sort((a, b) => rank(a[1]) - rank(b[1]));
}

async function afishaCity(slug, cityName) {
  const city = canonCity(cityName);
  let n = 0;
  await pmap(Object.keys(SECTION_HINT), async (sec) => {
    const html = await get(`https://www.afisha.ru/${slug}/${sec}/`);
    for (const e of jsonLdEvents(html)) {
      const date = pickDate(e.startDate, e.endDate);
      if (!date || !e.url) continue;
      const type = [].concat(e["@type"]).join(",");
      const hint = SECTION_HINT[sec] || (/Comedy/.test(type) ? "standup" : /Sports/.test(type) ? "sport" : /Children/.test(type) ? "kids" : /Exhibition/.test(type) ? "expo" : /Theater|Dance/.test(type) ? "theatre" : "");
      const venue = e.location?.name && e.location.name !== "Неизвестно" ? e.location.name : "";
      add({ title: e.name, category: classify(clean(e.name), hint, clean(e.description || "")), city, venue, date, image: ldImage(e), description: e.description },
        { seller: "Афиша", url: String(e.url).replace(/[?#].*$/, ""), price: ldPrice(e), currency: "RUB" });
      n++;
    }
  });
  // Кино: список фильмов в прокате -> страница фильма со всеми кинотеатрами и ценами
  const sched = await get(`https://www.afisha.ru/${slug}/schedule_cinema/`);
  const films = [...new Set([...sched.matchAll(new RegExp(`href="/${slug}/schedule_cinema_product/([a-z0-9_-]+)/`, "g"))].map((m) => m[1]))].slice(0, MAX_FILMS);
  await pmap(films, async (f) => {
    const url = `https://www.afisha.ru/${slug}/schedule_cinema_product/${f}/`;
    const html = await get(url);
    if (!html) return;
    const ld = jsonLdEvents(html).concat();
    let title = (html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1];
    title = clean(title || "", 140).replace(/^Фильм\s+/, "").replace(/\s*\(\d{4}\)$/, "").replace(/\s*[—–-]\s*расписание.*$/i, "");
    // «Расписание мультфильма в Москве, 12 декабря Кай и Герда…» -> «Кай и Герда…»
    title = title.replace(/^расписание\s+\S+\s+в\s+[^,]+,\s*\d{1,2}\s+\S+\s+/i, "").replace(/^(мульт)?фильм\s+/i, "");
    const crumbs = [...html.matchAll(/"name":"(?:Фильм|Мультфильм|Мультсериал|Аниме) ([^"]+)"/g)];
    if (crumbs.length) title = decode(crumbs[0][1]);
    if (!title) return;
    const image = (html.match(/<meta property="og:image" content="([^"]+)"/) || [])[1] || "";
    const desc = (html.match(/<meta name="description" content="([^"]+)"/) || [])[1] || "";
    const items = html.split('data-test="ITEM"').slice(1);
    for (const it of items) {
      const m = it.match(new RegExp(`ITEM-NAME" href="(/${slug}/cinema/[^"]+/)">([^<]+)<`));
      if (!m) continue;
      const prices = [...it.slice(0, 20000).matchAll(/от\s*([\d\s ]+)\s*₽/g)].map((x) => Number(x[1].replace(/\D/g, ""))).filter((x) => x > 0);
      const name = decode(m[2]);
      const town = (name.match(/\(([^)]+)\)\s*$/) || [])[1];
      const c = town && isKnownCity(town) ? canonCity(town) : city;
      add({ title, category: "movie", city: c, venue: "", date: FILM_DATE, image, description: desc },
        { seller: name.replace(/\s*\([^)]+\)\s*$/, ""), url: "https://www.afisha.ru" + m[1], price: prices.length ? Math.min(...prices) : null, currency: "RUB" });
      n++;
    }
    void ld;
  });
  return n;
}

async function afisha() {
  let cities = await afishaCities();
  // Афиша отдаёт GitHub ~250 городов за 80 минут. Топ-80 городов обходим каждый день,
  // остальные по кругу: каждый день начинаем с нового места, за 2–3 дня обходим все.
  if (!MAX_CITIES && cities.length > 80) {
    const top = cities.slice(0, 80), rest = cities.slice(80);
    const dayN = Math.floor(Date.now() / 86400e3);
    const shift = (dayN * 170) % rest.length;
    cities = top.concat(rest.slice(shift), rest.slice(0, shift));
  }
  if (MAX_CITIES) cities = cities.slice(0, MAX_CITIES);
  log("afisha cities:", cities.length);
  let done = 0;
  // города по очереди пачками, внутри города параллельно
  for (let i = 0; i < cities.length; i += 4) {
    await pmap(cities.slice(i, i + 4), async ([slug, name]) => {
      const n = await afishaCity(slug, name);
      done++;
      if (done % 10 === 0) log(`afisha ${done}/${cities.length} ${name}: ${n}`);
    });
  }
}

// ---------- Кассир.ру ----------
const KASSIR = {
  msk: "Москва", spb: "Санкт-Петербург", ekb: "Екатеринбург", kzn: "Казань", nsk: "Новосибирск", nn: "Нижний Новгород",
  krd: "Краснодар", samara: "Самара", ufa: "Уфа", perm: "Пермь", omsk: "Омск", chel: "Челябинск", krsk: "Красноярск",
  vrn: "Воронеж", rnd: "Ростов-на-Дону", sochi: "Сочи", kgd: "Калининград", tmn: "Тюмень", irk: "Иркутск", tula: "Тула",
  yar: "Ярославль", vlg: "Волгоград", sar: "Саратов", izh: "Ижевск", ulyanovsk: "Ульяновск", vl: "Владивосток", khv: "Хабаровск",
  orenburg: "Оренбург", kemerovo: "Кемерово", barnaul: "Барнаул", tomsk: "Томск", penza: "Пенза", ryazan: "Рязань", lipetsk: "Липецк",
};
const KASSIR_PATHS = { "": "", "bilety-na-koncert": "", "bilety-v-teatr": "theatre", "bilety-na-sportivnye-meropriyatiya": "sport",
  "detskaya-afisha": "kids", "bilety-na-stendap": "standup", "bilety-na-shou": "", "bilety-na-festivali": "", "bilety-na-vystavki": "expo" };
async function kassir() {
  const subs = Object.entries(KASSIR);
  for (let i = 0; i < subs.length; i += 3) await pmap(subs.slice(i, i + 3), async ([sub, city]) => {
    let n = 0;
    await pmap(Object.entries(KASSIR_PATHS), async ([path, hint]) => {
      const html = await get(`https://${sub}.kassir.ru/${path}`, 2);
      for (const e of jsonLdEvents(html)) {
        const date = pickDate(e.startDate, e.endDate);
        if (!date || !e.url || !String(e.url).includes("kassir.ru")) continue;
        add({ title: e.name, category: classify(clean(e.name), hint, clean(e.description || ""), e.location?.name || ""), city, venue: e.location?.name || "", date, image: ldImage(e), description: e.description },
          { seller: "Кассир.ру", url: String(e.url).replace(/[?#].*$/, ""), price: ldPrice(e), currency: "RUB" });
        n++;
      }
    });
    if (n) log("kassir", sub, n);
  });
}

// ---------- Тикетпро (Беларусь) ----------
function nextFlight(html) {
  let d = "";
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g)) { try { d += JSON.parse('"' + m[1] + '"'); } catch {} }
  return d;
}
async function ticketpro() {
  const pages = ["", "ru/collections/novyj-god", "ru/collections/upcoming-events"];
  let n = 0;
  for (const p of pages) {
    const d = nextFlight(await get("https://ticketpro.by/" + p));
    for (const m of d.matchAll(/\{"id":"[0-9a-f-]+","externalId":[^,]*,"slug":"([^"]+)"/g)) {
      let seg = d.slice(m.index, m.index + 6000);
      const nxt = seg.slice(20).search(/\{"id":"[0-9a-f-]+","externalId"/);
      if (nxt > 0) seg = seg.slice(0, nxt + 20);
      const city = (seg.match(/"city":\{[^}]*"name":"([^"]+)"/) || [])[1];
      const venue = (seg.match(/"title":"((?:[^"\\]|\\.)*)","addressLine"/) || [])[1];
      const start = (seg.match(/"startTime":"([^"]+)"/) || [])[1];
      const end = (seg.match(/"endTime":"([^"]+)"/) || [])[1];
      const price = Number((seg.match(/"minPrice":([0-9.]+)/) || [])[1]);
      const tm = seg.match(/"primaryCategory":(?:null|\{[^{}]*\}),"locale":(?:null|"[a-z]+"),"title":"((?:[^"\\]|\\.)*)","description":(null|"((?:[^"\\]|\\.)*)")/) || [];
      const title = [null, tm[1], tm[3] || ""];
      const cover = (seg.match(/"coverS3Key":"([^"]+)"/) || [])[1];
      const date = pickDate(start, end);
      if (!city || !title[1] || !date) continue;
      const t = JSON.parse('"' + title[1] + '"');
      const vname = venue ? JSON.parse('"' + venue + '"') : "";
      if (/kinoplan/.test(m[1]) || /cinema|кинотеатр/i.test(vname)) {
        add({ title: t, category: "movie", city, venue: "", date: FILM_DATE, image: cover ? "https://cdn.ticketpro.by/" + encodeURI(cover) : "", description: "" },
          { seller: vname || "Тикетпро", url: "https://ticketpro.by/ru/event/" + m[1], price: price > 0 ? price : null, currency: "BYN" });
        n++; continue;
      }
      add({ title: t, category: classify(t, "", JSON.parse('"' + (title[2] || "") + '"'), venue ? JSON.parse('"' + venue + '"') : ""), city, venue: venue ? JSON.parse('"' + venue + '"') : "", date,
        image: cover ? "https://cdn.ticketpro.by/" + encodeURI(cover) : "", description: JSON.parse('"' + (title[2] || "") + '"') },
        { seller: "Тикетпро", url: "https://ticketpro.by/ru/event/" + m[1], price: price > 0 ? price : null, currency: "BYN" });
      n++;
    }
  }
  log("ticketpro", n);
}

// ---------- BezKassira (Беларусь) ----------
const BK_HINT = (path) => /teatry\/childrens|dlya_detey/.test(path) ? "kids" : /teatry/.test(path) ? "theatre" : /exhibition/.test(path) ? "expo"
  : /humor/.test(path) ? "standup" : /sport/.test(path) ? "sport" : /biznes/.test(path) ? "business" : /it_i_internet/.test(path) ? "it"
  : /party/.test(path) ? "party" : /education|psihologiya/.test(path) ? "lecture" : /kino/.test(path) ? "filmfest" : "";
async function bezkassira() {
  const home = await get("https://bezkassira.by/");
  const paths = [...new Set([...home.matchAll(/https:\/\/bezkassira\.by\/events\/([a-z_/-]+)\//g)].map((m) => m[1]))]
    .filter((p) => !/online|sertifikat|krasota|ekskursii/.test(p));
  let n = 0;
  const handle = (html, hint) => {
    for (const e of jsonLdEvents(html)) {
      const date = pickDate(e.startDate, e.endDate);
      const addr = e.location?.address;
      const city = typeof addr === "object" ? addr.addressLocality : "";
      if (!date || !e.url || !city || /онлайн/i.test(city)) continue;
      if (hint === "filmfest" && /кино|cinema|синема/i.test(e.location?.name || "")) {
        // сеансы фильмов в кинотеатрах: в общий список фильма, продавец = кинотеатр
        add({ title: e.name, category: "movie", city, venue: "", date: FILM_DATE, image: ldImage(e), description: e.description },
          { seller: e.location.name, url: String(e.url), price: ldPrice(e), currency: "BYN" });
        n++; continue;
      }
      const cat = hint === "filmfest" ? "filmfest" : classify(clean(e.name), hint, clean(e.description || ""), e.location?.name || "");
      add({ title: e.name, category: cat, city, venue: e.location?.name || "", date, image: ldImage(e), description: e.description },
        { seller: "BezKassira", url: String(e.url), price: ldPrice(e), currency: "BYN" });
      n++;
    }
  };
  handle(home, "");
  await pmap(paths, async (p) => {
    for (let page = 1; page <= 3; page++) {
      const html = await get(`https://bezkassira.by/events/${p}/` + (page > 1 ? `?page=${page}` : ""), 2);
      if (!html) break;
      const before = n; handle(html, BK_HINT(p));
      if (n === before) break;
    }
  });
  log("bezkassira", n);
}

// ---------- afisha.me: кино Минска по кинотеатрам ----------
async function afishaMe() {
  const list = await get("https://afisha.me/film/");
  const films = [...new Set([...list.matchAll(/href="(https:\/\/afisha\.me\/film\/[a-z0-9_-]+\/)"/g)].map((m) => m[1]))].slice(0, 60);
  let n = 0;
  await pmap(films, async (url) => {
    const html = await get(url);
    if (!html) return;
    const title = clean((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1] || "", 140);
    if (!title) return;
    const image = (html.match(/<meta property="og:image" content="([^"]+)"/) || [])[1] || "";
    const desc = (html.match(/<meta (?:name|property)="(?:og:)?description" content="([^"]+)"/) || [])[1] || "";
    for (const block of html.split('class="a-event-item').slice(1)) {
      const m = block.match(/<a href="([^"]+)" class="header__link"[\s\S]*?<span itemprop="name">([^<]+)<\/span>/);
      if (!m) continue;
      const prices = [...block.matchAll(/data-price="\s*от\s*([\d.,]+)\s*руб/g)].map((x) => Number(x[1].replace(",", ".")));
      add({ title, category: "movie", city: "Минск", venue: "", date: FILM_DATE, image, description: desc },
        { seller: decode(m[2]).trim(), url: m[1], price: prices.length ? Math.min(...prices) : null, currency: "BYN" });
      n++;
    }
  });
  log("afisha.me", n);
}

// ---------- Киноафиша Беларуси: все кинотеатры всех городов РБ ----------
// Город -> список кинотеатров -> расписание кинотеатра на 3–4 дня. По каждому фильму одна кнопка
// на кинотеатр (ссылка на расписание с покупкой билетов) и минимальная цена за эти дни.
async function kinoafishaBY() {
  const KA = "https://by.kinoafisha.info";
  const html = await get(KA + "/cities/");
  const cities = new Map();
  for (const m of html.matchAll(/href="https:\/\/by\.kinoafisha\.info\/([a-z_-]+)\/"[^>]*>([^<]{2,40})</g)) {
    const name = decode(m[2]).trim();
    if (["cities", "releases", "en"].includes(m[1]) || /киноафиша|все города|премьеры/i.test(name) || cities.has(m[1])) continue;
    cities.set(m[1], name);
  }
  let cinemas = 0, n = 0;
  await pmap([...cities], async ([slug, cityName]) => {
    const list = await get(`${KA}/${slug}/cinema/`);
    const cs = new Map();
    for (const m of list.matchAll(new RegExp(`href="https://by\\.kinoafisha\\.info/${slug}/cinema/(\\d+)/"[^>]*class="cinemaList_name"[^>]*>([^<]+)<`, "g")))
      cs.set(m[1], decode(m[2]).trim());
    await pmap([...cs], async ([id, cname]) => {
      const url = `${KA}/${slug}/cinema/${id}/schedule/`;
      const page = await get(url);
      if (!page) return;
      cinemas++;
      const films = new Map();
      for (const it of page.split('class="showtimes_item"').slice(1)) {
        const m = it.match(/class="showtimesMovie_name" href="[^"]*\/movies\/(\d+)\/">([^<]+)</);
        if (!m) continue;
        const f = films.get(m[1]) || { title: decode(m[2]).trim(), prices: [], image: "", genre: "" };
        f.image ||= (it.match(/<img class="picture_image"[^>]*src="([^"]+)"/) || [])[1] || "";
        f.genre ||= clean((it.match(/showtimesMovie_categories">([^<]*)</) || [])[1] || "");
        for (const p of it.matchAll(/session_price">\s*(?:от\s*)?([\d.,]+)/g)) f.prices.push(Number(p[1].replace(",", ".")));
        films.set(m[1], f);
      }
      const seller = /кино|cinema|театр|зал/i.test(cname) ? cname : "Кинотеатр " + cname;
      for (const f of films.values()) {
        const ps = f.prices.filter((x) => x > 0);
        add({ title: f.title, category: "movie", city: cityName, venue: "", date: FILM_DATE, image: f.image, description: f.genre },
          { seller, url, price: ps.length ? Math.min(...ps) : null, currency: "BYN" });
        n++;
      }
    });
  });
  log(`kinoafisha.by ${cities.size} cities, ${cinemas} cinemas, ${n} film offers`);
}

// ---------- 24afisha: события, где можно выбрать место (заявка на место в приложении) ----------
// Разделы городов из карты сайта. Кино: одна ссылка на фильм в городе. Остальное: событие на каждую дату
// с площадкой. Хвост ссылки #p<событие>-c<город> нужен воркеру (src/seats.js), покупателю он не мешает.
// Порядок разделов = приоритет: событие бывает сразу в «Театре», «Детям» и «Новом году», берём первый.
const A24_HINT = { kino: "movie", puppettheatre: "kids", batleika: "kids", theatre: "theatre", bolshoj: "theatre", gorkogo: "theatre",
  moltheatre: "theatre", bresttheatre: "theatre", gomeldrama: "theatre", slonimteatr: "theatre", sport: "sport", vistavki: "expo", circus: "",
  concert: "", festival: "", "kz-minsk": "", domoficerov: "", belgosfilarmoniya: "", vitebskayafilarmoniya: "", "centr-kulturi-vitebsk": "",
  kids: "kids", "novogodnie-prazdniki": "kids" };
const A24_API = "https://abws.bycard.by/api/v4/public/";
const A24_RANK = Object.keys(A24_HINT);
// На странице раздела только 24 события, остальные видны на страницах по дням (/ДДММГГГГ): кино и «Детям» на
// неделю вперёд, театры и концерты на два месяца.
function a24Soon(cat, d) {
  const days = (Date.parse(`${d.slice(5)}-${d.slice(3, 5)}-${d.slice(1, 3)}`) - Date.parse(TODAY)) / 86400e3;
  return days >= 0 && days <= (/^(kino|kids|novogodnie-prazdniki)$/.test(cat) ? 7 : 60);
}
async function afisha24() {
  const map = await get("https://24afisha.by/sitemaps/categoriesChunk1.xml");
  const pages = [...map.matchAll(/<loc>https:\/\/24afisha\.by\/ru\/([a-z0-9_-]+)\/events\/([a-z0-9_-]+)(\/\d{8})?</g)]
    .map((m) => ({ city: m[1], cat: m[2], day: m[3] || "" })).filter((p) => p.cat in A24_HINT && (!p.day || a24Soon(p.cat, p.day)));
  const found = new Map();
  await pmap(pages, async (p) => {
    const html = await get(`https://24afisha.by/ru/${p.city}/events/${p.cat}${p.day}`, 2);
    if (!html) return;
    let d = null;
    try { d = nuxtList(html); } catch {}
    if (!d || !d.city) return;
    for (const it of d.items || []) {
      const key = p.city + "/" + it?.id;
      const rank = A24_RANK.indexOf(p.cat);
      if (!it?.slug || !it.onSale || found.get(key)?.rank <= rank) continue;
      found.set(key, { ...it, rank, city: p.city, cityId: d.city.id, cityName: d.city.name, hint: it.type?.slug === "kino" ? "movie" : A24_HINT[p.cat] });
    }
  });
  // Раздел кассы точнее догадки по названию: балет «Спартак» — это театр, а не футбол.
  let n = 0;
  await pmap([...found.values()], async (it) => {
    const url = `https://24afisha.by/ru/${it.city}/event/${it.slug}#p${it.id}-c${it.cityId}`;
    const image = it.image?.url ? "https://abws.bycard.by" + it.image.url : "";
    const offer = { seller: "24afisha", url, price: it.minPriceMinor > 0 ? it.minPriceMinor / 100 : null, currency: "BYN" };
    if (it.hint === "movie") { add({ title: it.name, category: "movie", city: it.cityName, venue: "", date: FILM_DATE, image, description: "" }, offer); n++; return; }
    let j = null;
    try { j = JSON.parse(await get(`${A24_API}schedule/performance/${it.id}?lang=ru&city=${it.cityId}`, 2)); } catch {}
    if (!j) return;
    const text = j.performances?.[it.id]?.shortDescription || "";
    const days = new Map();
    for (const s of j.sessions || []) if (s.sellable && !days.has(day(s.startsAt))) days.set(day(s.startsAt), s);
    for (const [date, s] of [...days].slice(0, 12)) {
      const venue = j.venues?.[s.venueId]?.name || "";
      add({ title: it.name, category: it.hint || classify(clean(it.name), "", clean(text), venue), city: it.cityName, venue, date, image, description: text }, offer);
      n++;
    }
  });
  log(`24afisha ${pages.length} pages, ${found.size} events, ${n} offers`);
}
// Список событий на странице 24afisha (Nuxt): __NUXT_DATA__ — массив, где значения ссылаются друг на друга по номеру.
function nuxtList(html) {
  const a = html.indexOf('id="__NUXT_DATA__"');
  if (a < 0) return null;
  const from = html.indexOf(">", a) + 1;
  const d = JSON.parse(html.slice(from, html.indexOf("</script>", from)));
  const val = (i, depth = 0) => {
    if (!Number.isInteger(i) || i < 0 || i >= d.length || depth > 6) return null;
    const v = d[i];
    if (Array.isArray(v)) return typeof v[0] === "string" ? val(v[1], depth + 1) : v.map((x) => val(x, depth + 1));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, val(x, depth + 1)]));
    return v;
  };
  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
  const list = d.find((v) => isObj(v) && "paging" in v && "items" in v);
  const city = d.find((v) => isObj(v) && "currentCity" in v);
  return { items: list ? val(list.items) : [], city: city ? val(city.currentCity) : null };
}

const SOURCES = { afisha, kassir, ticketpro, bezkassira, afishame: afishaMe, kinoafisha: kinoafishaBY, afisha24 };

const t0 = Date.now();
await pmap(Object.entries(SOURCES).filter(([k]) => !ONLY || ONLY.includes(k)), async ([k, fn]) => {
  try { await fn(); } catch (e) { log("source failed", k, e.stack); }
});
const list = [...events.values()].filter((e) => e.offers.length);
for (const e of list) e.offers.sort((a, b) => (a.price == null) - (b.price == null) || (a.price ?? 0) - (b.price ?? 0));
writeFileSync(OUT, JSON.stringify({ generated: new Date().toISOString(), today: TODAY, events: list }));
const byCat = {}; for (const e of list) byCat[e.category] = (byCat[e.category] || 0) + 1;
log(`done in ${Math.round((Date.now() - t0) / 1000)}s: ${list.length} events, ${new Set(list.map((e) => e.city)).size} cities, ${requests} requests, ${failures} failed`);
log(JSON.stringify(byCat));
for (const [host, h] of hosts) log(`host ${host}: ok ${h.ok}, errors ${h.fail}, avg ${h.ok ? Math.round(h.ms / h.ok) : 0} ms`);
if (skipped) log(`skipped ${skipped} requests (deadline or broken host)`);
