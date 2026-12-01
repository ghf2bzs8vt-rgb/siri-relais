const SITE = "https://ghf2bzs8vt-rgb.github.io";
const MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "llama-3.1-8b-instant", "qwen/qwen3.6-27b"];
const FAST = ["openai/gpt-oss-20b", "llama-3.1-8b-instant", "openai/gpt-oss-120b"];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const CORS = {
  "Access-Control-Allow-Origin": SITE,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Vary": "Origin"
};
const json = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

function b64ToBlob(b64, type) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

async function groq(env, model, messages, maxTokens) {
  const payload = { model, messages, max_completion_tokens: maxTokens, temperature: 0.4 };
  if (model.startsWith("openai/gpt-oss")) payload.reasoning_effort = "low";
  const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + env.GROQ_KEY },
    body: JSON.stringify(payload)
  });
  const j = await r.json().catch(() => ({}));
  const a = ((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "")
    .replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  return { r, j, a };
}

async function prepPrompt(env, text, edit) {
  const sys =
    'Tu prépares une demande d\'image pour un modèle d\'IA. Réponds UNIQUEMENT par du JSON: {"ok":true,"prompt":"..."} ou {"ok":false}. ' +
    "Mets ok=false si la demande contient: nudité ou contenu sexuel; tout contenu sexuel ou suggestif impliquant un mineur ou une personne qui semble mineure; violence graphique ou gore; haine ou harcèlement; ou un montage d'une personne réelle dans un contexte humiliant ou sexuel. " +
    (edit
      ? "Sinon ok=true et prompt = l'instruction de modification d'une photo existante, traduite en anglais, courte et précise, comme un ordre d'édition."
      : "Sinon ok=true et prompt = la demande traduite en anglais et enrichie en une description d'image claire (sujet, style, lumière, détails), 80 mots maximum.");
  for (const model of ["openai/gpt-oss-20b", "openai/gpt-oss-120b"]) {
    try {
      const { a } = await groq(env, model, [{ role: "system", content: sys }, { role: "user", content: text }], 700);
      const m = a.match(/\{[\s\S]*\}/);
      if (!m) continue;
      const o = JSON.parse(m[0]);
      if (o.ok === false) return { ok: false };
      if (o.ok === true && typeof o.prompt === "string" && o.prompt.trim()) {
        return { ok: true, prompt: o.prompt.trim().slice(0, 1500) };
      }
    } catch (e) {}
  }
  return null;
}

async function handleImage(env, body) {
  const text = String(body.prompt || "").trim().slice(0, 600);
  if (!text) return json({ error: "Description vide" }, 400);
  const edit = typeof body.image === "string" && body.image.startsWith("data:image/");
  if (edit && body.image.length > 1500000) return json({ error: "Image trop lourde" }, 413);

  const prep = await prepPrompt(env, text, edit);
  if (!prep) return json({ error: "Vérification impossible, réessaie" }, 502);
  if (!prep.ok) return json({ refused: true });

  try {
    if (!edit) {
      const out = await env.AI.run("@cf/black-forest-labs/flux-1-schnell", { prompt: prep.prompt, steps: 4 });
      const b64 = out && out.image;
      if (!b64) return json({ error: "Pas d'image reçue: " + Object.keys(out || {}).join(",") }, 502);
      return json({ image: "data:image/jpeg;base64," + b64 });
    }
    const m = body.image.match(/^data:(image\/(?:png|jpeg|webp));base64,(.+)$/);
    if (!m) return json({ error: "Image invalide" }, 400);
    const w = clamp(parseInt(body.width) || 768, 256, 1536);
    const h = clamp(parseInt(body.height) || 768, 256, 1536);
    const form = new FormData();
    form.append("prompt", prep.prompt);
    form.append("input_image_0", b64ToBlob(m[2], m[1]), "photo");
    form.append("width", String(w));
    form.append("height", String(h));
    const fr = new Response(form);
    const out = await env.AI.run("@cf/black-forest-labs/flux-2-klein-4b", {
      multipart: { body: fr.body, contentType: fr.headers.get("content-type") }
    });
    const b64 = out && out.image;
    if (!b64) return json({ error: "Pas d'image reçue: " + Object.keys(out || {}).join(",") }, 502);
    return json({ image: "data:image/png;base64," + b64 });
  } catch (e) {
    return json({ error: String((e && e.message) || e).slice(0, 200) }, 502);
  }
}

async function handleStt(env, body) {
  const audio = typeof body.audio === "string" ? body.audio : "";
  if (!audio || audio.length > 3500000) return json({ error: "Audio invalide ou trop long" }, 400);
  try {
    const out = await env.AI.run("@cf/openai/whisper-large-v3-turbo", {
      audio: audio,
      language: body.language === "en" ? "en" : "fr"
    });
    const text = String((out && (out.text || (out.result && out.result.text))) || "").trim();
    return json({ text });
  } catch (e) {
    return json({ error: String((e && e.message) || e).slice(0, 200) }, 502);
  }
}

