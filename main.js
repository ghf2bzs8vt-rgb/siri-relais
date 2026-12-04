import base from "./worker.js";
const SITE = "https://ghf2bzs8vt-rgb.github.io";
const GROQ = "https://api.groq.com/openai/v1/chat/completions";
const MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];
const FAST = ["openai/gpt-oss-20b", "openai/gpt-oss-120b"];
const SEARCH_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b"];
const CORS = {
  "Access-Control-Allow-Origin": SITE,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Vary": "Origin"
};
const json = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

const SEARCH_SYS =
  "Tu es l'assistant de recherche de Brazza AI. Utilise la recherche sur internet pour répondre à la question avec des informations à jour. " +
  "Réponds en français (ou dans la langue de la question), en paragraphes clairs, avec quelques puces seulement si c'est utile. " +
  "Reformule avec tes propres mots: ne recopie pas de longs passages des sites; au maximum une très courte citation. " +
  "Indique la date ou la période des informations quand cela compte, et nomme les sites utilisés dans le texte (par exemple « selon RFI »). " +
  "Si les sources se contredisent ou si tu ne trouves rien de fiable, dis-le clairement. N'invente rien. " +
  "Reste concis: 8 à 12 lignes au maximum. N'écris aucune adresse web ni lien dans le texte.";

function collect(o, out, seen, depth) {
  if (!o || typeof o !== "object" || depth > 6 || out.length >= 12) return;
  if (Array.isArray(o)) { for (const x of o) collect(x, out, seen, depth + 1); return; }
  if (typeof o.url === "string" && /^https?:\/\//i.test(o.url) && !seen[o.url]) {
    seen[o.url] = 1;
    out.push({ title: String(o.title || "").slice(0, 120), url: o.url });
  }
  for (const k in o) { const v = o[k]; if (v && typeof v === "object") collect(v, out, seen, depth + 1); }
}

async function handleSearch(env, body) {
  const q = String(body.query || "").trim().slice(0, 500);
  if (!q) return json({ error: "Question vide" }, 400);
  const msgs = [{ role: "system", content: SEARCH_SYS }, { role: "user", content: q }];
  let last = "";
  for (const model of SEARCH_MODELS) {
    try {
      const r = await fetch(GROQ, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + env.GROQ_KEY },
        body: JSON.stringify({
          model, messages: msgs, temperature: 0.3, max_completion_tokens: 2500,
          reasoning_effort: "low", tool_choice: "required", tools: [{ type: "browser_search" }]
        })
      });
      const j = await r.json().catch(() => ({}));
      const msg = j.choices && j.choices[0] && j.choices[0].message;
      let a = ((msg && msg.content) || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
      if (a) {
        const sources = [], seen = {};
        if (msg.executed_tools) collect(msg.executed_tools, sources, seen, 0);
        const urls = a.match(/https?:\/\/[^\s)\]>"']+/g) || [];
        for (const u of urls) {
          const c = u.replace(/[.,;]+$/, "");
          if (!seen[c] && sources.length < 12) { seen[c] = 1; sources.push({ title: "", url: c }); }
        }
        a = a.replace(/【[^】]*】/g, "")
          .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1")
          .replace(/\(\s*https?:\/\/[^)\s]+\s*\)/g, "")
          .replace(/[ \t]{2,}/g, " ").trim();
        return json({ reply: a, sources: sources.slice(0, 6), searched: true });
      }
      last = model + " (" + r.status + "): " + JSON.stringify(j).slice(0, 220);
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
        const r = await fetch(GROQ, {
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

async function handleChat(env, body) {
  const all = (Array.isArray(body.messages) ? body.messages : [])
    .filter(m => m && typeof m.content === "string" && ["system", "user", "assistant"].includes(m.role));
  const sys = all.filter(m => m.role === "system").slice(0, 1)
    .map(m => ({ role: "system", content: m.content.slice(0, 14000) }));
  const rest = all.filter(m => m.role !== "system").slice(-12)
    .map(m => ({ role: m.role, content: m.role === "assistant" ? m.content.slice(0, 1200) : m.content.slice(0, 16000) }));
  if (!rest.length) return json({ error: "Message vide" }, 400);
  const temp = (body.temperature !== undefined && isFinite(Number(body.temperature)))
    ? clamp(Number(body.temperature), 0, 1) : 0.6;
  const maxTok = clamp(parseInt(body.max_tokens) || 1200, 200, 4000);
  const effort = body.effort === "medium" ? "medium" : "low";
  const r = await chatComplete(env, [...sys, ...rest], { temp, maxTok, effort, fast: body.fast === true });
  return r.reply ? json({ reply: r.reply }) : json({ error: r.error || "Aucune réponse" }, 502);
}

export default {
  async fetch(req, env, ctx) {
    try {
      const path = new URL(req.url).pathname;
      if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
      if (path === "/" || path === "/search") {
        const origin = req.headers.get("Origin") || "";
        if (req.method !== "POST" || origin !== SITE) return json({ error: "Accès refusé" }, 403);
        let body;
        try { body = await req.json(); } catch { return json({ error: "Requête invalide" }, 400); }
        return path === "/search" ? await handleSearch(env, body) : await handleChat(env, body);
      }
      return base.fetch(req, env, ctx);
    } catch (e) {
      return json({ error: "Erreur serveur: " + String((e && e.message) || e).slice(0, 160) }, 500);
    }
  }
};
