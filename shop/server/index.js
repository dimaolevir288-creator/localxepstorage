const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const multer = require('multer');

const { pipeline } = require('node:stream/promises');

const store = require('./db');
const storage = require('./storage');
const { scanFile } = require('./scanner');

// Загружаем .env из всех мест, где он может оказаться:
//  - shop/instance/.env и shop/.env (локально и как файл в репозитории);
//  - .env в корне репозитория (Render: Secret File с путём ".env");
//  - /etc/secrets/* — туда Render монтирует Secret Files по умолчанию
//    (файл с именем ".env" окажется в /etc/secrets/.env).
const envCandidates = [
  path.join(__dirname, '..', 'instance', '.env'),
  path.join(__dirname, '..', '.env'),
  path.join(__dirname, '..', '..', '.env'),
  path.join(__dirname, '..', '..', 'instance', '.env'),
  path.join('/etc/secrets', '.env'),
];

try {
  for (const entry of fs.readdirSync('/etc/secrets')) {
    if (entry.includes('env')) envCandidates.push(path.join('/etc/secrets', entry));
  }
} catch {
  // не Render — папки нет
}

const loadedEnvFiles = [];
const secretKeys = [];

// Любой файл из /etc/secrets (Render Secret Files) может быть либо env-файлом
// (строки KEY=VALUE), либо «секретом-значением» с именем переменной в качестве
// имени файла (например, файл DATABASE_URL с одной строкой-ссылкой).
function loadSecretDir() {
  let entries = [];
  try {
    entries = fs.readdirSync('/etc/secrets');
  } catch {
    return;
  }

  for (const name of entries) {
    const file = path.join('/etc/secrets', name);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;

      if (name.includes('env')) {
        process.loadEnvFile(file);
        loadedEnvFiles.push(file);
        continue;
      }

      const raw = fs.readFileSync(file, 'utf8').trim();
      if (!raw) continue;

      if (raw.includes('=')) {
        process.loadEnvFile(file);
        loadedEnvFiles.push(file);
        continue;
      }

      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !process.env[name]) {
        process.env[name] = raw;
        secretKeys.push(name);
      }
    } catch {
      // не читается — пропускаем
    }
  }
}

for (const envFile of envCandidates) {
  try {
    process.loadEnvFile(envFile);
    loadedEnvFiles.push(envFile);
  } catch {
    // файла нет или не читается — пропускаем
  }
}

loadSecretDir();

if (loadedEnvFiles.length) {
  console.log('Файлы окружения загружены:', loadedEnvFiles.join(', '));
} else {
  console.log(
    'Файлы .env не найдены (проверял: ' +
      envCandidates.join(', ') +
      '). Используются только переменные окружения.'
  );
}
if (secretKeys.length) {
  console.log('Секреты-значения загружены:', secretKeys.join(', '));
}
console.log('DATABASE_URL: ' + (process.env.DATABASE_URL ? 'задан' : 'не задан'));
//https://oauth.yandex.ru/token

// Секрет подписи cookie. Порядок: переменная окружения → значение из settings
// (в памяти) → встроенный постоянный секрет. Постоянный секрет нужен, чтобы
// cookie не сбрасывались при перезапуске контейнера.
const DEFAULT_SESSION_SECRET =
  'a84ee76df26c4a4492051617529918038263a854191d4e2fbb5de49f107483ff';

async function loadSessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;

  try {
    const stored = await store.getSetting('session_secret');
    if (stored) return stored;
  } catch (err) {
    console.warn('Не удалось прочитать session_secret из БД:', err.message || err);
  }

  return DEFAULT_SESSION_SECRET;
}

// Базовый адрес сайта: BASE_URL из переменных окружения, иначе — адрес, который
// сообщает хостинг Render (переменная RENDER_EXTERNAL_HOSTNAME), иначе запасной.
const renderHost = process.env.RENDER_EXTERNAL_HOSTNAME || '';
const fallbackBaseUrl = renderHost
  ? `https://${renderHost}`
  : 'https://localxepstorage.gikon128.workers.dev';
const baseUrl = (process.env.BASE_URL || fallbackBaseUrl).replace(/\/$/, '');

// Адрес возврата после входа через Yandex. Частая ошибка при правке .env —
// задвоенная схема (https://https://host/) или кавычки/пробелы. Чиним и,
// если адрес всё равно невалидный, берём адрес сайта.
function normalizeRedirectUri(raw, siteBaseUrl) {
  let value = String(raw || '')
    .trim()
    .replace(/^["']|["']$/g, '');
  while (/^https?:\/\/(?=https?:\/\/)/i.test(value)) {
    value = value.replace(/^https?:\/\//i, '');
  }
  if (!value) return `${siteBaseUrl}/`;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('bad protocol');
    return value;
  } catch {
    console.warn(
      `YANDEX_ID_REDIRECT_URI (${raw}) — некорректный адрес, использую ${siteBaseUrl}/`
    );
    return `${siteBaseUrl}/`;
  }
}

const config = {
  port: Number(process.env.PORT || 3000),
  baseUrl,
  // Значение подставляется в main() после подключения к базе (см. loadSessionSecret).
  sessionSecret: process.env.SESSION_SECRET || '',
  yandex: {
    clientId: process.env.YANDEX_ID_CLIENT_ID || '',
    clientSecret: process.env.YANDEX_ID_CLIENT_SECRET || '',
    redirectUri: normalizeRedirectUri(process.env.YANDEX_ID_REDIRECT_URI, baseUrl),
  },

  yookassa: {
    shopId: process.env.YOOKASSA_SHOP_ID || '',
    secretKey: process.env.YOOKASSA_SECRET_KEY || '',
  },

  // Альфа-Банк, интернет-эквайринг (REST API).
  // ALFA_GATEWAY — адрес контура: боевой https://payment.alfabank.ru/payment/rest,
  // тестовый https://web.rbsuat.com/ab/rest
  alfa: {
    login: process.env.ALFA_LOGIN || '',
    password: process.env.ALFA_PASSWORD || '',
    gateway: (process.env.ALFA_GATEWAY || 'https://payment.alfabank.ru/payment/rest').replace(
      /\/$/,
      ''
    ),
  },
};

const YANDEX_REDIRECT_URI = config.yandex.redirectUri || `${config.baseUrl}/auth/yandex/callback`;

// Администраторы сайта: почты из ADMIN_EMAILS (через запятую) + владелец по умолчанию.
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAILS || 'localxep@yandex.ru')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
);

function isAdminEmail(email) {
  return Boolean(email) && ADMIN_EMAILS.has(String(email).trim().toLowerCase());
}

const SITE_NAME = 'Loca_xep Store';
const OWNER_PAYOUT_CARD = '2200153665139144';
const MIN_WITHDRAWAL = 100;
const WITHDRAWAL_FEE_RATE = 0.1;
const PRODUCT_CATEGORIES = {
  plugin: 'Плагин',
  mod: 'Мод',
  resourcepack: 'Ресурспак',
  'server-pack': 'Сборка сервера',
};

const PRODUCT_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};
const MAX_IMAGE_SIZE = 5 * 1024 * 1024;

// Временная папка для multer: на хостингах с временным диском (Layero) /tmp — в памяти.
const tmpUploadsDir = path.join(os.tmpdir(), 'lxs-uploads');
fs.mkdirSync(tmpUploadsDir, { recursive: true });

// ---------------------------------------------------------------------------
// Signed cookies
// ---------------------------------------------------------------------------

