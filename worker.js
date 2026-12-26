// YouTube → Telegram: мгновенные уведомления о новых выпусках (Cloudflare Worker).
// YouTube сам присылает сюда уведомление о каждом новом видео на каналах из списка (WebSub),
// программа отсекает шорты, ставит баллы по именам и деньгам и пишет в Telegram.
// Списки каналов и имён берутся из GitHub: xpush2026/Xmonitoring, файл zw.py.
//
// Нужные настройки воркера:
//   KV         — хранилище (KV namespace)
//   TG_TOKEN   — токен бота (секрет)
//   TG_CHAT    — ваш chat_id
//   HUB_SECRET — любая длинная случайная строка (секрет)
// Расписание (Cron Trigger): */15 * * * * — продлевает подписку на каналы.

const ZW_URL = "https://raw.githubusercontent.com/xpush2026/xmonitoring/main/zw.py";
const HUB = "https://pubsubhubbub.appspot.com/subscribe";
const BATCH = 40;                 // каналов за один запуск расписания (лимит Cloudflare — 50 запросов)
const RENEW_DAYS = 4;             // как часто заново подписываться на все каналы
const LEASE = 10 * 86400;         // срок подписки, который просим у YouTube
const MAX_AGE_H = 12;             // старее — не присылать (это правки старых видео)
const MIN_SCORE = 3;              // присылать выпуски с баллом от 3 …
const ALL_TIER_A = true;          // … и все выпуски (кроме шортов) каналов уровня A
const HOT_SCORE = 5;              // от этого балла — 🔥

let CFG = null, CFG_AT = 0;

async function config() {
  if (CFG && Date.now() - CFG_AT < 3600e3) return CFG;
  const src = await (await fetch(ZW_URL, { cf: { cacheTtl: 300 } })).text();
  const str = (k) => (src.match(new RegExp(k + '="([^"]*)"')) || [, ""])[1];
  const channels = {};
  for (const c of str("CH").split(" ").filter(Boolean)) {
    const m = c.match(/^(.{22})([ABC])([01])(\d+)$/);
    if (m) channels["UC" + m[1]] = { tier: m[2], sport: m[3] === "1", median: +m[4] * 1000 };
  }
  const names = [];
  for (const [T, s] of [["A", str("NA")], ["B", str("NB")]])
    for (const k of s.split("|")) {
      const parts = k.split("/");
      names.push({ name: parts[0], tier: T, keys: parts.filter((a) => a.length > 2) });
    }
  CFG = { channels, names, MO: str("MO").split(";"), CO: str("CO").split(";"), JU: str("JU").split(";") };
  CFG_AT = Date.now();
  return CFG;
}

