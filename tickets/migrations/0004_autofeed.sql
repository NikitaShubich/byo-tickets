-- Автосбор афиши (scraper/ + /api/ingest): события из сборщика хранят всех продавцов в offers_json
-- (одна строка на событие = меньше записей в D1), ищутся по городу через индекс.
ALTER TABLE events ADD COLUMN ext_key TEXT;        -- ключ сборщика; NULL = событие добавлено вручную
ALTER TABLE events ADD COLUMN hash TEXT;           -- отпечаток данных: если не изменилось, не перезаписываем
ALTER TABLE events ADD COLUMN city_key TEXT;       -- город в нижнем регистре, ё -> е
ALTER TABLE events ADD COLUMN search TEXT;         -- название + площадка в нижнем регистре для поиска
ALTER TABLE events ADD COLUMN offers_json TEXT;    -- [{seller,url,price,currency}], дешёвые первыми
ALTER TABLE events ADD COLUMN clicks INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS events_ext ON events(ext_key);
CREATE INDEX IF NOT EXISTS events_city_date ON events(city_key, date);
DROP INDEX IF EXISTS events_date;
