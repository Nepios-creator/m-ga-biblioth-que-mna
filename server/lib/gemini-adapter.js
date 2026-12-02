// Adaptateur Google Gemini.
// Toutes les fonctions IA du site (assistant, questions EBK, tests des livres...) appellent l'API Mistral.
// Quand la variable GEMINI_API_KEY est définie sur Render, ces appels sont redirigés vers Google Gemini,
// sans toucher au reste du code. La clé n'est JAMAIS écrite dans GitHub : elle vit uniquement dans Render.
// Retour en arrière : supprimer GEMINI_API_KEY sur Render (le site reprend alors Mistral avec MISTRAL_API_KEY).
const KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;

if (KEY && typeof global.fetch === 'function') {
  const realMistral = !!process.env.MISTRAL_API_KEY;
  // Le reste du code vérifie la présence de MISTRAL_API_KEY avant d'activer l'IA : on la marque comme présente.
  if (!realMistral) process.env.MISTRAL_API_KEY = 'via-gemini';

  const MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
  const MISTRAL_URL = 'https://api.mistral.ai/v1/chat/completions';
  const originalFetch = global.fetch.bind(global);

  const reply = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

  function toGeminiPayload(body) {
    const system = [];
    const contents = [];
    const push = (role, text) => {
      const last = contents[contents.length - 1];
      if (last && last.role === role) last.parts[0].text += '\n\n' + text;
      else contents.push({ role, parts: [{ text }] });
    };
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    msgs.forEach((m, i) => {
      const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      if (m.role === 'system') system.push(text);
      else if (m.role === 'assistant') {
        push('model', text);
        // Poursuite d'une réponse coupée : Gemini n'accepte pas de finir sur un tour « model »
        if (i === msgs.length - 1) push('user', 'Ta réponse a été interrompue. Continue exactement là où tu t\'es arrêté, sans rien répéter de ce qui précède, jusqu\'à la fin de ta réponse.');
      } else push('user', text);
    });
    if (!contents.length || contents[0].role !== 'user') contents.unshift({ role: 'user', parts: [{ text: 'Bonjour' }] });
    const payload = {
      contents,
      generationConfig: { maxOutputTokens: Math.min(32768, Math.max(8192, (Number(body.max_tokens) || 4000) * 2)) },
    };
    if (system.length) payload.systemInstruction = { parts: [{ text: system.join('\n\n') }] };
    return payload;
  }

  async function callGemini(body, signal) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
    const payload = JSON.stringify(toGeminiPayload(body));
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await originalFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY },
        body: payload,
        signal,
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok) {
        const cand = d.candidates && d.candidates[0];
        const parts = (cand && cand.content && cand.content.parts) || [];
        const text = parts.filter((p) => !p.thought).map((p) => p.text || '').join('');
        return { ok: true, status: 200, data: { choices: [{ message: { role: 'assistant', content: text }, finish_reason: cand && cand.finishReason === 'MAX_TOKENS' ? 'length' : 'stop' }] } };
      }
      const msg = (d.error && d.error.message) || 'Erreur du service IA Google';
      last = { ok: false, status: r.status, data: { message: msg, error: { message: msg } } };
      if (![429, 500, 502, 503, 504].includes(r.status)) break;
      await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)));
    }
    return last;
  }

  global.fetch = async function patchedFetch(input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    if (url.startsWith(MISTRAL_URL) && init && typeof init.body === 'string') {
      try {
        const g = await callGemini(JSON.parse(init.body), init.signal);
        if (g.ok || !realMistral) return reply(g.status, g.data);
        console.error('[ia] Gemini a échoué, repli sur Mistral :', g.data.message);
      } catch (err) {
        if (!realMistral) return reply(502, { message: 'Erreur du service IA : ' + err.message, error: { message: err.message } });
        console.error('[ia] Gemini a échoué, repli sur Mistral :', err.message);
      }
    }
    return originalFetch(input, init);
  };

  console.log(`[ia] Les fonctions IA du site passent par Google Gemini (modèle ${MODEL}).`);
}