const SEARCH_SYS =
  "Tu es l'assistant de recherche de Brazza AI. Utilise la recherche web pour répondre à la question de l'utilisateur avec des informations à jour. " +
  "Réponds en français (ou dans la langue de la question), en paragraphes clairs, avec quelques puces seulement si c'est utile. " +
  "Reformule avec tes propres mots: ne recopie pas de longs passages des sites; au maximum une très courte citation. " +
  "Indique la date ou la période des informations quand cela compte. Nomme les sites utilisés dans le texte (par exemple « selon RFI »). " +
  "Si les sources se contredisent ou si tu ne trouves rien de fiable, dis-le clairement. N'invente rien. " +
  "Reste concis: 8 à 12 lignes au maximum. Pas de liste de liens dans le texte.";

async function handleSearch(env, body) {
  const q = String(body.query || "").trim().slice(0, 500);
  if (!q) return json({ error: "Question vide" }, 400);
  const msgs = [{ role: "system", content: SEARCH_SYS }, { role: "user", content: q }];
  let last = "";
  for (const model of ["groq/compound-mini", "groq/compound"]) {
    try {
      const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + env.GROQ_KEY },
        body: JSON.stringify({ model, messages: msgs, temperature: 0.3, max_completion_tokens: 1500 })
      });
      const j = await r.json().catch(() => ({}));
      const msg = j.choices && j.choices[0] && j.choices[0].message;
      const a = ((msg && msg.content) || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
      if (a) {
        const sources = [];
        const seen = {};
        const tools = (msg && Array.isArray(msg.executed_tools)) ? msg.executed_tools : [];
        for (const t of tools) {
          const res = t && t.search_results && t.search_results.results;
          if (Array.isArray(res)) {
            for (const x of res) {
              if (x && typeof x.url === "string" && /^https?:\/\//i.test(x.url) && !seen[x.url]) {
                seen[x.url] = 1;
                sources.push({ title: String(x.title || "").slice(0, 120), url: x.url });
              }
            }
          }
        }
        return json({ reply: a, sources: sources.slice(0, 6), searched: tools.length > 0 });
      }
      last = model + " (" + r.status + "): " + JSON.stringify(j).slice(0, 200);
    } catch (e) {
      last = model + ": " + e.message;
    }
  }
  return json({ error: last || "Recherche indisponible" }, 502);
}

async function chatComplete(env, messages, o) {
  const start = Date.now();
  const list = o.fast ? FAST : MODELS;
  let last = "", retryAfter = 0;
  for (let round = 0; round < 2; round++) {
    for (const model of list) {
      if (Date.now() - start > 38000) break;
      try {
        const payload = { model, messages, max_completion_tokens: o.maxTok, temperature: o.temp };
        if (model.startsWith("openai/gpt-oss")) payload.reasoning_effort = o.effort;
        const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer " + env.GROQ_KEY },
          body: JSON.stringify(payload)
        });
        const j = await r.json().catch(() => ({}));
        const a = ((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "")
          .replace(/<think>[\s\S]*?<\/think>/g, "").trim();
        if (a) return { reply: a };
        last = model + " (" + r.status + "): " + JSON.stringify(j).slice(0, 200);
        if (r.status === 429) {
          const ra = parseFloat(r.headers.get("retry-after"));
          if (ra) retryAfter = Math.max(retryAfter, ra);
        }
      } catch (e) {
        last = model + ": " + e.message;
      }
    }
    if (round === 0) {
      if (Date.now() - start > 30000) break;
      await sleep(Math.min(Math.max(retryAfter, 1.5), 6) * 1000);
    }
  }
  return { error: last };
}

export default {
  async fetch(req, env) {
    try {
      const origin = req.headers.get("Origin") || "";
      if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
      if (req.method !== "POST" || origin !== SITE) return json({ error: "Accès refusé" }, 403);

      let body;
      try { body = await req.json(); } catch { return json({ error: "Requête invalide" }, 400); }

      const path = new URL(req.url).pathname;
      if (path === "/image") return await handleImage(env, body);
      if (path === "/stt") return await handleStt(env, body);
      if (path === "/search") return await handleSearch(env, body);

      const all = (Array.isArray(body.messages) ? body.messages : [])
        .filter(m => m && typeof m.content === "string" && ["system", "user", "assistant"].includes(m.role));
      const sys = all.filter(m => m.role === "system").slice(0, 1)
        .map(m => ({ role: "system", content: m.content.slice(0, 14000) }));
      const rest = all.filter(m => m.role !== "system").slice(-12)
        .map(m => ({
          role: m.role,
          content: m.role === "assistant" ? m.content.slice(0, 1200) : m.content.slice(0, 16000)
        }));
      const messages = [...sys, ...rest];
      if (!rest.length) return json({ error: "Message vide" }, 400);

      const temp = (body.temperature !== undefined && isFinite(Number(body.temperature)))
        ? clamp(Number(body.temperature), 0, 1) : 0.6;
      const maxTok = clamp(parseInt(body.max_tokens) || 1200, 200, 4000);
      const effort = body.effort === "medium" ? "medium" : "low";

      const r = await chatComplete(env, messages, { temp, maxTok, effort, fast: body.fast === true });
      return r.reply ? json({ reply: r.reply }) : json({ error: r.error || "Aucune réponse" }, 502);
    } catch (e) {
      return json({ error: "Erreur serveur: " + String((e && e.message) || e).slice(0, 160) }, 500);
    }
  }
};
