require('dotenv').config();
const http = require('http');
const fs = require('fs');
const nodePath = require('path');
const { Client, GatewayIntentBits, ActivityType } = require('discord.js');
const { API, load, save, refreshToken } = require('./accounts');

const { BOT_TOKEN, SOURCE_USER_ID, LARGE_IMAGE_KEY, YOUTUBE_API_KEY } = process.env;
for (const [k, v] of Object.entries({ BOT_TOKEN, SOURCE_USER_ID, CLIENT_ID: process.env.CLIENT_ID, CLIENT_SECRET: process.env.CLIENT_SECRET })) {
  if (!v) { console.error(`Missing ${k} in .env`); process.exit(1); }
}

/* ---------- Linked accounts (HTTP headless sessions, no desktop clients) ---------- */
const accounts = [];
const persist = () => save(accounts.map(a => a.data));

// Button wire formats. Gateway-style activities carry labels in `buttons` and the links in
// `metadata.button_urls`; RPC-style carries [{label,url}]. We try several until Discord accepts one.
const BUTTON_ORDER = ['object', 'none']; // Discord requires buttons as {label, url} objects

function toWire(acts, mode) {
  return acts.map(a => {
    if (!a.buttons || !a.buttons.length) return a;
    const { buttons, ...rest } = a;
    if (mode === 'none') return rest;
    if (mode === 'object') return { ...rest, buttons };
    return { ...rest, buttons: buttons.map(b => b.label), metadata: { ...(a.metadata || {}), button_urls: buttons.map(b => b.url) } };
  });
}

class Account {
  constructor(data) {
    this.data = data;
    this.token = null;          // headless session token
    this.activity = null;       // last successfully applied activities
    this.pending = null;
    this.flushing = false;
    this.nextAllowed = 0;
    this.loggedMode = null;
    this.clearing = false;
  }
  get name() { return this.data.username; }

  async accessToken() {
    if (Date.now() > this.data.expires_at - 5 * 60_000) {
      const t = await refreshToken(this.data.refresh_token);
      this.data.access_token = t.access_token;
      this.data.refresh_token = t.refresh_token || this.data.refresh_token;
      this.data.expires_at = Date.now() + t.expires_in * 1000;
      persist();
    }
    return this.data.access_token;
  }

