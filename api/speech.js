import { Buffer } from 'node:buffer';
import { authorizeUsage, TTS_MAX_CHARS, TTS_MODEL } from './_lib/security.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { text } = req.body || {};
  if (typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'Text is required' });
  }
  // Longueur et voix imposées par le serveur : seules les deux voix de l'appli sont possibles.
  const input = text.trim().slice(0, TTS_MAX_CHARS);
  const voice = req.body.voice === 'nova' ? 'nova' : 'onyx';

  try {
    const auth = await authorizeUsage(req, 'speech');
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    const response = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: TTS_MODEL, voice, input }),
    });

    if (!response.ok) {
      console.error('OpenAI TTS error:', response.status, await response.text());
      return res.status(502).json({ error: 'OpenAI TTS error' });
    }

    const audioBuffer = await response.arrayBuffer();
    const base64Audio = Buffer.from(audioBuffer).toString('base64');

    return res.status(200).json({ audio: base64Audio });
  } catch (e) {
    console.error('Erreur speech:', e);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
}
