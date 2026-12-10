# Tap Chat email OTP setup

The OTP callable functions use Brevo SMTP through Firebase Secret Manager. Never put SMTP credentials in frontend files, `.env` files committed to the repository, or Firebase Hosting assets.

1. In Brevo, verify the sender address you want Tap Chat to use.
2. From the repository root, set each secret through the Firebase CLI. The CLI prompts for values without adding them to source control:

   ```text
   firebase functions:secrets:set BREVO_SMTP_LOGIN --project tapchat-d77e7
   firebase functions:secrets:set BREVO_SMTP_KEY --project tapchat-d77e7
   firebase functions:secrets:set BREVO_SENDER_EMAIL --project tapchat-d77e7
   firebase functions:secrets:set OTP_HASH_SECRET --project tapchat-d77e7
   ```

   Use the Brevo SMTP login for `BREVO_SMTP_LOGIN`, the SMTP key (not an API key) for `BREVO_SMTP_KEY`, and the verified sender address for `BREVO_SENDER_EMAIL`. Generate a unique 32-byte value for `OTP_HASH_SECRET`, for example with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`, then enter it at the secret prompt. Keep it stable across deployments so outstanding OTP hashes remain verifiable.
3. Ensure the Firebase project is on the Blaze plan, then deploy the backend, access rules, and hosting:

   ```text
   firebase deploy --only functions,firestore:rules,hosting --project tapchat-d77e7
   ```

   The callable functions explicitly allow cross-origin browser requests. If signup still reports a CORS preflight error after a frontend-only update, redeploy the functions with `firebase deploy --only functions --project tapchat-d77e7`.

4. Configure Firestore TTL cleanup for private challenge and rate-limit documents:

   ```text
   gcloud firestore fields ttls update purgeAt --collection-group=emailOtpChallenges --enable-ttl --project=tapchat-d77e7
   gcloud firestore fields ttls update purgeAt --collection-group=emailOtpLimits --enable-ttl --project=tapchat-d77e7
   ```

The functions use `smtp-relay.brevo.com:587` with required STARTTLS. OTP challenge and email-rate-limit documents are inaccessible to clients. New accounts are added to profile collections only after successful verification. Existing verified accounts keep signing in normally; existing unverified accounts can sign in and complete verification without registering again.