function sign(value) {
  const signature = crypto
    .createHmac('sha256', config.sessionSecret)
    .update(value)
    .digest('base64url');
  return `${value}.${signature}`;
}

function unsign(signed) {
  if (typeof signed !== 'string') return null;
  const index = signed.lastIndexOf('.');
  if (index === -1) return null;

  const value = signed.slice(0, index);
  const expected = sign(value);
  const a = Buffer.from(signed);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  return value;
}

// Флаг Secure определяем по реальному запросу (с учётом reverse-proxy),
// иначе из-за несовпадения BASE_URL с фактическим протоколом браузер
// может отбросить cookie сессии и вход будет теряться.
function isSecureRequest(req) {
  if (!req) return config.baseUrl.startsWith('https://');
  const forwarded = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim();
  if (forwarded) return forwarded === 'https';
  return Boolean(req.secure) || config.baseUrl.startsWith('https://');
}

function setSignedCookie(res, name, data, maxAgeMs) {
  const payload = Buffer.from(JSON.stringify(data)).toString('base64url');
  res.cookie(name, sign(payload), {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureRequest(res.req),
    maxAge: maxAgeMs,
    path: '/',
  });
}

function readSignedCookie(req, name) {
  const raw = req.cookies[name];
  if (!raw) return null;
  const payload = unsign(raw);
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function parseCookies(header) {
  const result = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    try {
      result[key] = decodeURIComponent(value);
    } catch {
      result[key] = value;
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// OAuth helpers
// ---------------------------------------------------------------------------

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function pkceChallenge(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

// State для OAuth хранится не в cookie, а в самом параметре state:
// подписанный session secret'ом токен с сроком жизни. Так вход не ломается,
// если браузер потерял cookie или Yandex вернул на другой хост/путь.
function signState(data) {
  return sign(Buffer.from(JSON.stringify(data)).toString('base64url'));
}

function readState(token) {
  if (typeof token !== 'string' || !token) return null;
  const payload = unsign(token);
  if (!payload) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || typeof data.exp !== 'number' || Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

async function fetchJson(url, options) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const isHttps = parsedUrl.protocol === 'https:';
    const lib = isHttps ? https : require('node:http');

    const requestOptions = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: parsedUrl.pathname + parsedUrl.search,
      method: options?.method || 'GET',
      headers: options?.headers || {},
    };

    const req = lib.request(requestOptions, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (!res.statusCode || res.statusCode >= 400) {
            reject(new Error(json.error_description || json.error || `HTTP ${res.statusCode}`));
          } else {
            resolve(json);
          }
        } catch {
          reject(new Error('Invalid JSON response'));
        }
      });
    });

    req.on('error', reject);

    if (options?.body) {
      const bodyStr = typeof options.body === 'string' ? options.body : String(options.body);
      req.write(bodyStr);
    }

    req.end();
  });
}

// ---------------------------------------------------------------------------
// Sessions & pending Google registration
// ---------------------------------------------------------------------------

const SESSION_COOKIE = 'lxs_session';
const STATE_COOKIE = 'lxs_oauth_state';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// --- Посещаемость и «онлайн» в реальном времени ---------------------------

const VISITOR_COOKIE = 'lxs_vid';
const VISITOR_TTL_MS = 365 * 24 * 60 * 60 * 1000;
// Сколько человек считаем присутствующим после последнего запроса
const ONLINE_TTL_MS = 75 * 1000;

// visitorId -> время последней активности (только в памяти процесса)
const presence = new Map();

function getVisitorId(req, res) {
  let id = req.cookies ? req.cookies[VISITOR_COOKIE] : null;

  if (!id || !/^[a-f0-9]{16,64}$/i.test(id)) {
    id = crypto.randomBytes(12).toString('hex');
    res.cookie(VISITOR_COOKIE, id, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isSecureRequest(req),
      maxAge: VISITOR_TTL_MS,
      path: '/',
    });
  }

  req.visitorId = id;
  return id;
}

function touchPresence(visitorId) {
  if (visitorId) presence.set(visitorId, Date.now());
}

function onlineCount() {
  const now = Date.now();
  let count = 0;

  for (const [id, seen] of presence) {
    if (now - seen > ONLINE_TTL_MS) presence.delete(id);
    else count += 1;
  }

  return count;
}

