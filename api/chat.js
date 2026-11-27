import { authorizeUsage, CHAT_MAX_TOKENS, CHAT_MODEL, LIMITS } from './_lib/security.js';

function validate(body) {
  const { system, messages } = body || {};
  if (system !== undefined && typeof system !== 'string') return 'system invalide';
  if ((system || '').length > LIMITS.systemChars) return 'CV/annonce trop longs';
  if (!Array.isArray(messages) || messages.length === 0) return 'messages requis';
  if (messages.length > LIMITS.messages) return 'conversation trop longue';
  let total = (system || '').length;
  for (const m of messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) return 'rôle invalide';
    if (typeof m.content !== 'string') return 'contenu texte uniquement';
    const max = m.role === 'user' ? LIMITS.userMsgChars : LIMITS.assistantMsgChars;
    if (m.content.length > max) return 'message trop long';
    total += m.content.length;
  }
  if (total > LIMITS.totalChars) return 'conversation trop longue';
  return null;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const invalid = validate(req.body);
  if (invalid) return res.status(413).json({ error: invalid });

  try {
    const auth = await authorizeUsage(req, 'chat');
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
      },
      // Seuls ces champs sont transmis : modèle et max_tokens imposés par le serveur.
      body: JSON.stringify({
        model: CHAT_MODEL,
        max_tokens: CHAT_MAX_TOKENS,
        ...(req.body.system ? { system: req.body.system } : {}),
        messages: req.body.messages.map((m) => ({ role: m.role, content: m.content })),
      }),
    });

    const data = await response.json();
    return res.status(response.status).json(data);
  } catch (e) {
    console.error('Erreur chat:', e);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
}
