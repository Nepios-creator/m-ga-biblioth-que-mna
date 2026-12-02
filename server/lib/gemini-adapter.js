// Adaptateur Google Gemini.
// Toutes les fonctions IA du site (assistant, questions EBK, tests des livres...) appellent l'API Mistral.
// Quand GEMINI_API_KEY est définie sur Render, ces appels sont redirigés vers Google Gemini, sans toucher au reste du code.
// La clé n'est JAMAIS écrite dans GitHub : elle vit uniquement dans Render.
// Fiabilité : plusieurs modèles Gemini sont essayés l'un après l'autre (rapide d'abord), avec un délai maximal par essai.
// Retour en arrière : supprimer GEMINI_API_KEY sur Render.
const KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;

if (KEY && typeof global.fetch === 'function') {
  const realMistral = !!process.env.MISTRAL_API_KEY;
  if (!realMistral) process.env.MISTRAL_API_KEY = 'via-gemini';

  const MODELS = [...new Set([process.env.GEMINI_MODEL, 'gemini-3.5-flash-lite', 'gemini-flash-latest'].filter(Boolean))];
  const MISTRAL_URL = 'https://api.mistral.ai/v1/chat/completions';
  const ATTEMPT_MS = 50000;     // délai maximal d'un essai
  const TOTAL_MS = 105000;     // délai maximal pour l'ensemble des essais
  const originalFetch = global.fetch.bind(global);

  const reply = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function toGeminiPayload(body) {
    const system = [];
    const contents = [];
    const push = (role, text) => {
      const last = contents[contents.length - 1];
      if (last && last.role === role) last.parts[0].text += '\n\n' + text;
      else contents.push({ role, parts: [{ text }] });
    };
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    let wantsJson = false;
    msgs.forEach((m, i) => {
      const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      if (m.role === 'system') system.push(text);
      else if (m.role === 'assistant') {
        push('model', text);
        if (i === msgs.length - 1) push('user', 'Ta réponse a été interrompue. Continue exactement là où tu t\'es arrêté, sans rien répéter de ce qui précède, jusqu\'à la fin de ta réponse.');
      } else {
        push('user', text);
        wantsJson = i === msgs.length - 1 && /objet JSON/i.test(text);
      }
    });
    if (!contents.length || contents[0].role !== 'user') contents.unshift({ role: 'user', parts: [{ text: 'Bonjour' }] });
    const generationConfig = { maxOutputTokens: Math.min(32768, Math.max(8192, (Number(body.max_tokens) || 4000) * 2)) };
    if (wantsJson) generationConfig.responseMimeType = 'application/json';   // réponse JSON propre, sans texte autour
    const payload = { contents, generationConfig };
    if (system.length) payload.systemInstruction = { parts: [{ text: system.join('\n\n') }] };
    return payload;
  }

  // Signal qui s'arrête soit quand l'appelant annule, soit après ms millisecondes
  function timedSignal(parent, ms) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), ms);
    if (parent) { if (parent.aborted) ctrl.abort(); else parent.addEventListener('abort', () => ctrl.abort(), { once: true }); }
    return { signal: ctrl.signal, done: () => clearTimeout(t) };
  }

  async function callGemini(body, parentSignal) {
    const payload = JSON.stringify(toGeminiPayload(body));
    const started = Date.now();
    let lastErr = 'Erreur du service IA Google';
    let lastStatus = 502;
    for (let round = 0; round < 2; round++) {
      for (const model of MODELS) {
        if (parentSignal && parentSignal.aborted) return { ok: false, status: 499, data: { message: lastErr, error: { message: lastErr } } };
        if (Date.now() - started > TOTAL_MS) return { ok: false, status: lastStatus, data: { message: lastErr, error: { message: lastErr } } };
        const t = timedSignal(parentSignal, ATTEMPT_MS);
        try {
          const r = await originalFetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY },
            body: payload,
            signal: t.signal,
          });
          const d = await r.json().catch(() => ({}));
          if (r.ok) {
            const cand = d.candidates && d.candidates[0];
            const parts = (cand && cand.content && cand.content.parts) || [];
            const text = parts.filter((p) => !p.thought).map((p) => p.text || '').join('');
            if (text.trim()) {
              return { ok: true, status: 200, data: { choices: [{ message: { role: 'assistant', content: text }, finish_reason: cand && cand.finishReason === 'MAX_TOKENS' ? 'length' : 'stop' }] } };
            }
            lastErr = 'Réponse vide du modèle ' + model;
            lastStatus = 502;
          } else {
            lastErr = (d.error && d.error.message) || ('Erreur ' + r.status);
            lastStatus = r.status;
            console.error(`[ia] ${model} : ${r.status} ${String(lastErr).slice(0, 160)}`);
            // Clé refusée ou requête invalide : inutile d'essayer les autres modèles
            if ([400, 401, 403].includes(r.status) && !/model|not found|not supported/i.test(String(lastErr))) {
              return { ok: false, status: r.status, data: { message: lastErr, error: { message: lastErr } } };
            }
          }
        } catch (err) {
          lastErr = (err && err.name === 'AbortError') ? 'délai dépassé (' + model + ')' : String(err && err.message || err);
          lastStatus = 504;
          console.error(`[ia] ${model} : ${lastErr}`);
        } finally { t.done(); }
      }
      await sleep(1500);
    }
    return { ok: false, status: lastStatus, data: { message: lastErr, error: { message: lastErr } } };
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

  console.log(`[ia] Les fonctions IA du site passent par Google Gemini (modèles : ${MODELS.join(', ')}).`);
}