  async call(route, body) {
    const res = await fetch(`${API}${route}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await this.accessToken()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch {}
    return { ok: res.ok, status: res.status, json, text };
  }

  // Updates are queued: only the newest wanted state is kept, calls are spaced out, and a 429 waits it out.
  set(list) {
    this.activity = list && list.length ? list : null;
    this.pending = { list: this.activity };
    if (!this.flushing) this.flush();
  }

  async flush() {
    this.flushing = true;
    try {
      while (this.pending) {
        const { list } = this.pending;
        this.pending = null;
        const wait = (this.nextAllowed || 0) - Date.now();
        if (wait > 0) await new Promise(r => setTimeout(r, wait));
        const retryMs = await this.send(list);
        this.nextAllowed = Date.now() + 4000 + retryMs;
        if (retryMs && !this.pending) this.pending = { list }; // rate limited -> try again later
      }
    } finally { this.flushing = false; }
  }

  // returns milliseconds to wait if rate limited, otherwise 0
  async send(list) {
    if (!list || !list.length) {
      await this.clear();
      return 0;
    }

    const route = '/users/@me/headless-sessions';
    const hasButtons = acts => acts.some(x => x.buttons && x.buttons.length);

    try {
      const attempt = async acts => {
        const modes = hasButtons(acts) ? BUTTON_ORDER : ['none'];
        let r;
        for (const mode of modes) {
          r = await this.call(route, { activities: toWire(acts, mode), token: this.token || undefined });
          if (r.status === 429) return r;
          if (!r.ok && this.token) { // session probably expired -> start a new one
            this.token = null;
            r = await this.call(route, { activities: toWire(acts, mode) });
            if (r.status === 429) return r;
          }
          if (r.ok) {
            if (hasButtons(acts) && this.loggedMode !== mode) {
              console.log(`[${this.name}] buttons sent in "${mode}" format`);
              this.loggedMode = mode;
            }
            return r;
          }
          console.warn(`[${this.name}] "${mode}" format failed (${r.status}): ${r.text.slice(0, 250)}`);
        }
        return r;
      };

      let r = await attempt(list);
      if (r.status !== 429 && !r.ok && list.length > 1) {
        console.warn(`[${this.name}] multiple activities rejected, sending only the first`);
        r = await attempt(list.slice(0, 1));
      }
      if (r.status === 429) {
        const sec = Number(r.json.retry_after) || 5;
        console.warn(`[${this.name}] rate limited, retrying in ${Math.ceil(sec)}s`);
        return Math.ceil(sec * 1000) + 300;
      }
      if (r.ok) {
        this.token = r.json.token;
      } else {
        console.error(`[${this.name}] update failed (${r.status}): ${r.text.slice(0, 300)}`);
      }
    } catch (e) {
      console.error(`[${this.name}] error:`, e.message);
    }
    return 0;
  }

  /**
   * Надёжная очистка headless-сессии.
   * 1. Пытаемся удалить по текущему токену
   * 2. Если токена нет / delete упал — создаём временную сессию и сразу её удаляем (force)
   */
  async clear() {
    if (this.clearing) return;
    this.clearing = true;
    this.activity = null;

    try {
      // --- 1. Обычное удаление ---
      if (this.token) {
        const token = this.token;
        const r = await this.call('/users/@me/headless-sessions/delete', { token });

        if (r.status === 204 || r.status === 200) {
          console.log(`[${this.name}] headless session deleted (204)`);
          this.token = null;
          return;
        }

        // 404 / 400 — токен уже невалиден
        if (r.status === 404 || r.status === 400) {
          console.log(`[${this.name}] session token already invalid (${r.status}), clearing local state`);
          this.token = null;
          return;
        }

        console.warn(`[${this.name}] delete failed (${r.status}): ${r.text.slice(0, 200)}`);
        // не обнуляем токен — попробуем force ниже
      }

      // --- 2. Force-clear: создаём новую сессию и сразу удаляем ---
      console.log(`[${this.name}] force-clearing via temporary session...`);

      // минимальный валидный activity
      const dummy = [{
        application_id: process.env.CLIENT_ID,
        platform: 'desktop',
        name: 'Clearing',
        type: 0,
      }];

      const create = await this.call('/users/@me/headless-sessions', { activities: dummy });
      if (!create.ok || !create.json.token) {
        console.error(`[${this.name}] force create failed (${create.status}): ${create.text.slice(0, 200)}`);
        this.token = null;
        return;
      }

      const forceToken = create.json.token;
      const del = await this.call('/users/@me/headless-sessions/delete', { token: forceToken });

      if (del.status === 204 || del.status === 200) {
        console.log(`[${this.name}] force-clear successful`);
      } else {
        console.warn(`[${this.name}] force delete failed (${del.status}): ${del.text.slice(0, 200)}`);
      }
      this.token = null;

    } catch (e) {
      console.error(`[${this.name}] clear error:`, e.message);
      this.token = null;
    } finally {
      this.clearing = false;
    }
  }
}

for (const d of load()) {
  if (d.id === SOURCE_USER_ID) {
    console.warn(`Skipping ${d.username}: that is the SOURCE account.`);
    continue;
  }
  accounts.push(new Account(d));
}
if (!accounts.length) console.warn('No linked accounts yet. Run "npm run link" first.');
else console.log(`Loaded ${accounts.length} linked account(s): ${accounts.map(a => a.name).join(', ')}`);

/* ---------- Local receiver for exact links from the browser userscript ---------- */
const PAGE_PORT = Number(process.env.PAGE_PORT) || 3001;
let pageInfo = null; // { videoUrl, channelUrl, title, channel, at }
const okYt = u => typeof u === 'string' && /^https:\/\/(www\.)?youtube\.com\//.test(u) && u.length < 400;

http.createServer((req, res) => {
  // The custom header forces a CORS preflight for normal web pages, which we never approve,
  // so only the userscript (GM_xmlhttpRequest) can post here.
  if (req.method === 'POST' && req.url === '/page' && req.headers['x-presence-mirror']) {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 20000) req.destroy(); });
    req.on('end', () => {
      try {
        const j = JSON.parse(body);
        if (okYt(j.videoUrl) && okYt(j.channelUrl)) {
          const fresh = !pageInfo || pageInfo.videoUrl !== j.videoUrl;
          pageInfo = { videoUrl: j.videoUrl, channelUrl: j.channelUrl, title: String(j.title || ''), channel: String(j.channel || ''), at: Date.now() };
          if (fresh) console.log(`Browser link received: ${j.videoUrl}  |  ${j.channelUrl}`);
        }
      } catch {}
      res.writeHead(204); res.end();
    });
  } else { res.writeHead(404); res.end(); }
}).on('error', e => console.warn(`Link receiver could not start on port ${PAGE_PORT}: ${e.message}`))
  .listen(PAGE_PORT, '127.0.0.1');

const normTitle = t => (t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
function pageFor(a) { // only use the browser's links if they are for the video being shown
  if (!pageInfo || Date.now() - pageInfo.at > 10 * 60_000) return null;
  const d = normTitle(a.details), t = normTitle(pageInfo.title);
  if (!d || !t) return null;
  const n = Math.min(20, d.length, t.length);
  return d.slice(0, n) === t.slice(0, n) ? pageInfo : null;
}

/* ---------- Convert the source's activities (copy as much as possible) ---------- */
const TYPE_MAP = {
  [ActivityType.Playing]: 0,
  [ActivityType.Streaming]: 1,
  [ActivityType.Listening]: 2,
  [ActivityType.Watching]: 3,
  [ActivityType.Competing]: 5,
};

// Turn any Discord asset reference into something the target can load
function imageUrl(img, appId) {
  if (!img) return null;
  let m;
  if ((m = /^mp:external\/[^/]+\/(https?)\/(.+)$/.exec(img))) return `${m[1]}://${m[2]}`; // external URL
  if ((m = /^spotify:(.+)$/.exec(img))) return `https://i.scdn.co/image/${m[1]}`;          // Spotify cover
  if ((m = /^twitch:(.+)$/.exec(img))) return `https://static-cdn.jtvnw.net/previews-ttv/live_user_${m[1]}-1280x720.jpg`;
  if (/^\d+$/.test(img) && appId) return `https://cdn.discordapp.com/app-assets/${appId}/${img}.png`; // other app's art asset
  return null;
}

// YouTube oEmbed (no API key needed) gives the real channel page for a video id
const ytCache = new Map(); // id -> { info, at }
async function ytInfo(id) {
  const hit = ytCache.get(id);
  if (hit && (hit.info || Date.now() - hit.at < 60_000)) return hit.info;
  let info = null;
  try {
    const url = `https://www.youtube.com/oembed?url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}&format=json`;
    const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (r.ok) { const j = await r.json(); info = { channelUrl: j.author_url, channel: j.author_name }; }
  } catch {}
  ytCache.set(id, { info, at: Date.now() });
  return info;
}

function ytId(url) {
  if (!url) return null;
  const m = /(?:\/(?:vi|vi_webp|an|an_webp|sb)\/|[?&]v=|youtu\.be\/|\/embed\/|\/live\/)([\w-]{11})(?![\w-])/.exec(url);
  return m ? m[1] : null;
}

const CHANNEL_WORDS = /channel|chaîne|canal|kanal|kanava|канал/i;
const ytSearch = q => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`;

// ---- Exact link lookup via the official YouTube Data API (no browser extension needed) ----
// PreMiD shows "<video title>" + "<channel name>"; we search for exactly that and only accept a result
// whose title AND channel both match, which gives the real video id and channel id.
const YT_CACHE_FILE = nodePath.join(__dirname, 'yt-cache.json');
let ytDisk = {};
try { ytDisk = JSON.parse(fs.readFileSync(YT_CACHE_FILE, 'utf8')); } catch {}
const ytMisses = new Map(); // key -> { p?, at }

const decodeHtml = t => String(t || '')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function titleMatch(x, y) {
  const a = normTitle(decodeHtml(x)), b = normTitle(decodeHtml(y));
  if (!a || !b) return false;
  return a === b || (Math.min(a.length, b.length) >= 15 && (a.startsWith(b) || b.startsWith(a))); // PreMiD may truncate long titles
}
function channelMatch(x, y) {
  const a = normTitle(decodeHtml(x)), b = normTitle(decodeHtml(y));
  return a.length >= 2 && b.length >= 2 && (a === b || a.includes(b) || b.includes(a));
}

async function ytLookup(a) {
  if (!YOUTUBE_API_KEY || !a.details || !a.state) return null;
  const key = `${a.details}|${a.state}`;
  if (ytDisk[key]) return ytDisk[key];
  const miss = ytMisses.get(key);
  if (miss && miss.p) return miss.p;                                        // lookup already running
  if (miss && Date.now() - miss.at < 10 * 60_000) return null;              // recently failed, don't burn quota

  const p = (async () => {
    try {
      const url = 'https://www.googleapis.com/youtube/v3/search?' + new URLSearchParams({
        part: 'snippet', type: 'video', maxResults: '5', q: `${a.details} ${a.state}`, key: YOUTUBE_API_KEY,
      });
      const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
      const j = await r.json();
      if (!r.ok) { console.warn(`YouTube API error (${r.status}): ${j.error && j.error.message}`); return null; }
      const hit = (j.items || []).find(it => titleMatch(it.snippet.title, a.details) && channelMatch(it.snippet.channelTitle, a.state));
      if (!hit) { console.warn(`YouTube lookup: no result matched both title and channel for "${a.details}"`); return null; }
      return {
        videoUrl: `https://www.youtube.com/watch?v=${hit.id.videoId}`,
        channelUrl: `https://www.youtube.com/channel/${hit.snippet.channelId}`,
      };
    } catch (e) { console.warn('YouTube lookup failed:', e.message); return null; }
  })();
  ytMisses.set(key, { p, at: Date.now() });
  const val = await p;
  ytMisses.set(key, { at: Date.now() });
  if (val) {
    ytDisk[key] = val;
    try { fs.writeFileSync(YT_CACHE_FILE, JSON.stringify(ytDisk, null, 2)); } catch {}
    console.log(`YouTube lookup: ${val.videoUrl}  |  ${val.channelUrl}`);
  }
  return val;
}

