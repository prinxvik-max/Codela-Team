/**
 * TapChat backend - Google Sheets + Google Apps Script (no Firebase)
 *
 * Flow:
 *   signup  -> validate details, save account (password hashed), create OTP,
 *              store the code in the OTP sheet, email it to the user
 *   verify  -> user sends the code back, server compares the hash, and on match
 *              marks the account verified and returns a session token
 *   login   -> email + password -> session token
 *   me      -> token -> current user
 *   logout  -> deletes the session
 *
 * Requests are POST with a JSON body sent as Content-Type: text/plain.
 *
 *   { "action": "signup", "email": "...", "password": "...",
 *     "fullName": "...", "gender": "male", "dateOfBirth": "1995-06-15" }
 *   { "action": "verify", "email": "...", "otp": "123456" }
 *   { "action": "resend", "email": "..." }
 *   { "action": "login",  "email": "...", "password": "..." }
 *   { "action": "me",     "token": "..." }
 *   { "action": "logout", "token": "..." }
 *
 * Every reply is JSON: { ok: true, ... } or { ok: false, error, message }.
 */

const CONFIG = {
  // Leave empty when the script is opened from the Sheet
  // (Sheet > Extensions > Apps Script). Otherwise paste the spreadsheet ID.
  SPREADSHEET_ID: "",

  USERS_SHEET: "Users",
  OTP_SHEET: "OTP",
  SESSIONS_SHEET: "Sessions",

  OTP_TTL_MINUTES: 10,
  RESEND_COOLDOWN_SECONDS: 60,
  MAX_ATTEMPTS: 5,

  SESSION_TTL_HOURS: 24 * 7,

  PASSWORD_MIN_LENGTH: 8,
  PASSWORD_ITERATIONS: 1000,

  SENDER_NAME: "TapChat",
  LOCK_TIMEOUT_MS: 20000
};

const USER_HEADERS = [
  "email",
  "password_hash",
  "password_salt",
  "full_name",
  "gender",
  "date_of_birth",
  "username",
  "verified",
  "created_at",
  "verified_at",
  "updated_at"
];

const OTP_HEADERS = [
  "email",
  "otp_hash",
  "otp_salt",
  "attempts",
  "status",
  "created_at",
  "expires_at",
  "last_sent_at"
];

const SESSION_HEADERS = ["token", "email", "created_at", "expires_at"];

/* ------------------------------------------------------------------ */
/* Web app endpoints                                                   */
/* ------------------------------------------------------------------ */

function doGet() {
  return json_({
    ok: true,
    service: "tapchat",
    status: "online",
    time: iso_(Date.now())
  });
}

function doPost(e) {
  let body;
  try {
    body = parseBody_(e);
  } catch (error) {
    return json_({ ok: false, error: "bad_request", message: "Malformed request body." });
  }

  const action = String(body.action || "").toLowerCase();

  try {
    if (action === "signup") return json_(signup_(body));
    if (action === "verify") return json_(verify_(body));
    if (action === "resend") return json_(resend_(body));
    if (action === "login") return json_(login_(body));
    if (action === "me") return json_(me_(body));
    if (action === "logout") return json_(logout_(body));
    fail_("bad_request", "Unknown action: " + action);
  } catch (error) {
    if (error && error.code) {
      const payload = { ok: false, error: error.code, message: error.message };
      if (error.extra) {
        Object.keys(error.extra).forEach(function (key) {
          payload[key] = error.extra[key];
        });
      }
      return json_(payload);
    }
    console.error("TapChat " + action + " failed: " + (error && error.stack ? error.stack : error));
    return json_({
      ok: false,
      error: "server_error",
      message: "The server could not complete this request."
    });
  }
}

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

