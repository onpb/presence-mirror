# Presence Mirror

Mirror the activity (Rich Presence) of one Discord account onto several other accounts **without** running Discord desktop clients on the secondary accounts.

- A **bot** you own reads the main account’s activity (read-only).
- Secondary accounts authorize your application once via OAuth2.
- The app then sets their presence over HTTP using Discord’s **headless sessions**.

Works on a VPS / server — no Discord client required for the linked accounts.

> **Warning**  
> Uses the undocumented `sdk.social_layer_presence` scope and headless-session endpoints.  
> Discord may change or restrict them at any time. Use only on accounts you own.

## Features

- Mirrors Playing / Watching / Listening / Streaming / Competing
- Reconstructs buttons for popular services:
  - YouTube (+ YouTube Music)
  - Spotify
  - Twitch
  - Netflix
  - Crunchyroll
  - SoundCloud
  - Apple Music / Amazon Music / Deezer
  - TikTok
  - + generic fallback
- Reliable clearing of presence when the main account goes idle
- Automatic token refresh & headless-session keep-alive
- Optional YouTube Data API + browser userscript for exact video/channel links

## Requirements

- Node.js **≥ 18**
- A Discord Application (bot + OAuth2)
- The bot must be in at least one server together with the main account
- **Presence Intent** + **Server Members Intent** enabled

## Setup

### 1. Discord Developer Portal

1. Create an application → note **Application ID** (`CLIENT_ID`).
2. **Bot** tab:
   - Create a bot → copy token (`BOT_TOKEN`)
   - Enable **Presence Intent** and **Server Members Intent**
3. **OAuth2** tab:
   - Copy **Client Secret** (`CLIENT_SECRET`)
   - Add redirect: `http://localhost:3000/callback`
4. Invite the bot to a server that your main account is in  
   (OAuth2 URL Generator → scopes `bot`, permissions none needed).

### 2. Project

```bash
git clone <this-repo>
cd presence-mirror
cp env.example .env
# edit .env and fill in the values
npm install
```

### 3. Link secondary accounts

```bash
npm run link
```

Open http://localhost:3000 **in a private/incognito window** that is already logged into the account you want to link.  
Repeat for every account (new private window each time).

Linked accounts are stored in `accounts.json` (contains tokens — **never commit it**).

### 4. Run

```bash
npm start
```

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `BOT_TOKEN` | yes | Bot token |
| `SOURCE_USER_ID` | yes | User ID of the account whose activity is mirrored |
| `CLIENT_ID` | yes | Application ID |
| `CLIENT_SECRET` | yes | OAuth2 client secret |
| `REDIRECT_URI` | yes | Must match the one in the portal (default `http://localhost:3000/callback`) |
| `LARGE_IMAGE_KEY` | no | Fallback image asset key |
| `POLL_INTERVAL` | no | How often to poll the source (seconds, default 5) |
| `YOUTUBE_API_KEY` | no | Improves YouTube button accuracy |
| `PAGE_PORT` | no | Port for optional browser userscript (default 3001) |

## Notes & limitations

- Headless sessions expire after ~20 minutes; the app refreshes them every 8 minutes.
- Button URLs are reconstructed (bots never receive the original URLs).
- Watching / Listening labels, progress bars and external thumbnails are best-effort.
- The scope `sdk.social_layer_presence` is broader than pure presence — only authorize accounts you control.
- `npm run desktop` starts the older version that talks to local Discord desktop clients via IPC.

## Unlinking

- Delete the entry from `accounts.json`, **or**
- Discord → User Settings → Authorized Apps → remove the application.

## License

MIT
