"use strict";

const { getAuth } = require("firebase-admin/auth");
const { getFirestore, Timestamp, FieldValue } = require("firebase-admin/firestore");
const { initializeApp } = require("firebase-admin/app");
const { defineSecret } = require("firebase-functions/params");
const { HttpsError, onCall } = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
const nodemailer = require("nodemailer");
const {
  OTP_PATTERN,
  buildOtpEmail,
  generateOtp,
  generateOtpSalt,
  hashEmailKey,
  hashOtp,
  otpMatches
} = require("./otp-security");

initializeApp();

const db = getFirestore();
const adminAuth = getAuth();
const smtpLogin = defineSecret("BREVO_SMTP_LOGIN");
const smtpKey = defineSecret("BREVO_SMTP_KEY");
const senderEmail = defineSecret("BREVO_SENDER_EMAIL");
const otpHashSecret = defineSecret("OTP_HASH_SECRET");
const secrets = [smtpLogin, smtpKey, senderEmail, otpHashSecret];

const REGION = "us-central1";
const CORS_ALLOWED_ORIGINS = [
  "http://127.0.0.1:5500",
  "https://tapchat-d77e7.web.app"
];
const OTP_LIFETIME_MS = 5 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const EMAIL_SEND_WINDOW_MS = 15 * 60 * 1000;
const EMAIL_SEND_WINDOW_LIMIT = 3;
const USER_DAILY_LIMIT = 8;
const MAX_VERIFY_ATTEMPTS = 5;
const PRIVATE_DATA_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function requireAuthenticatedUid(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in before verifying your email.");
  }
  return request.auth.uid;
}

function getOtpSecret() {
  const secret = otpHashSecret.value();
  if (Buffer.byteLength(secret, "utf8") < 32) {
    throw new HttpsError("internal", "OTP security is not configured correctly.");
  }
  return secret;
}

function timestampMillis(value) {
  return value && typeof value.toMillis === "function" ? value.toMillis() : 0;
}

function validateProfile(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new HttpsError("invalid-argument", "Registration profile is invalid.");
  }

  const fullName = typeof value.fullName === "string" ? value.fullName.trim() : "";
  const gender = value.gender;
  const dateOfBirth = value.dateOfBirth;
  const dateMatch = typeof dateOfBirth === "string"
    ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateOfBirth)
    : null;

  if (!fullName || fullName.length > 100) {
    throw new HttpsError("invalid-argument", "Enter a valid name.");
  }
  if (gender !== "male" && gender !== "female") {
    throw new HttpsError("invalid-argument", "Choose a valid gender.");
  }
  if (!dateMatch) {
    throw new HttpsError("invalid-argument", "Enter a valid date of birth.");
  }

  const date = new Date(Date.UTC(
    Number(dateMatch[1]),
    Number(dateMatch[2]) - 1,
    Number(dateMatch[3])
  ));
  if (
    date.getUTCFullYear() !== Number(dateMatch[1])
    || date.getUTCMonth() !== Number(dateMatch[2]) - 1
    || date.getUTCDate() !== Number(dateMatch[3])
    || date.getTime() > Date.now()
  ) {
    throw new HttpsError("invalid-argument", "Enter a valid date of birth.");
  }

  return {
    fullName,
    displayName: fullName,
    gender,
    dateOfBirth,
    username: fullName.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 30)
  };
}

function createSmtpTransport() {
  const login = smtpLogin.value();
  const key = smtpKey.value();
  const from = senderEmail.value();
  if (!login || !key || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from)) {
    throw new HttpsError("internal", "Email delivery is not configured correctly.");
  }

  return nodemailer.createTransport({
    host: "smtp-relay.brevo.com",
    port: 587,
    secure: false,
    requireTLS: true,
    auth: { user: login, pass: key },
    tls: { minVersion: "TLSv1.2" }
  });
}

