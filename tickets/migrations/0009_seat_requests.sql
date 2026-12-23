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
