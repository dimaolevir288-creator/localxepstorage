---
name: "store-postgres-gzip-snapshot"
description: "shop/server/db.js: memory state persisted to Postgres as gzip-JSON snapshot (store_state) + gzip files (store_files)"
type: project
lastUpdated: 2026-12-17T23:24
lastRecall: 2026-12-17T23:36
---

# Хранилище магазина: память + сжатый снимок в PostgreSQL

Рабочая копия данных сайта — в памяти процесса (`shop/server/db.js`: Map/массивы), откуда её читают все функции (`listProducts`, `getUser`, `recordDirectPayment` и т.д.).

Если задан `DATABASE_URL` (Neon и т.п.), состояние сохраняется в PostgreSQL **в сжатом виде**:
- таблица `store_state (id=1, data bytea)` — `gzip(JSON)` снимок: settings, users, products (без файлов, только ключи `file_key`/`image_key`), purchases, transactions, payments, withdrawals, счётчики;
- таблица `store_files (key, data bytea)` — файлы ресурсов и обложки, тоже `gzip`; ключи `product:<id>:file` / `product:<id>:image`.

Запись — отложенная (debounce 1 с, `scheduleSave()` вызывается в мутаторах) + раз в минуту + `flushState()` на SIGTERM/SIGINT. Загрузка — в `init()`, который вызывается в `main()` до `app.listen`.

Драйвер `pg` подключается лениво (`require('pg')` в `init()`); если `DATABASE_URL` нет или пакета нет — работаем только в памяти, сайт не падает.

**Why:** Render Free стирает диск при деплое/засыпании (46 ч простоя), а бесплатная внешняя Postgres (Neon, 0.5 ГБ) не вместит файлы; сжатие JSON даёт ~5–10x экономии на метаданных.

**How to apply:** добавляя новое поле/сущность в хранилище — не забудь включить её в `snapshot()`/`restore()` и вызвать `scheduleSave()` после изменения; крупные бинарники класть в `putStoredFile`, а не в снимок.
