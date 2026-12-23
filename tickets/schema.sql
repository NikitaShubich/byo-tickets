-- BYO Tickets: схема базы D1 для новой базы (уже включает migrations/*).
-- Применить: npx wrangler d1 execute byo-tickets --remote --file=schema.sql
CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT NOT NULL,
  category    TEXT NOT NULL,
  city        TEXT NOT NULL,
  venue       TEXT NOT NULL DEFAULT '',
  date        TEXT NOT NULL,              -- YYYY-MM-DD
  image       TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  promoted_until TEXT NOT NULL DEFAULT '',   -- «Рекомендуем» до этой даты (YYYY-MM-DD)
  created_at  INTEGER NOT NULL,
  ext_key     TEXT,                       -- ключ автосбора (scraper/); NULL = добавлено вручную
  hash        TEXT,                       -- отпечаток данных автосбора
  city_key    TEXT,                       -- город в нижнем регистре, ё -> е
  search      TEXT,                       -- название + площадка в нижнем регистре
  offers_json TEXT,                       -- продавцы автосбора [{seller,url,price,currency}]
  clicks      INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS events_ext ON events(ext_key);
CREATE INDEX IF NOT EXISTS events_city_date ON events(city_key, date);

-- Где купить: продавец, цена «от», ссылка (партнёрская, если есть)
CREATE TABLE IF NOT EXISTS offers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id   INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  seller     TEXT NOT NULL,
  url        TEXT NOT NULL,
  price_from REAL,
  currency   TEXT NOT NULL DEFAULT 'BYN',
  clicks     INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS offers_event ON offers(event_id);

-- Барахолка: лоты пользователей
CREATE TABLE IF NOT EXISTS lots (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  username   TEXT NOT NULL,
  title      TEXT NOT NULL,
  city       TEXT NOT NULL DEFAULT '',
  date       TEXT NOT NULL DEFAULT '',
  price      REAL NOT NULL,
  face       REAL,                         -- номинал
  currency   TEXT NOT NULL DEFAULT 'BYN',
  qty        INTEGER NOT NULL DEFAULT 1,
  note       TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'active', -- active | sold
  boosted_until   INTEGER NOT NULL DEFAULT 0,  -- поднят наверх до (ms)
  highlight_until INTEGER NOT NULL DEFAULT 0,  -- выделен цветом до (ms)
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS lots_status ON lots(status, created_at);
CREATE INDEX IF NOT EXISTS lots_user ON lots(user_id);

-- Покупки за Telegram Stars
CREATE TABLE IF NOT EXISTS purchases (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  item       TEXT NOT NULL,        -- theme:<id> | boost:<lotId> | highlight:<lotId>
  stars      INTEGER NOT NULL,
  charge_id  TEXT NOT NULL UNIQUE, -- telegram_payment_charge_id
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS purchases_user ON purchases(user_id);
-- Рейтинг продавцов барахолки: оценка 1–5 + отзыв, один отзыв на пару (продавец, автор).
CREATE TABLE IF NOT EXISTS reviews (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  seller_id       INTEGER NOT NULL,
  author_id       INTEGER NOT NULL,
  author_username TEXT NOT NULL DEFAULT '',
  stars           INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
  text            TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL,
  UNIQUE (seller_id, author_id)
);
CREATE INDEX IF NOT EXISTS reviews_seller ON reviews(seller_id, created_at);

-- Поддержка: обращения пользователей и ответы администраторов (одна лента на пользователя).
CREATE TABLE IF NOT EXISTS support (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  username TEXT,
  from_admin INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS support_user ON support(user_id, id);

-- Посты в канал о событиях: чтобы не повторять одно событие чаще раза в 30 дней.
CREATE TABLE IF NOT EXISTS channel_posts (
  event_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  posted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS channel_posts_event ON channel_posts(event_id, posted_at);
-- Рефералка: кто пришёл в BYO Tickets и по чьей ссылке. Один пользователь = одна строка.
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,          -- Telegram id
  username      TEXT,
  first_seen    INTEGER NOT NULL,
  ref_by        INTEGER,                      -- кто пригласил (Telegram id), NULL = пришёл сам
  boost_credits INTEGER NOT NULL DEFAULT 0    -- бесплатные «поднять наверх» за приглашённых друзей
);
CREATE INDEX IF NOT EXISTS users_ref ON users(ref_by);
CREATE TABLE IF NOT EXISTS reports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  lot_id      INTEGER NOT NULL,
  seller_id   INTEGER NOT NULL,
  reporter_id INTEGER NOT NULL,
  reason      TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  UNIQUE (lot_id, reporter_id)
);
CREATE INDEX IF NOT EXISTS reports_lot ON reports(lot_id);
-- Кого пользователь не хочет видеть в барахолке.
CREATE TABLE IF NOT EXISTS blocks (
  user_id    INTEGER NOT NULL,
  blocked_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, blocked_id)
);
-- Заявки на места: бот раз в 15 минут проверяет, не освободились ли места, и пишет пользователю.
CREATE TABLE IF NOT EXISTS seat_requests (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  title      TEXT NOT NULL,
  venue      TEXT NOT NULL DEFAULT '',
  hall       TEXT NOT NULL DEFAULT '',
  starts     TEXT NOT NULL,                  -- ГГГГ-ММ-ДД ЧЧ:ММ, время площадки
  until      INTEGER NOT NULL,               -- конец продаж (ms): дальше не проверяем
  sid        INTEGER NOT NULL,               -- сеанс кассы
  sec        INTEGER NOT NULL,               -- сектор зала
  seats      TEXT NOT NULL,                  -- JSON: номера мест в кассе
  seat_text  TEXT NOT NULL,                  -- «ряд 7, места 6, 7»
  url        TEXT NOT NULL,                  -- ссылка на покупку
  status     TEXT NOT NULL DEFAULT 'active', -- active | found | expired
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS seat_requests_active ON seat_requests(status, until);
CREATE INDEX IF NOT EXISTS seat_requests_user ON seat_requests(user_id, status);
