# WhatsApp / Instagram Meta API

Express backend for the WhatsApp Cloud Lab.

Handles Meta webhooks, Instagram Login callbacks, Graph API proxy, and playground settings.

## Deploy (Render Web Service)

| Setting | Value |
| --- | --- |
| Type | Web Service |
| Build | `npm install` |
| Start | `npm start` |
| Health | `/api/whatsapp/health` |

Set `PUBLIC_BASE_URL` to this service’s public HTTPS URL (example: `https://whatsapp-meta-api.onrender.com`).

Meta fields must use **this** host:

- Webhook callback: `{PUBLIC_BASE_URL}/webhooks/instagram`
- OAuth redirect: `{PUBLIC_BASE_URL}/auth/facebook/callback` or `/auth/instagram/callback`

## Local

```bash
cp .env.example .env
npm install
npm run dev
```

Listens on `http://localhost:3001`.

## Pair with the web UI

Frontend repo: [whatsapp-meta-web](https://github.com/rahulkumarthakur07/whatsapp-meta-web)

Set the web app’s `VITE_API_BASE` to this API’s public URL.