// Обёртка для асинхронных обработчиков: ошибки уходят в общий error-handler Express.
function wrap(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

async function createSession(res, profile) {
  await store.ensureUser(profile);
  setSignedCookie(res, SESSION_COOKIE, { id: profile.id }, SESSION_TTL_MS);
}

async function currentUser(req) {
  const session = readSignedCookie(req, SESSION_COOKIE);
  if (!session || !session.id) return null;
  return (await store.getUser(session.id)) || null;
}

async function requireUser(req, res, next) {
  try {
    const user = await currentUser(req);
    if (!user) {
      // Если это обычная отправка HTML-формы (без JS), показываем страницу
      // с предложением войти, а не сырой JSON.
      if (req.accepts(['json', 'html']) === 'html') {
        return res.redirect('/auth-required');
      }
      return res.status(401).json({ error: 'Требуется вход в аккаунт' });
    }
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

function publicUser(user) {
  return {
    id: user.id,
    provider: user.provider,
    name: user.name,
    email: user.email,
    avatar: user.avatar,
    payoutPhone: user.payout_phone || '',
    verifiedSeller: Boolean(
      (user.yk_shop_id && user.yk_secret_key) || (user.alfa_login && user.alfa_password)
    ),
    isAdmin: isAdminEmail(user.email),
  };
}

function publicProduct(product) {
  return {
    id: product.id,
    title: product.title,
    category: product.category,
    categoryLabel: PRODUCT_CATEGORIES[product.category] || product.category,
    price: product.price,
    description: product.description,
    imageUrl: product.has_image
      ? `/api/products/${encodeURIComponent(product.id)}/image`
      : '',
    sellerId: product.seller_id,
    sellerName: product.seller_name || 'Продавец',
    sellerVerified: Boolean(product.seller_verified),
    sellerAdmin: isAdminEmail(product.seller_email),
    sales: product.sales || 0,
    createdAt: product.created_at,
  };
}

// ---------------------------------------------------------------------------
// Платежи продавцов
// ---------------------------------------------------------------------------
// Деньги идут НАПРЯМУЮ в эквайринг продавца (его ЮKassa или Альфа-Банк) — сайт
// не принимает и не держит чужие деньги. Поэтому реквизиты приёма платежей
// хранятся у каждого продавца свои (в его профиле), а не в настройках сайта.
// Сайт только создаёт платёж по реквизитам продавца и проверяет его статус,
// чтобы выдать покупателю файл.

// Последний созданный платёж по пользователю:
// userId -> { provider, paymentId, productId, sellerId, createdAt }
const pendingPayments = new Map();

// Реквизиты приёма платежей продавца: { provider, ... } либо null.
function sellerPaymentConfig(user) {
  if (!user) return null;

  const yk =
    user.yk_shop_id && user.yk_secret_key
      ? { provider: 'yookassa', shopId: user.yk_shop_id, secretKey: user.yk_secret_key }
      : null;
  const alfa =
    user.alfa_login && user.alfa_password
      ? {
          provider: 'alfa',
          login: user.alfa_login,
          password: user.alfa_password,
          gateway: config.alfa.gateway,
        }
      : null;

  const preferred = String(user.pay_provider || '').toLowerCase();
  if (preferred === 'yookassa' && yk) return yk;
  if (preferred === 'alfa' && alfa) return alfa;

  return yk || alfa || null;
}

function yookassaRequest(creds, method, resource, body, idempotenceKey) {
  const headers = {
    Authorization:
      'Basic ' +
      Buffer.from(`${creds.shopId}:${creds.secretKey}`).toString('base64'),
    'Content-Type': 'application/json',
  };
  if (idempotenceKey) headers['Idempotence-Key'] = idempotenceKey;

  return fetchJson(`https://api.yookassa.ru/v3${resource}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
}

// Заказы Альфы: orderId -> { orderNumber, productId, buyerId, sellerId, amount, createdAt }
const alfaOrders = new Map();

async function alfaRequest(creds, method, params) {
  const body = new URLSearchParams({
    userName: creds.login,
    password: creds.password,
    ...params,
  });

  const json = await fetchJson(`${creds.gateway}/${method}.do`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  // 0 — успех, всё остальное — ошибка (описание в errorMessage)
  if (json && json.errorCode && Number(json.errorCode) !== 0) {
    throw new Error(json.errorMessage || `Ошибка Альфа-Банка (код ${json.errorCode})`);
  }

  return json || {};
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');

// Webhook ЮKassa требует JSON, остальные запросы — тоже JSON/формы
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use((req, _res, next) => {
  req.cookies = parseCookies(req.headers.cookie);
  next();
});
app.use((req, _res, next) => {
  console.log(`${req.method} ${req.url}`);
  next();
});

// Учёт посещаемости и присутствия «онлайн» (только показы HTML-страниц).
const PAGE_PATHS = new Set([
  '/',
  '/catalog',
  '/categories',
  '/how-it-works',
  '/payments',
  '/sell',
  '/rules',
  '/auth-required',
  '/payment-return',
]);

app.use((req, _res, next) => {
  if (req.method !== 'GET') return next();

  const isPage = PAGE_PATHS.has(req.path) || req.path.endsWith('.html');
  if (!isPage) return next();

  const visitorId = getVisitorId(req, _res);
  touchPresence(visitorId);
  store.registerVisit(visitorId);

  next();
});

app.get('/api/stats', (req, res) => {
  const visitorId = getVisitorId(req, res);
  touchPresence(visitorId);

  const visits = store.getVisitStats();

  res.set('Cache-Control', 'no-store');
  res.json({
    online: onlineCount(),
    totalViews: visits.totalViews,
    viewsToday: visits.viewsToday,
    viewsYesterday: visits.viewsYesterday,
    uniqueVisitors: visits.uniqueVisitors,
  });
});

// Закрываем служебные файлы и загруженные ресурсы от прямого доступа
app.use((req, res, next) => {
  let pathname;
  try {
    pathname = decodeURIComponent(req.path);
  } catch {
    pathname = req.path;
  }
  if (
    /^\/(?:data|instance|server|node_modules|\.env|package(?:-lock)?\.json|webpack[^/]*\.js)(?:\/|$)/.test(
      pathname
    )
  ) {
    return res.status(404).end();
  }
  next();
});

// --- Yandex ID ------------------------------------------------------------

function safeNext(value) {
  const next = typeof value === 'string' ? value : '';
  // Разрешаем только относительные пути — защита от open redirect.
  if (!next.startsWith('/') || next.startsWith('//')) return '/';
  return next;
}

app.get('/auth/yandex', (req, res) => {
  if (!config.yandex.clientId) {
    return res.status(500).send('YANDEX_ID_CLIENT_ID не настроен в .env');
  }

  const state = signState({
    provider: 'yandex',
    nonce: randomToken(16),
    next: safeNext(req.query.next),
    exp: Date.now() + 10 * 60 * 1000,
  });

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: config.yandex.clientId,
    redirect_uri: YANDEX_REDIRECT_URI,
    state,
    scope: 'login:email login:info',
    // force_confirm=yes — Яндекс каждый раз показывает запрос подтверждения
    // и выбор аккаунта, а не входит автоматически в тот же самый.
    force_confirm: 'yes',
  });

  res.redirect(`https://oauth.yandex.ru/authorize?${params}`);
});

async function handleYandexCallback(req, res) {
  const { code, state, error, error_description: errorDescription } = req.query;

  if (error) {
    return res.redirect(`/?auth_error=${encodeURIComponent(errorDescription || error)}`);
  }

  const saved = readState(state);
  res.clearCookie(STATE_COOKIE, { path: '/' });

  if (!saved || saved.provider !== 'yandex' || !code) {
    console.warn(
      'Yandex callback: неверный или просроченный state',
      {
        hasState: Boolean(state),
        hasCode: Boolean(code),
        hasLegacyCookie: Boolean(req.cookies[STATE_COOKIE]),
      }
    );
    return res.redirect('/?auth_error=invalid_state');
  }

  try {
    const token = await fetchJson('https://oauth.yandex.ru/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: String(code),
        client_id: config.yandex.clientId,
        client_secret: config.yandex.clientSecret,
        redirect_uri: YANDEX_REDIRECT_URI,
      }),
    });

    const yandexUser = await fetchJson('https://login.yandex.ru/info?format=json', {
      headers: { Authorization: `Bearer ${token.access_token}` },
    });

    // Почта приходит в разных полях в зависимости от версии API
    // и выданных приложению прав: email, default_email или emails[].
    const email =
      yandexUser.default_email ||
      yandexUser.email ||
      (Array.isArray(yandexUser.emails) ? yandexUser.emails[0] : '') ||
      '';

    const loginName = yandexUser.login || '';
    const yandexId = yandexUser.user_id || yandexUser.id || loginName;

    if (!yandexId) {
      throw new Error('Yandex не вернул идентификатор пользователя');
    }

    const name =
      yandexUser.display_name ||
      yandexUser.real_name ||
      yandexUser.first_name ||
      loginName ||
      'Yandex пользователь';

    // Yandex отдаёт avatar_id, а не готовый URL картинки.
    const avatar =
      yandexUser.avatar_id && yandexUser.is_avatar_empty === false
        ? `https://avatars.yandex.net/get-yapic/${yandexUser.avatar_id}/islands-200`
        : '';

    if (!email) {
      console.warn('Yandex не вернул email для пользователя', yandexId);
    }

    await createSession(res, {
      id: `yandex:${yandexId}`,
      provider: 'yandex',
      name,
      email,
      avatar,
    });

    res.redirect(safeNext(saved.next));
  } catch (err) {
    console.error('Yandex ID auth error:', err);
    res.redirect(`/?auth_error=${encodeURIComponent(err.message || 'yandex_auth_failed')}`);
  }
}

app.get('/auth/yandex/callback', handleYandexCallback);

// Yandex ID возвращает код на корень сайта — обрабатываем здесь.
app.get('/', (req, res, next) => {
  if (!req.query.code && !req.query.error) return next();
  return Promise.resolve(handleYandexCallback(req, res)).catch(next);
});

// Страница с сообщением о необходимости входа (для выкладки ресурсов и т.п.)
app.get('/auth-required', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'auth-required.html'));
});

// Правила площадки
app.get('/rules', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'rules.html'));
});

// Страница публикации ресурса
app.get('/sell', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'sell.html'));
});

// Каталог ресурсов
app.get('/catalog', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'catalog.html'));
});

// Категории ресурсов
app.get('/categories', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'categories.html'));
});

// Как это работает
app.get('/how-it-works', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'how-it-works.html'));
});

