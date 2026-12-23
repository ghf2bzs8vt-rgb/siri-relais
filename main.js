import base from "./worker.js";
const SITE = "https://ghf2bzs8vt-rgb.github.io";
const APP = SITE + "/monapp/";
const GROQ = "https://api.groq.com/openai/v1/chat/completions";
const MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];
const FAST = ["openai/gpt-oss-20b", "openai/gpt-oss-120b"];
const SEARCH_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b"];
const CORS = {
  "Access-Control-Allow-Origin": SITE,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Vary": "Origin"
};
const json = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
const te = new TextEncoder(), td = new TextDecoder();
const b64uBytes = buf => {
  const b = new Uint8Array(buf); let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const b64uToBytes = s => {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s), b = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
  return b;
};

/* ---------- CONNEXION ---------- */
const hmacKey = env => crypto.subtle.importKey("raw", te.encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
async function makeToken(env, u) {
  const now = Math.floor(Date.now() / 1000);
  const p = b64uBytes(te.encode(JSON.stringify({ sub: u.sub, em: u.email, nm: u.name, iat: now, exp: now + 30 * 86400 })));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env), te.encode(p));
  return p + "." + b64uBytes(sig);
}
async function readToken(env, tok) {
  try {
    const parts = String(tok || "").split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(env), b64uToBytes(parts[1]), te.encode(parts[0]));
    if (!ok) return null;
    const o = JSON.parse(td.decode(b64uToBytes(parts[0])));
    if (!o.exp || o.exp * 1000 < Date.now()) return null;
    return o;
  } catch (e) { return null; }
}
async function authed(req, env) {
  if (env.REQUIRE_AUTH !== "1") return true;
  if (!env.SESSION_SECRET) return false;
  const h = req.headers.get("Authorization") || "";
  return !!(await readToken(env, h.startsWith("Bearer ") ? h.slice(7) : ""));
}
let jwks = null, jwksAt = 0;
async function getJwks() {
  if (jwks && Date.now() - jwksAt < 3600000) return jwks;
  const r = await fetch("https://www.googleapis.com/oauth2/v3/certs");
  const j = await r.json();
  jwks = j.keys || []; jwksAt = Date.now();
  return jwks;
}
async function verifyGoogle(env, idt) {
  const parts = String(idt || "").split(".");
  if (parts.length !== 3) throw new Error("jeton invalide");
  const h = JSON.parse(td.decode(b64uToBytes(parts[0])));
  const p = JSON.parse(td.decode(b64uToBytes(parts[1])));
  if (h.alg !== "RS256") throw new Error("algorithme refusé");
  let jwk = (await getJwks()).find(k => k.kid === h.kid);
  if (!jwk) { jwks = null; jwk = (await getJwks()).find(k => k.kid === h.kid); }
  if (!jwk) throw new Error("clé inconnue");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64uToBytes(parts[2]), te.encode(parts[0] + "." + parts[1]));
  if (!ok) throw new Error("signature invalide");
  if (p.aud !== env.GOOGLE_CLIENT_ID) throw new Error("client inattendu");
  if (p.iss !== "https://accounts.google.com" && p.iss !== "accounts.google.com") throw new Error("émetteur invalide");
  if (!p.exp || p.exp * 1000 < Date.now()) throw new Error("jeton expiré");
  if (p.email && p.email_verified === false) throw new Error("e-mail non vérifié");
  return p;
}
async function googleRedirect(req, env) {
  const back = h => new Response(null, { status: 303, headers: { Location: APP + "#" + h, "Cache-Control": "no-store" } });
  try {
    if (!env.GOOGLE_CLIENT_ID || !env.SESSION_SECRET) return back("bzerror=" + encodeURIComponent("Connexion non configurée"));
    const form = await req.formData();
    const p = await verifyGoogle(env, form.get("credential"));
    const tok = await makeToken(env, { sub: p.sub, email: p.email || "", name: String(p.name || "").slice(0, 60) });
    return back("bzlogin=" + tok);
  } catch (e) {
    return back("bzerror=" + encodeURIComponent(String((e && e.message) || e).slice(0, 80)));
  }
}

