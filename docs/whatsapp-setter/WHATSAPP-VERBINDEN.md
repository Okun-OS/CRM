# WhatsApp Business verbinden (Embedded Signup)

Der KI-Setter schreibt über die **eigene WhatsApp-Business-Rufnummer des
Kunden**. Der Kunde verbindet sie selbst über Metas *Embedded Signup*; das CRM
tritt dabei als **Tech Provider** auf. Grundlage: [LEITFADEN.md](LEITFADEN.md)
§11.1, §11.2, §12, §13.1 und §5.3.

- Oberfläche: *Einstellungen → Integrationen → WhatsApp Business*
  (`/settings/integrations/whatsapp`). Ansehen mit dem Recht `setter.read`,
  verbinden, trennen und die Testverbindung anlegen mit `setter.manage`.
- Ohne Meta lässt sich der Setter mit einer **Testverbindung** ausprobieren:
  Nachrichten werden nur simuliert und überall als „Testverbindung – keine
  echte Zustellung“ gekennzeichnet.

## Einrichtung bei Meta (einmalig durch den Betreiber des CRM)

1. Auf <https://developers.facebook.com/apps> eine App vom Typ **Business**
   anlegen und das eigene Business-Portfolio bei Meta **verifizieren** lassen.
2. Das Produkt **WhatsApp** hinzufügen und die App als **Tech Provider**
   registrieren.
3. **Facebook Login for Business → Konfigurationen:** eine Konfiguration
   „WhatsApp Embedded Signup“ anlegen – Zugriffsschlüssel **System-User**,
   Ablauf **Nie**, Assets **WhatsApp-Konten**, Berechtigungen
   `whatsapp_business_management`, `whatsapp_business_messaging` (und
   `business_management`). Die ID der Konfiguration wird
   `WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID`.
4. **Facebook Login for Business → Einstellungen:**
   - „Zulässige Domains für das JavaScript-SDK“: `https://<domain>`
   - „Gültige OAuth-Weiterleitungs-URIs“:
     `https://<domain>/api/integrations/whatsapp/signup`
5. **Webhooks → Objekt „WhatsApp Business Account“:** Rückruf-URL
   `https://<domain>/api/webhooks/whatsapp`, Prüftoken = Wert von
   `META_WEBHOOK_VERIFY_TOKEN`, Feld **`messages`** abonnieren. Die
   Einstellungsseite zeigt die Adresse mit Kopierknopf.
6. Unter *App-Einstellungen → Erweitert* **„App-Geheimnis erforderlich“**
   einschalten – jeder Aufruf des CRM mit dem Token eines Kunden sendet
   `appsecret_proof`.
7. **App-Prüfung (Advanced Access)** für `whatsapp_business_management` und
   `whatsapp_business_messaging` beantragen.
8. Umgebungsvariablen setzen (unten), deployen, mit einer eigenen Testnummer
   verbinden, erst simulieren, dann eine echte Testnachricht an die eigene
   Nummer.

Die Einstellungsseite listet, welche der Variablen fehlen. Solange
`META_APP_ID`, `META_APP_SECRET` oder `WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID`
fehlen, ist „WhatsApp Business verbinden“ gesperrt.

## Umgebungsvariablen

| Variable | Zweck |
|---|---|
| `META_APP_ID` | App-ID: `FB.init`, Code-Tausch, Token-Prüfung |
| `META_APP_SECRET` | App-Geheimcode: Code-Tausch, `debug_token`, `appsecret_proof`, Webhook-Signatur. Ohne ihn ist der Live-Adapter nicht bereit. |
| `WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID` | Konfigurations-ID aus „Facebook Login for Business“ (`FB.login({ config_id })`) |
| `META_WEBHOOK_VERIFY_TOKEN` | Prüftoken der Webhook-Bestätigung (beliebige lange Zeichenfolge) |
| `META_GRAPH_VERSION` | optional, Standard `v27.0` – vor dem Livegang die aktuelle Version prüfen |
| `META_GRAPH_BASE_URL` | nur für Tests gegen einen Nachbau der Graph API |
| `SESSION_SECRET` | signiert den `state` des Signups (ohnehin gesetzt) |
| `ENCRYPTION_KEY` | verschlüsselt Token und PIN (AES-256-GCM, ohnehin gesetzt) |

Keine dieser Werte gehören ins Repository, in Logs oder ins Frontend. Der
Browser bekommt nur App-ID, Konfigurations-ID und Graph-Version.

## Hinweise für Kunden

- **Eigenes Konto, eigene Kosten:** Die Nummer gehört zum
  WhatsApp-Business-Konto (WABA) des Kunden. Meta rechnet direkt mit ihm ab –
  über die Zahlungsmethode im WhatsApp Manager. Vorlagen-Nachrichten kosten je
  nach Kategorie; aktuelle Preise und Regeln vor dem Livegang bei Meta prüfen.
- **Nicht gleichzeitig in der App:** Die Rufnummer darf nicht zugleich in der
  normalen WhatsApp- oder WhatsApp-Business-App genutzt werden.