// Оплата
app.get('/payments', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'payments.html'));
});

// --- Account --------------------------------------------------------------

app.get('/api/auth/me', wrap(async (req, res) => {
  const user = await currentUser(req);
  if (!user) return res.status(401).json({ user: null });
  res.json({ user: publicUser(user) });
}));

app.get('/logout', (req, res) => {
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.redirect('/');
});

app.post('/api/account/name', requireUser, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim();
  if (name.length < 2 || name.length > 50) {
    return res.status(400).json({ error: 'Имя должно содержать от 2 до 50 символов.' });
  }

  const updated = await store.setUserName(req.user.id, name);
  res.json({ name: updated.name, email: updated.email });
}));



// Реквизиты для ручной оплаты: телефон для СБП. Покупатель увидит его
// на странице товара и будет переводить деньги напрямую продавцу.
app.post('/api/account/payout-details', requireUser, wrap(async (req, res) => {
  const phoneDigits = normalizePhone(req.body.phone);

  if (!phoneDigits || !/^7\d{10}$/.test(phoneDigits)) {
    return res
      .status(400)
      .json({ error: 'Телефон для СБП должен быть российским номером (10–11 цифр).' });
  }

  const updated = await store.setPayoutDetails(req.user.id, {
    card: '',
    phone: phoneDigits,
  });
  res.json({ payoutPhone: updated.payout_phone });
}));

// --- Платёжные настройки продавца ------------------------------------------
// Деньги покупателей идут напрямую в эквайринг продавца, поэтому каждый продавец
// подключает СВОИ реквизиты: ЮKassa (shopId + секретный ключ) или Альфа-Банк
// (логин и пароль REST API). Секреты никогда не возвращаются на страницу.

function publicPaymentSettings(user) {
  return {
    provider: user.pay_provider || '',
    yookassaShopId: user.yk_shop_id || '',
    yookassaConfigured: Boolean(user.yk_shop_id && user.yk_secret_key),
    alfaLogin: user.alfa_login || '',
    alfaConfigured: Boolean(user.alfa_login && user.alfa_password),
  };
}

app.get('/api/account/payment-settings', requireUser, wrap(async (req, res) => {
  const user = await store.getUser(req.user.id);
  res.json({ paymentSettings: publicPaymentSettings(user) });
}));

app.post('/api/account/payment-settings', requireUser, wrap(async (req, res) => {
  const user = await store.getUser(req.user.id);
  const provider = String(req.body.provider || '').toLowerCase();
  if (provider && provider !== 'yookassa' && provider !== 'alfa') {
    return res.status(400).json({ error: 'Неизвестный провайдер оплаты.' });
  }

  const shopId = String(req.body.yookassaShopId || '').trim();
  const secretKey = String(req.body.yookassaSecretKey || '').trim();
  const alfaLogin = String(req.body.alfaLogin || '').trim();
  const alfaPassword = String(req.body.alfaPassword || '').trim();

  if (shopId && !/^\d+$/.test(shopId)) {
    return res.status(400).json({ error: 'shopId ЮKassa — это число из личного кабинета ЮKassa.' });
  }

  // Пустой shopId/логин — отключить провайдера; пустой секрет при заданном
  // shopId — оставить прежний секрет (он не показывается на странице).
  const nextYkShopId = shopId;
  const nextYkSecret = shopId ? secretKey || user.yk_secret_key || '' : '';
  const nextAlfaLogin = alfaLogin;
  const nextAlfaPassword = alfaLogin ? alfaPassword || user.alfa_password || '' : '';

  if (nextYkShopId && !nextYkSecret) {
    return res.status(400).json({ error: 'Укажите секретный ключ ЮKassa.' });
  }
  if (nextAlfaLogin && !nextAlfaPassword) {
    return res.status(400).json({ error: 'Укажите пароль API Альфа-Банка.' });
  }

  const updated = await store.setPaymentSettings(req.user.id, {
    pay_provider: provider,
    yk_shop_id: nextYkShopId,
    yk_secret_key: nextYkSecret,
    alfa_login: nextAlfaLogin,
    alfa_password: nextAlfaPassword,
  });

  res.json({ paymentSettings: publicPaymentSettings(updated) });
}));

app.get('/api/account', requireUser, wrap(async (req, res) => {
  const user = await store.getUser(req.user.id);
  const myProducts = await store.listUserProducts(user.id);
  const purchases = await store.listPurchases(user.id);
  const transactions = await store.listTransactions(user.id);
  const withdrawals = await store.listWithdrawals(user.id);

  res.json({
    user: publicUser(user),
    paymentSettings: publicPaymentSettings(user),
    myProducts: myProducts.map((p) => ({
      id: p.id,
      title: p.title,
      category: p.category,
      categoryLabel: PRODUCT_CATEGORIES[p.category] || p.category,
      price: p.price,
      sales: p.sales || 0,
      imageUrl: p.has_image
        ? `/api/products/${encodeURIComponent(p.id)}/image`
        : '',
      createdAt: p.created_at,
    })),
    purchases: purchases.map((p) => ({
      id: p.id,
      title: p.title,
      category: p.category,
      categoryLabel: PRODUCT_CATEGORIES[p.category] || p.category,
      description: p.description,
      sellerName: p.seller_name || 'Продавец',
      paidPrice: p.paid_price,
      purchasedAt: p.purchased_at,
      fileName: p.file_name,
      downloadUrl: `/api/purchases/${encodeURIComponent(p.id)}/download`,
    })),
    transactions,
    withdrawals: withdrawals.map((w) => ({
      id: w.id,
      amount: w.amount,
      fee: w.fee,
      net: w.net,
      card: w.card,
      feeCard: w.fee_card,
      status: w.status,
      createdAt: w.created_at,
    })),
  });
}));

// --- Resources ------------------------------------------------------------

const upload = multer({
  dest: tmpUploadsDir,
  limits: { fileSize: 50 * 1024 * 1024, files: 2 },
});

function decodeMultipartName(name) {
  try {
    return Buffer.from(name, 'latin1').toString('utf8');
  } catch {
    return name;
  }
}

const resourceUpload = upload.fields([
  { name: 'file', maxCount: 1 },
  { name: 'image', maxCount: 1 },
]);

