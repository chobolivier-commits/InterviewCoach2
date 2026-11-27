import { google } from 'googleapis';
import { redis } from './_lib/redis.js';
import { getClientIp, isValidUserId, openSession, rateLimit } from './_lib/security.js';

async function verifyIntegrityToken(token) {
  const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_KEY);
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/playintegrity'],
  });
  const authClient = await auth.getClient();
  const playintegrity = google.playintegrity({ version: 'v1', auth: authClient });

  const packageName = 'com.choberto.interviewcoach';
  const result = await playintegrity.v1.decodeIntegrityToken({
    packageName,
    requestBody: { integrityToken: token },
  });

  return result.data.tokenPayloadExternal;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { deviceId, integrityToken } = req.body;
  const clientIp = getClientIp(req);

  if (!isValidUserId(deviceId)) {
    return res.status(400).json({ error: 'deviceId manquant' });
  }
  if (!integrityToken) {
    return res.status(400).json({ error: 'integrityToken manquant' });
  }

  try {
    if (!(await rateLimit('integrity-ip', clientIp, 10))) {
      return res.status(429).json({ error: 'rate_limited' });
    }

    // 0. Vérifier le token Play Integrity auprès de Google
    let payload;
    try {
      payload = await verifyIntegrityToken(integrityToken);
    } catch (err) {
      console.error('Erreur décodage token Play Integrity:', err);
      return res.status(200).json({
        eligible: false,
        reason: 'invalid_integrity_token',
      });
    }

    const appIntegrity = payload?.appIntegrity?.appRecognitionVerdict;
    const deviceIntegrity = payload?.deviceIntegrity?.deviceRecognitionVerdict || [];
    const appLicensing = payload?.accountDetails?.appLicensingVerdict;

    const isAppValid = appIntegrity === 'PLAY_RECOGNIZED';
    const isDeviceValid = deviceIntegrity.includes('MEETS_DEVICE_INTEGRITY');

    if (!isAppValid || !isDeviceValid) {
      return res.status(200).json({
        eligible: false,
        reason: 'failed_integrity_check',
        details: { appIntegrity, deviceIntegrity, appLicensing },
      });
    }

    // 1 + 2. Marque le device (permanent) de façon atomique : un seul essai à vie,
    // même si plusieurs requêtes arrivent en même temps.
    const deviceKey = `trial:device:${deviceId}`;
    const firstUse = await redis().set(deviceKey, true, { nx: true }); // pas de TTL = permanent

    if (firstUse !== 'OK') {
      return res.status(200).json({
        eligible: false,
        reason: 'device_already_used',
      });
    }

    // 3. Ouvre une session d'essai (budget limité d'appels chat/speech)
    const sessionToken = await openSession(deviceId, 'trial', clientIp);

    return res.status(200).json({
      eligible: true,
      sessionToken,
    });
  } catch (error) {
    console.error('Erreur verify-integrity:', error);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
}