function signup_(body) {
  const email = normalizeEmail_(body.email);
  const password = normalizePassword_(body.password);
  const profile = normalizeProfile_(body);

  return withLock_(function () {
    const users = readTable_(CONFIG.USERS_SHEET, USER_HEADERS);
    const existing = findUser_(users, email);
    const now = Date.now();

    if (existing && truthy_(existing.verified)) {
      fail_("already_registered", "This email already has a verified TapChat account. Sign in instead.");
    }

    const salt = existing && existing.password_salt ? existing.password_salt : randomSalt_();
    const record = {
      email: email,
      password_hash: hashPassword_(password, salt),
      password_salt: salt,
      full_name: profile.fullName,
      gender: profile.gender,
      date_of_birth: profile.dateOfBirth,
      username: existing && existing.username
        ? existing.username
        : uniqueUsername_(users, profile.fullName),
      verified: false,
      created_at: existing && existing.created_at ? existing.created_at : iso_(now),
      verified_at: "",
      updated_at: iso_(now)
    };

    if (existing) {
      updateRow_(CONFIG.USERS_SHEET, USER_HEADERS, existing._row, record);
    } else {
      appendRow_(CONFIG.USERS_SHEET, USER_HEADERS, record);
    }

    const issued = issueOtp_(email, profile.fullName);

    return {
      ok: true,
      email: email,
      fullName: profile.fullName,
      sent: issued.sent,
      expiresAt: issued.expiresAt,
      resendAt: issued.resendAt
    };
  });
}

function verify_(body) {
  const email = normalizeEmail_(body.email);
  const otp = typeof body.otp === "string" ? body.otp.trim() : "";

  if (!/^\d{6}$/.test(otp)) {
    fail_("invalid_otp", "Enter the six-digit code from the email.");
  }

  return withLock_(function () {
    const now = Date.now();

    const users = readTable_(CONFIG.USERS_SHEET, USER_HEADERS);
    const user = findUser_(users, email);

    if (!user) {
      fail_("no_request", "No signup was found for this email. Sign up first.");
    }
    if (truthy_(user.verified)) {
      fail_("already_verified", "This email is already verified. Sign in instead.");
    }

    const challenges = readTable_(CONFIG.OTP_SHEET, OTP_HEADERS)
      .filter(function (row) { return row.email === email; })
      .sort(function (a, b) { return toMillis_(b.created_at) - toMillis_(a.created_at); });

    const challenge = challenges[0];
    if (!challenge) {
      fail_("no_request", "Request a verification code first.");
    }
    if (challenge.status !== "pending") {
      fail_("expired", "That code is no longer usable. Request a new one.");
    }

    const attempts = Number(challenge.attempts) || 0;
    if (attempts >= CONFIG.MAX_ATTEMPTS) {
      fail_("locked", "Too many incorrect attempts. Request a new code.");
    }

    const expiresAt = toMillis_(challenge.expires_at);
    if (!expiresAt || now > expiresAt) {
      updateRow_(CONFIG.OTP_SHEET, OTP_HEADERS, challenge._row, {
        status: "expired",
        otp_hash: ""
      });
      fail_("expired", "That code has expired. Request a new one.");
    }

    const submitted = hashOtp_(email, challenge.otp_salt, otp);
    if (!safeEqual_(challenge.otp_hash, submitted)) {
      const nextAttempts = attempts + 1;
      const locked = nextAttempts >= CONFIG.MAX_ATTEMPTS;
      updateRow_(CONFIG.OTP_SHEET, OTP_HEADERS, challenge._row, {
        attempts: nextAttempts,
        status: locked ? "locked" : "pending"
      });
      fail_(
        "invalid_otp",
        locked
          ? "Too many incorrect attempts. Request a new code."
          : "Incorrect code. " + (CONFIG.MAX_ATTEMPTS - nextAttempts) + " tries left.",
        { attemptsLeft: CONFIG.MAX_ATTEMPTS - nextAttempts }
      );
    }

    const verifiedAt = iso_(now);

    // Create the session before the account is marked verified: if this step
    // fails the code is still usable, so the person can simply try again
    // instead of being left verified but without a session.
    const session = createSession_(email);

    updateRow_(CONFIG.OTP_SHEET, OTP_HEADERS, challenge._row, {
      status: "verified",
      otp_hash: ""
    });

    updateRow_(CONFIG.USERS_SHEET, USER_HEADERS, user._row, {
      verified: true,
      verified_at: verifiedAt,
      updated_at: verifiedAt
    });

    user.verified = "true";
    user.verified_at = verifiedAt;

    return {
      ok: true,
      user: publicUser_(user),
      token: session.token,
      sessionExpiresAt: session.expiresAt
    };
  });
}

