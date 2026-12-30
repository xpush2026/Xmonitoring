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
//   YT_KEY     — ключ YouTube Data API (секрет) — для поиска звёзд по всему YouTube
// Расписание (Cron Trigger): */15 * * * * — продлевает подписку, ищет звёзд на других каналах и сверяет, не пропустил ли YouTube уведомления.

const ZW_URL = "https://raw.githubusercontent.com/xpush2026/xmonitoring/main/zw.py";
const HUB = "https://pubsubhubbub.appspot.com/subscribe";
const BATCH = 40;                 // каналов за один запуск расписания (лимит Cloudflare — 50 запросов)
const RENEW_DAYS = 4;             // как часто заново подписываться на все каналы
const LEASE = 10 * 86400;         // срок подписки, который просим у YouTube
const MAX_AGE_H = 12;             // старее — не присылать (это правки старых видео)
const MIN_SCORE = 3;              // присылать выпуски с баллом от 3 …
const ALL_TIER_A = true;          // … и все выпуски (кроме шортов) каналов уровня A
const HOT_SCORE = 5;              // от этого балла — 🔥
// Поиск звёзд по всему YouTube (лимит Google — около 100 поисков в день)
const STAR_EVERY_H = 2;           // главные звёзды (список NX) — раз в 2 часа
const REST_EVERY_H = 24;          // остальные имена уровня A — раз в сутки
const STAR_GROUP = 12;            // имён в одном поисковом запросе
const REST_GROUP = 15;
const MIN_SUBS = 20000;           // каналы меньше этого — пропускаем (там много подделок и ИИ-роликов)
// признаки настоящего интервью в названии (нужен хотя бы один)
const STAR_POS = ["interview", "interviews", "podcast", "episode", "talks", "opens up", "reveals", "sits down", "conversation", "speaks", "admits",
  "says", "tells", "confesses", "explains", "discusses", "joins", "details", "recalls", "responds", "addresses", "breaks silence", "on why",
  "unfiltered", "uncut", "exclusive", "honest", "shares", "gets real", "q&a", "in conversation"];
// каналы с такими словами в названии — не первоисточник
const CH_STOP = ["react", "reacts", "reaction", "clips", "clip", "fan", "fans", "tribute", "music", "lyrics", "playlist", "hits", "gaming", "games",
  "movies", "movie", "cinema", "films", "film", "drama", "trailers", "recap", "true crime", "explained", "facts", "radio", "songs", "beats", "vibes"];
const CAT_OK = new Set(["17", "22", "23", "24", "25"]);   // спорт, люди и блоги, юмор, развлечения, новости
const STAR_STOP = ["playlist", "songs", "hits", "mix", "remix", "album", "gameplay", "walkthrough", "ps5", "scenes",
  "ranked", "ranking", "then and now", "life after", "true crime", "showdown", "christmas songs", "nonstop", "1 hour", "slowed", "lofi", "sleep",
  "vs", "reacts", "reaction", "reacting", "compilation", "tribute", "fan made", "fanmade", "ai generated", "explained", "breakdown",
  "full movie", "movie recap", "audiobook", "best moments", "funniest moments", "top 10", "edit", "lyrics", "karaoke", "documentary", "biography",
  "life story", "net worth", "rise and fall", "what happened to", "livestream", "live stream", "trailer", "teaser", "highlights", "shorts"];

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
  const stars = new Set(str("NX").split("|").filter(Boolean));
  CFG = { channels, names, stars, MO: str("MO").split(";"), CO: str("CO").split(";"), JU: str("JU").split(";") };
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
function hostsFromTitles(cfg, titles) {
  const out = new Set();
  if (titles.length < 5) return out;
  for (const n of cfg.names) {
    const c = titles.filter((t) => n.keys.some((k) => has(t, k))).length;
    if (c >= 0.4 * titles.length) out.add(n.name);
  }
  return out;
}
const feedEntries = (xml) => [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => ({
  id: tag(m[1], "yt:videoId"), title: tag(m[1], "title"), published: tag(m[1], "published"), author: tag(tag(m[1], "author"), "name") }));