async function buildButtons(a, thumbUrl) {
  // NOTE: bots only see button LABELS, never their URLs, so the URLs are rebuilt here.
  const labels = (a.buttons || []).filter(Boolean);
  const name = (a.name || '').toLowerCase();
  const details = a.details || '';
  const state = a.state || '';
  const url = a.url || '';
  const largeImage = a.assets?.largeImage || '';
  const syncId = a.syncId;

  // ---------- helpers ----------
  const search = (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`;
  const ytSearch = (q) => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`;
  const make = (label, link) => ({ label: String(label).slice(0, 32), url: String(link).slice(0, 512) });

  let btns = [];

  // ---------- 1. YouTube / YouTube Music ----------
  const ytVideoId = ytId(thumbUrl) || ytId(largeImage) || ytId(url);
  if (ytVideoId || name.includes('youtube')) {
    const page = pageFor(a);
    const found = !page ? await ytLookup(a) : null;
    const info = !page && !found && ytVideoId ? await ytInfo(ytVideoId) : null;

    const watchUrl =
      (page && page.videoUrl) ||
      (found && found.videoUrl) ||
      (ytVideoId ? `https://www.youtube.com/watch?v=${ytVideoId}` : ytSearch(`${details} ${state}`.trim()));

    const channelUrl =
      (page && page.channelUrl) ||
      (found && found.channelUrl) ||
      (info && info.channelUrl) ||
      (state ? ytSearch(state) : watchUrl);

    const want = labels.length ? labels : (ytVideoId ? ['Watch Video', 'View Channel'] : ['Open YouTube']);
    btns = want.map(l => make(l, CHANNEL_WORDS.test(l) ? channelUrl : watchUrl));
  }

  // ---------- 2. Spotify ----------
  else if (name.includes('spotify') || syncId) {
    const trackUrl = syncId
      ? `https://open.spotify.com/track/${syncId}`
      : url || search(`${details} ${state} site:open.spotify.com`);

    if (labels.length) {
      btns = labels.map((l, i) => make(l, i === 0 ? trackUrl : (url || trackUrl)));
    } else {
      btns = [make('Play on Spotify', trackUrl)];
    }
  }

  // ---------- 3. Twitch ----------
  else if (name.includes('twitch')) {
    // PreMiD обычно кладёт ссылку на стрим в a.url
    let streamUrl = url;
    if (!streamUrl && state) {
      // иногда ник стримера лежит в state
      streamUrl = `https://www.twitch.tv/${encodeURIComponent(state.replace(/\s+/g, '').toLowerCase())}`;
    }
    if (!streamUrl && details) {
      streamUrl = search(`${details} site:twitch.tv`);
    }

    const want = labels.length ? labels : ['Watch Stream'];
    btns = want.map(l => make(l, streamUrl || 'https://www.twitch.tv'));
  }

  // ---------- 4. Netflix ----------
  else if (name.includes('netflix')) {
    const netflixUrl = url || search(`${details} ${state} site:netflix.com`);
    const want = labels.length ? labels : ['Watch on Netflix'];
    btns = want.map(l => make(l, netflixUrl));
  }

  // ---------- 5. Crunchyroll ----------
  else if (name.includes('crunchyroll')) {
    const crUrl = url || search(`${details} ${state} site:crunchyroll.com`);
    const want = labels.length ? labels : ['Watch on Crunchyroll'];
    btns = want.map(l => make(l, crUrl));
  }

  // ---------- 6. SoundCloud ----------
  else if (name.includes('soundcloud')) {
    const scUrl = url || search(`${details} ${state} site:soundcloud.com`);
    const want = labels.length ? labels : ['Listen on SoundCloud'];
    btns = want.map(l => make(l, scUrl));
  }

  // ---------- 7. YouTube Music ----------
  else if (name.includes('youtube music') || name === 'youtubemusic') {
    const ytmUrl = url || ytSearch(`${details} ${state}`);
    const want = labels.length ? labels : ['Listen on YouTube Music'];
    btns = want.map(l => make(l, ytmUrl));
  }

  // ---------- 8. Apple Music ----------
  else if (name.includes('apple music') || name.includes('applemusic')) {
    const amUrl = url || search(`${details} ${state} site:music.apple.com`);
    const want = labels.length ? labels : ['Listen on Apple Music'];
    btns = want.map(l => make(l, amUrl));
  }

  // ---------- 9. Amazon Music ----------
  else if (name.includes('amazon music')) {
    const amzUrl = url || search(`${details} ${state} site:music.amazon.com`);
    const want = labels.length ? labels : ['Listen on Amazon Music'];
    btns = want.map(l => make(l, amzUrl));
  }

  // ---------- 10. Deezer ----------
  else if (name.includes('deezer')) {
    const dzUrl = url || search(`${details} ${state} site:deezer.com`);
    const want = labels.length ? labels : ['Listen on Deezer'];
    btns = want.map(l => make(l, dzUrl));
  }

  // ---------- 11. TikTok ----------
  else if (name.includes('tiktok')) {
    const ttUrl = url || search(`${details} ${state} site:tiktok.com`);
    const want = labels.length ? labels : ['Open on TikTok'];
    btns = want.map(l => make(l, ttUrl));
  }

  // ---------- 12. Generic fallback ----------
  else {
    // Если у presence уже есть url — используем его
    if (url) {
      const want = labels.length ? labels : ['Open'];
      btns = want.map(l => make(l, url));
    }
    // Если есть labels, но нет url — делаем поиск по details+state
    else if (labels.length && (details || state)) {
      const q = `${details} ${state}`.trim();
      btns = labels.map(l => make(l, search(q)));
    }
  }

  return btns.slice(0, 2); // Discord позволяет максимум 2 кнопки
}

async function convertOne(a) {
  const type = TYPE_MAP[a.type] ?? 0;
  const act = {
    application_id: process.env.CLIENT_ID, // required by the headless sessions endpoint
    platform: 'desktop',                   // required as well
    name: a.name.slice(0, 128),
    type,
  };
  if (type === 1 && a.url) act.url = a.url; // streaming link

  if (type === 0 || type === 1) {
    act.details = (a.details || a.name).slice(0, 128);
    act.state = (a.state || (a.details ? a.name : '')).slice(0, 128) || undefined;
  } else {
    act.details = (a.details || a.name).slice(0, 128);
    act.state = (a.state || '').slice(0, 128) || undefined;
  }

  const ts = a.timestamps || {};
  if (ts.start || ts.end) {
    act.timestamps = {};
    if (ts.start) act.timestamps.start = new Date(ts.start).getTime();
    if (ts.end) act.timestamps.end = new Date(ts.end).getTime(); // start+end => progress bar
  }

  const as = a.assets || {};
  const large = imageUrl(as.largeImage, a.applicationId);
  const small = imageUrl(as.smallImage, a.applicationId);
  const largeImg = large || LARGE_IMAGE_KEY;
  if (largeImg || small) {
    act.assets = {};
    if (largeImg) { act.assets.large_image = largeImg; act.assets.large_text = (as.largeText || a.name).slice(0, 128); }
    if (small) { act.assets.small_image = small; if (as.smallText) act.assets.small_text = as.smallText.slice(0, 128); }
  }

  if (a.party && a.party.size && a.party.size.length === 2) act.party = { size: a.party.size };

  const buttons = await buildButtons(a, large);
  if (buttons.length) act.buttons = buttons;
  return act;
}

async function convert(activities) {
  return Promise.all((activities || []).filter(x => x.type !== ActivityType.Custom).map(convertOne));
}

/* ---------- Watch the source account via a bot (read-only) ---------- */
const bot = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildPresences] });

