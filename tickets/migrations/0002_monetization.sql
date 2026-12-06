-- Монетизация: поднятие/выделение лотов, «Рекомендуем», клики по партнёрским ссылкам, покупки за Stars.
ALTER TABLE lots ADD COLUMN boosted_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lots ADD COLUMN highlight_until INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN promoted_until TEXT NOT NULL DEFAULT '';
ALTER TABLE offers ADD COLUMN clicks INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS purchases (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  item       TEXT NOT NULL,        -- theme:<id> | boost:<lotId> | highlight:<lotId>
  stars      INTEGER NOT NULL,
  charge_id  TEXT NOT NULL UNIQUE, -- telegram_payment_charge_id
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS purchases_user ON purchases(user_id);
