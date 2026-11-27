// Logique serveur partagée : identité, droits d'usage, crédits, RevenueCat.
// Les fichiers de api/ préfixés par « _ » ne sont pas exposés comme routes par Vercel.
import crypto from 'node:crypto';
import { redis } from './redis.js';

// ---------------------------------------------------------------------------
// Paramètres fixés côté serveur
// ---------------------------------------------------------------------------
export const CHAT_MODEL = 'claude-sonnet-4-6';
export const CHAT_MAX_TOKENS = 1000;
export const TTS_MODEL = 'tts-1';
export const TTS_MAX_CHARS = 1500;

export const LIMITS = {
  systemChars: 20000,        // prompt système (contient CV + annonce)
  userMsgChars: 4000,        // une réponse du candidat
  assistantMsgChars: 8000,   // un message du recruteur renvoyé dans l'historique
  messages: 80,
  totalChars: 150000,
};

export const PRO_ENTITLEMENT = 'Unlimited';

// Budget d'appels par entretien (chat, speech)
const BUDGETS = {
  credit: { chat: 45, speech: 50 },
  pro: { chat: 45, speech: 50 },
  trial: { chat: 5, speech: 6 },
};
const SESSION_TTL = 3 * 3600;
const PRO_IP_GRANT = { chat: 120, speech: 150, ttl: 6 * 3600 };

// Requêtes par minute
export const RATE = {
  chatUser: 12, speechUser: 20,
  chatIp: 30, speechIp: 45,
  creditsUser: 10, creditsIp: 60,
  ipGlobal: 90,
};

// Achats de packs antérieurs à cette date : déjà crédités par l'ancienne action « add ».
const DEFAULT_CUTOFF = '2026-11-27T23:32:00Z';
const IDEMPOTENCY_TTL = 400 * 24 * 3600;

const env = (v, fallback = undefined) => (v === undefined || v === '' ? fallback : v);

export function cutoffMs() {
  const t = Date.parse(env(process.env.CREDITS_CUTOFF_ISO, DEFAULT_CUTOFF));
  return Number.isFinite(t) ? t : Date.parse(DEFAULT_CUTOFF);
}

// Compatibilité avec l'appli déjà publiée (à couper après mise à jour de l'appli)
export const legacyIpGrantsEnabled = () => env(process.env.LEGACY_IP_GRANTS, 'on') !== 'off';
export const legacyAddEnabled = () => env(process.env.LEGACY_ADD_COMPAT, 'on') !== 'off';

// Produits « pack » → nombre d'entretiens. Ex : {"recruito_pack_3":3,"recruito_pack_8":8}
export function packCredits(productId) {
  if (!productId) return 0;
  let map = {};
  try {
    map = JSON.parse(env(process.env.PACK_PRODUCTS, '{}'));
  } catch {
    console.error('PACK_PRODUCTS invalide (JSON attendu)');
  }
  const n = Number(map[productId]);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

// ---------------------------------------------------------------------------
// Identité
// ---------------------------------------------------------------------------
const USER_ID_RE = /^[A-Za-z0-9$:._@\-]{1,128}$/;

export const isValidUserId = (id) => typeof id === 'string' && USER_ID_RE.test(id);

export function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim();
  return first || req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
}

export function getUserId(req) {
  const id = req.headers['x-user-id'] ?? req.body?.userId ?? req.query?.userId;
  return isValidUserId(id) ? id : null;
}

function getSessionToken(req) {
  const t = req.headers['x-session-token'] ?? req.body?.sessionToken;
  return typeof t === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(t) ? t : null;
}

// ---------------------------------------------------------------------------
// Limitation de débit (fenêtre fixe d'une minute)
// ---------------------------------------------------------------------------
export async function rateLimit(scope, id, max) {
  const r = redis();
  const key = `rl:${scope}:${id}:${Math.floor(Date.now() / 60000)}`;
  const n = await r.incr(key);
  if (n === 1) await r.expire(key, 70);
  return n <= max;
}