exports.sendVerificationOtp = onCall(
  { region: REGION, invoker: "public", secrets, maxInstances: 10, cors: CORS_ALLOWED_ORIGINS },
  async request => {
    const uid = requireAuthenticatedUid(request);
    const profile = validateProfile(request.data && request.data.profile);
    const user = await adminAuth.getUser(uid);
    if (!user.email) {
      throw new HttpsError("failed-precondition", "This account does not have an email address.");
    }
    if (user.emailVerified) {
      return { verified: true, sent: false, expiresAt: Date.now(), resendAt: Date.now() };
    }

    const email = user.email.trim().toLowerCase();
    const secret = getOtpSecret();
    const now = Date.now();
    const otp = generateOtp();
    const salt = generateOtpSalt();
    const challengeRef = db.collection("emailOtpChallenges").doc(uid);
    const emailLimitRef = db.collection("emailOtpLimits").doc(hashEmailKey(email, secret));

    const reservation = await db.runTransaction(async transaction => {
      const [challengeSnapshot, emailLimitSnapshot] = await Promise.all([
        transaction.get(challengeRef),
        transaction.get(emailLimitRef)
      ]);
      const current = challengeSnapshot.exists ? challengeSnapshot.data() : {};

      if (current.status === "verified") {
        return { verified: true, sent: false, expiresAt: now, resendAt: now };
      }

      const currentExpiry = timestampMillis(current.expiresAt);
      const resendAt = timestampMillis(current.lastSentAt) + RESEND_COOLDOWN_MS;
      if (
        (current.status === "pending" || current.status === "locked")
        && current.email === email
        && currentExpiry > now
        && resendAt > now
      ) {
        return {
          verified: false,
          sent: false,
          expiresAt: currentExpiry,
          resendAt
        };
      }

      const dayStart = timestampMillis(current.dailyWindowStartedAt);
      const dailyCount = dayStart && now - dayStart < 24 * 60 * 60 * 1000
        ? Number(current.dailySendCount || 0)
        : 0;
      if (dailyCount >= USER_DAILY_LIMIT) {
        throw new HttpsError(
          "resource-exhausted",
          "Too many OTP requests for this account.",
          { retryAfterSeconds: Math.ceil((dayStart + 24 * 60 * 60 * 1000 - now) / 1000) }
        );
      }

      const emailLimit = emailLimitSnapshot.exists ? emailLimitSnapshot.data() : {};
      const emailWindowStart = timestampMillis(emailLimit.windowStartedAt);
      const withinEmailWindow = emailWindowStart && now - emailWindowStart < EMAIL_SEND_WINDOW_MS;
      const emailSendCount = withinEmailWindow ? Number(emailLimit.sendCount || 0) : 0;
      if (emailSendCount >= EMAIL_SEND_WINDOW_LIMIT) {
        throw new HttpsError(
          "resource-exhausted",
          "Too many OTP requests for this email.",
          { retryAfterSeconds: Math.ceil((emailWindowStart + EMAIL_SEND_WINDOW_MS - now) / 1000) }
        );
      }

      const nextEmailWindowStart = withinEmailWindow ? emailWindowStart : now;
      const expiresAt = now + OTP_LIFETIME_MS;
      const nextResendAt = now + RESEND_COOLDOWN_MS;
      transaction.set(challengeRef, {
        email,
        otpHash: hashOtp(uid, salt, otp, secret),
        otpSalt: salt,
        profile: profile || current.profile || null,
        status: "pending",
        attempts: 0,
        createdAt: current.createdAt || Timestamp.fromMillis(now),
        expiresAt: Timestamp.fromMillis(expiresAt),
        purgeAt: Timestamp.fromMillis(now + PRIVATE_DATA_RETENTION_MS),
        lastSentAt: Timestamp.fromMillis(now),
        dailyWindowStartedAt: Timestamp.fromMillis(
          dailyCount ? dayStart : now
        ),
        dailySendCount: dailyCount + 1,
        updatedAt: Timestamp.fromMillis(now)
      });
      transaction.set(emailLimitRef, {
        windowStartedAt: Timestamp.fromMillis(nextEmailWindowStart),
        sendCount: emailSendCount + 1,
        purgeAt: Timestamp.fromMillis(now + PRIVATE_DATA_RETENTION_MS),
        updatedAt: Timestamp.fromMillis(now)
      });
      return { verified: false, sent: true, expiresAt, resendAt: nextResendAt };
    });

    if (!reservation.sent) return reservation;

    try {
      const mail = buildOtpEmail({
        code: otp,
        displayName: profile && profile.fullName || user.displayName
      });
      await createSmtpTransport().sendMail({
        from: { name: "Tap Chat", address: senderEmail.value() },
        to: user.email,
        subject: mail.subject,
        text: mail.text,
        html: mail.html
      });
    } catch (error) {
      try {
        await challengeRef.set({
          status: "send_failed",
          otpHash: FieldValue.delete(),
          otpSalt: FieldValue.delete(),
          updatedAt: Timestamp.now()
        }, { merge: true });
      } catch (cleanupError) {
        logger.error("Could not invalidate an undelivered Tap Chat OTP.", {
          uid,
          code: cleanupError.code || "unknown"
        });
      }
      logger.error("Tap Chat OTP email delivery failed.", {
        uid,
        code: error.code || "unknown"
      });
      throw new HttpsError("unavailable", "Failed to send OTP. Please try again.");
    }

    return reservation;
  }
);

