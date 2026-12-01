# Kalender für den WhatsApp-Setter

Ergänzung zu [LEITFADEN.md](LEITFADEN.md) §11.3–11.5, §12 und §13.2/13.3: wie die Kalender-Anbindung im CRM umgesetzt ist und was der Betreiber einmalig einrichtet.

## Überblick

- **Einstellungsseite:** *Einstellungen → Integrationen → Kalender für Terminbuchungen* (`/settings/integrations/calendar`). Lesen mit `setter.read`; Verbinden, Kalender wählen, Testkalender anlegen und Trennen mit `setter.manage`.
- **Anbieter:** Google Kalender, Outlook / Microsoft 365 (Microsoft Graph) und der **Testkalender** („Testkalender – kein echter Termin“). Alle drei setzen dieselbe Schnittstelle um (`src/server/setter/calendar/types.ts`: `freeBusy`, `createEvent`, `cancelEvent`).
- **Einstieg für die Buchung:** `calendarProviderFor(organizationId, connectionId)` aus `src/server/setter/calendar/providers.ts` liefert `{ provider, ctx, connection }` oder wirft `CalendarError("not_configured")`, wenn die Verbindung nicht zum Mandanten gehört, nicht verbunden ist, kein Kalender gewählt ist oder die App auf dem Server nicht eingerichtet ist.
- **Fehler:** `CalendarError` mit `code` (`calendar_unavailable`, `token_invalid`, `permission`, `not_configured`, `http_<status>`), `retryable` (429, 5xx, Netzwerk/Zeitüberschreitung) und `httpStatus`.
- **Idempotenz:** Google-Termin-ID `okn` + die ersten 40 Hex-Zeichen von SHA-256(Buchungsschlüssel); Microsoft `transactionId` = SHA-256(Buchungsschlüssel) im UUID-Format; Testkalender `sandbox_` + 24 Hex-Zeichen. Eine Wiederholung erzeugt nie einen zweiten Termin.

## Sicherheit (Leitfaden §12)

- Gespeichert wird **nur der Refresh-Token**, AES-256-GCM-verschlüsselt in `CalendarConnection.credentialsCipher`. Zugriffstokens leben nur im Speicher des Prozesses, bis kurz vor ihrem Ablauf.
- Microsoft gibt bei jeder Erneuerung einen neuen Refresh-Token aus; er wird sofort verschlüsselt gespeichert (eigener Schreibvorgang, nur solange die Verbindung nicht getrennt ist).
- Lehnt der Anbieter den Refresh-Token ab, wird die Verbindung als „Fehler – bitte neu verbinden“ markiert.
- Der OAuth-`state` ist mit einem HMAC aus `SESSION_SECRET` signiert und an Organisation, Nutzer, Anbieter und eine Ablaufzeit von 10 Minuten gebunden; der Rückruf prüft ihn gegen die angemeldete Sitzung.
- Tokens erscheinen nie in Adressen, Logs, API-Antworten oder im Audit-Log. `@odata.nextLink` wird nur zur Graph-Adresse selbst verfolgt.
- Beim Trennen werden die Zugangsdaten gelöscht (Status „getrennt“). Bei Google wird der Zugriff bewusst nicht widerrufen: Das träfe alle Verbindungen desselben Google-Kontos, auch in anderen Arbeitsbereichen. Wer den Zugriff ganz entziehen will, tut das im Google-Konto unter *Sicherheit → Drittanbieter-Apps* bzw. bei Microsoft unter *Meine Apps*.

## Einrichtung Google Kalender (§13.2)

