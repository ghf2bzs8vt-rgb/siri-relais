import base from "./worker.js";
const SITE = "https://ghf2bzs8vt-rgb.github.io";
const CORS = {
  "Access-Control-Allow-Origin": SITE,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Vary": "Origin"
};
const json = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

const SEARCH_SYS =
  "Tu es l'assistant de recherche de Brazza AI. Utilise la recherche web pour répondre à la question avec des informations à jour. " +
  "Réponds en français (ou dans la langue de la question), en paragraphes clairs, avec quelques puces seulement si c'est utile. " +
  "Reformule avec tes propres mots: ne recopie pas de longs passages des sites; au maximum une très courte citation. " +
  "Indique la date ou la période des informations quand cela compte, et nomme les sites utilisés dans le texte (par exemple « selon RFI »). " +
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
        body: JSON.stringify({ model, messages: msgs, temperature: 0.3 })
      });
      const j = await r.json().catch(() => ({}));
      const msg = j.choices && j.choices[0] && j.choices[0].message;
      const a = ((msg && msg.content) || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
      if (a) {
        const sources = [], seen = {};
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

export default {
  async fetch(req, env, ctx) {
    const path = new URL(req.url).pathname;
    if (path === "/search") {
      try {
        const origin = req.headers.get("Origin") || "";
        if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
        if (req.method !== "POST" || origin !== SITE) return json({ error: "Accès refusé" }, 403);
        let body;
        try { body = await req.json(); } catch { return json({ error: "Requête invalide" }, 400); }
        return await handleSearch(env, body);
      } catch (e) {
        return json({ error: "Erreur serveur: " + String((e && e.message) || e).slice(0, 160) }, 500);
      }
    }
    return base.fetch(req, env, ctx);
  }
};
