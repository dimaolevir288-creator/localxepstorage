// Хранилище данных сайта: рабочая копия — в памяти процесса, а при наличии
// DATABASE_URL состояние (аккаунты, ресурсы, покупки, платежи) сохраняется в
// PostgreSQL в СЖАТОМ виде (gzip + JSON): одна строка в таблице store_state.
// Файлы ресурсов и обложки лежат отдельно в store_files, тоже gzip.
//
// Если DATABASE_URL не задан (или база недоступна) — работаем только в памяти,
// данные пропадают при перезапуске контейнера.

const zlib = require('zlib');

let pool = null; // pg.Pool, если база настроена
let persistenceReady = false;
let saveTimer = null;
let saving = false;
let saveAgain = false;
const fileCache = new Map(); // key -> Buffer (кэш нескольких последних файлов)

const settings = new Map();
const users = new Map(); // id -> user
const products = new Map(); // id -> product
const purchases = []; // { product_id, buyer_id, buyer_name, buyer_email, price, created_at, payment_id }
const transactions = []; // { id, user_id, type, amount, description, created_at }
const payments = new Map(); // id -> payment
const withdrawals = []; // { id, user_id, amount, fee, net, card, fee_card, status, created_at }
const manualPayments = []; // заявки на ручную оплату: скриншот + квитанция

// Статистика посещаемости: просмотры страниц и уникальные посетители
const stats = {
  totalViews: 0,
  viewsByDay: {}, // 'YYYY-MM-DD' -> число просмотров
  visitorIds: new Set(), // учтённые уникальные посетители
};

let transactionId = 0;
let withdrawalId = 0;
let paymentIdCounter = 0;
let manualPaymentId = 0;

// --- служебное -------------------------------------------------------------

function dbConfigured() {
  return Boolean(process.env.DATABASE_URL);
}

function snapshot() {
  return {
    v: 1,
    settings: [...settings.entries()],
    users: [...users.values()],
    // Файлы в снимок не попадают — они лежат в store_files
    products: [...products.values()].map((p) => ({
      ...p,
      file_data: null,
      image_data: null,
    })),
    purchases,
    transactions,
    payments: [...payments.values()],
    withdrawals,
    manualPayments,
    stats: {
      totalViews: stats.totalViews,
      viewsByDay: stats.viewsByDay,
      visitorIds: [...stats.visitorIds],
    },
    counters: { transactionId, withdrawalId, paymentIdCounter, manualPaymentId },
  };
}

function restore(data) {
  settings.clear();
  for (const [k, v] of data.settings || []) settings.set(k, v);

  users.clear();
  for (const u of data.users || []) users.set(u.id, u);

  products.clear();
  for (const p of data.products || []) products.set(p.id, p);

  purchases.length = 0;
  purchases.push(...(data.purchases || []));

  transactions.length = 0;
  transactions.push(...(data.transactions || []));

  payments.clear();
  for (const p of data.payments || []) payments.set(p.id, p);

  withdrawals.length = 0;
  withdrawals.push(...(data.withdrawals || []));

  manualPayments.length = 0;
  manualPayments.push(...(data.manualPayments || []));

  const st = data.stats || {};
  stats.totalViews = Number(st.totalViews) || 0;
  stats.viewsByDay = st.viewsByDay || {};
  stats.visitorIds = new Set(Array.isArray(st.visitorIds) ? st.visitorIds : []);

  const c = data.counters || {};
  transactionId = c.transactionId || 0;
  withdrawalId = c.withdrawalId || 0;
  paymentIdCounter = c.paymentIdCounter || 0;
  manualPaymentId = c.manualPaymentId || 0;
}

function scheduleSave() {
  if (!persistenceReady || saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushState().catch((err) => {
      console.error('[db] не удалось сохранить состояние:', err.message);
    });
  }, 1000);
  if (saveTimer.unref) saveTimer.unref();
}