- **Unternehmensverifizierung:** Ohne sie gelten niedrige Versandgrenzen. Die
  Einstellungsseite zeigt den Stand und weist darauf hin.
- Registriert das CRM die Nummer nicht (z. B. weil dort schon eine
  Zwei-Schritt-PIN gesetzt ist), bleibt die Verbindung bestehen und die Seite
  zeigt den Grund; der Setter kann erst nach erfolgreicher Registrierung senden.

## Ablauf im CRM

**Browser**

1. „WhatsApp Business verbinden“ ruft `GET /api/integrations/whatsapp/signup/start`
   auf. Das erzeugt einen signierten `state` (Mandant, Nutzer, Anbieter
   `whatsapp`, Ablauf nach 60 Minuten; HMAC-SHA256 mit `SESSION_SECRET`) und
   leitet weiter auf
2. `GET /api/integrations/whatsapp/signup?state=…` – eine kleine, eigene
   HTML-Seite. Sie prüft, dass der `state` gültig ist und zur angemeldeten
   Sitzung passt (gleicher Mandant, gleicher Nutzer), und setzt eigene Header:
   - `Content-Security-Policy: default-src 'none'; script-src 'nonce-…' https://connect.facebook.net; style-src 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self' https://*.facebook.com https://connect.facebook.net; frame-src https://*.facebook.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
   - `Cross-Origin-Opener-Policy: same-origin-allow-popups`
   - `Cache-Control: no-store`, `Referrer-Policy: no-referrer`

   Die globale CSP aus `next.config.ts` gilt für diesen einen Pfad nicht:
   Next übernimmt Header eines Route-Handlers nur, wenn die Konfiguration sie
   nicht schon gesetzt hat.
3. Die Seite lädt `https://connect.facebook.net/de_DE/sdk.js`, ruft
   `FB.init({ appId, autoLogAppEvents: true, xfbml: false, version })` und beim
   Klick `FB.login(…, { config_id, response_type: "code", override_default_response_type: true, extras: { setup: {} } })`.
4. Nachrichten (`message`) werden nur von `facebook.com` bzw. `*.facebook.com`
   (https) angenommen. `WA_EMBEDDED_SIGNUP` mit `FINISH…` liefert WABA-ID
   (`waba_id` oder `messaging_account_ids[0]`) und `phone_number_id`;
   `CANCEL` zeigt den Schritt, `ERROR` die Meldung von Meta.
5. Mit dem Code aus dem Callback schickt die Seite nach ca. 600 ms
   `POST /api/integrations/whatsapp/signup` mit `{ code, state, wabaId, phoneNumberId }`
   (Sitzungs-Cookie, Same-Origin, CSRF-Header `x-okun-csrf`) und folgt der
   zurückgegebenen Adresse:
   `/settings/integrations/whatsapp?provider=whatsapp&connect=ok|failed&reason=…`.

**Server** (`completeWhatsAppSignup`, Idempotenzschlüssel = SHA-256 des Codes)

1. `state` prüfen (Signatur, Ablauf) und mit der Sitzung vergleichen.
2. Code reservieren: Merker in `WaWebhookEvent` (Provider `whatsapp_signup`,
   `externalEventId` = SHA-256 des Codes). Ein zweites Einreichen desselben
   Codes geht nicht noch einmal zu Meta, sondern bekommt das frühere Ergebnis.
3. `GET oauth/access_token?client_id&client_secret&code` (ohne `redirect_uri`).
4. `GET debug_token?input_token=…&access_token=<APP_ID>|<APP_SECRET>`: gültig,
   für diese App, `scopes` mit `whatsapp_business_management` und
   `whatsapp_business_messaging`; freigegebene WABAs =
   `granular_scopes[whatsapp_business_management].target_ids`.
5. **Kennungen aus dem Browser sind nicht vertrauenswürdig:** Die WABA-ID muss
   freigegeben sein, die Nummer zu diesem WABA gehören. Fehlen sie, gilt das
   einzige freigegebene WABA bzw. die einzige Nummer – sonst `waba_mismatch`.
6. `GET /<waba>?fields=id,name,currency,account_review_status,business_verification_status`
   und `GET /<waba>/phone_numbers?fields=…` (Seiten werden verfolgt).
7. Gehört die Nummer einem anderen Arbeitsbereich (dort nicht getrennt) →
   `taken`, ohne etwas bei Meta zu ändern. War sie dort getrennt, wird sie
   freigegeben.
8. `POST /<waba>/subscribed_apps`.
9. Nummer nicht `CONNECTED` → `POST /<phone>/register` mit zufälliger
   6-stelliger PIN. Scheitert das, bleibt die Verbindung, und der Grund steht
   in `lastError`.
10. `business_verification_status ≠ verified` → Hinweis auf niedrige
    Versandgrenzen (`businessVerified = false`).
11. Speichern: `WaConnection` (Modus `LIVE`, Status `CONNECTED`,
    `credentialsCipher` = AES-256-GCM von `{accessToken, pin}`), Audit-Eintrag
    `integration.connected`. Token und PIN verlassen den Server nie.

