require('dotenv').config();
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { Client, GatewayIntentBits, ActivityType } = require('discord.js');

const { BOT_TOKEN, SOURCE_USER_ID, RPC_CLIENT_ID, LARGE_IMAGE_KEY } = process.env;
const PIPES = (process.env.PIPES || '0,1,2').split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n));

// Optional: different Discord application per activity name, e.g. {"YouTube":"123456789"}
// The application's name is what shows after "Watching" / "Playing" on the mirrored accounts.
let APP_IDS = {};
try { APP_IDS = JSON.parse(process.env.APP_IDS || '{}'); }
catch { console.error('APP_IDS in .env must be valid JSON'); process.exit(1); }

for (const [k, v] of Object.entries({ BOT_TOKEN, SOURCE_USER_ID, RPC_CLIENT_ID })) {
  if (!v) { console.error(`Missing ${k} in .env`); process.exit(1); }
}

/* ---------- Minimal Discord local IPC (Rich Presence) client ---------- */
const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 };

function pipePath(n) {
  if (process.platform === 'win32') return `\\\\?\\pipe\\discord-ipc-${n}`;
  const base = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || process.env.TMP || process.env.TEMP || '/tmp';
  return path.join(base, `discord-ipc-${n}`);
}

class IpcClient {
  constructor(pipeNum, clientId) {
    this.pipeNum = pipeNum;
    this.clientId = clientId;
    this.socket = null;
    this.ready = false;
    this.disabled = false; // true if this pipe turned out to be the SOURCE account
    this.buf = Buffer.alloc(0);
    this.retry = null;
    this.want = null; // { clientId, activity }
    this.label = `pipe ${pipeNum}`;
  }

  connect() {
    if (this.disabled) return;
    clearTimeout(this.retry);
    const sock = net.createConnection(pipePath(this.pipeNum));
    this.socket = sock;
    this.buf = Buffer.alloc(0);
    sock.on('connect', () => this._send(OP.HANDSHAKE, { v: 1, client_id: this.clientId }));
    sock.on('data', d => { if (this.socket === sock) this._onData(d); });
    sock.on('error', () => {});
    sock.on('close', () => {
      if (this.socket !== sock) return; // stale socket from an app switch
      if (this.ready) console.log(`[${this.label}] disconnected`);
      this.ready = false;
      if (!this.disabled) this.retry = setTimeout(() => this.connect(), 5000);
    });
  }

  _send(op, data) {
    const json = Buffer.from(JSON.stringify(data));
    const head = Buffer.alloc(8);
    head.writeInt32LE(op, 0);
    head.writeInt32LE(json.length, 4);
    this.socket.write(Buffer.concat([head, json]));
  }

  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 8) {
      const op = this.buf.readInt32LE(0);
      const len = this.buf.readInt32LE(4);
      if (this.buf.length < 8 + len) break;
      let msg = {};
      try { msg = JSON.parse(this.buf.slice(8, 8 + len).toString()); } catch {}
      this.buf = this.buf.slice(8 + len);

      if (op === OP.PING) this._send(OP.PONG, msg);
      else if (op === OP.CLOSE) this.socket.destroy();
      else if (msg.evt === 'READY') {
        const user = msg.data.user;
        // SAFETY: never touch the account we are reading activity from
        if (user.id === SOURCE_USER_ID) {
          console.warn(`[pipe ${this.pipeNum}] is your SOURCE account (${user.username}) - skipping it so it is never modified.`);
          this.disabled = true;
          this.socket.destroy();
          return;
        }
        this.ready = true;
        this.label = `${user.username} (pipe ${this.pipeNum})`;
        console.log(`[${this.label}] connected`);
        if (this.want && this.want.clientId === this.clientId) this._push(this.want.activity);
      } else if (msg.evt === 'ERROR') {
        console.error(`[${this.label}] error:`, msg.data && msg.data.message);
      }
    }
  }

  _push(activity) {
    this._send(OP.FRAME, {
      cmd: 'SET_ACTIVITY',
      args: { pid: process.pid, activity: activity || undefined },
      nonce: crypto.randomUUID(),
    });
  }

  use(clientId, activity) {
    if (this.disabled) return;
    this.want = { clientId, activity };
    if (clientId !== this.clientId) {
      // different Discord application needed (different name shown) -> reconnect with it
      this.clientId = clientId;
      this.ready = false;
      clearTimeout(this.retry);
      const old = this.socket;
      this.socket = null;
      if (old) old.destroy();
      this.retry = setTimeout(() => this.connect(), 400);
      return;
    }
    if (this.ready) this._push(activity);
  }
}