async function flushState() {
  if (!persistenceReady || !pool) return;
  if (saving) {
    saveAgain = true;
    return;
  }
  saving = true;
  try {
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(snapshot()), 'utf8'));
    await pool.query(
      `INSERT INTO store_state (id, data, updated_at)
       VALUES (1, $1, now())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [gz]
    );
  } finally {
    saving = false;
    if (saveAgain) {
      saveAgain = false;
      scheduleSave();
    }
  }
}

async function putStoredFile(key, buffer) {
  if (!key || !buffer) return;
  fileCache.set(key, buffer);
  if (fileCache.size > 8) fileCache.delete(fileCache.keys().next().value);
  if (!persistenceReady || !pool) return;
  const gz = zlib.gzipSync(buffer);
  await pool.query(
    `INSERT INTO store_files (key, data, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
    [key, gz]
  );
}

async function readStoredFile(key) {
  if (!key) return null;
  if (fileCache.has(key)) return fileCache.get(key);
  if (!persistenceReady || !pool) return null;
  const { rows } = await pool.query('SELECT data FROM store_files WHERE key = $1', [key]);
  if (!rows.length) return null;
  const buf = zlib.gunzipSync(rows[0].data);
  fileCache.set(key, buf);
  if (fileCache.size > 8) fileCache.delete(fileCache.keys().next().value);
  return buf;
}

async function deleteStoredFile(key) {
  if (!key) return;
  fileCache.delete(key);
  if (!persistenceReady || !pool) return;
  await pool.query('DELETE FROM store_files WHERE key = $1', [key]);
}