// PreMiD re-sends timestamps that differ by a few ms every time; treat < 3s as "same" so we don't spam Discord.
let lastActs = null;
function sameActs(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  const strip = o => JSON.stringify({ ...o, timestamps: undefined });
  return a.every((x, i) => {
    const y = b[i];
    if (strip(x) !== strip(y)) return false;
    const tx = x.timestamps || {}, ty = y.timestamps || {};
    return ['start', 'end'].every(k => (tx[k] === undefined) === (ty[k] === undefined) && (tx[k] === undefined || Math.abs(tx[k] - ty[k]) < 3000));
  });
}

async function mirror(activities) {
  const acts = await convert(activities);
  if (lastActs && sameActs(acts, lastActs)) return;
  lastActs = acts;
  if (!acts.length) console.log('Source idle, clearing presence');
  for (const act of acts) {
    console.log(`Mirroring: ${act.name} | ${act.details}${act.state ? ' - ' + act.state : ''}`);
    if (act.timestamps && act.timestamps.start) {
      const fmt = ms => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
      const dur = act.timestamps.end ? ` / ${fmt(act.timestamps.end - act.timestamps.start)}` : '';
      console.log(`  source position when received: ${fmt(Date.now() - act.timestamps.start)}${dur}`);
    }
  }
  const src = (activities || []).filter(x => x.type !== ActivityType.Custom);
  src.forEach((x, i) => {
    if (x.buttons && x.buttons.length) {
      const urls = acts[i] && acts[i].buttons ? acts[i].buttons.map(b => b.url).join('  ,  ') : 'NONE - could not rebuild the links';
      console.log(`  source buttons: [${x.buttons.join(', ')}] -> links: ${urls}`);
      console.log(`  source image: ${x.assets && x.assets.largeImage}`);
    }
  });
  await Promise.allSettled(accounts.map(a => a.set(acts)));
}