const targets = PIPES.map(n => new IpcClient(n, RPC_CLIENT_ID));
targets.forEach(t => t.connect());

/* ---------- Convert the source's activity into a Rich Presence payload ---------- */
const TYPE_MAP = {
  [ActivityType.Playing]: 0,
  [ActivityType.Listening]: 2,
  [ActivityType.Watching]: 3,
  [ActivityType.Competing]: 5,
};

// "mp:external/<hash>/https/i.ytimg.com/vi/ID/hq.jpg" -> "https://i.ytimg.com/vi/ID/hq.jpg"
function externalUrl(img) {
  if (!img) return null;
  const m = /^mp:external\/[^/]+\/(https?)\/(.+)$/.exec(img);
  return m ? `${m[1]}://${m[2]}` : null;
}

function buildButtons(a, thumbUrl) {
  const btns = [];
  const vid = thumbUrl && /ytimg\.com\/vi(?:_webp)?\/([\w-]{11})/.exec(thumbUrl);
  if (vid) {
    btns.push({ label: 'Watch Video', url: `https://www.youtube.com/watch?v=${vid[1]}` });
    if (a.state) btns.push({ label: 'View Channel', url: `https://www.youtube.com/results?search_query=${encodeURIComponent(a.state)}` });
  } else if (a.url) {
    btns.push({ label: 'Open', url: a.url });
  }
  return btns.slice(0, 2);
}

function convert(activities) {
  const a = (activities || []).find(x => x.type !== ActivityType.Custom);
  if (!a) return { clientId: RPC_CLIENT_ID, activity: null };

  const type = TYPE_MAP[a.type] ?? 0;
  const act = { type };

  if (type === 0) { // games: game name on top line
    act.details = a.name.slice(0, 128);
    act.state = (a.details || a.state || '').slice(0, 128) || undefined;
  } else {          // watching/listening: title + channel/artist, like the YouTube card
    act.details = (a.details || a.name).slice(0, 128);
    act.state = (a.state || '').slice(0, 128) || undefined;
  }

  const ts = a.timestamps || {};
  if (ts.start || ts.end) {
    act.timestamps = {};
    if (ts.start) act.timestamps.start = new Date(ts.start).getTime();
    if (ts.end) act.timestamps.end = new Date(ts.end).getTime(); // start+end => progress bar
  }

  const thumb = externalUrl(a.assets && a.assets.largeImage);
  const image = thumb || LARGE_IMAGE_KEY;
  if (image) act.assets = { large_image: image, large_text: (a.assets && a.assets.largeText || a.name).slice(0, 128) };

  const buttons = buildButtons(a, thumb);
  if (buttons.length) act.buttons = buttons;

  return { clientId: APP_IDS[a.name] || RPC_CLIENT_ID, activity: act };
}

/* ---------- Watch the source account via a bot (read-only) ---------- */
const bot = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildPresences] });

let lastKey = null;
function mirror(activities) {
  const { clientId, activity } = convert(activities);
  const key = clientId + JSON.stringify(activity);
  if (key === lastKey) return;
  lastKey = key;
  console.log(activity ? `Mirroring: ${activity.details}${activity.state ? ' - ' + activity.state : ''}` : 'Source idle, clearing presence');
  targets.forEach(t => t.use(clientId, activity));
}

bot.once('clientReady', async () => {
  console.log(`Bot logged in as ${bot.user.tag}`);
  for (const guild of bot.guilds.cache.values()) {
    try {
      const member = await guild.members.fetch({ user: SOURCE_USER_ID, withPresences: true });
      if (member) { mirror(member.presence ? member.presence.activities : []); break; }
    } catch {}
  }
});

bot.on('presenceUpdate', (_old, presence) => {
  if (presence.userId === SOURCE_USER_ID) mirror(presence.activities);
});

bot.login(BOT_TOKEN);

process.on('SIGINT', () => { targets.forEach(t => t.use(t.clientId, null)); setTimeout(() => process.exit(0), 300); });