app.post('/api/resources', requireUser, resourceUpload, wrap(async (req, res) => {
  const fileUpload = req.files?.file?.[0] || null;
  const imageUpload = req.files?.image?.[0] || null;

  const cleanup = () => {
    for (const uploadFile of [fileUpload, imageUpload]) {
      if (uploadFile?.path) fs.rmSync(uploadFile.path, { force: true });
    }
  };

  const title = String(req.body.title || '').trim();
  const category = String(req.body.category || '').trim();
  const description = String(req.body.description || '').trim();
  const price = Number(req.body.price);

  if (!title || title.length > 120) {
    cleanup();
    return res.status(400).json({ error: 'Укажите название ресурса (до 120 символов).' });
  }
  if (!PRODUCT_CATEGORIES[category]) {
    cleanup();
    return res.status(400).json({ error: 'Выберите флаг: плагин, мод, ресурспак или сборка сервера.' });
  }
  if (!Number.isInteger(price) || price < 0 || price > 1000000) {
    cleanup();
    return res.status(400).json({ error: 'Цена должна быть целым числом от 0 до 1 000 000 ₽.' });
  }
  if (!description || description.length > 5000) {
    cleanup();
    return res.status(400).json({ error: 'Добавьте описание товара (до 5000 символов).' });
  }
  if (!fileUpload) {
    cleanup();
    return res.status(400).json({ error: 'Загрузите файл ресурса (.zip или .jar).' });
  }

  // Обложка ресурса (необязательна)
  let imageExt = '';
  if (imageUpload) {
    imageExt = path
      .extname(decodeMultipartName(imageUpload.originalname || ''))
      .toLowerCase();

    if (!PRODUCT_IMAGE_EXTENSIONS.has(imageExt)) {
      cleanup();
      return res.status(400).json({
        error: 'Обложка должна быть изображением: .png, .jpg, .jpeg, .webp или .gif.',
      });
    }
    if (imageUpload.size > MAX_IMAGE_SIZE) {
      cleanup();
      return res.status(400).json({ error: 'Обложка слишком большая: максимум 5 МБ.' });
    }
  }

  const originalName = decodeMultipartName(fileUpload.originalname || 'resource.zip');
  const scan = scanFile(fileUpload.path, originalName);

  if (!scan.ok) {
    cleanup();
    return res.status(422).json({
      error: 'Автоматическая проверка отклонила файл: обнаружен вредоносный или подозрительный код.',
      findings: scan.findings,
    });
  }

  // Файл и обложка: если настроен Cloudflare R2 — кладём в бакет,
  // иначе оставляем в базе (BYTEA). На Layero локальный диск временный,
  // поэтому на файловой системе ничего не оставляем.
  const fileData = fs.readFileSync(fileUpload.path);
  const imageData = imageUpload ? fs.readFileSync(imageUpload.path) : null;
  cleanup();

  const productId = crypto.randomBytes(8).toString('hex');
  const useR2 = storage.isConfigured();
  let fileKey = '';
  let imageKey = '';

  if (useR2) {
    const fileExt = path.extname(originalName).toLowerCase() || '.zip';
    fileKey = `products/${productId}/file${fileExt}`;
    await storage.putObject(fileKey, fileData, 'application/octet-stream');

    if (imageData) {
      imageKey = `products/${productId}/cover${imageExt}`;
      await storage.putObject(imageKey, imageData, IMAGE_MIME_BY_EXT[imageExt] || 'image/png');
    }
  }

  const product = await store.createProduct({
    id: productId,
    sellerId: req.user.id,
    title,
    category,
    price,
    description,
    fileName: originalName,
    fileSize: fileData.length,
    fileKey,
    fileData: useR2 ? null : fileData,
    imageMime: imageExt ? IMAGE_MIME_BY_EXT[imageExt] || 'image/png' : '',
    imageKey,
    imageData: useR2 ? null : imageData,
    createdAt: Date.now(),
  });

  res.status(201).json({
    product: publicProduct(product),
    message: 'Автоматическая проверка пройдена, ресурс опубликован.',
  });
}));

app.get('/api/products', wrap(async (_req, res) => {
  res.json({ products: (await store.listProducts()).map(publicProduct) });
}));

app.get('/api/products/:id/image', wrap(async (req, res) => {
  const image = await store.getProductImage(req.params.id);
  const inBucket = Boolean(image && image.image_key && storage.isConfigured());
  const blob = image ? image.image_data : null;

  if (!image || (!inBucket && !blob)) {
    return res.status(404).json({ error: 'Обложка не найдена.' });
  }

  res.type(image.image_mime || 'image/png');
  res.set('Cache-Control', 'public, max-age=86400');

  if (inBucket) {
    const object = await storage.getObjectStream(image.image_key);
    if (object.contentLength) res.set('Content-Length', String(object.contentLength));
    await pipeline(object.stream, res);
    return;
  }

  res.send(blob);
}));

app.get('/api/products/:id', wrap(async (req, res) => {
  const product = await store.getProduct(req.params.id);
  if (!product) return res.status(404).json({ error: 'Товар не найден.' });

  const user = await currentUser(req);
  const seller = await store.getUser(product.seller_id);
  const manualPhone = seller ? String(seller.payout_phone || '') : '';
  const creds = sellerPaymentConfig(seller);

  res.json({
    product: publicProduct(product),
    owned: user ? await store.hasPurchase(product.id, user.id) : false,
    isSeller: user ? product.seller_id === user.id : false,
    loggedIn: Boolean(user),
    onlinePayment: Boolean(creds),
    onlineProvider: creds ? creds.provider : '',
    manual: {
      available: Boolean(manualPhone.replace(/\D/g, '')),
      phone: manualPhone,
      request: user ? await store.findPendingManualPayment(product.id, user.id) : null,
    },
  });
}));

app.delete('/api/products/:id', requireUser, wrap(async (req, res) => {
  const product = await store.getProduct(req.params.id);
  if (!product) return res.status(404).json({ error: 'Товар не найден.' });
  if (product.seller_id !== req.user.id && !isAdminEmail(req.user.email)) {
    return res.status(403).json({ error: 'Удалить ресурс может только его автор или владелец сайта.' });
  }

  const result = await store.deleteProduct(product.id, req.user.id);
  if (!result.ok) {
    return res.status(404).json({ error: 'Товар не найден.' });
  }

  res.json({ ok: true, message: 'Ресурс удалён.' });
}));

app.post('/api/products/:id/purchase', requireUser, wrap(async (req, res) => {
  const product = await store.getProduct(req.params.id);
  if (!product) return res.status(404).json({ error: 'Товар не найден.' });
  if (product.seller_id === req.user.id) return res.status(400).json({ error: 'Нельзя купить собственный ресурс.' });
  if (await store.hasPurchase(product.id, req.user.id)) return res.status(409).json({ error: 'Этот ресурс уже куплен.' });

  // Оплата идёт напрямую продавцу — используем его собственные реквизиты.
  const seller = await store.getUser(product.seller_id);
  const creds = sellerPaymentConfig(seller);
  if (!creds) {
    return res.status(503).json({
      error: 'Продавец ещё не подключил приём платежей — оплата временно недоступна.',
    });
  }

  if (creds.provider === 'alfa') {
    try {
      const orderNumber = `${product.id}-${Date.now().toString(36)}`;
      const amount = Math.round(Number(product.price) * 100); // в копейках

      const registered = await alfaRequest(creds, 'register', {
        orderNumber,
        amount: String(amount),
        currency: '643',
        returnUrl: `${config.baseUrl}/payment-return`,
        failUrl: `${config.baseUrl}/payment-return`,
        description: `Покупка: ${product.title}`,
        language: 'ru',
      });

      if (!registered.orderId || !registered.formUrl) {
        throw new Error('Альфа-Банк не вернул ссылку на оплату');
      }

      alfaOrders.set(String(registered.orderId), {
        orderNumber,
        productId: product.id,
        buyerId: req.user.id,
        sellerId: product.seller_id,
        amount: Math.round(Number(product.price)),
        createdAt: Date.now(),
      });

      pendingPayments.set(req.user.id, {
        provider: 'alfa',
        paymentId: String(registered.orderId),
        productId: product.id,
        sellerId: product.seller_id,
        createdAt: Date.now(),
      });

      res.json({
        paymentId: String(registered.orderId),
        confirmationUrl: registered.formUrl,
      });
      return;
    } catch (err) {
      console.error('Alfa-Bank payment error:', err);
      res.status(502).json({ error: 'Не удалось создать платёж: ' + (err.message || 'ошибка') });
      return;
    }
  }

  try {
    const payment = await yookassaRequest(
      creds,
      'POST',
      '/payments',
      {
        amount: { value: `${product.price}.00`, currency: 'RUB' },
        // capture: true — деньги списываются сразу после оплаты (одностадийный платёж).
        // При capture: false платёж остаётся в waiting_for_capture и его нужно
        // подтверждать отдельным запросом /capture, иначе он истечёт и вернётся покупателю.
        capture: true,
        description: `Покупка: ${product.title}`,
        metadata: { product_id: product.id, buyer_id: req.user.id, buyer_name: req.user.name },
        confirmation: {
          type: 'redirect',
          return_url: `${config.baseUrl}/payment-return`,
        },
      },
      crypto.randomUUID()
    );

    // Запоминаем последний платёж пользователя — страница /payment-return по нему
    // узнает, что проверять, даже если вебхук от ЮKassa ещё не пришёл.
    pendingPayments.set(req.user.id, {
      provider: 'yookassa',
      paymentId: payment.id,
      productId: product.id,
      sellerId: product.seller_id,
      createdAt: Date.now(),
    });

    res.json({ paymentId: payment.id, confirmationUrl: payment.confirmation?.confirmation_url });
  } catch (err) {
    console.error('YooKassa payment error:', err);
    res.status(502).json({ error: 'Не удалось создать платёж: ' + (err.message || 'ошибка') });
  }
}));