/* ---------- RECHERCHE ET CHAT ---------- */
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
  const limit = o.long ? 85000 : 38000;
  let last = "", retryAfter = 0;
  for (let round = 0; round < 2; round++) {
    for (const model of list) {
      if (Date.now() - start > limit) break;
      const gpt = model.startsWith("openai/gpt-oss");
      const variants = (o.code && gpt) ? [true, false] : [false];
      for (const useTools of variants) {
        try {
          const payload = { model, messages, max_completion_tokens: o.maxTok, temperature: o.temp };
          if (gpt) payload.reasoning_effort = o.effort;
          if (useTools) payload.tools = [{ type: "code_interpreter" }];
          const r = await fetch(GROQ, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + env.GROQ_KEY },
            body: JSON.stringify(payload)
          });
          const j = await r.json().catch(() => ({}));
          const a = ((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "")
            .replace(/<think>[\s\S]*?<\/think>/g, "").trim();
          if (a) return { reply: a };
          last = model + (useTools ? "+code" : "") + " (" + r.status + "): " + JSON.stringify(j).slice(0, 200);
          if (r.status === 429) {
            const ra = parseFloat(r.headers.get("retry-after"));
            if (ra) retryAfter = Math.max(retryAfter, ra);
          }
        } catch (e) {
          last = model + ": " + e.message;
        }
      }
    }
    if (round === 0) {
      if (Date.now() - start > limit - 8000) break;
      await sleep(Math.min(Math.max(retryAfter, 1.5), 6) * 1000);
    }
  }
  return { error: last };
}

async function handleChat(env, body) {
  const all = (Array.isArray(body.messages) ? body.messages : [])
    .filter(m => m && typeof m.content === "string" && ["system", "user", "assistant"].includes(m.role));
  const sys = all.filter(m => m.role === "system").slice(0, 1)
    .map(m => ({ role: "system", content: m.content.slice(0, 16000) }));
  const rest = all.filter(m => m.role !== "system").slice(-12)
    .map(m => ({ role: m.role, content: m.role === "assistant" ? m.content.slice(0, 1500) : m.content.slice(0, 16000) }));
  if (!rest.length) return json({ error: "Message vide" }, 400);
  const temp = (body.temperature !== undefined && isFinite(Number(body.temperature)))
    ? clamp(Number(body.temperature), 0, 1) : 0.6;
  const maxTok = clamp(parseInt(body.max_tokens) || 1200, 200, 8000);
  const effort = ["low", "medium", "high"].includes(body.effort) ? body.effort : "low";
  const r = await chatComplete(env, [...sys, ...rest], {
    temp, maxTok, effort, fast: body.fast === true, code: body.tools === "code", long: effort !== "low"
  });
  return r.reply ? json({ reply: r.reply }) : json({ error: r.error || "Aucune réponse" }, 502);
}

/* ---------- ROUTEUR ---------- */
export default {
  async fetch(req, env, ctx) {
    try {
      const url = new URL(req.url);
      const path = url.pathname;
      if (path === "/auth/google" && req.method === "POST") return await googleRedirect(req, env);
      if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
      const origin = req.headers.get("Origin") || "";
      if (req.method !== "POST" || origin !== SITE) return json({ error: "Accès refusé" }, 403);
      if (path === "/auth/config") {
        return json({ required: env.REQUIRE_AUTH === "1", client: env.GOOGLE_CLIENT_ID || "", redirect: url.origin + "/auth/google" });
      }
      if (!(await authed(req, env))) return json({ error: "Connexion requise", code: "auth" }, 401);
      if (path === "/image" || path === "/stt") return base.fetch(req, env, ctx);
      if (path === "/" || path === "/search") {
        let body;
        try { body = await req.json(); } catch { return json({ error: "Requête invalide" }, 400); }
        return path === "/search" ? await handleSearch(env, body) : await handleChat(env, body);
      }
      return json({ error: "Introuvable" }, 404);
    } catch (e) {
      return json({ error: "Erreur serveur: " + String((e && e.message) || e).slice(0, 160) }, 500);
    }
  }
};