async function hostsOf(cfg, channelId) {
  try {
    const xml = await (await fetch("https://www.youtube.com/feeds/videos.xml?channel_id=" + channelId)).text();
    return hostsFromTitles(cfg, feedEntries(xml).map((e) => norm(e.title)));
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

// TG_CHAT — один номер чата или несколько через запятую: 111,222
async function tg(env, text) {
  const chats = String(env.TG_CHAT || "").split(",").map((s) => s.trim()).filter(Boolean);
  const rs = await Promise.all(chats.map((chat_id) => fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id, text, disable_web_page_preview: true }),
  }).then((r) => r.ok).catch(() => false)));
  return rs.some(Boolean);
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
  const r = await judge(cfg, ch, { id, title, author, ageH }, await hostsOf(cfg, channelId), false);
  if (r.text) await tg(env, r.text);
  return r.result;
}

// решает, присылать ли выпуск; late — догнали сверкой (уведомление YouTube не пришло)
async function judge(cfg, ch, v, hosts, late) {
  if (await isShort(v.id)) return { result: "short" };
  const { p, why } = score(cfg, ch, v.title, hosts);
  if (why.includes("нарезка") || !(p >= MIN_SCORE || (ALL_TIER_A && ch.tier === "A"))) return { result: "low " + p };
  const mins = Math.max(0, Math.round(v.ageH * 60));
  const ago = mins < 90 ? mins + " мин" : (mins / 60).toFixed(1) + " ч";
  return { result: "sent", text: `${late ? "↩️" : p >= HOT_SCORE ? "🔥" : "🆕"} ${v.author} (канал ${ch.tier})\n${v.title}\n⭐ ${p}: ${why.join(", ") || "—"}\n⏱ вышло ${ago} назад${late ? " · уведомление YouTube не пришло, нашла сверка" : ""}\nhttps://www.youtube.com/watch?v=${v.id}` };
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
  if (st.idx >= ids.length && !(await env.KV.get("since"))) await env.KV.put("since", String(Date.now()));
  return { batch: part.length, accepted: ok, done: st.idx, total: ids.length };
}


// ---------- поиск звёзд на каналах не из списка ----------
const iso = (t) => new Date(t).toISOString().replace(/\.\d+Z$/, "Z");
const dur = (d) => { const m = (d || "").match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/) || []; return (+m[1] || 0) * 60 + (+m[2] || 0) + (+m[3] || 0) / 60; };
const kfmt = (v) => (v >= 1e6 ? (v / 1e6).toFixed(1) + "M" : v >= 1e3 ? Math.round(v / 1e3) + "K" : String(v));

async function yt(env, path, params) {
  const u = "https://www.googleapis.com/youtube/v3/" + path + "?" + new URLSearchParams({ ...params, key: env.YT_KEY });
  const r = await fetch(u);
  const j = await r.json();
  if (j.error) throw new Error(j.error.errors?.[0]?.reason || j.error.message);
  return j;
}