// How often to actively re-check the source account (seconds). Events still apply instantly.
const POLL_MS = Math.max(2, Number(process.env.POLL_INTERVAL) || 5) * 1000;
let sourceGuild = null;
let polling = false;

async function poll() {
  if (polling) return;
  polling = true;
  try {
    const guilds = sourceGuild ? [sourceGuild] : [...bot.guilds.cache.values()];
    for (const g of guilds) {
      try {
        // array form => gateway request with presences, gives fresh data
        const res = await g.members.fetch({ user: [SOURCE_USER_ID], withPresences: true, force: true });
        const m = res.get(SOURCE_USER_ID);
        if (m) {
          sourceGuild = g;
          await mirror(m.presence ? m.presence.activities : []);
          return;
        }
      } catch {}
    }
  } finally { polling = false; }
}

bot.once('clientReady', async () => {
  console.log(`Bot logged in as ${bot.user.tag} (checking source every ${POLL_MS / 1000}s)`);
  await poll();
  setInterval(poll, POLL_MS);
});

bot.on('presenceUpdate', (_old, presence) => {
  if (presence.userId === SOURCE_USER_ID) mirror(presence.activities);
});

// Headless sessions expire after ~20 minutes, so refresh them well before that
setInterval(() => accounts.forEach(a => a.activity && a.set(a.activity)), 8 * 60_000);

bot.login(BOT_TOKEN);

process.on('SIGINT', async () => {
  console.log('\nShutting down, clearing all headless sessions...');
  await Promise.allSettled(accounts.map(a => a.clear()));
  process.exit(0);
});