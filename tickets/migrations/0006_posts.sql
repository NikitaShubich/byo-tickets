-- Посты в канал о событиях: чтобы не повторять одно событие чаще раза в 30 дней.
CREATE TABLE IF NOT EXISTS channel_posts (
  event_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  posted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS channel_posts_event ON channel_posts(event_id, posted_at);
