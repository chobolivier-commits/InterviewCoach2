import { redis } from './_lib/redis.js';
import { safeEqual } from './_lib/security.js';

// Réveil quotidien de la base Redis (Upstash Free supprime une base inactive 14 jours).
// Appelée par Vercel Cron (voir vercel.json), qui envoie « Authorization: Bearer ${CRON_SECRET} ».
export default async function handler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return res.status(500).json({ error: 'CRON_SECRET manquant' });
  }
  if (!safeEqual(req.headers.authorization || '', `Bearer ${secret}`)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const isoNow = new Date().toISOString();
    await redis().set('keepalive:last', isoNow);
    const at = await redis().get('keepalive:last');
    return res.status(200).json({ ok: at === isoNow, at });
  } catch (e) {
    console.error('Erreur keepalive Redis:', e);
    return res.status(500).json({ error: 'Erreur Redis' });
  }
}