function resend_(body) {
  const email = normalizeEmail_(body.email);

  return withLock_(function () {
    const users = readTable_(CONFIG.USERS_SHEET, USER_HEADERS);
    const user = findUser_(users, email);

    if (!user) {
      fail_("no_request", "Sign up first to get a verification code.");
    }
    if (truthy_(user.verified)) {
      fail_("already_verified", "This email is already verified. Sign in instead.");
    }

    const issued = issueOtp_(email, user.full_name);

    return {
      ok: true,
      email: email,
      sent: issued.sent,
      expiresAt: issued.expiresAt,
      resendAt: issued.resendAt
    };
  });
}

function login_(body) {
  const email = normalizeEmail_(body.email);
  const password = normalizePassword_(body.password);

  return withLock_(function () {
    const users = readTable_(CONFIG.USERS_SHEET, USER_HEADERS);
    const user = findUser_(users, email);

    if (!user) {
      fail_("invalid_credentials", "Wrong email or password.");
    }
    if (!safeEqual_(user.password_hash, hashPassword_(password, user.password_salt))) {
      fail_("invalid_credentials", "Wrong email or password.");
    }
    if (!truthy_(user.verified)) {
      fail_("not_verified", "Verify your email before signing in.");
    }

    const session = createSession_(email);

    return {
      ok: true,
      user: publicUser_(user),
      token: session.token,
      sessionExpiresAt: session.expiresAt
    };
  });
}

function me_(body) {
  const token = typeof body.token === "string" ? body.token.trim() : "";

  if (!token) {
    fail_("unauthenticated", "Sign in first.");
  }

  const session = findSession_(token);
  if (!session) {
    fail_("unauthenticated", "Your session ended. Sign in again.");
  }

  const users = readTable_(CONFIG.USERS_SHEET, USER_HEADERS);
  const user = findUser_(users, session.email);

  if (!user || !truthy_(user.verified)) {
    fail_("unauthenticated", "Your session ended. Sign in again.");
  }

  return {
    ok: true,
    user: publicUser_(user),
    sessionExpiresAt: toMillis_(session.expires_at)
  };
}