1. In der [Google Cloud Console](https://console.cloud.google.com/) ein Projekt wählen und die **Google Calendar API** aktivieren.
2. *APIs & Dienste → OAuth-Zustimmungsbildschirm:* App-Name, Support-Adresse und Domain eintragen; die Bereiche `https://www.googleapis.com/auth/calendar.readonly` und `https://www.googleapis.com/auth/calendar.events` hinzufügen. Beide sind „sensibel“ – vor dem Livegang die **App-Bestätigung** bei Google beantragen (bis dahin nur Testnutzer).
3. *APIs & Dienste → Anmeldedaten → OAuth-Client-ID erstellen:* Typ **Webanwendung**, autorisierte Weiterleitungs-URI:
   `https://<domain>/api/integrations/google_calendar/callback`
4. Client-ID und Clientschlüssel auf Railway als `GOOGLE_OAUTH_CLIENT_ID` und `GOOGLE_OAUTH_CLIENT_SECRET` eintragen, neu deployen.
5. Im CRM „Google Kalender verbinden“ klicken, alle Häkchen setzen, danach den Kalender wählen (vorgewählt ist der Hauptkalender).

Die Anmeldung fragt `access_type=offline&prompt=consent` an, damit Google einen Refresh-Token ausgibt. Fehlt eine der beiden Berechtigungen, bricht das CRM mit „Bitte erneut anmelden und alle Häkchen setzen“ ab.

## Einrichtung Outlook / Microsoft 365 (§13.3)

1. Im [Microsoft Entra Admin Center](https://entra.microsoft.com/) unter *App-Registrierungen → Neue Registrierung* anlegen; unterstützte Kontotypen: **Konten in allen Organisationsverzeichnissen und persönliche Microsoft-Konten**.
2. Umleitungs-URI, Plattform **Web**:
   `https://<domain>/api/integrations/microsoft_calendar/callback`
3. *Zertifikate & Geheimnisse:* einen geheimen Clientschlüssel erzeugen (Ablaufdatum notieren!).
4. *API-Berechtigungen → Microsoft Graph → Delegiert:* `Calendars.ReadWrite`, `User.Read`, `offline_access`.
5. *Branding & Eigenschaften:* **Herausgeberüberprüfung** durchführen, damit Kunden der App ohne Warnhinweis zustimmen können.
6. Anwendungs-ID (Client-ID) und Schlüssel auf Railway als `MICROSOFT_CLIENT_ID` und `MICROSOFT_CLIENT_SECRET` eintragen, neu deployen.
7. Im CRM „Outlook / Microsoft 365 verbinden“ klicken; vorgewählt ist der Standardkalender.

## Umgebungsvariablen

| Variable | Pflicht | Zweck |
|---|---|---|
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | für Google | OAuth-Client (Webanwendung) |
| `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET` | für Outlook | App-Registrierung |
| `MICROSOFT_TENANT` | nein | Standard `common` (alle Organisationen und persönliche Konten); sonst Mandanten-ID oder `organizations` |
| `APP_URL` | ja | Öffentliche Adresse; daraus entstehen die Weiterleitungs-URIs (müssen exakt so beim Anbieter eingetragen sein) |
| `SESSION_SECRET` | ja | Signatur des OAuth-`state` |
| `ENCRYPTION_KEY` | ja | Verschlüsselung der Refresh-Tokens |
| `GOOGLE_OAUTH_BASE_URL`, `GOOGLE_AUTHORIZE_BASE_URL`, `GOOGLE_CALENDAR_BASE_URL`, `MICROSOFT_LOGIN_BASE_URL`, `MICROSOFT_GRAPH_BASE_URL` | nein | Nur für Tests gegen lokale Nachbauten; ohne Angabe die echten Dienste |

Fehlen Variablen, zeigt die Einstellungsseite, welche, und die Verbinden-Knöpfe bleiben gesperrt.

## Schnittstellen im CRM

| Methode | Pfad | Recht | Zweck |
|---|---|---|---|
| GET | `/api/integrations/google_calendar/start` · `/api/integrations/microsoft_calendar/start` | `setter.manage` | Weiterleitung zur Anmeldung beim Anbieter |
| GET | `/api/integrations/google_calendar/callback` · `/api/integrations/microsoft_calendar/callback` | `setter.manage` | Rückruf; danach `/settings/integrations/calendar?connect=ok` bzw. `?connect=failed&reason=<grund>` |
| GET | `/api/v1/settings/setter/calendars` | `setter.read` | Verbindungen (ohne Zugangsdaten) und Stand der Einrichtung |
| POST | `/api/v1/settings/setter/calendars/sandbox` | `setter.manage` | Testkalender anlegen |
| GET | `/api/v1/settings/setter/calendars/<id>/calendars` | `setter.read` | Beschreibbare Kalender des Kontos |
| POST | `/api/v1/settings/setter/calendars/<id>/select` | `setter.manage` | Kalender wählen (`{ calendarId }`) |
| DELETE | `/api/v1/settings/setter/calendars/<id>` | `setter.manage` | Trennen |

Gründe bei `connect=failed`: `cancelled` (Abbruch), `state` (ungültig/abgelaufen), `session` (andere Sitzung), `permission`, `not_configured`, `scopes`, `token_exchange`, `no_refresh_token`, `no_calendar`, `provider_error`, `rate_limited`.

## Tests

`tests/setter-calendar.test.ts` bildet Google und Microsoft lokal nach (`fetch` gestubbt, keine echten Aufrufe): freeBusy, Anlegen mit deterministischer ID, 409 → vorhandener bzw. wiederhergestellter Termin, Absagen mit 404/410, Token-Rotation verschlüsselt gespeichert, `calendarView` mit Seiten und Filtern, `transactionId` im UUID-Format, Testkalender aus Terminen, OAuth-Rückruf speichert nur den verschlüsselten Refresh-Token, manipulierter `state` wird abgelehnt, Rechte und Mandantentrennung.
