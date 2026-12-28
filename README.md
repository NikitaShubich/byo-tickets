# BYO Tickets

Афиша и сравнение цен на билеты по России и Беларуси: Telegram mini-app [@byoticketsbot](https://t.me/byoticketsbot), сайт и Android-приложение.

- [`tickets/`](tickets/README.md): воркер Cloudflare, интерфейс, база, сборщик афиши.
- [`tickets/app/`](tickets/app/README.md): Android-приложение (Capacitor).
- `.github/workflows/`: ежедневный сбор афиши и сборка Android.

Репозиторий открытый: не добавляйте сюда токены и пароли. `BOT_TOKEN` хранится в секретах Cloudflare.

Выкладка: Cloudflare Workers Builds сам разворачивает воркер `byo-tickets` из папки `tickets/` при каждом пуше в `main`.