function logout_(body) {
  const token = typeof body.token === "string" ? body.token.trim() : "";
  const sheet = sheet_(CONFIG.SESSIONS_SHEET, SESSION_HEADERS);
  const rows = readTable_(CONFIG.SESSIONS_SHEET, SESSION_HEADERS)
    .filter(function (row) { return token && row.token === token; })
    .sort(function (a, b) { return b._row - a._row; });

  rows.forEach(function (row) { sheet.deleteRow(row._row); });

  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* OTP issuing                                                         */
/* ------------------------------------------------------------------ */

function issueOtp_(email, displayName) {
  const sheet = sheet_(CONFIG.OTP_SHEET, OTP_HEADERS);
  const now = Date.now();
  const rows = readTable_(CONFIG.OTP_SHEET, OTP_HEADERS);

  const existing = rows
    .filter(function (row) { return row.email === email; })
    .sort(function (a, b) { return toMillis_(b.created_at) - toMillis_(a.created_at); })[0] || null;

  if (existing) {
    const lastSent = toMillis_(existing.last_sent_at);
    const resendAt = lastSent ? lastSent + CONFIG.RESEND_COOLDOWN_SECONDS * 1000 : 0;
    const currentExpiry = toMillis_(existing.expires_at);

    // A live code was just sent: do not send another one or reset the attempts.
    if (existing.status === "pending" && currentExpiry > now && resendAt > now) {
      return { sent: false, expiresAt: currentExpiry, resendAt: resendAt };
    }
  }

  if (MailApp.getRemainingDailyQuota() < 1) {
    fail_("quota_exhausted", "The daily email limit is used up. Try again tomorrow.");
  }

  const otp = randomOtp_();
  const salt = randomSalt_();
  const expiresAt = now + CONFIG.OTP_TTL_MINUTES * 60 * 1000;

  const record = {
    email: email,
    otp_hash: hashOtp_(email, salt, otp),
    otp_salt: salt,
    attempts: 0,
    status: "pending",
    // Stored as epoch milliseconds on purpose: ISO strings would be parsed by
    // the spreadsheet in its own time zone and shift every expiry time.
    created_at: now,
    expires_at: expiresAt,
    last_sent_at: now
  };

  let rowNumber;
  if (existing) {
    rowNumber = existing._row;
    updateRow_(CONFIG.OTP_SHEET, OTP_HEADERS, rowNumber, record);
  } else {
    rowNumber = sheet.getLastRow() + 1;
    appendRow_(CONFIG.OTP_SHEET, OTP_HEADERS, record);
  }

  try {
    sendOtpEmail_(email, otp, displayName);
  } catch (error) {
    console.error("TapChat OTP email failed: " + (error && error.message ? error.message : error));
    updateRow_(CONFIG.OTP_SHEET, OTP_HEADERS, rowNumber, {
      status: "send_failed",
      otp_hash: ""
    });
    fail_("email_failed", "The verification email could not be sent. Try again.");
  }

  return {
    sent: true,
    expiresAt: expiresAt,
    resendAt: now + CONFIG.RESEND_COOLDOWN_SECONDS * 1000
  };
}

/* ------------------------------------------------------------------ */
/* Sheet storage                                                       */
/* ------------------------------------------------------------------ */

function database_() {
  if (CONFIG.SPREADSHEET_ID) {
    return SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  }
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (!active) {
    throw new Error("Set CONFIG.SPREADSHEET_ID at the top of this script.");
  }
  return active;
}

function sheet_(name, headers) {
  const doc = database_();
  let sheet = doc.getSheetByName(name);

  if (!sheet) {
    sheet = doc.insertSheet(name);
  }

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    return sheet;
  }

  const current = sheet.getRange(1, 1, 1, headers.length).getDisplayValues()[0];
  const matches = headers.every(function (header, index) {
    return String(current[index] || "").trim() === header;
  });

  if (!matches) {
    throw new Error(
      'Sheet "' + name + '" has unexpected headers. Expected: ' + headers.join(", ")
    );
  }

  return sheet;
}

function readTable_(name, headers) {
  const sheet = sheet_(name, headers);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];

  const values = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  const rows = [];

  for (let index = 0; index < values.length; index += 1) {
    const rowValues = values[index];
    const row = { _row: index + 2 };
    let empty = true;

    for (let column = 0; column < headers.length; column += 1) {
      const value = rowValues[column];
      let text = "";
      if (value instanceof Date) {
        text = value.toISOString();
      } else if (value !== null && value !== undefined) {
        text = String(value).trim();
      }
      if (text !== "") empty = false;
      row[headers[column]] = text;
    }

    if (!empty) rows.push(row);
  }

  return rows;
}

function appendRow_(name, headers, record) {
  const sheet = sheet_(name, headers);
  sheet.appendRow(headers.map(function (header) {
    return record[header] === undefined ? "" : record[header];
  }));
  return sheet.getLastRow();
}

function updateRow_(name, headers, rowNumber, patch) {
  const sheet = sheet_(name, headers);
  const range = sheet.getRange(rowNumber, 1, 1, headers.length);
  const values = range.getValues()[0];

  headers.forEach(function (header, index) {
    if (Object.prototype.hasOwnProperty.call(patch, header)) {
      values[index] = patch[header];
    }
  });

  range.setValues([values]);
}