// ---------------------------------------------------------------------------
// Abonnement Pro (RevenueCat REST v1 + cache Redis)
// ---------------------------------------------------------------------------
export async function fetchSubscriber(userId) {
  const key = env(process.env.REVENUECAT_SECRET_KEY);
  if (!key) throw new Error('REVENUECAT_SECRET_KEY manquante');
  const res = await fetch(
    `https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(userId)}`,
    { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' } },
  );
  if (!res.ok) throw new Error(`RevenueCat HTTP ${res.status}`);
  const data = await res.json();
  return data.subscriber || {};
}

function proExpiryFromSubscriber(sub) {
  const ent = sub?.entitlements?.[PRO_ENTITLEMENT];
  if (!ent) return 0;
  if (!ent.expires_date) return Infinity; // à vie
  const exp = Math.max(
    Date.parse(ent.expires_date) || 0,
    Date.parse(ent.grace_period_expires_date || '') || 0,
  );
  return exp;
}

export async function setProCache(userId, active, expiresAtMs) {
  const r = redis();
  if (active) {
    const remaining = expiresAtMs === Infinity ? 3600 : Math.floor((expiresAtMs - Date.now()) / 1000);
    if (remaining <= 0) return r.set(`pro:${userId}`, '0', { ex: 120 });
    return r.set(`pro:${userId}`, '1', { ex: Math.min(3600, remaining) });
  }
  return r.set(`pro:${userId}`, '0', { ex: 120 });
}

export async function isProActive(userId) {
  if (!isValidUserId(userId)) return false;
  const cached = await redis().get(`pro:${userId}`);
  if (cached !== null && cached !== undefined) return String(cached) === '1';
  try {
    const exp = proExpiryFromSubscriber(await fetchSubscriber(userId));
    const active = exp > Date.now();
    await setProCache(userId, active, exp);
    return active;
  } catch (e) {
    console.error('Vérification Pro impossible:', e.message);
    return false; // en cas d'erreur : refus, sans mise en cache
  }
}

// ---------------------------------------------------------------------------
// Sessions d'entretien
// ---------------------------------------------------------------------------
async function grantIp(ip, budget, ttl, cap = null) {
  if (!legacyIpGrantsEnabled() || !ip || ip === 'unknown') return;
  const r = redis();
  const key = `grant:ip:${ip}`;
  const chat = await r.hincrby(key, 'chat', budget.chat);
  const speech = await r.hincrby(key, 'speech', budget.speech);
  if (cap && (chat > cap.chat || speech > cap.speech)) {
    await r.hset(key, { chat: Math.min(chat, cap.chat), speech: Math.min(speech, cap.speech) });
  }
  await r.expire(key, ttl);
}

export async function grantProIp(ip) {
  await grantIp(ip, PRO_IP_GRANT, PRO_IP_GRANT.ttl, PRO_IP_GRANT);
}

export async function openSession(userId, kind, ip) {
  const budget = BUDGETS[kind];
  const token = crypto.randomBytes(24).toString('base64url');
  const r = redis();
  const key = `sess:${token}`;
  await r.hset(key, { userId, kind, chat: budget.chat, speech: budget.speech });
  await r.expire(key, SESSION_TTL);
  // Appli publiée : elle n'envoie pas encore le jeton, on autorise donc son IP.
  await grantIp(ip, budget, SESSION_TTL);
  return token;
}

/**
 * Vérifie qu'un appel chat/speech est autorisé et décompte le budget.
 * Ordre : jeton de session → abonnement Pro (userId) → autorisation IP (appli publiée).
 */
export async function authorizeUsage(req, kind) {
  const r = redis();
  const ip = getClientIp(req);

  if (!(await rateLimit('ip', ip, RATE.ipGlobal))) {
    return { ok: false, status: 429, error: 'rate_limited' };
  }

  let subject = null;
  let budgetKey = null;

  const token = getSessionToken(req);
  if (token && (await r.exists(`sess:${token}`))) {
    const owner = await r.hget(`sess:${token}`, 'userId');
    subject = `u:${owner}`;
    budgetKey = `sess:${token}`;
  } else {
    const userId = getUserId(req);
    if (userId && (await isProActive(userId))) {
      subject = `u:${userId}`;
    } else if (legacyIpGrantsEnabled() && (await r.exists(`grant:ip:${ip}`))) {
      subject = `ip:${ip}`;
      budgetKey = `grant:ip:${ip}`;
    }
  }

  if (!subject) {
    return { ok: false, status: 402, error: 'no_entitlement' };
  }

  const isIp = subject.startsWith('ip:');
  const max = kind === 'chat'
    ? (isIp ? RATE.chatIp : RATE.chatUser)
    : (isIp ? RATE.speechIp : RATE.speechUser);
  if (!(await rateLimit(kind, subject, max))) {
    return { ok: false, status: 429, error: 'rate_limited' };
  }

  if (budgetKey) {
    const left = await r.hincrby(budgetKey, kind, -1);
    if (left < 0) return { ok: false, status: 403, error: 'session_quota_exceeded' };
  }

  return { ok: true, subject };
}

// ---------------------------------------------------------------------------
// Crédits (opérations atomiques en Lua)
// ---------------------------------------------------------------------------
export const SCRIPTS = {
  // KEYS: credits ; renvoie le nouveau solde ou -1 si insuffisant
  consume: `
local cur = tonumber(redis.call('GET', KEYS[1]) or '0') or 0
if cur < 1 then return -1 end
return redis.call('DECRBY', KEYS[1], 1)`,

  // KEYS: credits, txKey, purchaseKey, refundKey ; ARGV: amount, ttl
  // renvoie le nouveau solde, -1 si remboursé, -2 si déjà crédité
  grant: `
if redis.call('EXISTS', KEYS[4]) == 1 then return -1 end
if redis.call('EXISTS', KEYS[2]) == 1 or redis.call('EXISTS', KEYS[3]) == 1 then return -2 end
redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[2])
redis.call('SET', KEYS[3], ARGV[1], 'EX', ARGV[2])
return redis.call('INCRBY', KEYS[1], ARGV[1])`,

  // KEYS: credits, refundKey, txKey, purchaseKey ; ARGV: amount, preCutoff, ttl
  // renvoie le nouveau solde, -2 si déjà traité, -3 si jamais crédité
  refund: `
if not redis.call('SET', KEYS[2], ARGV[1], 'NX', 'EX', ARGV[3]) then return -2 end
if redis.call('EXISTS', KEYS[3]) == 0 and redis.call('EXISTS', KEYS[4]) == 0 and ARGV[2] ~= '1' then return -3 end
local cur = tonumber(redis.call('GET', KEYS[1]) or '0') or 0
local nv = cur - tonumber(ARGV[1])
if nv < 0 then nv = 0 end
redis.call('SET', KEYS[1], nv)
return nv`,
};

export async function getCredits(userId) {
  return Number((await redis().get(`credits:${userId}`)) ?? 0) || 0;
}

export async function consumeOne(userId) {
  return Number(await redis().eval(SCRIPTS.consume, [`credits:${userId}`], []));
}

// Deux clés d'idempotence : id de transaction store + (utilisateur, produit, seconde d'achat).
const purchaseKey = (userId, productId, purchasedMs) =>
  `rc:purchase:${userId}:${productId}:${Math.floor(purchasedMs / 1000)}`;

export async function grantPack({ userId, productId, txId, purchasedMs, amount }) {
  return Number(await redis().eval(
    SCRIPTS.grant,
    [`credits:${userId}`, `rc:tx:${txId}`, purchaseKey(userId, productId, purchasedMs), `rc:refund:${txId}`],
    [String(amount), String(IDEMPOTENCY_TTL)],
  ));
}

export async function refundPack({ userId, productId, txId, purchasedMs, amount }) {
  const preCutoff = purchasedMs && purchasedMs < cutoffMs() ? '1' : '0';
  return Number(await redis().eval(
    SCRIPTS.refund,
    [`credits:${userId}`, `rc:refund:${txId}`, `rc:tx:${txId}`, purchaseKey(userId, productId, purchasedMs || 0)],
    [String(amount), preCutoff, String(IDEMPOTENCY_TTL)],
  ));
}

/**
 * Compatibilité appli publiée : l'ancienne action « add » ne crédite plus le montant
 * envoyé, elle va chercher chez RevenueCat les achats de packs récents de cet
 * utilisateur et crédite ceux qui ne l'ont pas encore été (même idempotence que le webhook).
 */
export async function legacyAddFromRevenueCat(userId) {
  const sub = await fetchSubscriber(userId);
  const now = Date.now();
  const cutoff = cutoffMs();
  let granted = 0;
  for (const [productId, txs] of Object.entries(sub.non_subscriptions || {})) {
    const amount = packCredits(productId);
    if (!amount || !Array.isArray(txs)) continue;
    for (const tx of txs) {
      const purchasedMs = Date.parse(tx.purchase_date);
      if (!Number.isFinite(purchasedMs) || purchasedMs < cutoff || now - purchasedMs > 2 * 3600 * 1000) continue;
      const txId = tx.store_transaction_id || tx.id;
      if (!txId) continue;
      const res = await grantPack({ userId, productId, txId, purchasedMs, amount });
      if (res >= 0) granted += amount;
    }
  }
  return granted;
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}
