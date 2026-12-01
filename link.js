// Run with: npm run link   -> links one more account via Discord OAuth2 (no desktop app needed)
require('dotenv').config();
const http = require('http');
const crypto = require('crypto');
const { API, load, save, exchangeCode } = require('./accounts');

const { CLIENT_ID, CLIENT_SECRET, SOURCE_USER_ID } = process.env;
const REDIRECT_URI = process.env.REDIRECT_URI || 'http://localhost:3000/callback';
if (!CLIENT_ID || !CLIENT_SECRET) { console.error('Set CLIENT_ID and CLIENT_SECRET in .env'); process.exit(1); }

const redirect = new URL(REDIRECT_URI);
let state = crypto.randomBytes(12).toString('hex');

function authUrl() {
  return 'https://discord.com/oauth2/authorize?' + new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    scope: 'openid sdk.social_layer_presence',
    state,
    prompt: 'consent',
  });
}

function decodeJwt(t) { return JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()); }

async function whoAmI(tokens) {
  try {
    const r = await fetch(`${API}/oauth2/userinfo`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    if (r.ok) {
      const j = await r.json();
      if (j.sub) return { id: j.sub, username: j.preferred_username || j.username || j.sub };
    }
  } catch {}
  if (tokens.id_token) {
    const j = decodeJwt(tokens.id_token);
    return { id: j.sub, username: j.preferred_username || j.username || j.sub };
  }
  throw new Error('Could not work out which account this is.');
}

const html = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<body style="font-family:system-ui;max-width:560px;margin:60px auto;line-height:1.5">${body}</body>`);
};

http.createServer(async (req, res) => {
  const u = new URL(req.url, REDIRECT_URI);

  if (u.pathname === '/') {
    const n = load().length;
    return html(res, 200, `<h2>Link a Discord account</h2>
      <p>${n} account(s) linked so far.</p>
      <p><b>First make sure this browser is logged into the account you want to link</b> (use a private/incognito window for each one).</p>
      <p><a href="/login" style="padding:10px 16px;background:#5865f2;color:#fff;border-radius:6px;text-decoration:none">Link account</a></p>`);
  }

  if (u.pathname === '/login') {
    state = crypto.randomBytes(12).toString('hex');
    res.writeHead(302, { Location: authUrl() });
    return res.end();
  }

  if (u.pathname === redirect.pathname) {
    try {
      if (u.searchParams.get('error')) throw new Error(u.searchParams.get('error_description') || u.searchParams.get('error'));
      if (u.searchParams.get('state') !== state) throw new Error('State mismatch - start again from the home page.');
      const tokens = await exchangeCode(u.searchParams.get('code'), REDIRECT_URI);
      const me = await whoAmI(tokens);

      if (me.id === SOURCE_USER_ID) {
        return html(res, 400, `<h2>That's your main account</h2><p>${me.username} is the account being <i>read</i>, so it was not linked. Log into a different account and try again.</p><p><a href="/">Back</a></p>`);
      }

      const list = load().filter(a => a.id !== me.id);
      list.push({
        id: me.id,
        username: me.username,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_at: Date.now() + tokens.expires_in * 1000,
      });
      save(list);
      console.log(`Linked ${me.username} (${list.length} account(s) total)`);
      html(res, 200, `<h2>Linked ${me.username} ✔</h2><p>${list.length} account(s) linked. Open a private window to link another, or press Ctrl+C in the terminal and run <code>npm start</code>.</p><p><a href="/">Link another</a></p>`);
    } catch (e) {
      console.error('Link failed:', e.message);
      html(res, 400, `<h2>Link failed</h2><pre>${String(e.message).replace(/</g, '&lt;')}</pre><p><a href="/">Back</a></p>`);
    }
    return;
  }

  res.writeHead(404); res.end();
}).listen(Number(redirect.port) || 80, () => {
  console.log(`Open ${redirect.origin}/ in a PRIVATE window logged into the account to link.`);
});
