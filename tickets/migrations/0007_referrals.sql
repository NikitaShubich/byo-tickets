-- Рефералка: кто пришёл в BYO Tickets и по чьей ссылке. Один пользователь = одна строка.
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,          -- Telegram id
  username      TEXT,
  first_seen    INTEGER NOT NULL,
  ref_by        INTEGER,                      -- кто пригласил (Telegram id), NULL = пришёл сам
  boost_credits INTEGER NOT NULL DEFAULT 0    -- бесплатные «поднять наверх» за приглашённых друзей
);
CREATE INDEX IF NOT EXISTS users_ref ON users(ref_by);
