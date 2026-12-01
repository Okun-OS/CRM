# KI-WhatsApp-Setter – Umsetzung im OKUN CRM

Grundlage ist der [Implementierungsleitfaden](LEITFADEN.md). Dieses Dokument
beschreibt, wo was liegt, wie es betrieben wird und wo die Umsetzung bewusst
vom Leitfaden abweicht. Einrichtung der Anbindungen:
[WhatsApp verbinden](WHATSAPP-VERBINDEN.md) · [Kalender](KALENDER.md).

## Überblick

| Bereich | Ort |
| --- | --- |
| Oberfläche | **Leads → WhatsApp-Setter** (`/leads/setter`), fünf Reiter: Gespräche, Simulation & Training, Abläufe & Automatisierung, Wissen & Inhalte, Einstellungen |
| WhatsApp-Nummer verbinden | Einstellungen → Integrationen → WhatsApp (`/settings/integrations/whatsapp`) |
| Kalender verbinden | Einstellungen → Integrationen → Kalender (`/settings/integrations/calendar`) |
| Definition, Freigabe, Versionen | `src/lib/setter/definition.ts`, `src/server/setter/config.ts` |
| Start, Versandprüfung, Versand, Follow-ups, Übergabe, Opt-out | `src/server/setter/engine.ts` |
| Webhook (Eingang, Status) | `src/app/api/webhooks/whatsapp/route.ts`, `src/server/setter/inbound.ts` |
| KI-Antwort und Schutzregeln | `src/server/setter/ai.ts`, `src/server/setter/reply.ts`, `src/lib/setter/guards.ts` |
| Buchung, Erinnerung, Absage/Umbuchung, No-Show | `src/server/setter/booking.ts`, `src/server/setter/calendar/*` |
| Team-Inbox | `src/server/setter/inbox.ts` |
| Simulation & Training | `src/server/setter/simulation.ts`, `src/lib/setter/simulation.ts` |
| Reaktivierung | `src/server/setter/reactivation.ts` |
| Kennzahlen, Funnel, Wochenbericht, Schwachstellen | `src/server/setter/analytics.ts`, `src/components/setter/analytics/*` |
| Job-Queue | `src/server/jobs/queue.ts` (Tabelle `Job`), abgearbeitet vom Worker in `src/server/services/webhook-worker.ts` |
| API | `/api/v1/setter/*` (Einstellungen, Vorlagen, Inbox, Simulation, Reaktivierung, Kennzahlen) |

## Rechte

| Recht | Rollen | Darf |
| --- | --- | --- |
| `setter.read` | alle ab Nur-Lesen | Setter, Gespräche und Kennzahlen ansehen |
| `whatsapp.send` | ab Vertrieb | Gespräche übernehmen, selbst schreiben, an die KI zurückgeben, zuweisen, schließen |
| `setter.manage` | ab Manager | Entwurf bearbeiten, freigeben, aktivieren/pausieren, Vorlagen, Simulation, Reaktivierung, Verbindungen |

## Ablauf in Kürze

1. **Lead kommt rein** (Meta-Formular, Eingangs-API, im CRM angelegt) → nach 5 Sekunden prüft
   `setter.leadReceived` alle Startbedingungen (§7.1). Jeder Grund, warum nicht gestartet wird,
   steht in der Zeitleiste des Leads.
2. **Erstnachricht** immer als genehmigte Vorlage; vor *jedem* Versand die Prüfung aus §7.2
   (Opt-in, Sperrliste, Kontaktstopp, Fenster, Geschäftszeiten, Nachtruhe 22–7 Uhr, Tageslimit, Not-Aus …).
3. **Antwort des Leads** → Opt-out- und Menschen-Erkennung per Regel, dann KI-Entscheidung,
   dann serverseitige Schutzregeln (§8.4). Nicht freigegebene Aussagen (Preise, Rabatte,
   Garantien …) werden nie gesendet, sondern an einen Menschen übergeben.
4. **Qualifizierung** aus bekannten Antworten (Formular) und im Chat erfassten Angaben; Score,
   Hot Lead, Übergabepunkt.
5. **Termin**: nur wirklich freie Zeiten aus dem verbundenen Kalender, gebucht wird nur ein
   angebotener Slot; Bestätigung, Erinnerung (beim Versand erneut geprüft, ob der Termin noch
   bevorsteht), Absage und Umbuchung im Chat, No-Show-Nachfassen.
6. **Mensch übernimmt** jederzeit: Übernehmen storniert geplante KI-Nachrichten in derselben
   Transaktion; sie werden nie nachgesendet.

## WhatsApp-Einwilligung

Der Setter schreibt nur Leads mit ausdrücklicher Einwilligung an. Erfasst wird sie

- im **Lead-Formular** (Häkchen „WhatsApp-Einwilligung liegt vor“, mit Zeitpunkt und Quelle),
- über die **API** (`POST /api/v1/leads` mit `"whatsappConsent": true` und optional
  `"whatsappConsentText"`; Formularantworten als `"answers": [{ "key": "mitarbeiter", "value": "40" }]`),
- aus **Meta-Lead-Formularen**: eine Frage, deren Schlüssel „whatsapp“ enthält und mit „Ja“
  beantwortet wurde, oder ein angehaktes Einwilligungs-Kästchen, dessen Schlüssel „whatsapp“
  enthält. Alle Formularantworten werden zusätzlich mit Schlüssel am Lead abgelegt; heißt eine
  Qualifizierungsfrage genauso, fragt der Setter sie nicht erneut.

Eine Abmeldung im Chat („STOP“, „keine Nachrichten mehr“ …) setzt Sperrliste und Kontaktstopp
sofort; danach kann auch niemand aus dem Team mehr schreiben.

## KI

