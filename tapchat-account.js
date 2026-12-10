/**
 * TapChat Firebase account helper.
 *
 * The Google Sheet account (through tapchat-otp-api.js) is the record that
 * receives the verification code; the Firebase account is the chat identity the
 * app pages use (`auth.currentUser.uid` and `users/{uid}`). Signup creates the
 * Firebase account first so the two copies of the password can never disagree.
 */

import {
  createUserWithEmailAndPassword,
  deleteUser,
  signInWithEmailAndPassword,
  updateProfile
} from "https://www.gstatic.com/firebasejs/12.4.0/firebase-auth.js";
import {
  doc,
  getDoc,
  serverTimestamp,
  writeBatch
} from "https://www.gstatic.com/firebasejs/12.4.0/firebase-firestore.js";
import { auth, db } from "./tapchat-firebase.js";

const FIREBASE_MESSAGES = {
  "auth/email-already-in-use": "This email already has a chat profile. Sign in instead.",
  "auth/invalid-email": "Enter a valid email address.",
  "auth/weak-password": "Choose a password with at least 8 characters.",
  "auth/operation-not-allowed": "Email sign-in is not enabled for this Firebase project.",
  "auth/network-request-failed": "Could not reach Firebase. Check your connection and try again.",
  "auth/too-many-requests": "Too many attempts. Wait a moment and try again.",
  "permission-denied": "Firebase blocked saving your profile. Publish the Firestore rules, then sign in."
};

function friendlyError(error) {
  if (error && error.code === "account_exists") return error;
  const message = FIREBASE_MESSAGES[error && error.code]
    || "TapChat could not set up your chat profile. Please try again.";
  const wrapped = new Error(message);
  wrapped.code = (error && error.code) || "firebase_error";
  wrapped.cause = error;
  return wrapped;
}

function accountExistsError() {
  const error = new Error(
    "This email already has a TapChat chat profile with a different password. Sign in with the password you first used, or use the Forgot password link to set a new one."
  );
  error.code = "account_exists";
  return error;
}

function isBadCredentials(code) {
  return code === "auth/invalid-credential"
    || code === "auth/user-not-found"
    || code === "auth/wrong-password";
}

/** A safe default handle from the person's name, falling back to the email. */
export function buildUsername(fullName, email) {
  const clean = value => String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const fromName = clean(fullName).slice(0, 24);
  if (fromName.length >= 3) return fromName;
  const fromEmail = clean(String(email || "").split("@")[0]).slice(0, 24);
  if (fromEmail.length >= 3) return fromEmail;
  return `tapchatuser${String(auth.currentUser?.uid || Date.now()).slice(-6)}`;
}

const PERMISSION_RETRY_DELAYS = [600, 1500];

function wait(ms) {
  return new Promise(resolve => window.setTimeout(resolve, ms));
}

/** Forces a fresh ID token so Firestore sees the account that just signed in. */
async function refreshAuthToken() {
  try {
    if (auth.currentUser && typeof auth.currentUser.getIdToken === "function") {
      await auth.currentUser.getIdToken(true);
    }
  } catch (error) {
    console.warn("TapChat could not refresh the Firebase ID token:", error);
  }
}

/**
 * Writes the `users` and `publicProfiles` documents the chat pages read.
 * Uses merge so settings saved later are never overwritten, keeps the original
 * `createdAt`, and only resolves once the document is confirmed to exist.
 */
export async function saveAccountProfile(profile = {}) {
  const user = auth.currentUser;
  if (!user) {
    const error = new Error("Sign in before saving your profile.");
    error.code = "unauthenticated";
    throw error;
  }

  const fullName = String(profile.fullName || user.displayName || "").trim();
  const email = String(profile.email || user.email || "").trim();
  const username = buildUsername(fullName, email);
  const userRef = doc(db, "users", user.uid);

  let existingProfile = null;
  let profileReadSucceeded = false;
  try {
    existingProfile = await getDoc(userRef);
    profileReadSucceeded = true;
  } catch (error) {
    // A read failure must not block the write; it only means createdAt and the
    // existing verification flag are preserved by skipping them below.
    console.error("TapChat could not read the Firestore profile before saving:", error);
  }

  const existingData = profileReadSucceeded && existingProfile.exists()
    ? existingProfile.data()
    : null;
  const account = { uid: user.uid, email, username };
  if (fullName) {
    account.fullName = fullName;
    account.displayName = fullName;
  }
  if (profile.gender) account.gender = profile.gender;
  if (profile.dateOfBirth) account.dateOfBirth = profile.dateOfBirth;
  account.emailVerified = profile.emailVerified === true
    || Boolean(user.emailVerified)
    || Boolean(existingData && existingData.emailVerified === true);
  // Only the first save stamps createdAt; later saves keep the original value.
  if (profileReadSucceeded && !existingData) account.createdAt = serverTimestamp();
  const publicProfile = { uid: user.uid, fullName, displayName: fullName, username };

  // A batch can only be committed once, so build a fresh one for each attempt.
  const writeProfile = () => {
    const now = serverTimestamp();
    const batch = writeBatch(db);
    batch.set(userRef, { ...account, updatedAt: now }, { merge: true });
    batch.set(doc(db, "publicProfiles", user.uid), { ...publicProfile, updatedAt: now }, { merge: true });
    return batch.commit();
  };

  // Immediately after sign up or sign in Firestore can reject the write until
  // the new auth token reaches the backend, so refresh it and retry.
  for (let attempt = 0; ; attempt += 1) {
    try {
      await writeProfile();
      break;
    } catch (error) {
      if (error && error.code === "permission-denied" && attempt < PERMISSION_RETRY_DELAYS.length) {
        await wait(PERMISSION_RETRY_DELAYS[attempt]);
        await refreshAuthToken();
        continue;
      }
      throw friendlyError(error);
    }
  }

  // Never report success (or redirect) unless the document really exists.
  let saved;
  try {
    saved = await getDoc(userRef);
  } catch (error) {
    throw friendlyError(error);
  }
  if (!saved.exists() || saved.data().uid !== user.uid) {
    const error = new Error(
      "Your TapChat profile could not be confirmed in Firestore. Check your connection and try again."
    );
    error.code = "profile_not_confirmed";
    throw error;
  }

  return { uid: user.uid, fullName, username, createdAt: saved.data().createdAt || null };
}

