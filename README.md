<div align="center">

<img src="https://raw.githubusercontent.com/OnlyLej/rfid-attendance-portal/main/app/icon.svg" alt="RFID Attendance icon" width="120" />

# ⚡ RIDAP API

### One Worker for the portal, the scanners and the Messenger bot.

![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-f38020?style=for-the-badge&logo=cloudflare&logoColor=white)
![Turso](https://img.shields.io/badge/database-Turso-4FF8D2?style=for-the-badge&logo=turso&logoColor=black)
![Messenger](https://img.shields.io/badge/Messenger-Bot-0866FF?style=for-the-badge&logo=messenger&logoColor=white)

</div>

> [!CAUTION]
> This handles **students' personal data**. Store secrets with `wrangler secret put` and never commit them.

This replaces the Apps Script backend and the separate Messenger bot, both now archived.

## ✨ Features

- Portal API with role-based access for admins, teachers and parents
- Attendance from ESP32 scanners and manual portal entry
- Messenger IN / OUT alerts in English and Tagalog, with consent and school approval
- AI helper limited to the attendance service, 10 questions per hour
- Admin panel for settings, scanners, admins and Messenger setup
- Rate limit of 120 requests per minute per IP

## 🔗 Endpoints

| Path | Method | Auth | Purpose |
|---|---|---|---|
| `/webhook` | GET / POST | Verify token / Meta signature | Messenger |
| `/status` | GET | None | Uptime check |
| `/admin` | GET / POST | Admin login | Admin panel |
| `/?action=getStudentWhitelist` | GET | `X-Device-Key` | Scanner whitelist |
| `/?action=...` | GET | `X-Session-Token` | Portal reads |
| `/` with `batchMarkAttendance` | POST | `apiKey` in body | Scanner upload |
| `/` with other actions | POST | Session token | Login, logout, portal writes |

`getPublicLiveStats` needs no token.

## ⚙️ Configuration

**Secrets**

| Name | Purpose |
|---|---|
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | Database |
| `PROXY_SECRET` | Same value as the portal's `WORKER_PROXY_SECRET` |
| `PASSWORD_PEPPER` | Password hashing. Changing it breaks existing passwords |
| `PW_SALT` | Only for old Apps Script password hashes |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | Admin panel, password of 12+ characters |
| `PAGE_TOKEN`, `APP_SECRET`, `VERIFY_TOKEN` | Messenger |

**Variables:** `PAGE_ID`, `TEMPLATE_NAME`, and optionally `IMAGE_BASE`, `AI_MODEL`

## 🚀 Deploy

```bash
npm install
npx wrangler secret put TURSO_DATABASE_URL   # repeat for each secret
npm run deploy
```

Then set the Meta webhook to `https://YOUR_WORKER/webhook` and run Messenger setup from `/admin`.

> [!IMPORTANT]
> The database schema is not in this repo. The Worker creates only its `confirms` and `ai_use` tables, so the others must already exist.

## ⏰ Cron

Runs every 15 minutes, 5 AM to 8 PM Manila time, to retry unsent alerts. Alerts are first sent as soon as attendance is saved.

## 🔐 Security

- Portal sessions last 30 minutes from login
- Login locks for 15 minutes after 5 failures
- Passwords use PBKDF2 with a secret pepper

## 🧩 The Ecosystem

[![Portal](https://img.shields.io/badge/repo-Web_Portal-000000?style=for-the-badge&logo=nextdotjs)](https://github.com/OnlyLej/rfid-attendance-portal)
[![API](https://img.shields.io/badge/you_are_here-API-f38020?style=for-the-badge&logo=cloudflare&logoColor=white)](https://github.com/OnlyLej/ridap-api)
[![ESP32](https://img.shields.io/badge/repo-ESP32-e7352c?style=for-the-badge&logo=espressif&logoColor=white)](https://github.com/OnlyLej/rfid-attendance-esp)
[![PCB](https://img.shields.io/badge/repo-PCB-16a34a?style=for-the-badge&logo=kicad&logoColor=white)](https://github.com/OnlyLej/rfid-attendance-pcb)
