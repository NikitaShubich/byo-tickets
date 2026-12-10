// Отправляет events.json в воркер: POST /api/ingest пачками, потом /api/ingest/finish.
// В GitHub Actions вход по OIDC-токену (permissions: id-token: write), секреты не нужны.
//   node upload.mjs events.json https://byo-tickets.byo-bot.workers.dev
// Локально: INGEST_TOKEN=<INGEST_TEST_TOKEN из .dev.vars> node upload.mjs events.json http://localhost:8787
import { readFileSync } from "node:fs";

const [file = "events.json", base = process.env.INGEST_URL || "https://byo-tickets.byo-bot.workers.dev"] = process.argv.slice(2);
const CHUNK = 150;

async function token() {
  if (process.env.INGEST_TOKEN) return process.env.INGEST_TOKEN;
  const { ACTIONS_ID_TOKEN_REQUEST_URL: u, ACTIONS_ID_TOKEN_REQUEST_TOKEN: t } = process.env;
  if (!u || !t) throw new Error("Нет OIDC: запускайте в GitHub Actions с permissions id-token: write");
  const r = await fetch(u + "&audience=byo-tickets", { headers: { authorization: "Bearer " + t } });
  return (await r.json()).value;
}
async function post(path, payload) {
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(base + path, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + (await token()) },
        body: JSON.stringify(payload),
      });
      const text = await r.text();
      if (r.ok) return JSON.parse(text);
      if (r.status < 500) throw Object.assign(new Error(`${r.status} ${text}`), { fatal: true });
      throw new Error(`${r.status} ${text.slice(0, 200)}`);
    } catch (e) {
      if (e.fatal || i === 3) throw e;
      await new Promise((r) => setTimeout(r, 3000 * (i + 1)));
    }
  }
}

const { events } = JSON.parse(readFileSync(file, "utf8"));
let written = 0, failed = 0;
for (let i = 0; i < events.length; i += CHUNK) {
  try {
    const r = await post("/api/ingest", { events: events.slice(i, i + CHUNK) });
    written += r.written || 0;
  } catch (e) {
    failed++;
    console.error("chunk", i, e.message);
    if (e.fatal && /401|403/.test(e.message)) process.exit(1);
  }
  if ((i / CHUNK) % 20 === 0) console.error(`${i + CHUNK}/${events.length}, записано ${written}`);
}
const fin = await post("/api/ingest/finish", {});
console.error(`Готово: отправлено ${events.length}, записано/обновлено ${written}, ошибок пачек ${failed}. В базе: ${JSON.stringify(fin)}`);
if (failed) process.exitCode = 1;
