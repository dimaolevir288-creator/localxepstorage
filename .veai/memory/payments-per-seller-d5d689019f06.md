---
name: "payments-per-seller"
description: "MyPluginShop оплата: реквизиты продавца (ЮKassa/Альфа), ручной СБП-перевод с квитанцией, значок проверенного продавца"
type: project
lastUpdated: 2026-12-18T16:56
lastRecall: 2026-12-18T16:53
---

Оплата товаров в MyPluginShop — **реквизитами продавца, деньги идут мимо площадки**. Владелец сайта не хочет получать доход (самозанятость: посредничество запрещено) — платёж создаётся в эквайринге продавца, сайт лишь проверяет статус и выдаёт товар.

Как устроено (`shop/server/index.js`):
- Продавец в личном кабинете (`shop/account.html`) заполняет «Реквизиты для приёма оплат»: провайдер (`yookassa` или `alfa`), `shopId` + секретный ключ ЮKassa, либо `userName` + пароль Альфы + контур (`gateway`); сохраняется через `POST /api/account/payout`, поле `payment`, секреты в ответах `publicUser` не возвращаются (только флаг `hasSecret`).
- `POST /api/products/:id/purchase`: берёт реквизиты продавца (product.seller_id), создаёт платёж (`capture: true` для ЮKassa; `register.do` для Альфы), запоминает заказ в `pendingPayments` (userId → {provider, paymentId, productId, sellerId}), возвращает `confirmationUrl` (страница банка/ЮKassa).
- Подтверждение: `GET /api/payments/status` (алиас `/api/payments/yookassa/status`) и вебхуки `/api/payments/yookassa/webhook`, `/api/payments/alfabank/callback`; `confirmDirectPayment` перепроверяет платёж API-запросом и при успехе вызывает `store.recordDirectPayment(paymentId, productId, buyerId, paidAmount)`.
- `recordDirectPayment` идемпотентна, **создаёт только покупку** (доступ к файлу), баланс покупателя не списывается, продавцу на баланс не начисляется. Комиссия площадки не удерживается.
- Глобальные `ALFA_*` / `YOOKASSA_*` в окружении больше не используются для создания платежей.

**Второй способ — ручной перевод по СБП (только телефон):**
- Продавец в `shop/account.html` ставит телефон СБП: модалка «Номер для перевода по СБП» → `POST /api/account/payout-details {phone}` (нормализуется `normalizePhone`, 11 цифр, `7...`). Номер карты и настройка «карты для вывода» из кабинета **удалены** (маршрут `/api/account/payout-card`, `payoutCard` в `publicUser`, `setPayoutCard` в `db.js` убраны, dead-код карты вычищен из `index.html`/`account.html`); поле `payout_card` в данных осталось только для старых записей и `createWithdrawal`.
- `GET /api/products/:id` отдаёт `manual: { available, phone, request }` (только при наличии телефона) и `onlinePayment/onlineProvider` (при наличии ключей эквайринга).
- `POST /api/products/:id/manual-payment` (multer `screenshot` + `receipt`): **квитанция обязательна**, скриншот — нет; сверяются телефон получателя (`recipientMatches`) и сумма (`amount` == price), иначе 400 `recipient_mismatch` / `amount_mismatch`.
- Заявки: `GET /api/manual-payments`, `POST /api/manual-payments/:id/confirm|reject`; подтверждение создаёт покупку.
- Значок «Проверенный продавец» (синяя галочка в каталоге и на странице товара): флаг `seller_verified`/`sellerVerified` = у продавца подключены свои ключи ЮKassa/Альфа (подключение возможно только со статусом самозанятого/ИП).

**Why:** владелец — самозанятый в Альфа-Банке, НПД не допускает агентскую схему; приём денег на свой эквайринг = доход со всей суммы (4/6%) + комиссия банка. Поэтому платёж создаётся в эквайринге продавца, а деньги на баланс площадки не приходят.

**How to apply:** при доработках оплаты держать реквизиты на уровне продавца (не возвращать секреты в API), сохранять идемпотентность выдачи; бесплатные товары по-прежнему через `/api/products/:id/download`.

