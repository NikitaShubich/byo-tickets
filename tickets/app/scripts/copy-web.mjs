// Копирует интерфейс из ../public в www/ для Capacitor и подставляет адрес API.
// API_URL — сайт с воркером byo-tickets (после покупки домена: свой домен).
import { cpSync, rmSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const src = join(root, "..", "public");
const out = join(root, "www");
const api = (process.env.API_URL || "https://byo-tickets.byo-bot.workers.dev").replace(/\/+$/, "");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
// Документы, PWA-воркер и офлайн-страница в приложении не нужны: документы открываем на сайте.
const skip = new Set(["sw.js", "offline.html", "privacy.html", "terms.html", "support.html", "legal", "og.png"]);
cpSync(src, out, { recursive: true, filter: (p) => !skip.has(p.slice(src.length + 1).split(/[\\/]/)[0]) });

const index = join(out, "index.html");
let html = readFileSync(index, "utf8");
html = html.replace("<head>", `<head>\n<script>window.BYO_API = ${JSON.stringify(api)};</script>`);
// Пути вида /cities.js в приложении должны быть относительными.
html = html.replace(/(src|href)="\/(?!\/)/g, '$1="./');
writeFileSync(index, html);
console.log("www/ готов, API:", api);