/* ------------------------------------------------------------------ */
/* Sessions                                                            */
/* ------------------------------------------------------------------ */

function createSession_(email) {
  const sheet = sheet_(CONFIG.SESSIONS_SHEET, SESSION_HEADERS);
  const now = Date.now();
  const expiresAt = now + CONFIG.SESSION_TTL_HOURS * 60 * 60 * 1000;
  const token = randomToken_();

  sheet.appendRow([token, email, now, expiresAt]);
  pruneSessions_(sheet, now);

  return { token: token, expiresAt: expiresAt };
}

function findSession_(token) {
  const rows = readTable_(CONFIG.SESSIONS_SHEET, SESSION_HEADERS);
  const session = rows.filter(function (row) { return row.token === token; })[0] || null;

  if (!session) return null;

  const expiresAt = toMillis_(session.expires_at);
  if (!expiresAt || Date.now() > expiresAt) {
    sheet_(CONFIG.SESSIONS_SHEET, SESSION_HEADERS).deleteRow(session._row);
    return null;
  }

  return session;
}

function pruneSessions_(sheet, now) {
  readTable_(CONFIG.SESSIONS_SHEET, SESSION_HEADERS)
    .filter(function (row) {
      const expiresAt = toMillis_(row.expires_at);
      return !expiresAt || now > expiresAt;
    })
    .sort(function (a, b) { return b._row - a._row; })
    .forEach(function (row) { sheet.deleteRow(row._row); });
}

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

function fail_(code, message, extra) {
  const error = new Error(message);
  error.code = code;
  if (extra) error.extra = extra;
  throw error;
}

function normalizeEmail_(value) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";

  if (
    !email ||
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    fail_("invalid_email", "Enter a valid email address.");
  }

  return email;
}

function normalizePassword_(value) {
  const password = typeof value === "string" ? value : "";

  if (password.length < CONFIG.PASSWORD_MIN_LENGTH) {
    fail_("weak_password", "Use at least " + CONFIG.PASSWORD_MIN_LENGTH + " characters.");
  }
  if (password.length > 200) {
    fail_("weak_password", "That password is too long.");
  }

  return password;
}

function normalizeProfile_(body) {
  const fullName = typeof body.fullName === "string"
    ? body.fullName.trim().replace(/\s+/g, " ")
    : "";

  if (fullName.length < 2 || fullName.length > 100) {
    fail_("invalid_profile", "Enter your full name.");
  }

  const gender = body.gender;
  if (gender !== "male" && gender !== "female") {
    fail_("invalid_profile", "Select male or female.");
  }

  const match = typeof body.dateOfBirth === "string"
    ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(body.dateOfBirth)
    : null;

  if (!match) {
    fail_("invalid_profile", "Enter your date of birth as YYYY-MM-DD.");
  }

  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const time = Date.UTC(year, month, day);
  const date = new Date(time);

  if (
    year < 1900 ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    time > Date.now()
  ) {
    fail_("invalid_profile", "That date of birth is not valid.");
  }

  return {
    fullName: fullName,
    gender: gender,
    dateOfBirth: body.dateOfBirth
  };
}

function uniqueUsername_(users, fullName) {
  const base = fullName.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 20) || "tapchat";
  const taken = users.map(function (row) { return row.username; });

  let candidate = base;
  let suffix = 0;

  while (taken.indexOf(candidate) !== -1) {
    suffix += 1;
    candidate = base + suffix;
  }

  return candidate;
}

function findUser_(users, email) {
  return users.filter(function (row) { return row.email === email; })[0] || null;
}

function publicUser_(row) {
  return {
    email: row.email,
    fullName: row.full_name,
    username: row.username,
    gender: row.gender,
    dateOfBirth: row.date_of_birth,
    verified: truthy_(row.verified),
    createdAt: row.created_at
  };
}

function truthy_(value) {
  const text = String(value).trim().toLowerCase();
  return text === "true" || text === "yes" || text === "1";
}

