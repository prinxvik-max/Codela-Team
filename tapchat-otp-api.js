/**
 * TapChat auth client.
 *
 * The Google Sheet (through the Apps Script web app below) is the database:
 * accounts, OTP codes and sessions all live there. No Firebase is involved.
 */

export const OTP_WEB_APP_URL =
  "https://script.google.com/macros/s/AKfycbx3BcwxzKkFLWlqE6N_r-Rw74c3xLzTZhY3Bh_XPR1EOiAcPIjnWAOHSmMrYKMsJKeZYw/exec";

const SESSION_KEY = "tapchat-session";
const PENDING_EMAIL_KEY = "tapchat-pending-email";
const REQUEST_TIMEOUT_MS = 30000;

const ERROR_MESSAGES = {
  invalid_email: "Enter a valid email address.",
  weak_password: "Choose a password with at least 8 characters.",
  invalid_profile: "Check your name, gender and date of birth.",
  already_registered: "This email already has a TapChat account. Sign in instead.",
  no_request: "Request a verification code first.",
  already_verified: "This email is already verified. Sign in instead.",
  expired: "That code has expired. Request a new one.",
  locked: "Too many incorrect attempts. Request a new code.",
  invalid_otp: "That code is not correct.",
  email_failed: "TapChat could not send the email. Try again in a moment.",
  quota_exhausted: "The daily email limit is used up. Try again tomorrow.",
  timeout: "The verification service took too long to respond. Please try again.",
  invalid_credentials: "Wrong email or password.",
  not_verified: "Verify your email before signing in.",
  unauthenticated: "Your session ended. Sign in again.",
  busy: "The service is busy. Try again in a moment.",
  bad_request: "The request was rejected.",
  server_error: "The TapChat service failed. Please try again."
};

function serviceUrl() {
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[^/]+\/exec$/.test(OTP_WEB_APP_URL)) {
    const error = new Error("TapChat sign in is not configured yet.");
    error.code = "not_configured";
    throw error;
  }
  return OTP_WEB_APP_URL;
}

function toRequestError(data) {
  const code = (data && data.error) || "server_error";
  const error = new Error(ERROR_MESSAGES[code] || (data && data.message) || "Request failed.");
  error.code = code;
  const attemptsLeft = Number(data && data.attemptsLeft);
  if (attemptsLeft > 0) error.details = { attemptsLeft };
  return error;
}

function unavailableError() {
  const error = new Error("Could not reach the TapChat service. Check your connection and try again.");
  error.code = "unavailable";
  return error;
}

async function callService(payload) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    // Keep the timeout active through response parsing; Apps Script can return
    // headers before its redirected JSON body has finished loading.
    const response = await fetch(serviceUrl(), {
      method: "POST",
      redirect: "follow",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    if (!response.ok) throw unavailableError();

    const data = await response.json();
    if (!data.ok) throw toRequestError(data);
    return data;
  } catch (error) {
    // Our own errors carry a string code. The browser's AbortError is a
    // DOMException whose numeric code (20) is truthy, so it must not be
    // mistaken for one of ours and rethrown raw.
    if (controller.signal.aborted) {
      const timeoutError = new Error(ERROR_MESSAGES.timeout);
      timeoutError.code = "timeout";
      throw timeoutError;
    }
    if (error && typeof error.code === "string") throw error;
    throw unavailableError();
  } finally {
    window.clearTimeout(timeout);
  }
}

/* ------------------------------------------------------------------ */
/* Local session + pending signup                                      */
/* ------------------------------------------------------------------ */

function readStored(key) {
  try {
    return window.localStorage.getItem(key);
  } catch (error) {
    return null;
  }
}

function writeStored(key, value) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch (error) {
    console.error("TapChat could not update local storage:", error);
  }
}

function saveSession(data) {
  const session = {
    token: data.token,
    expiresAt: Number(data.sessionExpiresAt) || 0,
    user: data.user || null
  };
  writeStored(SESSION_KEY, JSON.stringify(session));
  return session;
}

