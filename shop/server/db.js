// Хранилище данных сайта: всё держится в памяти процесса (без внешней базы).
// Никаких зависимостей и настроек не требует.
//
// ВАЖНО: данные живут только пока жив процесс. Перезапуск/передеплой контейнера
// на хостинге — данные пропадают (пользователи, балансы, ресурсы).

const settings = new Map();
const users = new Map(); // id -> user
const products = new Map(); // id -> product
const purchases = []; // { product_id, buyer_id, buyer_name, buyer_email, price, created_at, payment_id }
const transactions = []; // { id, user_id, type, amount, description, created_at }
const payments = new Map(); // id -> payment
const withdrawals = []; // { id, user_id, amount, fee, net, card, fee_card, status, created_at }

let transactionId = 0;
let withdrawalId = 0;
let paymentIdCounter = 0;

// --- служебное -------------------------------------------------------------

async function init() {
  // Таблиц нет — ничего создавать не нужно
}

// --- Settings --------------------------------------------------------------

async function getSetting(key) {
  return settings.has(key) ? settings.get(key) : '';
}

async function setSetting(key, value) {
  settings.set(key, value);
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
    // Реквизиты приёма платежей продавца (деньги идут напрямую ему)
    pay_provider: '',
    yk_shop_id: '',
    yk_secret_key: '',
    alfa_login: '',
    alfa_password: '',
    created_at: Date.now(),
  };
  users.set(user.id, user);
  return cloneUser(user);
}

async function getUser(id) {
  return cloneUser(users.get(id));
}

async function setPayoutCard(userId, card) {
  const user = users.get(userId);
  if (user) user.payout_card = card;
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
  return cloneUser(users.get(userId));
}

async function listUsers() {
  return [...users.values()].map(cloneUser);
}

async function setUserName(userId, name) {
  const user = users.get(userId);
  if (user) user.name = name;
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
  products.set(product.id, {
    id: product.id,
    seller_id: product.sellerId,
    title: product.title,
    category: product.category,
    price: product.price,
    description: product.description,
    file_name: product.fileName,
    file_size: product.fileSize,
    file_key: product.fileKey || '',
    file_data: product.fileData || null,
    image_mime: product.imageMime || '',
    image_key: product.imageKey || '',
    image_data: product.imageData || null,
    created_at: product.createdAt,
  });
  return getProduct(product.id);
}

async function listUserProducts(userId) {
  return [...products.values()]
    .filter((p) => p.seller_id === userId)
    .sort((a, b) => b.created_at - a.created_at)
    .map(productSummary);
}

async function getProductFile(productId) {
  const product = products.get(productId);
  if (!product) return null;
  return {
    file_name: product.file_name,
    file_size: product.file_size,
    file_key: product.file_key,
    file_data: product.file_data,
  };
}

async function getProductImage(productId) {
  const product = products.get(productId);
  if (!product) return null;
  return {
    image_mime: product.image_mime,
    image_key: product.image_key,
    image_data: product.image_data,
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

  return { ok: true, net };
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

module.exports = {
  init,
  getSetting,
  setSetting,
  ensureUser,
  getUser,
  setPayoutCard,
  setPaymentSettings,
  setUserName,
  listUsers,
  listProducts,
  getProduct,
  createProduct,
  listUserProducts,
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
};