/* ------------------------------------------------------------------ */
/* Hashing                                                             */
/* ------------------------------------------------------------------ */

function hashPassword_(password, salt) {
  let value = salt + ":" + password;

  for (let round = 0; round < CONFIG.PASSWORD_ITERATIONS; round += 1) {
    value = hex_(Utilities.computeDigest(
      Utilities.DigestAlgorithm.SHA_256,
      value + ":" + round,
      Utilities.Charset.UTF_8
    ));
  }

  return value;
}

function hashOtp_(email, salt, otp) {
  return hex_(Utilities.computeHmacSha256Signature(
    email + ":" + salt + ":" + otp,
    otpSecret_(),
    Utilities.Charset.UTF_8
  ));
}

function otpSecret_() {
  const properties = PropertiesService.getScriptProperties();
  let secret = properties.getProperty("OTP_SECRET");

  if (!secret) {
    secret = randomToken_() + randomToken_();
    properties.setProperty("OTP_SECRET", secret);
  }

  return secret;
}

function safeEqual_(left, right) {
  if (
    typeof left !== "string" ||
    typeof right !== "string" ||
    !left ||
    left.length !== right.length
  ) {
    return false;
  }

  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }

  return difference === 0;
}

function hex_(bytes) {
  return bytes.map(function (byte) {
    return ("0" + (byte & 0xff).toString(16)).slice(-2);
  }).join("");
}

function randomOtp_() {
  const digits = Utilities.getUuid().replace(/-/g, "").slice(0, 8);
  return String(100000 + (parseInt(digits, 16) % 900000));
}

function randomSalt_() {
  return Utilities.getUuid().replace(/-/g, "");
}

function randomToken_() {
  return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, "");
}

/* ------------------------------------------------------------------ */
/* Email                                                               */
/* ------------------------------------------------------------------ */

function escapeHtml_(value) {
  return String(value).replace(/[&<>"']/g, function (character) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character];
  });
}

function sendOtpEmail_(email, code, displayName) {
  const safeName = escapeHtml_(displayName || "there");

  const html =
    '<!doctype html><html lang="en"><body style="margin:0;padding:32px 16px;background:#f7f3ef;font-family:Arial,sans-serif;color:#30271f">' +
    '<table role="presentation" style="width:100%;max-width:560px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden">' +
    '<tr><td style="padding:28px 32px;background:#805b3d;color:#fff;font-size:22px;font-weight:700">TapChat</td></tr>' +
    '<tr><td style="padding:32px">' +
    '<p style="margin:0 0 12px;font-size:16px">Hello ' + safeName + ',</p>' +
    '<p style="margin:0 0 22px;font-size:15px;line-height:1.6">Use the code below to confirm your email and finish creating your TapChat account.</p>' +
    '<p style="margin:0 0 22px;padding:18px;border-radius:12px;background:#f7f3ef;text-align:center;color:#805b3d;font-size:32px;font-weight:700;letter-spacing:8px">' + code + '</p>' +
    '<p style="margin:0;color:#65584e;font-size:14px;line-height:1.6">This code expires in ' + CONFIG.OTP_TTL_MINUTES + ' minutes. If you did not request it, ignore this email.</p>' +
    '</td></tr></table></body></html>';

  MailApp.sendEmail({
    to: email,
    name: CONFIG.SENDER_NAME,
    subject: "Your TapChat verification code",
    body:
      "Hello " + (displayName || "there") + ",\n\n" +
      "Your TapChat verification code is " + code + ".\n" +
      "It expires in " + CONFIG.OTP_TTL_MINUTES + " minutes.\n" +
      "If you did not request this code, you can ignore this email.\n",
    htmlBody: html
  });
}

/* ------------------------------------------------------------------ */
/* Utilities                                                           */
/* ------------------------------------------------------------------ */

function withLock_(work) {
  const lock = LockService.getScriptLock();

  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    fail_("busy", "The server is busy. Try again in a moment.");
  }

  try {
    return work();
  } finally {
    lock.releaseLock();
  }
}