// Отдаёт файл: из Cloudflare R2 (если настроен), иначе из базы.
// Имя файла и заголовок Content-Disposition выставляются через res.attachment.
async function sendStoredFile(res, file, downloadName) {
  const inBucket = Boolean(file.file_key && storage.isConfigured());

  if (!inBucket && !file.file_data) {
    res.status(404).json({ error: 'Файл не найден на сервере.' });
    return;
  }

  res.attachment(downloadName);

  if (inBucket) {
    const object = await storage.getObjectStream(file.file_key);
    if (object.contentLength) res.set('Content-Length', String(object.contentLength));
    await pipeline(object.stream, res);
    return;
  }

  res.set('Content-Length', String(file.file_data.length));
  res.send(file.file_data);
}

// Бесплатные ресурсы (цена 0) можно скачать сразу, без входа и без покупки.
app.get('/api/products/:id/download', wrap(async (req, res) => {
  const product = await store.getProduct(req.params.id);
  if (!product) return res.status(404).json({ error: 'Товар не найден.' });

  if (Number(product.price) > 0) {
    return res
      .status(403)
      .json({ error: 'Этот ресурс платный — сначала оформите покупку.' });
  }

  const file = await store.getProductFile(product.id);
  if (!file) {
    return res.status(404).json({ error: 'Файл не найден на сервере.' });
  }

  await sendStoredFile(res, file, product.file_name);
}));

app.get('/api/purchases/:productId/download', requireUser, wrap(async (req, res) => {
  const product = await store.getPurchasedProduct(req.params.productId, req.user.id);
  if (!product) return res.status(403).json({ error: 'Ресурс не приобретён.' });

  const file = await store.getProductFile(product.id);
  if (!file) {
    return res.status(404).json({ error: 'Файл не найден на сервере.' });
  }

  await sendStoredFile(res, file, product.file_name);
}));

// --- YooKassa Direct Payment Webhook --------------------------------------
// Сайт не видит данные карты. Покупатель вводит карту на странице оплаты ЮKassa.
// ЮKassa присылает webhook с результатом — сайт только проверяет и выдаёт товар.

// Проверяет платёж в ЮKassa и, если он успешно оплачен, выдаёт товар (ровно один раз).
// Возвращает состояние: succeeded | pending | canceled | unknown
async function confirmYookassaPayment(paymentId, sellerId) {
  if (!paymentId) return 'unknown';

  // Ключи ЮKassa — у продавца. Если продавец неизвестен (вебхук без метаданных),
  // перебираем продавцов: у кого ключи подходят — тот и есть владелец платежа.
  const candidates = sellerId
    ? [await store.getUser(sellerId)].filter(Boolean)
    : await store.listUsers();

  for (const seller of candidates) {
    const creds = sellerPaymentConfig(seller);
    if (!creds || creds.provider !== 'yookassa') continue;

    let remote;
    try {
      remote = await yookassaRequest(creds, 'GET', `/payments/${encodeURIComponent(paymentId)}`);
    } catch {
      continue;
    }
    if (!remote || !remote.id) continue;

    if (remote.status === 'canceled') return 'canceled';

    if (remote.status === 'succeeded' && remote.paid === true) {
      const metadata = remote.metadata || {};
      const productId = metadata.product_id;
      const buyerId = metadata.buyer_id;

      if (productId && buyerId) {
        const paidAmount = Math.round(Number(remote.amount?.value || 0));
        const result = await store.recordDirectPayment(
          paymentId,
          productId,
          buyerId,
          paidAmount
        );
        if (result.error) {
          console.error('recordDirectPayment error:', result.error);
        }
      }
      return 'succeeded';
    }

    return 'pending';
  }

  return 'unknown';
}

// Проверяет заказ в Альфа-Банке (getOrderStatus) и, если он оплачен, выдаёт товар.
// Возвращает состояние: succeeded | pending | canceled | unknown
async function confirmAlfaPayment(orderId) {
  if (!orderId) return 'unknown';

  const order = alfaOrders.get(String(orderId));
  if (!order) {
    console.warn('Alfa: заказ не найден в памяти (alfaOrders):', orderId);
    return 'unknown';
  }

  const creds = sellerPaymentConfig(await store.getUser(order.sellerId));
  if (!creds || creds.provider !== 'alfa') return 'unknown';

  let status;
  try {
    status = await alfaRequest(creds, 'getOrderStatus', { orderId: String(orderId) });
  } catch (err) {
    console.warn('Alfa getOrderStatus:', err.message || err);
    return 'pending';
  }

  const orderStatus = Number(status.orderStatus);
  const paymentState = status.paymentAmountInfo?.paymentState || '';

  // orderStatus: 2 — оплачен (списан), 6 — отклонён; 0/1/3/4/5 — промежуточные состояния
  if (orderStatus === 2 || paymentState === 'DEPOSITED') {
    // Суммы в ответе Альфы — в копейках.
    const deposited = Number(status.paymentAmountInfo?.depositedAmount || 0);
    const paidAmount = deposited > 0 ? Math.round(deposited / 100) : order.amount;

    const result = await store.recordDirectPayment(
      `alfa:${orderId}`,
      order.productId,
      order.buyerId,
      paidAmount
    );
    if (result.error) {
      console.error('recordDirectPayment (Alfa) error:', result.error);
    }

    return 'succeeded';
  }

  if (orderStatus === 6 || paymentState === 'DECLINED') return 'canceled';

  return 'pending';
}

// Вебхук ЮKassa (URL указывается в кабинете ЮKassa):
// https://<адрес сайта>/api/payments/yookassa/webhook
// События ЮKassa не подписаны, поэтому мы перепроверяем платёж запросом к API.
app.post('/api/payments/yookassa/webhook', wrap(async (req, res) => {
  const paymentId = req.body?.object?.id;
  if (!paymentId) return res.status(400).end();

  // Продавца определяем по товару из метаданных платежа — его ключи ЮKassa и нужны.
  let sellerId;
  const productId = req.body?.object?.metadata?.product_id;
  if (productId) {
    const product = await store.getProduct(productId);
    if (product) sellerId = product.seller_id;
  }

  try {
    await confirmYookassaPayment(paymentId, sellerId);
    res.status(200).end();
  } catch (err) {
    console.error('YooKassa webhook error:', err);
    res.status(500).end();
  }
}));

