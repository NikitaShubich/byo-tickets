// Заявка на место: сеансы, схема зала и свободные места касс 24afisha.by / bycard.by (одна система).
// Берём их публичный API для виджетов (api/v4/public, открыт для любых сайтов, ответы кэшируются).
// Договора с кассой нет: если доступ закроют, запросы вернут понятную ошибку, а карточка события
// продолжит работать как раньше. Страницу проверки «Verification» не обходим, считаем отказом.

const API = "https://abws.bycard.by/api/v4/public/";
// Сборщик пишет ссылку с хвостом #p<событие>-c<город>: по нему понимаем, что доступны места.
const SEAT_URL = /^https:\/\/24afisha\.by\/ru\/([a-z0-9_-]+)\/event\/([a-z0-9_-]+)#p(\d{1,12})-c(\d{1,6})$/i;
export const MAX_SEATS = 6;
export const SEAT_ID = /^[a-z0-9]{1,40}$/i;

export function seatRef(url) {
  const m = SEAT_URL.exec(url || "");
  return m && { city: m[1], slug: m[2], pid: Number(m[3]), cityId: Number(m[4]) };
}
// Открывает окно кассы сразу на нужном сеансе. Выбрать место заранее касса не даёт.
export const buyUrl = (ref, sid) => `https://24afisha.by/ru/${ref.city}/event/${ref.slug}?sid=${sid}`;