/** Returns the stored session, or null when it is missing or expired. */
export function getSession() {
  const raw = readStored(SESSION_KEY);
  if (!raw) return null;
  let session;
  try {
    session = JSON.parse(raw);
  } catch (error) {
    writeStored(SESSION_KEY, null);
    return null;
  }
  if (!session || !session.token) return null;
  if (session.expiresAt && session.expiresAt < Date.now()) {
    writeStored(SESSION_KEY, null);
    return null;
  }
  return session;
}

/** Signed-in account details from the last response, or null. */
export function getCurrentUser() {
  const session = getSession();
  return session ? session.user : null;
}

/** Confirms the session with the Sheet and refreshes the cached account. */
export async function loadCurrentUser() {
  const session = getSession();
  if (!session) return null;
  try {
    const data = await callService({ action: "me", token: session.token });
    saveSession({ token: session.token, sessionExpiresAt: data.sessionExpiresAt, user: data.user });
    return data.user;
  } catch (error) {
    if (error.code === "unauthenticated") writeStored(SESSION_KEY, null);
    return error.code === "unavailable" ? session.user : null;
  }
}

export async function signOut() {
  const session = getSession();
  writeStored(SESSION_KEY, null);
  if (!session) return;
  try {
    await callService({ action: "logout", token: session.token });
  } catch (error) {
    // Expired session rows are removed by the sheet's cleanup helper.
  }
}

/** Email waiting for OTP verification (set at sign up). */
export function pendingEmail() {
  return readStored(PENDING_EMAIL_KEY) || "";
}

export function setPendingEmail(email) {
  writeStored(PENDING_EMAIL_KEY, String(email || "").trim().toLowerCase() || null);
}

export function clearPendingEmail() {
  writeStored(PENDING_EMAIL_KEY, null);
}

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

/**
 * Creates the account row in the Sheet and emails the first code.
 * Resolves to { email, fullName, sent, expiresAt, resendAt }.
 */
export async function signupAccount({ fullName, gender, dateOfBirth, email, password }) {
  const data = await callService({
    action: "signup",
    fullName: String(fullName || "").trim(),
    gender: String(gender || ""),
    dateOfBirth: String(dateOfBirth || ""),
    email: String(email || "").trim(),
    password: String(password || "")
  });
  setPendingEmail(data.email || email);
  return {
    email: data.email,
    fullName: data.fullName,
    sent: Boolean(data.sent),
    expiresAt: Number(data.expiresAt) || 0,
    resendAt: Number(data.resendAt) || 0
  };
}

/**
 * Sends a new code for the pending signup. When a live code was just sent the
 * service answers with sent: false plus the current timers instead.
 */
export async function resendSignupOtp() {
  const email = pendingEmail();
  if (!email) {
    const error = new Error("Start over from the sign up page.");
    error.code = "no_request";
    throw error;
  }
  const data = await callService({ action: "resend", email });
  return {
    email,
    sent: Boolean(data.sent),
    expiresAt: Number(data.expiresAt) || 0,
    resendAt: Number(data.resendAt) || 0
  };
}

/**
 * Checks the code against the Sheet, marks the account verified and stores the
 * session token. Resolves to { user, token }.
 */
export async function verifySignupOtp({ otp }) {
  const email = pendingEmail();
  if (!email) {
    const error = new Error("Start over from the sign up page.");
    error.code = "no_request";
    throw error;
  }
  const data = await callService({
    action: "verify",
    email,
    otp: String(otp || "").replace(/\D/g, "")
  });
  clearPendingEmail();
  const session = saveSession(data);
  return { user: session.user, token: session.token };
}

/** Signs in with email + password and stores the session token. */
export async function signIn({ email, password }) {
  const data = await callService({
    action: "login",
    email: String(email || "").trim(),
    password: String(password || "")
  });
  const session = saveSession(data);
  return { user: session.user, token: session.token };
}
