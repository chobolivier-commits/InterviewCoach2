import {
  consumeOne, getClientIp, getCredits, grantProIp, isProActive, isValidUserId,
  legacyAddEnabled, legacyAddFromRevenueCat, legacyIpGrantsEnabled, openSession, RATE, rateLimit,
} from './_lib/security.js';

// L'appli peut seulement : lire son solde (GET) et démarrer un entretien
// (POST « consume » : 1 crédit, ou Pro ; « start » : Pro uniquement, sinon 403 pro_not_active).
// Les crédits sont ajoutés uniquement par api/revenuecat-webhook.js après un achat confirmé.
export default async function handler(req, res) {
  const ip = getClientIp(req);

  try {
    if (!(await rateLimit('credits-ip', ip, RATE.creditsIp))) {
      return res.status(429).json({ error: 'rate_limited' });
    }

    if (req.method === 'GET') {
      const { userId } = req.query;
      if (!isValidUserId(userId)) {
        return res.status(400).json({ error: 'userId is required' });
      }
      const [credits, pro] = await Promise.all([getCredits(userId), isProActive(userId)]);
      // Appli publiée : un abonné Pro n'appelle jamais « consume », on autorise donc son IP ici.
      if (pro && legacyIpGrantsEnabled()) await grantProIp(ip);
      return res.status(200).json({ credits, pro });
    }

    if (req.method === 'POST') {
      const { userId, action } = req.body || {};
      if (!isValidUserId(userId) || !action) {
        return res.status(400).json({ error: 'userId and action are required' });
      }
      if (!(await rateLimit('credits-user', userId, RATE.creditsUser))) {
        return res.status(429).json({ error: 'rate_limited' });
      }

      if (action === 'consume' || action === 'start') {
        // Le montant envoyé par l'appli est ignoré : 1 entretien = 1 crédit.
        if (await isProActive(userId)) {
          const sessionToken = await openSession(userId, 'pro', ip);
          return res.status(200).json({ credits: await getCredits(userId), pro: true, sessionToken });
        }
        // « start » est réservé aux abonnés Pro : il ne consomme jamais de crédit.
        if (action === 'start') {
          return res.status(403).json({ error: 'pro_not_active', credits: await getCredits(userId) });
        }
        const balance = await consumeOne(userId);
        if (balance < 0) {
          return res.status(403).json({ error: 'Insufficient credits', credits: await getCredits(userId) });
        }
        const sessionToken = await openSession(userId, 'credit', ip);
        return res.status(200).json({ credits: balance, sessionToken });
      }

      if (action === 'add') {
        // COMPATIBILITÉ TEMPORAIRE (appli publiée) — à retirer, voir LEGACY_ADD_COMPAT.
        // Le montant envoyé est ignoré : seuls les achats confirmés par RevenueCat sont crédités.
        if (!legacyAddEnabled()) {
          return res.status(410).json({ error: 'Credits are added by the server after purchase' });
        }
        const granted = await legacyAddFromRevenueCat(userId);
        return res.status(200).json({ credits: await getCredits(userId), granted });
      }

      return res.status(400).json({ error: 'action must be "consume"' });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    console.error('Erreur credits:', e);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
}
