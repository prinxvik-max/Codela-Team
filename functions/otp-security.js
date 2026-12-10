"use strict";

const crypto = require("node:crypto");

const OTP_PATTERN = /^\d{6}$/;

function generateOtp() {
  return String(crypto.randomInt(100000, 1000000));
}

function generateOtpSalt() {
  return crypto.randomBytes(16).toString("hex");
}

function hashOtp(uid, salt, otp, secret) {
  return crypto
    .createHmac("sha256", secret)
    .update(`${uid}:${salt}:${otp}`)
    .digest("hex");
}

function otpMatches(uid, salt, otp, storedHash, secret) {
  if (!OTP_PATTERN.test(otp) || !/^[a-f0-9]{64}$/i.test(storedHash || "")) {
    return false;
  }

  const expected = Buffer.from(storedHash, "hex");
  const actual = Buffer.from(hashOtp(uid, salt, otp, secret), "hex");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function hashEmailKey(email, secret) {
  return crypto
    .createHmac("sha256", secret)
    .update(email.trim().toLowerCase())
    .digest("hex");
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

function buildOtpEmail({ code, displayName }) {
  const safeName = escapeHtml(displayName || "there");
  return {
    subject: "Verify your Tap Chat email",
    text: `Hello ${displayName || "there"},\n\nYour Tap Chat verification code is ${code}.\nIt expires in 5 minutes. If you did not request this code, you can ignore this email.`,
    html: `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:32px 16px;background:#f7f3ef;font-family:Arial,sans-serif;color:#30271f">
    <table role="presentation" style="width:100%;max-width:560px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden">
      <tr><td style="padding:28px 32px;background:#805b3d;color:#fff;font-size:22px;font-weight:700">Tap Chat</td></tr>
      <tr><td style="padding:32px">
        <p style="margin:0 0 12px;font-size:16px">Hello ${safeName},</p>
        <p style="margin:0 0 22px;font-size:15px;line-height:1.6">Use the verification code below to finish creating your account.</p>
        <p style="margin:0 0 22px;padding:18px;border-radius:12px;background:#f7f3ef;text-align:center;color:#805b3d;font-size:32px;font-weight:700;letter-spacing:8px">${code}</p>
        <p style="margin:0;color:#65584e;font-size:14px;line-height:1.6">This code expires in <strong>5 minutes</strong>. If you did not request it, you can safely ignore this message.</p>
      </td></tr>
    </table>
  </body>
</html>`
  };
}

module.exports = {
  OTP_PATTERN,
  buildOtpEmail,
  generateOtp,
  generateOtpSalt,
  hashEmailKey,
  hashOtp,
  otpMatches
};
