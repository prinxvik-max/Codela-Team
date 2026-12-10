import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/12.4.0/firebase-functions.js";
import { app } from "./tapchat-firebase.js";

const functions = getFunctions(app, "us-central1");

export const sendVerificationOtp = httpsCallable(functions, "sendVerificationOtp");
export const verifyEmailOtp = httpsCallable(functions, "verifyEmailOtp");