function parseBody_(e) {
  if (e && e.postData && e.postData.contents) {
    const contents = e.postData.contents;
    try {
      return JSON.parse(contents);
    } catch (error) {
      if (e.parameter) return e.parameter;
      throw error;
    }
  }
  if (e && e.parameter) return e.parameter;
  return {};
}

function json_(payload) {
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}

function iso_(milliseconds) {
  return new Date(milliseconds).toISOString();
}

/**
 * Reads a stored timestamp as epoch milliseconds.
 *
 * Timestamps in the sheets are written as numbers so the spreadsheet stores them
 * exactly. Older rows may still hold an ISO string or a real date cell, so both
 * are accepted here.
 */
function toMillis_(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return isFinite(value) ? value : 0;

  const text = value === null || value === undefined ? "" : String(value).trim();
  if (!text) return 0;
  if (/^\d{10,}$/.test(text)) return Number(text);

  const parsed = Date.parse(text);
  return isNaN(parsed) ? 0 : parsed;
}

/* ------------------------------------------------------------------ */
/* Run these by hand from the Apps Script editor                        */
/* ------------------------------------------------------------------ */

/** Run once: creates the three sheets and prints the setup status. */
function setup() {
  const doc = database_();

  [[CONFIG.USERS_SHEET, USER_HEADERS],
   [CONFIG.OTP_SHEET, OTP_HEADERS],
   [CONFIG.SESSIONS_SHEET, SESSION_HEADERS]].forEach(function (entry) {
    sheet_(entry[0], entry[1]);
  });

  MailApp.getRemainingDailyQuota();

  Logger.log("Spreadsheet: %s", doc.getName());
  Logger.log("Sheets ready: %s / %s / %s", CONFIG.USERS_SHEET, CONFIG.OTP_SHEET, CONFIG.SESSIONS_SHEET);
  Logger.log("Emails left today: %s", MailApp.getRemainingDailyQuota());
  Logger.log("OTP secret: %s", PropertiesService.getScriptProperties().getProperty("OTP_SECRET") ? "already set" : "created on first signup");

  try {
    Logger.log("Web app URL: %s", ScriptApp.getService().getUrl() || "not deployed yet");
  } catch (error) {
    Logger.log("Web app URL: deploy first, then run setup again.");
  }
}

/** Test 1: sends a real code. Replace YOUR_EMAIL@gmail.com with your own address here and below. */
function testSignup() {
  try {
    Logger.log(JSON.stringify(signup_({
      email: "YOUR_EMAIL@gmail.com",
      password: "Tapchat123",
      fullName: "Test User",
      gender: "male",
      dateOfBirth: "1995-06-15"
    })));
  } catch (error) {
    Logger.log("Error: %s (%s)", error.message, error.code);
  }
}

/** Test 2: paste the code you received in place of 123456. */
function testVerify() {
  try {
    Logger.log(JSON.stringify(verify_({
      email: "YOUR_EMAIL@gmail.com",
      otp: "123456"
    })));
  } catch (error) {
    Logger.log("Error: %s (%s)", error.message, error.code);
  }
}

/** Test 3: sign in with the password used in testSignup. */
function testLogin() {
  try {
    Logger.log(JSON.stringify(login_({
      email: "YOUR_EMAIL@gmail.com",
      password: "Tapchat123"
    })));
  } catch (error) {
    Logger.log("Error: %s (%s)", error.message, error.code);
  }
}

/** Housekeeping: delete OTP rows older than 30 days. */
function cleanupOldOtpRows() {
  const sheet = sheet_(CONFIG.OTP_SHEET, OTP_HEADERS);
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;

  readTable_(CONFIG.OTP_SHEET, OTP_HEADERS)
    .filter(function (row) { return toMillis_(row.created_at) < cutoff; })
    .sort(function (a, b) { return b._row - a._row; })
    .forEach(function (row) { sheet.deleteRow(row._row); });
}
