const fs = require('fs');
const path = require('path');

const API = 'https://discord.com/api/v10';
const FILE = path.join(__dirname, 'accounts.json');

function load() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return []; }
}
function save(list) {
  fs.writeFileSync(FILE, JSON.stringify(list, null, 2));
}

async function tokenRequest(params) {
  const { CLIENT_ID, CLIENT_SECRET } = process.env;
  const res = await fetch(`${API}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...params }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Token request failed (${res.status}): ${JSON.stringify(json)}`);
  return json;
}

const exchangeCode = (code, redirect_uri) =>
  tokenRequest({ grant_type: 'authorization_code', code, redirect_uri });
const refreshToken = refresh_token =>
  tokenRequest({ grant_type: 'refresh_token', refresh_token });

module.exports = { API, load, save, exchangeCode, refreshToken };