function starGroups(cfg, which) {
  const A = cfg.names.filter((n) => n.tier === "A");
  const list = which === "star" ? A.filter((n) => cfg.stars.has(n.name)) : A.filter((n) => !cfg.stars.has(n.name));
  const size = which === "star" ? STAR_GROUP : REST_GROUP;
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function starSearch(env, which, sinceMs, dry = false) {
  const cfg = await config();
  const groups = starGroups(cfg, which);
  const found = new Map();
  for (const g of groups) {
    const q = g.map((n) => '"' + n.name.replace(/"/g, "") + '"').join("|");
    const j = await yt(env, "search", { part: "snippet", type: "video", order: "date", maxResults: "50", videoDuration: "long",
      relevanceLanguage: "en", publishedAfter: iso(sinceMs), q });
    for (const it of j.items || []) {
      const s = it.snippet, id = it.id.videoId;
      if (!id || s.liveBroadcastContent !== "none" || cfg.channels[s.channelId]) continue;
      const t = norm(decode(s.title));
      const who = g.find((n) => n.keys.some((k) => has(t, k)));
      if (!who || STAR_STOP.some((w) => has(t, w)) || CH_STOP.some((w) => has(norm(decode(s.channelTitle)), w))) continue;
      if (cfg.names.filter((n) => n.tier === "A" && n.keys.some((k) => has(t, k))).length >= 3) continue;   // подборки и плейлисты
      if ((decode(s.title).match(/[^\x00-\x7F\u2018-\u201F\u2026\u2013\u2014]/g) || []).length > 3) continue;   // не по-английски
      const raw = decode(s.title);
      const nameRe = who.keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
      const pos = STAR_POS.some((w) => has(t, w)) || /[“"«]/.test(raw) || /#\s?\d+|\bep\.?\s?\d+/i.test(raw) ||
        new RegExp("(with|ft\\.?|feat\\.?|x)\\s+(" + nameRe + ")", "i").test(raw) || new RegExp("(" + nameRe + ")\\s*[|:–—-]", "i").test(raw);
      if (!pos) continue;
      // звезда должна быть гостем, а не темой чужого разговора
      const words = norm(raw).trim().split(" ");
      const keyWords = who.keys.map((k) => norm(k).trim().split(" "));
      let at = -1;
      for (let i = 0; i < words.length && at < 0; i++) for (const kw of keyWords) if (kw.every((w, j) => words[i + j] === w)) { at = i; break; }
      const guestRe = new RegExp("(with|ft\\.?|feat\\.?|featuring|x|guest|joined by)\\s+(" + nameRe + ")", "i");
      if (!(at >= 0 && at <= 3) && !guestRe.test(raw)) continue;
      if (new RegExp("(" + nameRe + ")('s|’s)?\\s+(wife|husband|son|daughter|ex|exes|mom|mother|dad|father|kids|baby|girlfriend|boyfriend|brother|sister|fans)\\b", "i").test(raw)) continue;
      const letters = raw.replace(/[^A-Za-z]/g, "");
      if (letters.length > 25 && raw.replace(/[^A-Z]/g, "").length / letters.length > 0.7) continue;   // КАПС — обычно сплетни
      found.set(id, { id, title: decode(s.title), channelId: s.channelId, channel: decode(s.channelTitle), who: who.name, published: s.publishedAt });
    }
  }
  let items = [...found.values()];
  const fresh = [];
  for (const x of items) if (dry || !(await env.KV.get("v:" + x.id))) fresh.push(x);
  if (!fresh.length) return { searches: groups.length, found: 0 };
  const vids = {}, chs = {};
  for (let i = 0; i < fresh.length; i += 50) {
    const j = await yt(env, "videos", { part: "snippet,contentDetails,statistics", id: fresh.slice(i, i + 50).map((x) => x.id).join(",") });
    for (const v of j.items || []) vids[v.id] = { min: dur(v.contentDetails.duration), views: +v.statistics.viewCount || 0,
      cat: v.snippet.categoryId, lang: (v.snippet.defaultAudioLanguage || v.snippet.defaultLanguage || "en").toLowerCase() };
  }
  const cids = [...new Set(fresh.map((x) => x.channelId))];
  for (let i = 0; i < cids.length; i += 50) {
    const j = await yt(env, "channels", { part: "statistics", id: cids.slice(i, i + 50).join(",") });
    for (const c of j.items || []) chs[c.id] = +c.statistics.subscriberCount || 0;
  }
  const good = [];
  for (const x of fresh) {
    const v = vids[x.id], subs = chs[x.channelId] || 0;
    if (!dry) await env.KV.put("v:" + x.id, "1", { expirationTtl: 7 * 86400 });
    if (!v || v.min < 15 || v.min > 240 || subs < MIN_SUBS || !CAT_OK.has(v.cat) || !v.lang.startsWith("en")) continue;
    const { p, why } = score(cfg, { tier: "C", sport: false }, x.title, new Set());
    good.push({ ...x, min: v.min, views: v.views, subs, p, why });
  }
  good.sort((a, b) => b.p - a.p);
  if (good.length && !dry) {
    const text = good.map((x) => {
      const h = Math.max(0, (Date.now() - Date.parse(x.published)) / 3600e3);
      return `⭐ ${x.who} на канале не из списка\n📺 ${x.channel} (${kfmt(x.subs)} подписчиков)\n${x.title}\n⭐ ${x.p}: ${x.why.join(", ")}\n⏱ ${Math.round(x.min)} мин · вышло ${h < 1 ? Math.round(h * 60) + " мин" : h.toFixed(1) + " ч"} назад · ${kfmt(x.views)} просмотров\nhttps://www.youtube.com/watch?v=${x.id}`;
    }).join("\n\n");
    await tg(env, text);
  }
  return { searches: groups.length, found: items.length, sent: good.length, items: dry ? good : undefined };
}

async function starTick(env) {
  if (!env.YT_KEY) return { skip: "no YT_KEY" };
  const st = JSON.parse((await env.KV.get("stars")) || "{}");
  const now = Date.now();
  if (st.pauseUntil && now < st.pauseUntil) return { skip: "quota pause" };
  let which = null;
  if (!st.star || now - st.star >= STAR_EVERY_H * 3600e3 - 5 * 60e3) which = "star";
  else if (!st.rest || now - st.rest >= REST_EVERY_H * 3600e3 - 5 * 60e3) which = "rest";
  if (!which) return { skip: "not due" };
  const since = Math.max(st[which] || 0, now - (which === "star" ? 6 : 26) * 3600e3) - 20 * 60e3;
  try {
    const r = await starSearch(env, which, since);
    st[which] = now;
    await env.KV.put("stars", JSON.stringify(st));
    return { which, ...r };
  } catch (e) {
    const msg = String(e.message || e);
    if (/quota/i.test(msg)) {
      const d = new Date(); d.setUTCHours(8, 5, 0, 0); if (d.getTime() <= now) d.setUTCDate(d.getUTCDate() + 1); // после полуночи по тихоокеанскому времени
      st.pauseUntil = d.getTime();
    }
    if (st.lastErr !== msg) { st.lastErr = msg; await tg(env, "⚠️ Поиск звёзд по YouTube: " + msg); }
    await env.KV.put("stars", JSON.stringify(st));
    return { which, error: msg };
  }
}


// ---------- новости Google News по главным звёздам (список NX) ----------
const NEWS_ON = false;           // новости выключены; чтобы включить снова — поставить true
const NEWS_EVERY_M = 30;          // как часто проверять новости
const NEWS_GROUP = 10;            // имён в одном запросе
const NEWS_MAX = 8;               // новостей в одном сообщении
const NEWS_HEADERS = { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36", "accept": "application/rss+xml,application/xml;q=0.9,*/*;q=0.8", "accept-language": "en-US,en;q=0.9" };
const NEWS_STOP = ["net worth", "quote of the day", "horoscope", "box office", "quiz", "birthday", "age height", "wiki", "biography", "everything to know"];

function newsItems(xml) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
    const it = m[1].replace(/<!\[CDATA\[|\]\]>/g, "");
    const title = tag(it, "title"), source = tag(it, "source") || tag(it, "News:Source");
    return { title, head: source && title.endsWith(" - " + source) ? title.slice(0, -(source.length + 3)) : source ? title : title.replace(/ - [^-]+$/, ""),
      source, link: tag(it, "link"), pub: Date.parse(tag(it, "pubDate")) };
  });
}

async function newsSearch(env, sinceMs, dry = false) {
  const cfg = await config();
  const stars = cfg.names.filter((n) => cfg.stars.has(n.name));
  const groups = [];
  for (let i = 0; i < stars.length; i += NEWS_GROUP) groups.push(stars.slice(i, i + NEWS_GROUP));
  const st = JSON.parse((await env.KV.get("news")) || '{"seen":[]}');
  const seen = new Set(st.seen || []);
  const via = { google: 0, bing: 0 }, errs = [];
  const feeds = [];
  for (const g of groups) {                                    // по очереди, чтобы Google не принял за атаку
    const names = g.map((n) => `"${n.name}"`).join(" OR ");
    let items = null;
    try {
      const r = await fetch("https://news.google.com/rss/search?q=" + encodeURIComponent("(" + names + ") when:3h") + "&hl=en-US&gl=US&ceid=US:en", { headers: NEWS_HEADERS });
      const x = r.ok ? await r.text() : "";
      if (x.includes("<rss")) { items = newsItems(x); via.google++; } else errs.push("google " + r.status);
    } catch (e) { errs.push("google " + (e.message || e)); }
    if (!items) {                                              // запасной источник — Bing News
      try {
        const r = await fetch("https://www.bing.com/news/search?q=" + encodeURIComponent(names) + "&format=rss&qft=sortbydate%3d%221%22", { headers: NEWS_HEADERS });
        const x = r.ok ? await r.text() : "";
        if (x.includes("<rss")) { items = newsItems(x); via.bing++; } else errs.push("bing " + r.status);
      } catch (e) { errs.push("bing " + (e.message || e)); }
    }
    feeds.push(items);
  }
  const errors = feeds.filter((f) => !f).length;
  const good = [], perStar = {};
  for (const it of feeds.flat().filter(Boolean)) {
    if (!(it.pub > sinceMs)) continue;
    const t = norm(it.head);
    const who = stars.find((n) => n.keys.some((k) => has(t, k)));      // звезда должна быть в заголовке
    if (!who || NEWS_STOP.some((w) => has(t, w))) continue;
    const money = cfg.MO.some((w) => has(t, w)), conflict = cfg.CO.some((w) => has(t, w));
    if (!money && !conflict) continue;
    const num = (it.head.match(/[$£€]\s?[\d.,]+\s?(?:million|billion|m|bn|k)?/i) || [""])[0].toLowerCase().replace(/\s/g, "");
    const keys = [t.trim().slice(0, 70), num ? who.name + "|" + num : null].filter(Boolean);   // одна история из разных изданий
    if (keys.some((k) => seen.has(k))) continue;
    keys.forEach((k) => seen.add(k));
    if ((perStar[who.name] = (perStar[who.name] || 0) + 1) > 2) continue;
    good.push({ ...it, who: who.name, why: [money && "деньги", conflict && "признание/конфликт"].filter(Boolean) });
  }
  good.sort((a, b) => (b.why.includes("деньги") - a.why.includes("деньги")) || b.pub - a.pub);
  const send = good.slice(0, NEWS_MAX);
  let sent = 0;
  if (!dry) {
    st.seen = [...seen].slice(-800);
    await env.KV.put("news", JSON.stringify(st));
    if (send.length && st.at) {                                          // первый запуск только запоминает, без рассылки
      const now = Date.now();
      sent = send.length;
      await tg(env, `📰 Новости (${send.length})\n\n` + send.map((x) => {
        const m = Math.round((now - x.pub) / 60e3);
        return `${x.why.includes("деньги") ? "💰" : "🗣"} ${x.head}\n${x.source} · ${m < 90 ? m + " мин" : (m / 60).toFixed(1) + " ч"} назад · ${x.who}\n${x.link}`;
      }).join("\n\n"));
    }
  }
  return { queries: groups.length, errors, via, errs: [...new Set(errs)].slice(0, 6), found: good.length, sent, items: dry ? send.map((x) => x.title) : undefined };
}

async function newsTick(env) {
  const st = JSON.parse((await env.KV.get("news")) || "{}");
  const now = Date.now();
  if (st.at && now - st.at < NEWS_EVERY_M * 60e3 - 3 * 60e3) return { skip: "not due" };
  const r = await newsSearch(env, Math.max(st.at || 0, now - 3 * 3600e3) - 20 * 60e3);
  const st2 = JSON.parse((await env.KV.get("news")) || "{}");
  st2.at = now;
  st2.via = r.via; st2.errs = r.errs;
  const bad = r.errors === r.queries ? "все запросы с ошибкой: " + r.errs.join(", ") : "";
  if (bad && st2.alert !== bad) await tg(env, "⚠️ Новости Google/Bing не загружаются (" + bad + "). Остальной мониторинг работает");
  if (!bad && st2.alert) await tg(env, "✅ Новости снова загружаются");
  st2.alert = bad;
  await env.KV.put("news", JSON.stringify(st2));
  return { news: true, ...r };
}


// ---------- сверка: не пропустил ли YouTube уведомления ----------
const REC_BATCH = 35;             // каналов за один запуск
const REC_DELAY_M = 30;           // выпуск младше 30 минут не проверяем — уведомление может быть в пути
const chiDate = (t) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(new Date(t));
const chiHour = (t) => +new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23" }).format(new Date(t));

async function reconcile(env) {
  const cfg = await config();
  const ids = Object.keys(cfg.channels);
  const since = +(await env.KV.get("since")) || 0;
  if (!since) {
    const st = JSON.parse((await env.KV.get("sub")) || "{}");
    if (st.idx >= ids.length) await env.KV.put("since", String(Date.now()));
    return { skip: "подписка ещё не завершена" };
  }
  const rec = JSON.parse((await env.KV.get("rec")) || '{"i":0,"last":{}}');
  const now = Date.now(), upto = now - REC_DELAY_M * 60e3;
  const part = [];
  for (let k = 0; k < REC_BATCH; k++) part.push(ids[(rec.i + k) % ids.length]);
  rec.i = (rec.i + REC_BATCH) % ids.length;
  let checked = 0, ok = 0, late = 0, errors = 0, processed = 0;
  const texts = [];
  const feeds = await Promise.all(part.map(async (cid) => {
    try { return [cid, await (await fetch("https://www.youtube.com/feeds/videos.xml?channel_id=" + cid)).text()]; } catch { return [cid, null]; }
  }));
  for (const [cid, xml] of feeds) {
    if (!xml || !xml.includes("<feed")) { errors++; continue; }
    const from = Math.max(since, (rec.last[cid] || since) - REC_DELAY_M * 60e3);
    const entries = feedEntries(xml);
    let hosts = null;
    for (const e of entries) {
      const pub = Date.parse(e.published);
      if (!(pub > from && pub <= upto)) continue;
      checked++;
      if (await env.KV.get("v:" + e.id)) { ok++; continue; }
      late++;
      await env.KV.put("v:" + e.id, "1", { expirationTtl: 7 * 86400 });
      if (processed >= 8) continue;                                  // лимит запросов Cloudflare
      processed++;
      hosts = hosts || hostsFromTitles(cfg, entries.map((x) => norm(x.title)));
      const r = await judge(cfg, cfg.channels[cid], { ...e, ageH: (now - pub) / 3600e3 }, hosts, true);
      if (r.text) texts.push(r.text);
    }
    rec.last[cid] = upto + REC_DELAY_M * 60e3;
  }
  if (texts.length) await tg(env, texts.join("\n\n"));
  await env.KV.put("rec", JSON.stringify(rec));
  // счётчик за сутки (по Чикаго)
  const day = chiDate(now), sk = "stats:" + day;
  const stt = JSON.parse((await env.KV.get(sk)) || '{"checked":0,"ok":0,"late":0}');
  stt.checked += checked; stt.ok += ok; stt.late += late;
  await env.KV.put(sk, JSON.stringify(stt), { expirationTtl: 14 * 86400 });
  // отчёт за вчера — один раз в день, после 7 утра по Чикаго
  if (chiHour(now) >= 7 && (await env.KV.get("rep")) !== day) {
    const yd = chiDate(now - 86400e3);
    const y = JSON.parse((await env.KV.get("stats:" + yd)) || "null");
    if (y && y.checked) {
      const pct = Math.round((100 * y.ok) / y.checked);
      await tg(env, `📊 Сверка за ${yd}: на 200 каналах вышло ${y.checked} видео (вместе с шортами). Уведомление YouTube пришло вовремя по ${y.ok} (${pct}%), догнала сверка — ${y.late}.${y.late ? " Догнанные выпуски приходили с пометкой ↩️." : " Ничего не пропущено."}`);
    }
    await env.KV.put("rep", day);
  }
  return { batch: part.length, checked, ok, late, errors };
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
    if (url.pathname === "/stars") {
      if (url.searchParams.get("key") !== env.HUB_SECRET) return new Response("нужен ?key=HUB_SECRET", { status: 403 });
      if (!env.YT_KEY) return Response.json({ error: "нет YT_KEY в настройках воркера" });
      try {
        const r = await starSearch(env, "star", Date.now() - 24 * 3600e3, true);
        return Response.json(r);
      } catch (e) { return Response.json({ error: String(e.message || e) }); }
    }
    if (url.pathname === "/news") {
      if (url.searchParams.get("key") !== env.HUB_SECRET) return new Response("нужен ?key=HUB_SECRET", { status: 403 });
      try { return Response.json(await newsSearch(env, Date.now() - 3 * 3600e3, true)); }
      catch (e) { return Response.json({ error: String(e.message || e) }); }
    }
    if (url.pathname === "/status") {
      const st = JSON.parse((await env.KV.get("sub")) || "{}");
      return Response.json({ self: await env.KV.get("self"), subscribe: st, stars: JSON.parse((await env.KV.get("stars")) || "{}"), yt_key: !!env.YT_KEY,
        news: (({ at, via, errs }) => ({ at, via, errs }))(JSON.parse((await env.KV.get("news")) || "{}")), since: +(await env.KV.get("since")) || null, today: JSON.parse((await env.KV.get("stats:" + chiDate(Date.now()))) || "null") });
    }
    return new Response("YouTube → Telegram monitor");
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      const r = await subscribeBatch(env);
      console.log(JSON.stringify(r));
      if (r.batch) return;                                   // в одном запуске — что-то одно (лимит 50 запросов)
      const s = await starTick(env);
      console.log(JSON.stringify(s));
      if (s.which) return;
      if (NEWS_ON) {
        const n = await newsTick(env);
        console.log(JSON.stringify(n));
        if (n.news) return;
      }
      console.log(JSON.stringify(await reconcile(env)));
    })());
  },
};