exports.verifyEmailOtp = onCall(
  { region: REGION, invoker: "public", secrets: [otpHashSecret], maxInstances: 10, cors: CORS_ALLOWED_ORIGINS },
  async request => {
    const uid = requireAuthenticatedUid(request);
    const otp = request.data && request.data.otp;
    const validOtpFormat = typeof otp === "string" && OTP_PATTERN.test(otp);

    const user = await adminAuth.getUser(uid);
    const secret = getOtpSecret();
    const challengeRef = db.collection("emailOtpChallenges").doc(uid);
    const outcome = await db.runTransaction(async transaction => {
      const challengeSnapshot = await transaction.get(challengeRef);
      if (!challengeSnapshot.exists) return { expired: true };

      const challenge = challengeSnapshot.data();
      if (challenge.status === "verified" || user.emailVerified) {
        return { verified: true, profile: challenge.profile, createdAt: challenge.createdAt };
      }
      if (
        challenge.status !== "pending"
        || !user.email
        || challenge.email !== user.email.trim().toLowerCase()
      ) {
        return { expired: true };
      }

      if (timestampMillis(challenge.expiresAt) <= Date.now()) {
        transaction.update(challengeRef, {
          status: "expired",
          otpHash: FieldValue.delete(),
          otpSalt: FieldValue.delete(),
          updatedAt: Timestamp.now()
        });
        return { expired: true };
      }
      if (Number(challenge.attempts || 0) >= MAX_VERIFY_ATTEMPTS) {
        return { locked: true };
      }
      if (!validOtpFormat || !otpMatches(uid, challenge.otpSalt, otp, challenge.otpHash, secret)) {
        const attempts = Number(challenge.attempts || 0) + 1;
        transaction.update(challengeRef, {
          attempts,
          ...(attempts >= MAX_VERIFY_ATTEMPTS ? { status: "locked" } : {}),
          updatedAt: Timestamp.now()
        });
        return { invalid: true, locked: attempts >= MAX_VERIFY_ATTEMPTS };
      }

      transaction.update(challengeRef, {
        status: "verified",
        verifiedAt: Timestamp.now(),
        updatedAt: Timestamp.now()
      });
      return { verified: true, profile: challenge.profile, createdAt: challenge.createdAt };
    });

    if (outcome.expired) {
      throw new HttpsError("deadline-exceeded", "OTP has expired.");
    }
    if (outcome.locked) {
      throw new HttpsError(
        "resource-exhausted",
        "Too many incorrect OTP attempts. Request a new code."
      );
    }
    if (outcome.invalid) {
      throw new HttpsError("permission-denied", "Invalid OTP.");
    }

    const now = Timestamp.now();
    if (outcome.profile) {
      const profile = outcome.profile;
      const batch = db.batch();
      batch.set(db.collection("users").doc(uid), {
        uid,
        fullName: profile.fullName,
        displayName: profile.displayName,
        email: user.email,
        gender: profile.gender,
        dateOfBirth: profile.dateOfBirth,
        username: profile.username,
        createdAt: outcome.createdAt || now,
        updatedAt: now
      }, { merge: true });
      batch.set(db.collection("publicProfiles").doc(uid), {
        uid,
        fullName: profile.fullName,
        displayName: profile.displayName,
        username: profile.username,
        about: "",
        photoURL: user.photoURL || "",
        updatedAt: now
      }, { merge: true });
      await batch.commit();
    }

    const updates = { emailVerified: true };
    if (outcome.profile) updates.displayName = outcome.profile.displayName;
    if (!user.emailVerified || outcome.profile) {
      await adminAuth.updateUser(uid, updates);
    }
    await challengeRef.delete();
    return { verified: true };
  }
);
