-- Модерация барахолки для App Store / Google Play: жалобы на лоты и блокировка продавцов.
-- Лот с 3+ жалобами получает status = 'hidden' (не виден в барахолке, админ решает в боте).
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