const norm = (s) => " " + (s || "").toLowerCase().replace(/[^\p{L}\p{N}_$']+/gu, " ") + " ";
const has = (t, w) => {
  w = w.toLowerCase().trim();
  if (!w) return false;
  if (w === "$") return t.includes("$");
  return t.includes(" " + norm(w).trim() + " ");
};

function score(cfg, ch, title, hosts) {
  const t = norm(title);
  let p = 0, why = [], best = null;
  for (const n of cfg.names) {
    if (hosts.has(n.name) || !n.keys.some((k) => has(t, k))) continue;
    if (n.tier === "A") { best = n; break; }
    best = best || n;
  }
  if (best) { p += best.tier === "A" ? 3 : 1; why.push(`${best.name} (${best.tier})`); }
  if (cfg.MO.some((w) => has(t, w))) { p += 2; why.push("деньги"); }
  if (cfg.CO.some((w) => has(t, w))) { p += 1; why.push("признание/конфликт"); }
  if (ch.tier === "A") { p += 1; why.push("канал A"); }
  if (cfg.JU.some((w) => has(t, w))) { p -= 3; why.push("нарезка"); }
  if (ch.sport && !best) { p -= 1; why.push("чистый спорт"); }
  return { p, why };
}

// ведущие канала: имя, которое стоит в 40%+ последних названий
async function hostsOf(cfg, channelId) {
  try {
    const xml = await (await fetch("https://www.youtube.com/feeds/videos.xml?channel_id=" + channelId)).text();
    const titles = [...xml.matchAll(/<entry>[\s\S]*?<title>([^<]*)<\/title>/g)].map((m) => norm(decode(m[1])));
    const out = new Set();
    if (titles.length < 5) return out;
    for (const n of cfg.names) {
      const c = titles.filter((t) => n.keys.some((k) => has(t, k))).length;
      if (c >= 0.4 * titles.length) out.add(n.name);
    }
    return out;
  } catch { return new Set(); }
}

async function isShort(id) {
  try {
    const r = await fetch("https://www.youtube.com/shorts/" + id, { method: "HEAD", redirect: "manual" });
    return r.status === 200;
  } catch { return false; }
}

const decode = (s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`)); return m ? decode(m[1].trim()) : ""; };

async function tg(env, text) {
  const r = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: env.TG_CHAT, text, disable_web_page_preview: true }),
  });
  return r.ok;
}

async function hmacOk(env, body, header) {
  if (!env.HUB_SECRET) return true;
  if (!header || !header.startsWith("sha1=")) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.HUB_SECRET), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex === header.slice(5);
}

async function onNotify(env, body) {
  const entry = tag(body, "entry");
  if (!entry) return "no entry";                          // удалённое видео и прочее
  const id = tag(entry, "yt:videoId"), channelId = tag(entry, "yt:channelId");
  const title = tag(entry, "title"), author = tag(tag(entry, "author"), "name");
  const published = tag(entry, "published");
  const ageH = (Date.now() - Date.parse(published)) / 3600e3;
  if (!id || !(ageH < MAX_AGE_H)) return "old";
  if (await env.KV.get("v:" + id)) return "dup";
  await env.KV.put("v:" + id, "1", { expirationTtl: 7 * 86400 });
  const cfg = await config();
  const ch = cfg.channels[channelId];
  if (!ch) return "unknown channel";
  if (await isShort(id)) return "short";
  const { p, why } = score(cfg, ch, title, await hostsOf(cfg, channelId));
  if (why.includes("нарезка") || !(p >= MIN_SCORE || (ALL_TIER_A && ch.tier === "A"))) return "low " + p;
  const mins = Math.max(0, Math.round(ageH * 60));
  const text = `${p >= HOT_SCORE ? "🔥" : "🆕"} ${author} (канал ${ch.tier})\n${title}\n⭐ ${p}: ${why.join(", ") || "—"}\n⏱ вышло ${mins} мин назад\nhttps://www.youtube.com/watch?v=${id}`;
  await tg(env, text);
  return "sent";
}

async function subscribeBatch(env, force = false) {
  const self = await env.KV.get("self");
  if (!self) return { error: "откройте /start?key=… один раз" };
  const cfg = await config();
  const ids = Object.keys(cfg.channels);
  let st = JSON.parse((await env.KV.get("sub")) || '{"idx":0,"start":0}');
  if (st.idx >= ids.length) {
    if (!force && Date.now() - st.start < RENEW_DAYS * 86400e3) return { done: ids.length, total: ids.length };
    st = { idx: 0, start: Date.now() };
  }
  if (st.idx === 0) st.start = Date.now();
  const part = ids.slice(st.idx, st.idx + BATCH);
  let ok = 0;
  await Promise.all(part.map(async (cid) => {
    const form = new URLSearchParams({
      "hub.callback": self + "/hook",
      "hub.topic": "https://www.youtube.com/xml/feeds/videos.xml?channel_id=" + cid,
      "hub.mode": "subscribe",
      "hub.verify": "async",
      "hub.lease_seconds": String(LEASE),
      ...(env.HUB_SECRET ? { "hub.secret": env.HUB_SECRET } : {}),
    });
    try { const r = await fetch(HUB, { method: "POST", body: form }); if (r.status === 202 || r.status === 204) ok++; } catch {}
  }));
  st.idx += part.length;
  await env.KV.put("sub", JSON.stringify(st));
  return { batch: part.length, accepted: ok, done: st.idx, total: ids.length };
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/hook" && req.method === "GET") {
      const topic = url.searchParams.get("hub.topic") || "";
      const ch = url.searchParams.get("hub.challenge");
      if (ch && topic.startsWith("https://www.youtube.com/xml/feeds/videos.xml")) return new Response(ch);
      return new Response("bad", { status: 404 });
    }
    if (url.pathname === "/hook" && req.method === "POST") {
      const body = await req.text();
      if (!(await hmacOk(env, body, req.headers.get("x-hub-signature")))) return new Response("ok");
      ctx.waitUntil(onNotify(env, body).catch((e) => console.log("notify error", e)));
      return new Response("ok");
    }
    if (url.pathname === "/start") {
      if (url.searchParams.get("key") !== env.HUB_SECRET) return new Response("нужен ?key=HUB_SECRET", { status: 403 });
      await env.KV.put("self", url.origin);
      const cfg = await config();
      const sent = await tg(env, `✅ Cloudflare подключён. Каналов в списке: ${Object.keys(cfg.channels).length}. Подписка на все каналы займёт около часа, дальше новые выпуски будут приходить сюда сразу после публикации`);
      const r = await subscribeBatch(env, true);
      return Response.json({ telegram: sent, channels: Object.keys(cfg.channels).length, subscribe: r });
    }
    if (url.pathname === "/status") {
      const st = JSON.parse((await env.KV.get("sub")) || "{}");
      return Response.json({ self: await env.KV.get("self"), subscribe: st });
    }
    return new Response("YouTube → Telegram monitor");
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(subscribeBatch(env).then((r) => console.log(JSON.stringify(r))));
  },
};