/** Sets the name, gender and date of birth on the signed-in chat account. */
export async function saveChatProfile(profile = {}) {
  const user = auth.currentUser;
  if (!user) {
    const error = new Error("Sign in before saving your profile.");
    error.code = "unauthenticated";
    throw error;
  }

  const fullName = String(profile.fullName || "").trim();
  if (fullName && user.displayName !== fullName) {
    try {
      await updateProfile(user, { displayName: fullName });
    } catch (error) {
      console.error("TapChat could not set the Firebase display name:", error);
    }
  }
  return saveAccountProfile(profile);
}

async function signInChatUser(email, password) {
  try {
    return (await signInWithEmailAndPassword(auth, email, password)).user;
  } catch (error) {
    // Firebase answers a missing account and a wrong password the same way.
    if (isBadCredentials(error.code)) throw accountExistsError();
    throw friendlyError(error);
  }
}

/** Returns the new user, or null when the email already has an account. */
async function createChatUser(email, password) {
  try {
    return (await createUserWithEmailAndPassword(auth, email, password)).user;
  } catch (error) {
    if (error.code === "auth/email-already-in-use") return null;
    throw friendlyError(error);
  }
}

async function resolveFirebaseUser(email, password, mode) {
  if (mode === "sign-in") {
    return { user: await signInChatUser(email, password), created: false };
  }

  if (mode === "create") {
    const user = await createChatUser(email, password);
    if (user) return { user, created: true };
    // The email already has a chat account, almost always from an earlier signup
    // that stopped before it finished. The same password picks it up again.
    return { user: await signInChatUser(email, password), created: false };
  }

  try {
    return { user: await signInChatUser(email, password), created: false };
  } catch (error) {
    if (error.code !== "account_exists") throw error;
  }
  const user = await createChatUser(email, password);
  if (user) return { user, created: true };
  throw accountExistsError();
}

async function ensureProfileExists(user, email) {
  let hasProfile = false;
  try {
    hasProfile = (await getDoc(doc(db, "users", user.uid))).exists();
  } catch (error) {
    console.error("TapChat could not read the Firestore profile:", error);
  }
  if (!hasProfile) await saveAccountProfile({ email });
}

/**
 * Makes sure the person is signed in to Firebase and has a Firestore profile.
 *
 * `mode`:
 *  - "sign-in": sign in to an existing chat account only (login).
 *  - "sign-in-or-create": sign in, or create the account when this email has
 *    none yet (first Firebase sign-in of an account that only lives in the Sheet).
 *  - "create": sign up, resuming an account an earlier attempt left behind.
 */
export async function ensureFirebaseAccount({ email, password, mode = "sign-in-or-create" }) {
  const cleanEmail = String(email || "").trim();
  const { user } = await resolveFirebaseUser(cleanEmail, password, mode);
  await ensureProfileExists(user, cleanEmail);
  return user;
}

/**
 * Creates the chat account a signup needs. Resolves to `{ user, created }` so the
 * caller knows whether a failed Sheet step should undo it.
 */
export async function createChatAccount({ email, password }) {
  const cleanEmail = String(email || "").trim();
  return resolveFirebaseUser(cleanEmail, password, "create");
}

/** Undoes a chat account a signup created when the Sheet step did not finish. */
export async function deleteChatAccount() {
  const user = auth.currentUser;
  if (!user) return;
  try {
    await deleteUser(user);
  } catch (error) {
    console.error("TapChat could not remove the unfinished chat account:", error);
  }
}