**Gründe in der Rückleitung** (`reason`)

| Grund | Bedeutung |
|---|---|
| `state` | `state` fehlt, ist manipuliert oder abgelaufen |
| `session` | `state` gehört zu einer anderen Person oder einem anderen Arbeitsbereich, oder die Sitzung fehlt |
| `not_configured` | `META_APP_ID`, `META_APP_SECRET` oder `WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID` fehlt |
| `permission` | Berechtigungen fehlen oder kein WABA freigegeben |
| `waba_mismatch` | WABA nicht freigegeben bzw. Nummer gehört nicht zum WABA |
| `exchange` | Austausch mit Meta gescheitert (Code ungültig/abgelaufen, Meta nicht erreichbar …) |
| `taken` | Nummer ist mit einem anderen Arbeitsbereich verbunden |

Abbrüche im Meta-Fenster zeigt die Signup-Seite selbst an.

## Trennen und Testverbindung

- **Trennen** (Live): `DELETE /<waba>/subscribed_apps` (404 gilt als schon
  erledigt; andere Fehler trennen trotzdem, mit Hinweis), Zugangsdaten
  löschen, Status `DISCONNECTED`, `disconnectedAt`. Hängt noch eine andere
  verbundene Nummer am selben WABA, bleibt das Abo bestehen.
- **Testverbindung:** `WaConnection` mit Modus `SANDBOX`, ohne Zugangsdaten
  und ohne `phoneNumberId`. „Testverbindung entfernen“ löscht sie.
- **Welche Verbindung sendet?** `activeWaConnection(organizationId)`: eine
  verbundene Live-Nummer (die zuletzt verbundene), sonst die Testverbindung,
  sonst keine (Sperrgrund `no_connection`). Ob live wirklich gesendet werden
  kann, sagt `liveAdapterReady(connection)` (sonst
  `connection_not_live_ready`).

## Für Entwickler

- Dienst: `src/server/setter/whatsapp/connections.ts` –
  `listWaConnections`, `activeWaConnection`, `waCredentials` (nur Server),
  `createSandboxConnection`, `disconnectWaConnection`,
  `completeWhatsAppSignup`, `liveAdapterReady`, `getWhatsAppSettings`.
- `state`: `src/server/setter/whatsapp/signup-state.ts`; Seite und Header:
  `src/server/setter/whatsapp/signup-page.ts`; App-Aufrufe (`oauth/access_token`,
  `debug_token`): `src/server/setter/whatsapp/app-token.ts`; alle Aufrufe mit
  dem Kunden-Token über `graphRequest` (`graph.ts`).
- API: `GET /api/v1/settings/setter/whatsapp` (Übersicht ohne Geheimnisse),
  `POST …/sandbox`, `DELETE …/<id>`.
- Rate-Limits: Signup-Seite 30, Abschluss 10 Anfragen je Person in 10 Minuten.
- Tests: `tests/setter-whatsapp-signup.test.ts` – Meta Graph ist über
  `fetch`-Stubs nachgebildet (`META_GRAPH_BASE_URL`), kein Test erreicht echte
  Dienste.

## Eigene Nummer direkt verbinden (Unternehmen, dem die App gehört)

Meta lässt das Business-Portfolio, dem die Meta-App gehört, im Embedded Signup
nicht auswählen („This Meta Business Account owns the app“). Dieses
Unternehmen verbindet seine eigene Nummer deshalb unter *Einstellungen →
Integrationen → WhatsApp → „Eigene Nummer direkt verbinden“*:

1. developers.facebook.com → App → WhatsApp → Produktionseinrichtung: eigene
   Rufnummer hinzufügen und per SMS/Anruf bestätigen (nicht mehr in der
   WhatsApp-App nutzen). Verlangt Meta eine 6-stellige PIN, diese im CRM mit
   eintragen.
2. Bei „Nachricht senden“ unter „Von“ die Nummer wählen: darunter stehen
   **Telefonnummer-ID** und **WhatsApp-Unternehmenskonto-ID**.
3. Dauerhaften Zugriffsschlüssel erzeugen („Token generieren“ oder
   Systemnutzer im Business-Manager mit App und WhatsApp-Konto, Ablauf „Nie“,
   Berechtigungen `whatsapp_business_management` und
   `whatsapp_business_messaging`).
4. Die drei Werte im CRM eintragen → „Prüfen und verbinden“.

Das CRM prüft den Schlüssel mit `debug_token` (gültig, für diese App, beide
Berechtigungen, **läuft nicht ab**, ggf. freigegebenes WABA), prüft WABA und
Nummer, abonniert die Webhooks (`subscribed_apps`), registriert die Nummer
falls nötig (mit der angegebenen oder einer zufälligen PIN) und speichert
Schlüssel und PIN nur verschlüsselt — wie beim Embedded Signup
(`connectOwnNumber` in `src/server/setter/whatsapp/connections.ts`, API
`POST /api/v1/settings/setter/whatsapp/own-number`, Recht `setter.manage`).