// Коллбэк Альфа-Банка (адрес указывается в настройках эквайринга):
// https://<адрес сайта>/api/payments/alfabank/callback
// Тело запроса не доверяем — перепроверяем заказ запросом getOrderStatus.
app.post(
  ['/api/payments/alfabank/callback', '/payment/alfabank/callback'],
  wrap(async (req, res) => {
    const orderId = String(req.body?.mdOrder || req.body?.orderId || '');
    if (!orderId) return res.status(400).end();

    try {
      await confirmAlfaPayment(orderId);
      res.status(200).end();
    } catch (err) {
      console.error('Alfa callback error:', err);
      res.status(500).end();
    }
  })
);

// Статус последнего платежа пользователя — для страницы /payment-return.
// Заодно подтверждает платёж, если вебхук/коллбэк ещё не пришёл.
async function checkPendingPayment(pending) {
  if (pending.provider === 'alfa') return confirmAlfaPayment(pending.paymentId);
  return confirmYookassaPayment(pending.paymentId, pending.sellerId);
}

async function paymentProviderConfigured(pending) {
  const creds = sellerPaymentConfig(await store.getUser(pending.sellerId));
  return Boolean(creds && creds.provider === pending.provider);
}

app.get(
  ['/api/payments/yookassa/status', '/api/payments/status'],
  requireUser,
  wrap(async (req, res) => {
    const pending = pendingPayments.get(req.user.id);
    if (!pending) return res.json({ status: 'none' });

    if (!(await paymentProviderConfigured(pending))) {
      return res.json({ status: 'not_configured' });
    }

    let state = 'unknown';
    try {
      state = await checkPendingPayment(pending);
    } catch (err) {
      console.error('Payment status error:', err);
      return res.json({ status: 'unknown' });
    }

    if (state === 'succeeded' || state === 'canceled') {
      pendingPayments.delete(req.user.id);
    }

    res.json({ status: state, paymentId: pending.paymentId, productId: pending.productId });
  })
);

// Страница, на которую ЮKassa возвращает покупателя после оплаты.
app.get('/payment-return', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'payment-return.html'));
});

// --- Withdrawals (продавец выводит заработанное) ---------------------------

app.post('/api/withdrawals', requireUser, wrap(async (req, res) => {
  const amount = Number(req.body.amount);
  const result = await store.createWithdrawal(req.user.id, amount, OWNER_PAYOUT_CARD);

  if (result.error === 'no_card') {
    return res.status(400).json({ error: 'Вывод средств недоступен: деньги поступают напрямую на реквизиты продавца.' });
  }
  if (result.error === 'min') {
    return res.status(400).json({ error: `Минимальная сумма вывода — ${MIN_WITHDRAWAL} ₽.` });
  }
  if (result.error === 'insufficient') {
    return res.status(400).json({ error: 'Недостаточно средств на балансе.' });
  }
  if (result.error) {
    return res.status(400).json({ error: 'Не удалось создать заявку на вывод.' });
  }

  res.json({
    ok: true,
    message: `Заявка создана: ${result.net} ₽ будут отправлены на карту ${result.card.slice(0, 4)}…${result.card.slice(-4)}. Комиссия ${result.fee} ₽ (${WITHDRAWAL_FEE_RATE * 100}%) направлена на счёт владельца.`,
    ...result,
  });
}));

// --- Ручная оплата: перевод по реквизитам продавца + скриншот и квитанция ---
// Деньги идут напрямую продавцу (на его телефон для СБП). Покупатель
// прикладывает квитанцию (обязательно) и скриншот оплаты (по желанию), вводит сумму и
// телефон получателя — сервер сверяет их с телефоном продавца и ценой.
// Затем продавец подтверждает оплату в кабинете, и товар открывается.

const manualUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 2 },
});

function normalizeDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

function normalizePhone(value) {
  const digits = normalizeDigits(value);
  if (digits.length === 11 && digits.startsWith('8')) return '7' + digits.slice(1);
  return digits;
}

// Совпадают ли введённые покупателем реквизиты получателя (телефон СБП) с реквизитами продавца
function recipientMatches(typed, seller) {
  const typedDigits = normalizeDigits(typed);
  if (!typedDigits || !seller) return false;

  const phone = normalizePhone(seller.payout_phone);
  if (phone) {
    const typedPhone = normalizePhone(typed);
    if (typedPhone === phone) return true;
    if (typedDigits.length === 10 && phone.endsWith(typedDigits)) return true;
  }

  return false;
}

app.post(
  '/api/products/:id/manual-payment',
  requireUser,
  manualUpload.fields([
    { name: 'screenshot', maxCount: 1 },
    { name: 'receipt', maxCount: 1 },
  ]),
  wrap(async (req, res) => {
    const product = await store.getProduct(req.params.id);
    if (!product) return res.status(404).json({ error: 'Товар не найден.' });
    if (product.seller_id === req.user.id) {
      return res.status(400).json({ error: 'Нельзя купить собственный ресурс.' });
    }
    if (!(Number(product.price) > 0)) {
      return res.status(400).json({ error: 'Ресурс бесплатный — скачайте его без оплаты.' });
    }
    if (await store.hasPurchase(product.id, req.user.id)) {
      return res.status(409).json({ error: 'Этот ресурс уже куплен.' });
    }
    if (await store.findPendingManualPayment(product.id, req.user.id)) {
      return res
        .status(409)
        .json({ error: 'Заявка на этот ресурс уже на проверке у продавца.' });
    }

    const seller = await store.getUser(product.seller_id);
    const sellerPhone = normalizePhone(seller && seller.payout_phone);
    if (!sellerPhone) {
      return res.status(503).json({ error: 'Продавец не указал телефон для оплаты через СБП.' });
    }

    const screenshot = req.files && req.files.screenshot && req.files.screenshot[0];
    const receipt = req.files && req.files.receipt && req.files.receipt[0];

    if (!receipt) {
      return res.status(400).json({
        error: 'Приложите квитанцию об успешной оплате — это обязательный файл.',
        code: 'files_required',
      });
    }

    const allowedMime = /^(image\/(png|jpeg|jpg|webp|gif)|application\/pdf)$/i;
    if (!allowedMime.test(receipt.mimetype)) {
      return res.status(400).json({
        error: 'Квитанция должна быть изображением (PNG, JPG, WEBP, GIF) или PDF.',
      });
    }
    if (screenshot && !allowedMime.test(screenshot.mimetype)) {
      return res.status(400).json({
        error: 'Скриншот оплаты должен быть изображением (PNG, JPG, WEBP, GIF) или PDF.',
      });
    }

    const recipientTyped = String(req.body.recipient || '').trim();
    const amountTyped = Number(
      String(req.body.amount || '')
        .replace(',', '.')
        .replace(/\s/g, '')
    );

    if (!recipientMatches(recipientTyped, seller)) {
      return res.status(400).json({
        code: 'recipient_mismatch',
        error:
          'Телефон получателя не совпадает с телефоном продавца для СБП. Укажите точно тот номер, который показан выше.',
      });
    }

    if (
      !Number.isFinite(amountTyped) ||
      Math.round(amountTyped * 100) !== Math.round(Number(product.price) * 100)
    ) {
      return res.status(400).json({
        code: 'amount_mismatch',
        error: `Сумма платежа должна быть ровно ${product.price} \u20bd.`,
      });
    }

    const created = await store.createManualPayment({
      productId: product.id,
      productTitle: product.title,
      sellerId: product.seller_id,
      buyerId: req.user.id,
      buyerName: req.user.name,
      buyerEmail: req.user.email,
      price: Number(product.price),
      recipientTyped,
      recipientExpected: sellerPhone,
      amountTyped: Math.round(amountTyped * 100) / 100,
      screenshot: screenshot ? screenshot.buffer : null,
      screenshotMime: screenshot ? screenshot.mimetype : '',
      receipt: receipt.buffer,
      receiptMime: receipt.mimetype,
    });

    res.status(201).json({ ok: true, request: created });
  })
);

