# BYO Tickets: приложение для Google Play и App Store

Тот же интерфейс, что в Telegram mini-app и на сайте (`tickets/public/index.html`), в оболочке
[Capacitor](https://capacitorjs.com). Код один: правки в `public/` попадают во все версии.

## Как устроено

- `scripts/copy-web.mjs` копирует `../public` в `www/` и подставляет адрес API (`API_URL`,
  по умолчанию `https://byo-tickets.byo-bot.workers.dev`, после покупки домена: свой домен).
- В приложении (`window.Capacitor`) интерфейс ходит в API на сайте, воркер разрешает CORS для
  `capacitor://localhost` и `https://localhost`.
- Платных функций в приложении нет (буст, выделение, платные темы): Stars там не работают, а свои
  оплаты за цифровые функции сторы запрещают. Платят на сайте и в Telegram.
- Папки `android/` и `ios/` не хранятся в репозитории: их создаёт сборка.

## Сборка Android (GitHub Actions)

Actions → «BYO Tickets: Android» → Run workflow. На выходе артефакт с APK для теста на телефоне
и AAB для Google Play. Пока нет ключа подписи, AAB подписан отладочным ключом и в Google Play не
загрузится. Для релиза добавьте секреты репозитория:

| Секрет | Что это |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | keystore в base64 (`base64 -w0 byo.keystore`) |
| `ANDROID_KEYSTORE_PASSWORD` | пароль keystore |
| `ANDROID_KEY_ALIAS` | имя ключа |
| `ANDROID_KEY_PASSWORD` | пароль ключа |

Keystore создаётся один раз и хранится надёжно: без него нельзя выпускать обновления
(или включите Play App Signing, тогда Google хранит ключ подписи, а у нас только ключ загрузки).

## Перед первой публикацией

- [ ] Проверить `appId` в `capacitor.config.json` (`com.byotickets.app`). После первой загрузки в стор его нельзя поменять.
- [ ] Домен: `API_URL`, ссылки на политику (`/privacy`), условия (`/terms`), поддержку (`/support`).
- [ ] Вход в приложении без Telegram (email, Sign in with Apple на iOS): нужен домен и почтовый сервис.
- [ ] Пуши о снижении цен и избранное: нативные функции для правила App Store 4.2.

## Локально

Нужны Node 24+, Android Studio (для iOS: Mac с Xcode).

```bash
cd tickets/app
npm install
npx cap add android        # один раз
npm run android            # копирует интерфейс и открывает Android Studio
```
