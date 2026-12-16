# 📞Truecaller Search Bot

A Telegram bot that uses an unofficial Truecaller API to look up phone number information instantly. It's an alternative for occasional use of Truecaller than running their app in background all the time.

<br>
<div align="center"><img src=".doc/marquee.png" /><br>This bot is based on the <a href="https://github.com/sumithemmadi/truecallerjs">sumithemmadi/truecallerjs</a> library and is live at <a href="https://t.me/truecallerjs_bot">@truecallerjs_bot</a></div>

## Host

### Setup Telegram Bot

1. Create a new bot using [@BotFather](https://t.me/BotFather).
2. Copy the bot token, it will be needed during deploy and setting the webhook later.
3. Set the bot commands:

   ```plaintext
   login - Login to Truecaller
   installation_id - Login via existing token
   logout - Logout from Truecaller
   info - Information about the bot & installation_id
   ```

### Cloudflare Workers

The bot runs as a [Cloudflare Worker](https://developers.cloudflare.com/workers/) and keeps each chat's login state in [Workers KV](https://developers.cloudflare.com/kv/). It fits in the Workers free plan.

1. [Fork](/../../fork) this repo and clone it, then install the dependencies:

   ```sh
   npm install
   ```

2. Log in to Cloudflare:

   ```sh
   npx wrangler login
   ```

3. Deploy. On the first deploy Wrangler creates the `USERS` KV namespace automatically and prints the Worker URL (`https://truecallerjs-bot.<your-subdomain>.workers.dev`):

   ```sh
   npm run deploy
   ```

4. Add the bot token as a secret. Optionally also add `TG_WEBHOOK_SECRET` (any random string of `A-Z`, `a-z`, `0-9`, `_` and `-`) and `SENTRY_DSN` the same way. See [.env.example](.env.example) for the full list.

   ```sh
   npx wrangler secret put TG_THIS_BOT_TOKEN
   ```

   Usage event reporting to an [umami](https://umami.is) instance is configured with the optional `EVENT_PING_URL` and `EVENT_PING_PROJECT_ID` vars in [wrangler.jsonc](wrangler.jsonc).

5. Edit the following link, replacing the `<...>` parts with your data, and visit it from a browser. Leave out `&secret_token=...` if you didn't set `TG_WEBHOOK_SECRET`.

   ```plaintext
   https://api.telegram.org/bot<YOUR_BOT_TOKEN>/setWebhook?url=<YOUR_WORKER_URL>&allowed_updates=%5B%22message%22%2C%22my_chat_member%22%5D&secret_token=<YOUR_TG_WEBHOOK_SECRET>
   ```

6. Verify if everything is set correctly.

   ```plaintext
   https://api.telegram.org/bot<YOUR_BOT_TOKEN>/getWebhookInfo
   ```

### Local development

Copy `.env.example` to `.env`, fill in the values, then run `npm run dev`. Wrangler serves the bot at `http://localhost:8787` with a local KV store. Run `npm run typecheck` after changing `wrangler.jsonc` to regenerate the binding types.

## Information

**Author:** Nissan Ahmed ([@ni554n](https://x.com/ni554n))

**Website:** [anissan.com](https://anissan.com)
<img src="https://ping.anissan.com/?repo=truecallerjs_bot" width="0" height="0" align="right">
