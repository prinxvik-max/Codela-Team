"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildOtpEmail,
  generateOtp,
  generateOtpSalt,
  hashEmailKey,
  hashOtp,
  otpMatches
} = require("../otp-security");

const secret = "test-only-secret-with-at-least-32-bytes";

test("generates six-digit OTPs and random salts", () => {
  assert.match(generateOtp(), /^\d{6}$/);
  assert.notEqual(generateOtpSalt(), generateOtpSalt());
});

test("OTP hashes are salted, scoped to a user, and matched in constant time", () => {
  const salt = generateOtpSalt();
  const hash = hashOtp("user-1", salt, "123456", secret);
  assert.equal(otpMatches("user-1", salt, "123456", hash, secret), true);
  assert.equal(otpMatches("user-2", salt, "123456", hash, secret), false);
  assert.equal(otpMatches("user-1", salt, "654321", hash, secret), false);
  assert.notEqual(hash, hashOtp("user-1", generateOtpSalt(), "123456", secret));
});

test("email rate-limit keys do not expose addresses and normalize casing", () => {
  assert.equal(
    hashEmailKey(" Person@example.com ", secret),
    hashEmailKey("person@example.com", secret)
  );
  assert.doesNotMatch(hashEmailKey("person@example.com", secret), /person|example/i);
});

test("OTP email contains the code, expiry, branding, and escaped display name", () => {
  const email = buildOtpEmail({ code: "123456", displayName: "<Person>" });
  assert.match(email.subject, /Tap Chat/);
  assert.match(email.text, /123456/);
  assert.match(email.text, /5 minutes/);
  assert.match(email.html, /Tap Chat/);
  assert.match(email.html, /123456/);
  assert.match(email.html, /5 minutes/);
  assert.match(email.html, /&lt;Person&gt;/);
});