// Заявки на оплату: входящие (продавец) и исходящие (покупатель)
app.get(
  '/api/manual-payments',
  requireUser,
  wrap(async (req, res) => {
    const incoming = await store.listManualPayments({ sellerId: req.user.id });
    const outgoing = await store.listManualPayments({ buyerId: req.user.id });
    res.json({ incoming, outgoing });
  })
);

// Файл заявки (скриншот или квитанция) — видит продавец товара и покупатель заявки.
app.get(
  '/api/manual-payments/:id/file/:kind',
  requireUser,
  wrap(async (req, res) => {
    const kind = req.params.kind;
    if (kind !== 'screenshot' && kind !== 'receipt') {
      return res.status(404).json({ error: 'Неизвестный файл.' });
    }

    const request = await store.getManualPayment(req.params.id);
    if (!request) return res.status(404).json({ error: 'Заявка не найдена.' });
    if (request.seller_id !== req.user.id && request.buyer_id !== req.user.id) {
      return res.status(403).json({ error: 'Нет доступа к файлу заявки.' });
    }

    const file = await store.getManualPaymentFile(request.id, kind);
    if (!file) return res.status(404).json({ error: 'Файл не найден.' });

    res.type(file.mime || 'application/octet-stream');
    res.set('Cache-Control', 'private, max-age=600');
    res.send(file.data);
  })
);

app.post(
  '/api/manual-payments/:id/confirm',
  requireUser,
  wrap(async (req, res) => {
    const result = await store.confirmManualPayment(req.params.id, req.user.id);
    if (result.error === 'not_found') return res.status(404).json({ error: 'Заявка не найдена.' });
    if (result.error === 'forbidden') {
      return res.status(403).json({ error: 'Это заявка другого продавца.' });
    }
    if (result.error === 'not_pending') {
      return res.status(409).json({ error: 'Заявка уже обработана.' });
    }
    if (result.error) return res.status(400).json({ error: 'Не удалось подтвердить оплату.' });

    res.json({ ok: true, duplicate: Boolean(result.duplicate) });
  })
);

app.post(
  '/api/manual-payments/:id/reject',
  requireUser,
  wrap(async (req, res) => {
    const result = await store.rejectManualPayment(req.params.id, req.user.id, req.body.reason);
    if (result.error === 'not_found') return res.status(404).json({ error: 'Заявка не найдена.' });
    if (result.error === 'forbidden') {
      return res.status(403).json({ error: 'Это заявка другого продавца.' });
    }
    if (result.error === 'not_pending') {
      return res.status(409).json({ error: 'Заявка уже обработана.' });
    }
    if (result.error) return res.status(400).json({ error: 'Не удалось отклонить заявку.' });

    res.json({ ok: true });
  })
);

// --- Errors & static ------------------------------------------------------

app.use('/auth', (_req, res) => {
  res.status(404).json({ error: 'Неизвестный маршрут авторизации' });
});

app.use(express.static(path.join(__dirname, '..')));

app.use((err, _req, res, _next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'Файл слишком большой: максимум 50 МБ.' });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Некорректный формат запроса.' });
  }
  console.error(err);
  res.status(500).json({ error: 'Внутренняя ошибка сервера' });
});

async function main() {
  // Слушаем порт СРАЗУ, ещё до похода за данными в сервис БД: хостинг проверяет порт
  // в первые 30 секунд, а поиск второго сайта может занять это время.
  config.sessionSecret = process.env.SESSION_SECRET || DEFAULT_SESSION_SECRET;

  // Хранилище: при DATABASE_URL — PostgreSQL (сжатый снимок), иначе память процесса
  const persistent = await store.init().catch((err) => {
    console.error('[db] init:', err.message);
    return false;
  });

  // Проверяем обязательные переменные окружения
  if (!config.yandex.clientId || !config.yandex.clientSecret) {
    console.error('\n❌ ОШИБКА: Не настроен вход через Yandex ID!');
    console.error('Добавьте в .env:');
    console.error('  YANDEX_ID_CLIENT_ID=ваш_client_id');
    console.error('  YANDEX_ID_CLIENT_SECRET=ваш_client_secret');
    console.error('  YANDEX_ID_REDIRECT_URI=https://localxepstore.layero.app/');
    console.error('\nБез этого вход через Yandex работать не будет.\n');
  }

  app.listen(config.port, '0.0.0.0', () => {
    console.log(`Server started: ${config.baseUrl} (port ${config.port})`);
    console.log(
      'Данные: ' +
        (persistent
          ? 'PostgreSQL (сжатый gzip-JSON в store_state, файлы в store_files)'
          : 'в памяти процесса (внешняя база не используется)') +
        '; файлы: ' +
        (storage.isConfigured()
          ? `S3-хранилище (бакет ${storage.getBucket()})`
          : persistent
            ? 'store_files в PostgreSQL (gzip)'
            : 'в памяти')
    );
    if (!persistent) {
      console.log(
        'Внимание: данные в памяти — при перезапуске/передеплое контейнера пользователи, ' +
          'балансы и ресурсы будут сброшены'
      );
    }
    if (!config.yandex.clientId) console.warn('YANDEX_ID_CLIENT_ID не задан — вход через Yandex недоступен');
    if (!config.yandex.clientSecret) console.warn('YANDEX_ID_CLIENT_SECRET не задан — вход через Yandex недоступен');
    console.log(
      'Оплата: деньги идут напрямую в эквайринг продавца — каждый продавец подключает ' +
        'свои реквизиты (ЮKassa или Альфа-Банк) в личном кабинете'
    );

    // Частая причина «вход не работает»: redirect_uri указывает на один домен,
    // а сайт открыт на другом — после входа Yandex вернёт человека на чужой адрес.
    try {
      const redirectHost = new URL(YANDEX_REDIRECT_URI).host;
      const siteHost = new URL(config.baseUrl).host;
      if (redirectHost !== siteHost) {
        console.warn(
          `YANDEX_ID_REDIRECT_URI (${redirectHost}) не совпадает с адресом сайта (${siteHost}). ` +
            'После входа через Yandex браузер уйдёт на чужой домен. Исправьте YANDEX_ID_REDIRECT_URI ' +
            `на https://${siteHost}/ и добавьте этот адрес в Callback URL приложения Yandex ID.`
        );
      }
    } catch {
      console.warn('Не удалось разобрать YANDEX_ID_REDIRECT_URI или BASE_URL');
    }
  });

  // Секрет сессий: переменная окружения → settings в памяти → встроенный постоянный.
  try {
    config.sessionSecret = await loadSessionSecret();
  } catch (err) {
    console.error('Не удалось получить секрет сессий:', err.message || err);
  }
}

main().catch((err) => {
  console.error('Не удалось запустить сервер:', err);
  process.exit(1);
});