export class SeatError extends Error {}
const memo = new Map(); // путь -> {until, data}; живёт, пока жив воркер
async function load(path, ttl, parse) {
  const now = Date.now(), hit = memo.get(path);
  if (hit && hit.until > now) return hit.data;
  let data;
  try {
    // Касса требует параметры в своём порядке: lang всегда первый.
    const r = await fetch(API + path.replace(/\?|$/, (q) => "?lang=ru" + (q && "&")), { headers: { accept: "application/json" }, signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw new Error("HTTP " + r.status);
    data = parse(await r.json());
  } catch (e) {
    console.error("seats", path, e.message);
    throw new SeatError("Касса сейчас не отвечает. Попробуйте позже или купите билет по обычной ссылке.");
  }
  if (memo.size > 150) memo.clear();
  memo.set(path, { until: now + ttl, data });
  return data;
}

// ---------- Сеансы события в городе ----------
const PAGES = 8; // по 100 сеансов; у больших премьер дальние даты появятся позже
export async function schedule(ref) {
  const venues = new Map(), sessions = [];
  let cursor = "";
  for (let i = 0; i < PAGES; i++) {
    const p = await load(`schedule/performance/${ref.pid}?city=${ref.cityId}` + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""), 5 * 60e3, (j) => ({
      venues: Object.values(j.venues || {}).map((v) => ({ id: v.id, name: String(v.name || "").replace(/\s+/g, " ").trim(), address: String(v.address || "") })),
      sessions: (j.sessions || []).filter((s) => s.sellable && !s.disabled).map((s) => ({
        sid: s.id, venue: s.venueId, date: s.startsAt.slice(0, 10), time: s.startsAt.slice(11, 16), until: Date.parse(s.stopSaleAt || s.startsAt),
        price: s.prices?.minMinor > 0 ? s.prices.minMinor / 100 : null, tags: (s.tags || []).filter((t) => typeof t === "string").slice(0, 3) })),
      next: j.nextCursor || "",
    }));
    for (const v of p.venues) venues.set(v.id, v);
    sessions.push(...p.sessions);
    cursor = p.next;
    if (!cursor) break;
  }
  const now = Date.now(), live = sessions.filter((s) => s.until > now), used = new Set(live.map((s) => s.venue));
  return { venues: [...venues.values()].filter((v) => used.has(v.id)), sessions: live };
}

// ---------- Зал и места ----------
export async function hall(sid) {
  const [h, a] = await Promise.all([
    load(`sessions/${sid}/hall`, 30 * 60e3, (j) => ({ type: j.type, hall: String(j.hallName || "Зал").slice(0, 80),
      sections: (j.sections || []).filter((s) => s.type === "places").map((s) => ({ id: s.id, name: /[a-zа-яё0-9]/i.test(s.name || "") ? String(s.name).slice(0, 60) : "Зал" })) })),
    load(`sessions/${sid}/availability`, 30e3, (j) => Object.fromEntries((j.sections || []).map((s) => [s.id, { free: s.placesFree || 0, all: s.placesAvailable || 0 }]))),
  ]);
  return { type: h.type, hall: h.hall, sections: h.sections.map((s) => ({ ...s, ...(a[s.id] || { free: 0, all: 0 }) })).filter((s) => s.all) };
}

// Цена обычного билета, а не льготного: школьный и пенсионный нужно подтверждать.
function basePrice(types) {
  const ps = (types || []).filter((t) => t.priceMinor > 0);
  const std = ps.filter((t) => /стандарт|полный|входной|взросл/i.test(t.priceTypeName || ""));
  return ps.length ? Math.max(...(std.length ? std : ps).map((t) => t.priceMinor)) / 100 : null;
}
export function parsePlaces(j) {
  const at = Object.fromEntries((j.schema || []).map((k, i) => [k, i]));
  const price = Object.fromEntries((j.zonePrices || []).map((z) => [z.zoneId, basePrice(z.types)]));
  // В данных кассы x — поперёк рядов, y — вдоль ряда. type 1 — подписи на схеме (буквы «СЦЕНА», номера рядов).
  const seats = [], labels = [];
  for (const s of j.data || []) {
    const x = Number(s[at.y]), y = Number(s[at.x]);
    if (String(s[at.type]) === "0" && s[at.place]) seats.push({ id: String(s[at.id]), row: String(s[at.row] ?? ""), place: String(s[at.place]), x, y,
      free: !!s[at.available] && !s[at.reserved], price: price[s[at.zoneId]] ?? null });
    else if (s[at.row]) labels.push({ t: String(s[at.row]).slice(0, 12), x, y });
  }
  return { seats, labels };
}
export async function places(sid, sec) {
  const h = await hall(sid);
  return load(`sessions/${sid}/places` + (h.type === "sections" ? "?section=" + sec : ""), 15e3, parsePlaces);
}

// ---------- Поиск ----------
const pub = (s) => ({ id: s.id, row: s.row, place: s.place, price: s.price });
const byRow = (seats) => { const m = new Map(); for (const s of seats) (m.get(s.row) || m.set(s.row, []).get(s.row)).push(s); return m; };

// Ближайшие к заявке свободные места: столько же подряд в одном ряду, а если так нет — просто ближайшие.
export function nearest(all, wanted) {
  const n = wanted.length;
  const mid = (g, k) => g.reduce((a, s) => a + s[k], 0) / g.length;
  const cx = mid(wanted, "x"), cy = mid(wanted, "y");
  const dist = (g) => Math.hypot(mid(g, "x") - cx, mid(g, "y") - cy);
  let best = null;
  for (const r of byRow(all).values()) {
    r.sort((a, b) => a.place - b.place);
    for (let i = 0; i + n <= r.length; i++) {
      const g = r.slice(i, i + n);
      if (!g.every((s, j) => s.free && (!j || s.place - g[j - 1].place === 1))) continue;
      const d = dist(g);
      if (!best || d < best.d) best = { d, g };
    }
  }
  if (best) return { seats: best.g, together: true };
  const free = all.filter((s) => s.free).sort((a, b) => dist([a]) - dist([b])).slice(0, n);
  return free.length === n ? { seats: free, together: false } : null;
}

const pick = (all, ids) => ids.map((id) => all.find((s) => s.id === id)).filter(Boolean);
export async function seatsNow(sid, sec, ids) {
  const { seats } = await places(sid, sec);
  const got = pick(seats, ids);
  if (!got.length || got.length !== ids.length) throw new SeatError("Схема зала изменилась. Выберите места ещё раз.");
  return { all: seats, wanted: got };
}

// Проверка заявки. mode: near — места рядом, time — те же места в другое время, only — только эти.
export async function check(ref, { sid, sec, seats, mode }) {
  const { all, wanted } = await seatsNow(sid, sec, seats);
  const res = { free: wanted.every((s) => s.free), wanted: wanted.map((s) => ({ ...pub(s), free: s.free })), alt: null };
  if (res.free || mode === "only") return res;
  if (mode === "time") {
    const [h, day] = await Promise.all([hall(sid), schedule(ref)]);
    const me = day.sessions.find((s) => s.sid === sid);
    const others = me ? day.sessions.filter((s) => s.venue === me.venue && s.date === me.date && s.sid !== sid).slice(0, 8) : [];
    const same = (await Promise.all(others.map((s) => hall(s.sid).then((x) => x.hall === h.hall && x.sections.some((c) => c.id === sec) ? s : null, () => null)))).filter(Boolean).slice(0, 5);
    for (const s of same) {
      const pl = (await places(s.sid, sec).catch(() => ({ seats: [] }))).seats;
      const got = wanted.map((w) => pl.find((p) => p.row === w.row && p.place === w.place && p.free));
      if (got.every(Boolean)) { res.alt = { kind: "time", sid: s.sid, time: s.time, seats: got.map(pub) }; return res; }
    }
  }
  const n = nearest(all, wanted);
  if (n) res.alt = { kind: "near", sid, seats: n.seats.map(pub), together: n.together };
  return res;
}

// «ряд 7, места 6, 7; ряд 8, место 1»
export function seatText(seats) {
  return [...byRow(seats)].map(([r, g]) => `${r ? `ряд ${r}, ` : ""}${g.length > 1 ? "места" : "место"} ` +
    g.map((s) => s.place).sort((a, b) => a - b).join(", ")).join("; ");
}
