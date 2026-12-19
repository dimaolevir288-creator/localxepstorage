---
name: "hosting-render-and-layout"
description: "Hosting Render (dashboard.render.com); repo layout shop/, Root Directory, git push from local clone works"
type: reference
lastUpdated: 2026-12-17T22:08
lastRecall: 2026-12-17T22:02
---

Хостинг проекта MyPluginShop — **Render**: https://dashboard.render.com (не Layero; Layero был раньше и больше не используется).

- Исходники: GitHub-репозиторий `dimaolevir288-creator/localxepstorage`, ветка `main`.
- Render клонирует в `/opt/render/project/src`; сборка по умолчанию `yarn`, запуск `yarn start`.
- **Важно:** `package.json` лежит в `shop/`, поэтому без настройки Root Directory сборка падает с `error Couldn't find a package.json file in "/opt/render/project/src"`. Лечится либо Root Directory = `shop` (Settings → Build & Deploy → Root Directory; build `npm ci` или `npm install`, start `npm start`), либо корневым `package.json` со скриптами, которые ставят зависимости в `shop/` и запускают `node shop/server/index.js`.
- Порт: Render передаёт `PORT`, сервер слушает `0.0.0.0` — подходит.
- Переменные окружения задаются в дашборде Render (файлы `.env` в `.gitignore` не попадают в репозиторий): `BASE_URL`, `SESSION_SECRET`, `YANDEX_ID_CLIENT_ID`, `YANDEX_ID_CLIENT_SECRET`, `YANDEX_ID_REDIRECT_URI`, `YOOKASSA_*` и т.п.
- Старый адрес Layero `https://localxepstore.layero.app` ещё прописан в коде как дефолтный `BASE_URL` и в `shop/instance/.env`/`shop/.env.example`.

Структура репозитория: сайт целиком в `shop/` — `shop/server/{index.js,db.js,storage.js,scanner.js}`, `shop/index.html`, `shop/product.html`, `shop/auth-required.html`, `shop/css`, `shop/img`, `shop/js`, `shop/package.json`, `shop/.env.example`. Все пути в коде относительные от `__dirname` (`path.join(__dirname,'..')` = `shop`).

Второго приложения (`dbservice`) нет — удалено вместе с внешней БД; данные живут в памяти процесса.

## Работа через GitHub (подтверждено)

Локальная папка `C:\Progects\MyPluginShop` связана с `https://github.com/dimaolevir288-creator/localxepstorage.git` (ветка `main`); `git push origin main` из терминала проходит без ввода пароля (креденшелы закешированы в Windows Credential Manager), поэтому изменения можно коммитить и пушить напрямую — Render деплоит по push.

Добавлено в корень репозитория: `package.json` (postinstall/build → `npm --prefix shop install --omit=dev`, start → `node shop/server/index.js`). В `shop/server/index.js` `BASE_URL` по умолчанию берётся из `RENDER_EXTERNAL_HOSTNAME` (fallback — `https://localxepstorage.gikon128.workers.dev`, который пользователь прописал сам).

Полезно: в репозитории есть `.gitattributes`/`.editorconfig` (untracked, с `* text=auto`); при коммите с Windows-креденшелов checkout даёт CRLF, поэтому в `git status` файлы могут выглядеть «изменёнными» — это только переводы строк.
