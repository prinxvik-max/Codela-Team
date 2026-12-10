# TapChat OTP on Google Sheets + Apps Script

> **Superseded.** `otp-apps-script/Code.gs` is now a Sheet-only backend with no Firebase:
> `signup`, `verify`, `resend`, `login`, `me`, `logout`. Accounts, OTP challenges, passwords
> (hashed) and sessions all live in the spreadsheet. Ignore every `FIREBASE_*` property below;
> the only required setup is the spreadsheet plus the deploy. The Firebase-based flow described
> in the rest of this file is kept for reference only.

This replaces the Firebase Cloud Functions `sendVerificationOtp` / `verifyEmailOtp` with a
Google Sheet that stores the challenges and an Apps Script web app that generates, emails and
validates the codes.

Flow:

1. Website creates the Firebase account, then POSTs `{ action: "send", idToken, profile }` to the web app.
2. Apps Script verifies the Firebase ID token, makes a 6-digit code, stores a hash of it in the Sheet,
   emails the code, and answers `{ ok: true, sent: true, expiresAt, resendAt }`.
3. The website opens `verify-email.html`, where the user types the code.
4. The page POSTs `{ action: "verify", idToken, otp }`. Apps Script checks the Sheet (expiry,
   attempts, hash) and, on success, sets `emailVerified: true` on the Firebase account through the
   Identity Toolkit admin API. The page then refreshes the token and continues into the app.
5. On later sign-ins Firebase reports the account as verified, and the Sheet check
   (`action: "status"`) is a fallback if the claim has not refreshed yet.

Nothing about Firestore rules, hosting, or the rest of the app changes.

## What is already done in the repo

- `otp-apps-script/Code.gs` — the whole backend. Paste this into Apps Script.
- `otp-apps-script/appsscript.json` — optional manifest (web app access + OAuth scopes).
- `tapchat-otp-api.js` — browser client (`sendVerificationOtp`, `verifyEmailOtp`, `checkEmailVerification`).
- `TapChatsignuppage.html`, `verify-email.html`, `TapChatloginpage.html` — now use the new client.
  The verify page also writes the `users` / `publicProfiles` documents that the old Cloud Function used to write.

`functions/index.js`, `functions/otp-security.js`, `functions/test/*` and `tapchat-auth-functions.js`
are no longer used by the site. Leave them until you have tested the new flow, then delete them.

## What you need to do

### 1. Create the Sheet and paste the code

1. Create a Google Sheet (any name, e.g. `TapChat OTP`). Keep it private — do not share it.
2. In the Sheet: **Extensions → Apps Script**.
3. Delete everything in `Code.gs` and paste the contents of `otp-apps-script/Code.gs`.
4. (Optional) **Project Settings → Show "appsscript.json" manifest in editor** and paste
   `otp-apps-script/appsscript.json`. If you skip this, set the deployment options in step 6.

### 2. Add the script properties

**Project Settings → Script Properties → Add script property**, one row each:

| Property | Value |
| --- | --- |
| `OTP_HASH_SECRET` | Any long random string, 32+ characters. Keep it stable. |
| `FIREBASE_PROJECT_ID` | `tapchat-d77e7` |
| `FIREBASE_CLIENT_EMAIL` | `client_email` from the service account JSON (step 3) |
| `FIREBASE_PRIVATE_KEY` | `private_key` from the service account JSON (step 3), pasted exactly, `\n` included |
| `FIREBASE_WEB_API_KEY` | `AIzaSyCWa9XkYkmmEpsqFdmSWIhArKt2Cj_8TSY` (the `apiKey` in `tapchat-firebase.js`) |

`SPREADSHEET_ID` is optional: only needed if the script is not bound to the Sheet.

### 3. Get the Firebase service account (needed to mark accounts verified)

1. Firebase console → project `tapchat-d77e7` → ⚙ **Project settings → Service accounts**.
2. **Generate new private key** → download the JSON.
3. Copy `client_email` into `FIREBASE_CLIENT_EMAIL` and `private_key` into `FIREBASE_PRIVATE_KEY`.
4. Delete the downloaded JSON afterwards. Never commit it.

This is what lets Apps Script call `accounts:update` and set `emailVerified: true`, which keeps
`firestore.rules` (`request.auth.token.email_verified == true`) and the redirect in
`tapchat-firebase.js` working unchanged.

### 4. Authorise and check the script

1. In the Apps Script editor pick the function `setup` and click **Run**.
2. Approve the permission screen (Sheets, send email, external requests).
3. Open **Execution log**: it prints the Sheet name, any missing properties, the remaining email
   quota and the deployment URL. Fix anything listed as missing and run `setup` again.

### 5. Deploy the web app

1. **Deploy → New deployment → Select type: Web app**.
2. Description: `TapChat OTP`.
3. **Execute as: Me**.
4. **Who has access: Anyone**.
5. **Deploy**, then copy the **Web app URL** (it ends in `/exec`).

> After any code change use **Deploy → Manage deployments → ✏ Edit → Version: New version → Deploy**,
> otherwise the public URL keeps serving the old code.

### 6. Give me the URL

Paste the `/exec` URL into `tapchat-otp-api.js` line 8:

```js
export const OTP_WEB_APP_URL = "https://script.google.com/macros/s/AKfy.../exec";
```

That is the only thing I still need from you. Optionally also send the Sheet link so we can both
look at the challenge rows while testing.

### 7. Optional: clean up old rows

The Sheet grows by one row per OTP sent. In Apps Script: **Triggers → Add Trigger** →
function `cleanupOldRows`, event source **Time-driven**, day timer, e.g. 2am–3am. Rows older than
30 days are deleted.

## Testing

Quick health check in a browser: opening the `/exec` URL should show

```json
{ "ok": true, "service": "tapchat-otp", "message": "TapChat OTP service is running. Use POST." }
```

Then on the site: sign up with a fresh email → the code email arrives → the code page accepts it →
you land in the app. Sign out and sign back in: no OTP is asked for, because Firebase already knows
the account is verified.

## Limits and notes

- `MailApp` sends from your Google account. A free `@gmail.com` account can send **100 emails/day**;
  Google Workspace accounts get 1,500. `setup()` and each send report the remaining quota.
- Store the code hash, not the code: the Sheet only ever holds an HMAC-SHA256 hash plus a random salt.
- The `/exec` URL is public. Requests are only honoured for a valid Firebase ID token, so nobody can
  trigger a code for someone else's inbox. Per-account (8/day), per-email (3 per 15 min) and
  resend-cooldown (60s) limits keep the mail quota protected.
- Codes expire after 5 minutes and lock after 5 wrong attempts, same as before.
- The Sheet must stay private; the OTP script URL being public does not expose the Sheet.
