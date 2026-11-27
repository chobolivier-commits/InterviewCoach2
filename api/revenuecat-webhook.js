import { redis } from './_lib/redis.js';
import {
  cutoffMs, grantPack, isValidUserId, packCredits, PRO_ENTITLEMENT, refundPack, safeEqual, setProCache,
} from './_lib/security.js';

// Événements qui laissent l'abonnement actif jusqu'à expiration_at_ms
const SUB_ACTIVE_EVENTS = new Set([
  'INITIAL_PURCHASE', 'RENEWAL', 'UNCANCELLATION', 'PRODUCT_CHANGE',
  'SUBSCRIPTION_EXTENDED', 'TEMPORARY_ENTITLEMENT_GRANT', 'REFUND_REVERSED',
]);

function userIdsOf(event) {
  const ids = [event.app_user_id, event.original_app_user_id, ...(event.aliases || []),
    ...(event.transferred_from || []), ...(event.transferred_to || [])];
  return [...new Set(ids.filter(isValidUserId))];
}

async function handlePack(event, amount) {
  const userId = event.app_user_id;
  if (!isValidUserId(userId)) return 'invalid_user';
  const txId = event.transaction_id || event.original_transaction_id || event.id;
  const purchasedMs = Number(event.purchased_at_ms) || 0;
  const tx = { userId, productId: event.product_id, txId, purchasedMs, amount };

  switch (event.type) {
    case 'NON_RENEWING_PURCHASE':
    case 'INITIAL_PURCHASE': {
      if (purchasedMs && purchasedMs < cutoffMs()) return 'before_cutoff';
      const r = await grantPack(tx);
      return r === -1 ? 'already_refunded' : r === -2 ? 'duplicate' : `granted:${amount}`;
    }
    case 'CANCELLATION': { // pour un achat non renouvelable, CANCELLATION = remboursement
      const r = await refundPack(tx);
      return r === -2 ? 'duplicate' : r === -3 ? 'never_granted' : `revoked:${amount}`;
    }
    case 'REFUND_REVERSED': {
      const r = redis();
      if (await r.del(`rc:refund:${txId}`)) {
        await r.incrby(`credits:${userId}`, amount);
        return `restored:${amount}`;
      }
      return 'noop';
    }
    default:
      return 'ignored';
  }
}

async function handleSubscription(event) {
  const ids = userIdsOf(event);
  const exp = Number(event.expiration_at_ms) || 0;
  const r = redis();
  for (const id of ids) {
    if (SUB_ACTIVE_EVENTS.has(event.type) && exp > Date.now()) {
      await setProCache(id, true, exp);
    } else if (event.type === 'EXPIRATION') {
      await setProCache(id, false);
    } else {
      await r.del(`pro:${id}`); // sera relu auprès de RevenueCat au prochain appel
    }
  }
  return `pro_cache:${ids.length}`;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const expected = process.env.REVENUECAT_WEBHOOK_AUTH;
  if (!expected || !safeEqual(req.headers.authorization || '', expected)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const event = req.body?.event;
  if (!event?.type) return res.status(400).json({ error: 'event manquant' });
  if (event.type === 'TEST') return res.status(200).json({ ok: true, result: 'test' });

  try {
    const amount = packCredits(event.product_id);
    let result;
    if (amount) {
      result = await handlePack(event, amount);
    } else if (
      (event.entitlement_ids || []).includes(PRO_ENTITLEMENT)
      || event.entitlement_id === PRO_ENTITLEMENT
      || event.period_type // présent uniquement sur les abonnements
    ) {
      result = await handleSubscription(event);
    } else {
      result = 'ignored';
    }
    console.log('RevenueCat webhook', event.type, event.product_id, result);
    return res.status(200).json({ ok: true, result });
  } catch (e) {
    console.error('Erreur webhook RevenueCat:', e);
    return res.status(500).json({ error: 'Erreur serveur' }); // RevenueCat réessaiera
  }
}