- Anthropic Claude über das offizielle SDK (`@anthropic-ai/sdk`), strukturierte Ausgabe als JSON
  nach festem Schema, danach erneute Prüfung mit zod.
- Modell `SETTER_AI_MODEL`, Standard `claude-opus-5-5`, mit `effort: low` (kurze Chat-Antworten,
  kurze Wartezeit).
- **Serverseitige Ausweichmodelle sind eingeschaltet** (Beta `server-side-fallback-2026-07-01`,
  `fallbacks: "default"`): Lehnt der Sicherheitsfilter eine Antwort ab, beantwortet ein
  Ausweichmodell dieselbe Anfrage. Das verwendete Modell steht an jeder Nachricht (`meta.model`).
- **Ohne `ANTHROPIC_API_KEY` oder mit `SETTER_AI_MODE=sandbox`** entscheidet ein fester
  Testmodus; seine Antworten beginnen sichtbar mit „[Testmodus]“.
- In den Prompt gehen nur Gesprächsinhalt, freigegebene Inhalte und Lead-Vorname/Firma –
  keine Tokens, keine Telefonnummern, keine Geheimnisse.

## Testmodus

- **Testverbindung** (Einstellungen → Integrationen → WhatsApp → „Testverbindung anlegen“):
  nichts wird zugestellt, jede Nachricht trägt den Hinweis „Testmodus – keine echte Zustellung“,
  Vorlagen gelten beim Einreichen sofort als genehmigt. Im Reiter „Gespräche“ lassen sich
  eingehende Nachrichten simulieren („Testgespräch starten“, „Eingang simulieren“) – mit
  derselben Verarbeitung wie der echte Webhook.
- **Testkalender**: belegte Zeiten aus den Terminen im CRM, Buchungen ohne externen Termin.
- **Simulation & Training**: vollständig isoliert (keine Nachricht, keine Buchung, kein Lead),
  aber dieselbe KI und dieselben Schutzregeln.

## Umgebungsvariablen

| Variable | Pflicht | Bedeutung |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | für echte KI | Ohne Schlüssel läuft der Testmodus |
| `SETTER_AI_MODEL` | nein | Standard `claude-opus-5-5` |
| `SETTER_AI_MODE` | nein | `sandbox` erzwingt den Testmodus auch mit Schlüssel |
| `SETTER_GLOBAL_STOP` | nein | `1` = Not-Aus: kein Versand, für alle Mandanten |
| `META_APP_ID`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN` | für Live | Meta-App (wie bei Meta Lead Ads) |
| `WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID` | für Live | Konfigurations-ID aus „Facebook Login for Business“ |
| `META_GRAPH_VERSION` | nein | Standard `v27.0` |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | für Google Kalender | siehe [KALENDER.md](KALENDER.md) |
| `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_TENANT` | für Outlook | siehe [KALENDER.md](KALENDER.md) |
| `META_GRAPH_BASE_URL`, `GOOGLE_*_BASE_URL`, `MICROSOFT_*_BASE_URL` | nein | Nur für Tests gegen lokale Nachbauten |

Alle Geheimnisse gehören in die Variablen der Plattform (Railway), nie ins Repository oder in
einen Chat. Zugangsdaten verbundener Nummern und Kalender liegen verschlüsselt
(`ENCRYPTION_KEY`) in der Datenbank und erscheinen weder im Frontend noch in Logs oder Prompts.

## Wiederkehrende Aufgaben

Alles läuft im vorhandenen Worker des Serverprozesses, ohne externen Cron:

| Aufgabe | Takt |
| --- | --- |
| Fällige Setter-Jobs (Start, Versand, Antwort, Follow-ups, Erinnerung, No-Show, Vorlagenstatus) | alle 15 Sekunden |
| Aufräumen hängender Sendungen (> 15 Minuten „wird gesendet“ → fehlgeschlagen, nie nachsenden) | alle 5 Minuten |
| Wochenbericht (montags, je Zeitzone des Setters, einmal je Woche) | stündliche Prüfung |

## Abweichungen vom Leitfaden

| Leitfaden | Umsetzung | Grund |
| --- | --- | --- |
| Kampagnen mit eigenen Überschreibungen | Ein Setter je Arbeitsbereich; Quellen als Auslöser | Das CRM hat (noch) keine Kampagnen-Objekte |
| Row Level Security in der Datenbank | Mandantentrennung in der Anwendung (`scope(ctx)`, jede Abfrage mit `organizationId`), wie im restlichen CRM | Einheitliches Muster im ganzen System; durch Tests abgesichert |
| Angebote und Wissensbasis als eigene Bereiche | Angebot und Wissen stehen in der Setter-Definition (Reiter „Wissen & Inhalte“) | Das CRM hat dafür keine eigenen Bereiche; Änderungen laufen so über Freigabe und Versionen |
| Google-Lead-Formulare | Quelle ist auswählbar, aber nicht angebunden | Keine Google-Ads-Anbindung im CRM |
| Vorlagenstatus per Webhook | Abfrage mit wachsendem Abstand (60 s bis 1 h) und Knopf „Status abfragen“ | wie im Leitfaden als KANN beschrieben |
| Medien (Bilder, Sprachnachrichten) | gehen an einen Menschen | wie im Leitfaden §15 |

## Tests

`tests/setter-rules.test.ts` (reine Logik), `tests/setter-flow.test.ts` (Ablauf gegen echte
Datenbank, Live-Webhook mit Signatur und nachgebauter Graph API), `tests/setter-training.test.ts`
(Simulation, Erkenntnisse, Reaktivierung, Einwilligung), `tests/setter-calendar.test.ts`,
`tests/setter-whatsapp-signup.test.ts`, `tests/setter-analytics.test.ts`. Kein Test ruft echte
Dienste auf.
