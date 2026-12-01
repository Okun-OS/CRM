import "server-only";
import { randomBytes } from "node:crypto";
import { WA_SETTINGS_PATH, WA_SIGNUP_PATH, signupResultPath, SIGNUP_CANCELLED_TEXT } from "@/lib/setter/whatsapp-connection";

/**
 * Die eigene Seite für Metas Embedded Signup (Leitfaden §11.2, Browser 1–6).
 *
 * Bewusst kein React: eine kleine, in sich geschlossene HTML-Seite mit
 * strikter CSP (Nonce statt 'unsafe-inline' für Skripte), damit außer dem
 * Facebook-SDK nichts Fremdes ausgeführt wird. Die globale CSP aus
 * `next.config.ts` ist für diesen Pfad ausgenommen — Next würde die Header
 * des Route-Handlers sonst verwerfen.
 */

export function createNonce(): string {
  return randomBytes(16).toString("base64");
}

export function signupPageCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' https://connect.facebook.net`,
    "style-src 'unsafe-inline'",
    "img-src 'self' data: https:",
    "connect-src 'self' https://*.facebook.com https://connect.facebook.net",
    "frame-src https://*.facebook.com",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

/** Header der Signup-Seite. Ohne Nonce (Weiterleitungen, Fehler) erlaubt die CSP gar nichts. */
export function signupPageHeaders(nonce: string | null): Record<string, string> {
  return {
    "Content-Security-Policy": nonce
      ? signupPageCsp(nonce)
      : "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] as string);
}

/** JSON, das sich gefahrlos in ein <script> setzen lässt. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export type SignupPageInput = {
  nonce: string;
  appId: string;
  configId: string;
  graphVersion: string;
  state: string;
  organizationName: string;
};

export function renderSignupPage(input: SignupPageInput): string {
  const config = {
    appId: input.appId,
    configId: input.configId,
    version: input.graphVersion,
    state: input.state,
    submitUrl: WA_SIGNUP_PATH,
    settingsUrl: WA_SETTINGS_PATH,
    sessionFailedUrl: signupResultPath({ ok: false, reason: "session" }),
    cancelledText: SIGNUP_CANCELLED_TEXT,
  };
  const nonce = escapeHtml(input.nonce);

  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<title>WhatsApp Business verbinden</title>
<style>${STYLES}</style>
</head>
<body>
<main class="card">
  <p class="eyebrow">KI-WhatsApp-Setter · ${escapeHtml(input.organizationName)}</p>
  <h1>WhatsApp Business verbinden</h1>
  <p>Gleich öffnet Meta ein Fenster. Dort melden Sie sich mit Ihrem Facebook-Konto an, wählen oder erstellen Ihr Business-Portfolio und Ihr WhatsApp-Business-Konto und bestätigen die Rufnummer, über die der Setter schreiben soll.</p>
  <ul>
    <li>Die Rufnummer darf danach <strong>nicht gleichzeitig</strong> in der normalen WhatsApp- oder WhatsApp-Business-App genutzt werden.</li>
    <li>Die Kosten für Vorlagen-Nachrichten rechnet <strong>Meta direkt mit Ihnen ab</strong> – über die Zahlungsmethode im WhatsApp Manager.</li>
    <li>Ohne Unternehmensverifizierung bei Meta gelten zunächst <strong>niedrige Versandgrenzen</strong>.</li>
  </ul>
  <button id="connect" type="button" disabled>WhatsApp Business verbinden</button>
  <p id="status" role="status" aria-live="polite">Meta wird geladen …</p>
  <p class="back"><a href="${WA_SETTINGS_PATH}">Zurück zu den Einstellungen</a></p>
</main>
<script nonce="${nonce}">var WA_SIGNUP = ${scriptJson(config)};
${SCRIPT}</script>
<script async defer crossorigin="anonymous" src="https://connect.facebook.net/de_DE/sdk.js" nonce="${nonce}"></script>
</body>
</html>
`;
}

const STYLES = `
:root { color-scheme: light; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #f4f6f8; color: #1f2933; padding: 24px; }
.card { width: 100%; max-width: 560px; background: #fff; border: 1px solid #e1e5ea; border-radius: 12px; padding: 28px; box-shadow: 0 1px 3px rgba(13,17,23,.06); }
.eyebrow { margin: 0 0 4px; font-size: 12px; color: #6b7785; }
h1 { margin: 0 0 12px; font-size: 20px; }
p, li { font-size: 14px; line-height: 1.55; }
ul { padding-left: 20px; margin: 12px 0 20px; color: #3e4c59; }
button { display: inline-flex; align-items: center; gap: 8px; height: 42px; padding: 0 18px; border: 0; border-radius: 8px; background: #128c4a; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
button:hover { background: #0f7a40; }
button:disabled { opacity: .55; cursor: not-allowed; }
#status { min-height: 22px; margin: 14px 0 0; color: #3e4c59; }
#status.warn { color: #8a5a00; }
#status.error { color: #b42318; }
.back { margin: 20px 0 0; font-size: 13px; }
.back a { color: #1f6feb; }
`;

/**
 * Läuft im Browser. Absichtlich ohne Template-Literale und ohne Abhängigkeiten.
 * Nachrichten werden nur von facebook.com bzw. *.facebook.com angenommen.
 */
const SCRIPT = String.raw`(function () {
  "use strict";
  var config = WA_SIGNUP;
  var button = document.getElementById("connect");
  var statusLine = document.getElementById("status");
  var picked = { wabaId: null, phoneNumberId: null, notified: false };
  var busy = false;

  function show(text, tone) {
    statusLine.textContent = text;
    statusLine.className = tone || "";
  }

  function ready() {
    busy = false;
    button.disabled = !window.FB;
  }

  function csrfToken() {
    var parts = document.cookie ? document.cookie.split(";") : [];
    for (var i = 0; i < parts.length; i += 1) {
      var item = parts[i].trim();
      if (item.indexOf("okun_csrf=") === 0) return decodeURIComponent(item.slice(10));
    }
    return "";
  }

  function go(path) {
    var safe = typeof path === "string" && path.charAt(0) === "/" && path.charAt(1) !== "/" && path.charAt(1) !== "\\";
    window.location.assign(safe ? path : config.settingsUrl);
  }

  function fromFacebook(origin) {
    try {
      var url = new URL(origin);
      var host = url.hostname;
      return url.protocol === "https:" && (host === "facebook.com" || host.slice(-13) === ".facebook.com");
    } catch (error) {
      return false;
    }
  }

  window.addEventListener("message", function (event) {
    if (!fromFacebook(event.origin)) return;
    var payload = event.data;
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch (error) {
        return;
      }
    }
    if (!payload || typeof payload !== "object" || payload.type !== "WA_EMBEDDED_SIGNUP") return;
    var data = payload.data && typeof payload.data === "object" ? payload.data : {};
    var name = String(payload.event || "");
    if (name.indexOf("FINISH") === 0) {
      var accounts = Array.isArray(data.messaging_account_ids) ? data.messaging_account_ids : [];
      picked.wabaId = data.waba_id ? String(data.waba_id) : accounts.length ? String(accounts[0]) : null;
      picked.phoneNumberId = data.phone_number_id ? String(data.phone_number_id) : null;
      show("Konto ausgewählt – die Verbindung wird abgeschlossen …");
    } else if (name === "CANCEL") {
      picked.notified = true;
      show(
        data.current_step
          ? "Abgebrochen im Schritt „" + String(data.current_step) + "“. Sie können es erneut versuchen."
          : config.cancelledText,
        "warn"
      );
    } else if (name === "ERROR") {
      picked.notified = true;
      show("Meta meldet einen Fehler: " + String(data.error_message || "unbekannt") + ". Bitte versuchen Sie es erneut.", "error");
    }
  });

  function fail(text) {
    ready();
    show(text, "error");
  }

  function submit(code) {
    show("Die Verbindung wird eingerichtet …");
    fetch(config.submitUrl, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-okun-csrf": csrfToken() },
      body: JSON.stringify({ code: code, state: config.state, wabaId: picked.wabaId, phoneNumberId: picked.phoneNumberId })
    })
      .then(function (response) {
        return response
          .json()
          .catch(function () {
            return null;
          })
          .then(function (body) {
            return { status: response.status, body: body };
          });
      })
      .then(function (result) {
        var data = result.body && result.body.data;
        if (data && data.redirect) return go(data.redirect);
        if (result.status === 401 || result.status === 403) return go(config.sessionFailedUrl);
        var message = result.body && result.body.error && result.body.error.message;
        fail(message || "Die Verbindung ist fehlgeschlagen. Bitte versuchen Sie es erneut.");
      })
      .catch(function () {
        fail("Keine Verbindung zum Server. Bitte prüfen Sie Ihre Internetverbindung und versuchen Sie es erneut.");
      });
  }

  button.addEventListener("click", function () {
    if (busy || !window.FB) return;
    busy = true;
    button.disabled = true;
    picked.wabaId = null;
    picked.phoneNumberId = null;
    picked.notified = false;
    show("Das Meta-Fenster ist geöffnet …");
    window.FB.login(
      function (response) {
        var code = response && response.authResponse && response.authResponse.code;
        if (!code) {
          ready();
          if (!picked.notified) show(config.cancelledText, "warn");
          return;
        }
        // Die FINISH-Nachricht mit WABA und Nummer kann kurz nach dem Callback kommen.
        window.setTimeout(function () {
          submit(code);
        }, 600);
      },
      {
        config_id: config.configId,
        response_type: "code",
        override_default_response_type: true,
        extras: { setup: {} }
      }
    );
  });

  window.fbAsyncInit = function () {
    window.FB.init({ appId: config.appId, autoLogAppEvents: true, xfbml: false, version: config.version });
    ready();
    show("");
  };

  window.setTimeout(function () {
    if (!window.FB) {
      show("Das Facebook-SDK konnte nicht geladen werden. Bitte einen Werbe- oder Tracking-Blocker für diese Seite ausschalten und neu laden.", "error");
    }
  }, 15000);
})();`;
