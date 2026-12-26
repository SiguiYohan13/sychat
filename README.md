# SY Chat

**SY Chat** is a real-time web-based chat application that allows users to create accounts, join secure chat rooms, share multimedia content, and connect with others instantly.

Hosted at [sychat.onrender.com](https://sychat.onrender.com).

## 🚀 Features

* **Authentication**: Secure account creation and login system with password management.
* **Dynamic Chat Rooms**: Join or create custom chat rooms instantly.
* **Multimedia Support**: Send photos, videos, and custom profile avatars (supports static images and animated GIFs).
* **GIPHY Integration**: Integrated GIF library powered by GIPHY to search and send millions of GIFs online.
* **Built-in Camera**: Capture photos, record videos, or create loops directly inside the web browser.
* **Admin Control Panel**: Robust moderation tools for room management, user bans, and reporting systems to prevent cyberbullying or harassment.
* **Events & Birthdays**: Stay connected with community celebrations.
* **Real-time Notifications**: Instant updates for new messages and platform events.
* **Group Video/Audio Call**: Real-time video & audio call or meeting.

## 🛠 Tech Stack

* **Frontend**: HTML, CSS, JavaScript
* **Backend**: Node.js, TypeScript
* **Database**: PostgreSQL

---

© 2026 Sigui Yohan

## Deploying on Render

**Build command**

```
npm ci --include=dev && npm audit fix --include=dev && npm audit --audit-level=high && npm audit signatures && npm run typecheck && npm run build && npm prune --omit=dev
```

**Start command:** `npm start`

**Environment variables** (Render > your service > Environment)

| Name | Value |
|---|---|
| `B2_BUCKET` | `sychat-bucket` |
| `B2_ENDPOINT` | `s3.us-west-004.backblazeb2.com` |
| `B2_KEY_ID` | keyID of a **new, non-master** application key limited to the bucket |
| `B2_APPLICATION_KEY` | the secret of that key |
| `DEEPL_API_KEY` | DeepL API key (the translator stays hidden without it) |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | optional: created and stored in the database when absent |
| `STORE_GIFS_IN_B2` | optional: `false` keeps GIFs on GIPHY |

Never commit keys to the repository.
