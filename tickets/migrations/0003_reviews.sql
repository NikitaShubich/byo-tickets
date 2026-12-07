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
