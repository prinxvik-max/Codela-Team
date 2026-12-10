const AUTH_SUCCESS_KEY = "tapchat-auth-success";
const AUTH_SUCCESS_MESSAGES = {
  signup: "Account created successfully. Welcome to TapChat!",
  login: "Login successful! Welcome back.",
  verified: "Email verified successfully."
};

function showAuthSuccessAlert(type) {
  const message = AUTH_SUCCESS_MESSAGES[type];
  if (!message || document.getElementById("tapchat-auth-success-alert")) return;

  if (!document.getElementById("tapchat-auth-success-styles")) {
    const styles = document.createElement("style");
    styles.id = "tapchat-auth-success-styles";
    styles.textContent = `
      .tapchat-auth-success-alert {
        position: fixed;
        z-index: 99999;
        top: calc(env(safe-area-inset-top, 0px) + 18px);
        left: 50%;
        display: flex;
        align-items: center;
        gap: 12px;
        box-sizing: border-box;
        width: min(440px, calc(100vw - 32px));
        padding: 16px 20px;
        border: 1px solid #b7e4c7;
        border-radius: 14px;
        background: #f0fff4;
        color: #155d36;
        box-shadow: 0 12px 32px rgba(20, 70, 42, 0.2);
        font: 600 15px/1.45 system-ui, sans-serif;
        transform: translateX(-50%);
        animation: tapchat-auth-success-enter 180ms ease-out both;
      }
      .tapchat-auth-success-alert svg {
        flex: 0 0 24px;
        width: 24px;
        height: 24px;
        color: #219653;
      }
      .tapchat-auth-success-alert.is-dismissing {
        opacity: 0;
        transform: translate(-50%, -10px);
        transition: opacity 220ms ease, transform 220ms ease;
      }
      @keyframes tapchat-auth-success-enter {
        from { opacity: 0; transform: translate(-50%, -10px); }
        to { opacity: 1; transform: translate(-50%, 0); }
      }
      @media (max-width: 480px) {
        .tapchat-auth-success-alert {
          top: calc(env(safe-area-inset-top, 0px) + 12px);
          width: calc(100vw - 24px);
          padding: 14px 16px;
          font-size: 14px;
        }
      }
      @media (prefers-reduced-motion: reduce) {
        .tapchat-auth-success-alert {
          animation: none;
        }
        .tapchat-auth-success-alert.is-dismissing {
          transition: none;
        }
      }
    `;
    document.head.append(styles);
  }

  const alert = document.createElement("div");
  alert.id = "tapchat-auth-success-alert";
  alert.className = "tapchat-auth-success-alert";
  alert.setAttribute("role", "status");
  alert.setAttribute("aria-live", "polite");

  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("fill", "none");
  icon.setAttribute("aria-hidden", "true");
  const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  circle.setAttribute("cx", "12");
  circle.setAttribute("cy", "12");
  circle.setAttribute("r", "10");
  circle.setAttribute("fill", "currentColor");
  const checkmark = document.createElementNS("http://www.w3.org/2000/svg", "path");
  checkmark.setAttribute("d", "m7.5 12.5 3 3 6-7");
  checkmark.setAttribute("stroke", "#fff");
  checkmark.setAttribute("stroke-linecap", "round");
  checkmark.setAttribute("stroke-linejoin", "round");
  checkmark.setAttribute("stroke-width", "2");
  icon.append(circle, checkmark);

  const text = document.createElement("span");
  text.textContent = message;
  alert.append(icon, text);
  document.body.append(alert);

  window.setTimeout(() => {
    alert.classList.add("is-dismissing");
    window.setTimeout(() => alert.remove(), 240);
  }, 4500);
}

export function queueAuthSuccessAlert(type) {
  if (!AUTH_SUCCESS_MESSAGES[type]) {
    throw new TypeError("Unknown TapChat authentication success type.");
  }

  try {
    window.sessionStorage.setItem(AUTH_SUCCESS_KEY, type);
    return true;
  } catch (error) {
    console.error("Could not queue the TapChat success alert:", error);
    return false;
  }
}

let queuedType = null;
try {
  queuedType = window.sessionStorage.getItem(AUTH_SUCCESS_KEY);
  if (queuedType) window.sessionStorage.removeItem(AUTH_SUCCESS_KEY);
} catch (error) {
  console.error("Could not read the queued TapChat success alert:", error);
}

const pageUrl = new URL(window.location.href);
const fallbackType = pageUrl.searchParams.get("authSuccess");
if (fallbackType) {
  if (!queuedType) queuedType = fallbackType;
  pageUrl.searchParams.delete("authSuccess");
  window.history.replaceState(null, "", `${pageUrl.pathname}${pageUrl.search}${pageUrl.hash}`);
}
if (queuedType) showAuthSuccessAlert(queuedType);