async function initOnce() {
  if (!dbConfigured()) {
    console.log('[db] DATABASE_URL не задан — данные хранятся в памяти процесса');
    return false;
  }

  let pg;
  try {
    pg = require('pg');
  } catch (err) {
    console.warn('[db] пакет pg не установлен — данные хранятся в памяти процесса');
    return false;
  }

  const url = process.env.DATABASE_URL;
  const isLocal = /localhost|127\.0\.0\.1/.test(url);
  pool = new pg.Pool({
    connectionString: url,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: 4,
    connectionTimeoutMillis: 8000,
    idleTimeoutMillis: 30000,
  });
  pool.on('error', (err) => console.warn('[db] ошибка пула PostgreSQL:', err.message));

  try {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS store_state (
         id integer PRIMARY KEY,
         data bytea NOT NULL,
         updated_at timestamptz NOT NULL DEFAULT now()
       )`
    );
    await pool.query(
      `CREATE TABLE IF NOT EXISTS store_files (
         key text PRIMARY KEY,
         data bytea NOT NULL,
         updated_at timestamptz NOT NULL DEFAULT now()
       )`
    );

    const { rows } = await pool.query('SELECT data FROM store_state WHERE id = 1');
    if (rows.length) {
      restore(JSON.parse(zlib.gunzipSync(rows[0].data).toString('utf8')));
      console.log('[db] состояние загружено из PostgreSQL');
    } else {
      console.log('[db] PostgreSQL подключён, сохранённого состояния нет — старт с чистого листа');
    }

    persistenceReady = true;

    // Страховка: раз в минуту дозаписываем состояние, если что-то менялось
    const timer = setInterval(() => {
      flushState().catch(() => {});
    }, 60000);
    if (timer.unref) timer.unref();

    const shutdown = () => {
      flushState()
        .catch(() => {})
        .finally(() => process.exit(0));
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);

    return true;
  } catch (err) {
    console.error('[db] не удалось подключиться к PostgreSQL:', err.message);
    console.warn('[db] работаем в памяти — данные пропадут при перезапуске');
    pool = null;
    persistenceReady = false;
    return false;
  }
}

async function init() {
  if (!dbConfigured()) {
    console.log('[db] DATABASE_URL не задан — данные хранятся в памяти процесса');
    return false;
  }

  // Neon после паузы «просыпается» — пробуем несколько раз подряд
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const ok = await initOnce();
    if (ok) return true;
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 1500));
  }

  console.warn(
    '[db] база недоступна — пока работаем в памяти, повторяем подключение в фоне каждые 15 с'
  );
  const retry = setInterval(async () => {
    const ok = await initOnce();
    if (ok) {
      clearInterval(retry);
      console.log('[db] подключение к PostgreSQL восстановлено');
    }
  }, 15000);
  if (retry.unref) retry.unref();

  return false;
}

// --- Settings --------------------------------------------------------------

async function getSetting(key) {
  return settings.has(key) ? settings.get(key) : '';
}

async function setSetting(key, value) {
  settings.set(key, value);
  scheduleSave();
  return value;
}

// --- Users -----------------------------------------------------------------

function cloneUser(user) {
  return user ? { ...user } : null;
}

async function ensureUser(profile) {
  if (users.has(profile.id)) return cloneUser(users.get(profile.id));

  const user = {
    id: profile.id,
    provider: profile.provider || '',
    name: profile.name || 'Пользователь',
    email: profile.email || '',
    avatar: profile.avatar || '',
    payout_card: '',
    payout_phone: '',
    // Реквизиты приёма платежей продавца (деньги идут напрямую ему)
    pay_provider: '',
    yk_shop_id: '',
    yk_secret_key: '',
    alfa_login: '',
    alfa_password: '',
    created_at: Date.now(),
  };
  users.set(user.id, user);
  scheduleSave();
  return cloneUser(user);
}

async function getUser(id) {
  return cloneUser(users.get(id));
}

async function setPayoutDetails(userId, details) {
  const user = users.get(userId);
  if (user) {
    if (typeof details.phone === 'string') user.payout_phone = details.phone;
  }
  scheduleSave();
  return cloneUser(users.get(userId));
}

async function setPaymentSettings(userId, settings) {
  const user = users.get(userId);
  if (user) {
    user.pay_provider = settings.pay_provider || '';
    user.yk_shop_id = settings.yk_shop_id || '';
    user.yk_secret_key = settings.yk_secret_key || '';
    user.alfa_login = settings.alfa_login || '';
    user.alfa_password = settings.alfa_password || '';
  }
  scheduleSave();
  return cloneUser(users.get(userId));
}

async function listUsers() {
  return [...users.values()].map(cloneUser);
}

async function setUserName(userId, name) {
  const user = users.get(userId);
  if (user) user.name = name;
  scheduleSave();
  return cloneUser(users.get(userId));
}

function addTransaction(userId, type, amount, description, now = Date.now()) {
  transactionId += 1;
  transactions.push({
    id: transactionId,
    user_id: userId,
    type,
    amount,
    description,
    created_at: now,
  });
}

// --- Products --------------------------------------------------------------

function productSummary(product) {
  const seller = users.get(product.seller_id);
  const sales = purchases.filter((p) => p.product_id === product.id).length;
  return {
    id: product.id,
    seller_id: product.seller_id,
    title: product.title,
    category: product.category,
    price: product.price,
    description: product.description,
    file_name: product.file_name,
    file_size: product.file_size,
    created_at: product.created_at,
    has_image: Boolean(product.image_data || product.image_key),
    sales,
    seller_name: seller ? seller.name : null,
    seller_email: seller ? seller.email || '' : '',
    // «Проверенный продавец»: у продавца подключён свой эквайринг (ЮKassa/Альфа),
    // а его подключение возможно только при статусе самозанятого или ИП.
    seller_verified: Boolean(
      seller &&
        ((seller.yk_shop_id && seller.yk_secret_key) ||
          (seller.alfa_login && seller.alfa_password))
    ),
  };
}

async function listProducts() {
  return [...products.values()]
    .sort((a, b) => b.created_at - a.created_at)
    .map(productSummary);
}

async function getProduct(id) {
  const product = products.get(id);
  return product ? productSummary(product) : null;
}

async function createProduct(product) {
  const hasFile = Boolean(product.fileData);
  const hasImage = Boolean(product.imageData);
  const fileKey = product.fileKey || (hasFile ? `product:${product.id}:file` : '');
  const imageKey = product.imageKey || (hasImage ? `product:${product.id}:image` : '');
  // Если база подключена — файлы держим в store_files (gzip), в памяти остаются только ключи
  const keepInMemory = !persistenceReady;

  products.set(product.id, {
    id: product.id,
    seller_id: product.sellerId,
    title: product.title,
    category: product.category,
    price: product.price,
    description: product.description,
    file_name: product.fileName,
    file_size: product.fileSize,
    file_key: fileKey,
    file_data: keepInMemory ? product.fileData || null : null,
    image_mime: product.imageMime || '',
    image_key: imageKey,
    image_data: keepInMemory ? product.imageData || null : null,
    created_at: product.createdAt,
  });

  if (!keepInMemory) {
    try {
      if (hasFile) await putStoredFile(fileKey, product.fileData);
      if (hasImage) await putStoredFile(imageKey, product.imageData);
    } catch (err) {
      console.error('[db] не удалось сохранить файлы ресурса в базу:', err.message);
    }
  }

  scheduleSave();
  return getProduct(product.id);
}

async function listUserProducts(userId) {
  return [...products.values()]
    .filter((p) => p.seller_id === userId)
    .sort((a, b) => b.created_at - a.created_at)
    .map(productSummary);
}

// Удаление своего ресурса продавцом: убираем товар из каталога,
// заодно чистим его файлы и необработанные заявки на оплату.
async function deleteProduct(productId, userId) {
  const product = products.get(productId);
  if (!product) return { ok: false, error: 'not_found' };
  if (product.seller_id !== userId) return { ok: false, error: 'forbidden' };

  products.delete(productId);

  for (let i = manualPayments.length - 1; i >= 0; i--) {
    const req = manualPayments[i];
    if (req.product_id === productId && req.status === 'pending') {
      manualPayments.splice(i, 1);
    }
  }

  try {
    if (product.file_key) await deleteStoredFile(product.file_key);
    if (product.image_key) await deleteStoredFile(product.image_key);
  } catch (err) {
    console.error('[db] не удалось удалить файлы ресурса:', err.message);
  }

  scheduleSave();
  return { ok: true };
}

async function getProductFile(productId) {
  const product = products.get(productId);
  if (!product) return null;
  let data = product.file_data || null;
  if (!data && product.file_key) {
    try {
      data = await readStoredFile(product.file_key);
    } catch (err) {
      console.error('[db] не удалось прочитать файл ресурса из базы:', err.message);
    }
  }
  return {
    file_name: product.file_name,
    file_size: product.file_size,
    file_key: product.file_key,
    file_data: data,
  };
}

async function getProductImage(productId) {
  const product = products.get(productId);
  if (!product) return null;
  let data = product.image_data || null;
  if (!data && product.image_key) {
    try {
      data = await readStoredFile(product.image_key);
    } catch (err) {
      console.error('[db] не удалось прочитать обложку из базы:', err.message);
    }
  }
  return {
    image_mime: product.image_mime,
    image_key: product.image_key,
    image_data: data,
  };
}

// --- Purchases -------------------------------------------------------------

async function hasPurchase(productId, buyerId) {
  return purchases.some((p) => p.product_id === productId && p.buyer_id === buyerId);
}

async function purchaseProduct(productId, buyerId, paymentId) {
  const product = products.get(productId);
  if (!product) return { error: 'not_found' };
  if (product.seller_id === buyerId) return { error: 'own' };
  if (await hasPurchase(productId, buyerId)) return { error: 'already' };

  const buyer = users.get(buyerId);
  if (!buyer) return { error: 'no_user' };

  const now = Date.now();

  purchases.push({
    product_id: productId,
    buyer_id: buyerId,
    buyer_name: buyer.name,
    buyer_email: buyer.email,
    price: product.price,
    created_at: now,
    payment_id: paymentId || '',
  });

  addTransaction(buyerId, 'purchase', -product.price, `Покупка «${product.title}»`, now);
  addTransaction(product.seller_id, 'sale', product.price, `Продажа «${product.title}»`, now);

  scheduleSave();
  return { ok: true };
}

async function listPurchases(userId) {
  return purchases
    .filter((p) => p.buyer_id === userId)
    .sort((a, b) => b.created_at - a.created_at)
    .map((p, index) => {
      const product = products.get(p.product_id);
      const seller = product ? users.get(product.seller_id) : null;
      return {
        purchase_id: index + 1,
        paid_price: p.price,
        purchased_at: p.created_at,
        id: product ? product.id : p.product_id,
        title: product ? product.title : '',
        category: product ? product.category : '',
        description: product ? product.description : '',
        seller_id: product ? product.seller_id : '',
        file_name: product ? product.file_name : '',
        seller_name: seller ? seller.name : null,
      };
    });
}

async function getPurchasedProduct(productId, buyerId) {
  const product = products.get(productId);
  if (!product) return null;
  if (!(await hasPurchase(productId, buyerId))) return null;
  return productSummary(product);
}

async function listTransactions(userId) {
  return transactions
    .filter((t) => t.user_id === userId)
    .sort((a, b) => b.created_at - a.created_at || b.id - a.id)
    .slice(0, 100)
    .map((t) => ({
      id: t.id,
      type: t.type,
      amount: t.amount,
      description: t.description,
      created_at: t.created_at,
    }));
}

// --- Payments --------------------------------------------------------------

async function createPaymentRecord(id, userId, amount, status) {
  payments.set(id, {
    id,
    user_id: userId,
    amount,
    status,
    credited: false,
    created_at: Date.now(),
  });
  scheduleSave();
  return getPaymentRecord(id);
}

async function getPaymentRecord(id) {
  const payment = payments.get(id);
  return payment ? { ...payment } : null;
}

async function listUserPayments(userId) {
  return [...payments.values()]
    .filter((p) => p.user_id === userId || p.buyer_id === userId)
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, 20)
    .map((p) => ({ ...p }));
}

async function applyPaymentStatus(paymentId, status) {
  const payment = payments.get(paymentId);
  if (!payment) return false;

  payment.status = status;

  if (status === 'succeeded' && !payment.credited) {
    payment.credited = true;
    const user = users.get(payment.user_id);
    if (user) user.balance += payment.amount;
    addTransaction(
      payment.user_id,
      'topup',
      payment.amount,
      'Пополнение баланса через ЮKassa',
      Date.now()
    );
  }

  scheduleSave();
  return true;
}

// Прямой платёж за товар: продавец получает полную сумму без комиссии сайта.
// Идемпотентно: повторный вызов с тем же paymentId (вебхук + опрос статуса)
// ничего не начисляет повторно.
async function recordDirectPayment(paymentId, productId, buyerId, paidAmount) {
  for (const payment of payments.values()) {
    if (payment.payment_id === paymentId) return { ok: true, duplicate: true };
  }
  if (purchases.some((p) => p.product_id === productId && p.buyer_id === buyerId)) {
    return { ok: true, duplicate: true };
  }

  const product = products.get(productId);
  if (!product) return { error: 'product_not_found' };

  const buyer = users.get(buyerId);
  if (!buyer) return { error: 'buyer_not_found' };

  const seller = users.get(product.seller_id);
  const now = Date.now();
  // Сумма, реально оплаченная покупателем (если не передана — цена товара).
  const net = Number.isFinite(paidAmount) && paidAmount > 0 ? paidAmount : product.price;

  paymentIdCounter += 1;
  const recordId = `direct_${paymentIdCounter}`;

  payments.set(recordId, {
    id: recordId,
    payment_id: paymentId,
    product_id: productId,
    buyer_id: buyerId,
    buyer_name: buyer.name,
    buyer_email: buyer.email,
    amount: product.price,
    net,
    seller_id: product.seller_id,
    status: 'succeeded',
    created_at: now,
  });

  // Деньги уже пришли напрямую в эквайринг продавца — баланс сайта не трогаем,
  // только записываем факт продажи в историю.
  if (seller) {
    addTransaction(
      product.seller_id,
      'sale',
      net,
      `Продажа «${product.title}» (оплата напрямую через эквайринг продавца)`,
      now
    );
  }

  // Покупка
  purchases.push({
    product_id: productId,
    buyer_id: buyerId,
    buyer_name: buyer.name,
    buyer_email: buyer.email,
    price: product.price,
    created_at: now,
    payment_id: paymentId,
  });

  addTransaction(buyerId, 'purchase', -product.price, `Покупка «${product.title}»`, now);

  scheduleSave();
  return { ok: true, net };
}

// --- Ручная оплата (перевод по реквизитам + скриншот и квитанция) ------------

function manualPaymentSummary(m) {
  return {
    id: m.id,
    product_id: m.product_id,
    product_title: m.product_title || '',
    seller_id: m.seller_id,
    buyer_id: m.buyer_id,
    buyer_name: m.buyer_name || '',
    buyer_email: m.buyer_email || '',
    price: m.price,
    recipient_typed: m.recipient_typed || '',
    recipient_expected: m.recipient_expected || '',
    amount_typed: m.amount_typed || 0,
    status: m.status,
    reason: m.reason || '',
    created_at: m.created_at,
    decided_at: m.decided_at || 0,
    has_screenshot: Boolean(m.screenshot_data || m.screenshot_key),
    has_receipt: Boolean(m.receipt_data || m.receipt_key),
  };
}

async function createManualPayment(data) {
  manualPaymentId += 1;
  const id = `mp_${manualPaymentId}`;
  const inDb = persistenceReady;

  const record = {
    id,
    product_id: data.productId,
    product_title: data.productTitle || '',
    seller_id: data.sellerId,
    buyer_id: data.buyerId,
    buyer_name: data.buyerName || '',
    buyer_email: data.buyerEmail || '',
    price: data.price,
    recipient_typed: data.recipientTyped || '',
    recipient_expected: data.recipientExpected || '',
    amount_typed: data.amountTyped || 0,
    status: 'pending',
    reason: '',
    created_at: Date.now(),
    decided_at: 0,
    // Скриншот оплаты необязателен, квитанция обязательна
    screenshot_key: data.screenshot ? `manual:${id}:screenshot` : '',
    receipt_key: `manual:${id}:receipt`,
    screenshot_mime: data.screenshot ? data.screenshotMime || 'image/png' : '',
    receipt_mime: data.receiptMime || 'image/png',
    // Без базы держим файлы прямо в записи (при базе — в store_files)
    screenshot_data: inDb ? null : data.screenshot || null,
    receipt_data: inDb ? null : data.receipt || null,
  };

  if (inDb) {
    try {
      if (data.screenshot) {
        await putStoredFile(record.screenshot_key, data.screenshot);
      }
      await putStoredFile(record.receipt_key, data.receipt);
    } catch (err) {
      console.error('[db] не удалось сохранить файлы заявки:', err.message);
    }
  }

  manualPayments.push(record);
  scheduleSave();
  return manualPaymentSummary(record);
}

async function listManualPayments(filter = {}) {
  return manualPayments
    .filter(
      (m) =>
        (!filter.sellerId || m.seller_id === filter.sellerId) &&
        (!filter.buyerId || m.buyer_id === filter.buyerId) &&
        (!filter.status || m.status === filter.status)
    )
    .sort((a, b) => b.created_at - a.created_at)
    .map(manualPaymentSummary);
}

async function getManualPayment(id) {
  const m = manualPayments.find((x) => x.id === id);
  return m ? manualPaymentSummary(m) : null;
}

async function findPendingManualPayment(productId, buyerId) {
  const m = manualPayments.find(
    (x) => x.product_id === productId && x.buyer_id === buyerId && x.status === 'pending'
  );
  return m ? manualPaymentSummary(m) : null;
}

async function getManualPaymentFile(id, kind) {
  const m = manualPayments.find((x) => x.id === id);
  if (!m) return null;

  const isScreenshot = kind === 'screenshot';
  const mime = isScreenshot ? m.screenshot_mime : m.receipt_mime;
  let data = isScreenshot ? m.screenshot_data || null : m.receipt_data || null;

  if (!data) {
    const key = isScreenshot ? m.screenshot_key : m.receipt_key;
    if (key) {
      try {
        data = await readStoredFile(key);
      } catch (err) {
        console.error('[db] не удалось прочитать файл заявки:', err.message);
      }
    }
  }

  return data ? { mime: mime || 'image/png', data } : null;
}

async function confirmManualPayment(id, sellerId) {
  const m = manualPayments.find((x) => x.id === id);
  if (!m) return { error: 'not_found' };
  if (m.seller_id !== sellerId) return { error: 'forbidden' };
  if (m.status === 'confirmed') return { ok: true, duplicate: true };
  if (m.status !== 'pending') return { error: 'not_pending' };

  const result = await recordDirectPayment(`manual_${m.id}`, m.product_id, m.buyer_id, m.price);
  if (result && result.error) return result;

  m.status = 'confirmed';
  m.decided_at = Date.now();
  scheduleSave();
  return { ok: true };
}

async function rejectManualPayment(id, sellerId, reason) {
  const m = manualPayments.find((x) => x.id === id);
  if (!m) return { error: 'not_found' };
  if (m.seller_id !== sellerId) return { error: 'forbidden' };
  if (m.status !== 'pending') return { error: 'not_pending' };

  m.status = 'rejected';
  m.reason = String(reason || '').slice(0, 500);
  m.decided_at = Date.now();
  scheduleSave();
  return { ok: true };
}

// --- Withdrawals -----------------------------------------------------------

async function createWithdrawal(userId, amount, feeCard) {
  const user = users.get(userId);
  if (!user) return { error: 'no_user' };
  if (!user.payout_card) return { error: 'no_card' };
  if (!Number.isInteger(amount) || amount < 100) return { error: 'min' };
  if (user.balance < amount) return { error: 'insufficient' };

  const fee = Math.round(amount * 0.1);
  const net = amount - fee;
  const now = Date.now();
  const card = user.payout_card;

  user.balance -= amount;

  withdrawalId += 1;
  withdrawals.push({
    id: withdrawalId,
    user_id: userId,
    amount,
    fee,
    net,
    card,
    fee_card: feeCard,
    status: 'pending',
    created_at: now,
  });

  addTransaction(
    userId,
    'withdrawal',
    -amount,
    `Вывод ${net} ₽ на карту ${card.slice(0, 4)}…${card.slice(-4)} (комиссия ${fee} ₽)`,
    now
  );

  scheduleSave();

  return {
    ok: true,
    amount,
    fee,
    net,
    card,
    feeCard,
    balance: user.balance,
  };
}

async function listWithdrawals(userId) {
  return withdrawals
    .filter((w) => w.user_id === userId)
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, 50)
    .map((w) => ({
      id: w.id,
      amount: w.amount,
      fee: w.fee,
      net: w.net,
      card: w.card,
      fee_card: w.fee_card,
      status: w.status,
      created_at: w.created_at,
    }));
}

function dayKey(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 10);
}

// Учитываем просмотр страницы (посещение). Вызывается сервером на каждый показ HTML-страницы.
function registerVisit(visitorId) {
  stats.totalViews += 1;

  const day = dayKey();
  stats.viewsByDay[day] = (stats.viewsByDay[day] || 0) + 1;

  if (visitorId) stats.visitorIds.add(visitorId);

  // Храним последние 60 дней, чтобы снимок не разрастался
  const days = Object.keys(stats.viewsByDay).sort();
  while (days.length > 60) {
    delete stats.viewsByDay[days.shift()];
  }

  scheduleSave();
}

function getVisitStats() {
  const today = dayKey();
  const yesterday = dayKey(Date.now() - 24 * 60 * 60 * 1000);

  return {
    totalViews: stats.totalViews,
    viewsToday: stats.viewsByDay[today] || 0,
    viewsYesterday: stats.viewsByDay[yesterday] || 0,
    uniqueVisitors: stats.visitorIds.size,
  };
}

module.exports = {
  init,
  flushState,
  registerVisit,
  getVisitStats,
  getSetting,
  setSetting,
  ensureUser,
  getUser,
  setPayoutDetails,
  setPaymentSettings,
  setUserName,
  listUsers,
  listProducts,
  getProduct,
  createProduct,
  listUserProducts,
  deleteProduct,
  getProductFile,
  getProductImage,
  hasPurchase,
  purchaseProduct,
  listPurchases,
  getPurchasedProduct,
  listTransactions,
  createPaymentRecord,
  getPaymentRecord,
  listUserPayments,
  applyPaymentStatus,
  recordDirectPayment,
  createWithdrawal,
  listWithdrawals,
  createManualPayment,
  listManualPayments,
  getManualPayment,
  findPendingManualPayment,
  getManualPaymentFile,
  confirmManualPayment,
  rejectManualPayment,
};
