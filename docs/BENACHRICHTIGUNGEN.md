# Benachrichtigungen: Glocke, Push und E-Mail

Jede Person entscheidet je Ereignis, ob sie in der **Glocke** im CRM, per
**Push-Nachricht** auf Handy oder Rechner und — bei Meta-Leads — per
**E-Mail** informiert wird.

- **Selbst:** *Einstellungen → Profil & Sicherheit → Benachrichtigungen*.
- **Für andere (Administration, Recht `users.manage`):** *Einstellungen →
  Benutzer & Teams → Einstellungen* beim Mitglied. Dort auch Rolle und Team
  sowie, ob die Person schon ein Gerät für Push angemeldet hat.

## Ereignisse

| Ereignis | Glocke | Push | E-Mail | Hinweis |
| --- | --- | --- | --- | --- |
| Neuer eigener Meta-Lead | an | an | aus | Person ist als verantwortlich eingetragen |
| Jeder neue Meta-Lead | aus | aus | aus | auch Leads anderer; Recht `leads.read` |
| Antwort aus der Akquise | an | an | — | Recht `outreach.replies` |
| Aufgabe zugewiesen | an | an | — | |
| Aufgabe fällig | an | aus | — | |
| Zu einem Termin eingeladen | an | aus | — | |
| Deal zugewiesen | an | aus | — | |
| Vorschläge und Hinweise | an | aus | — | z. B. Mailwin, Workflows |
| Import abgeschlossen | an | aus | — | |
| Workflow fehlgeschlagen | an | aus | — | |

Die Spalten zeigen die Voreinstellung. Gespeichert wird nur, was jemand
ändert (`NotificationPreference`); neue Ereignisse bekommen so für alle
sinnvolle Werte. Katalog: `src/lib/notification-events.ts`. Ereignisse, die
die Rolle nicht betreffen, werden nicht angeboten und nicht zugestellt.

**E-Mail bei Meta-Leads:** Die ausführliche Lead-Mail (Kontaktdaten,
Antworten, Kampagne, Knopf zur Akte) geht an die Anmelde-Adresse aller, die
„Neuer eigener Meta-Lead“ (und verantwortlich sind) oder „Jeder neue
Meta-Lead“ per E-Mail eingestellt haben — **zusätzlich** zur Empfängerliste
der Facebook-Seite (*Integrationen → Meta Lead Ads*, gedacht für Adressen
außerhalb des Teams wie ein Sammelpostfach). Wer in beiden steht, bekommt sie
einmal. Die Meta-Seite zeigt, wer sie per Benutzer-Einstellung bekommt.
Für andere Ereignisse gibt es (noch) keine E-Mail.

## Push-Nachrichten

Web Push mit VAPID, ohne Fremddienst:

1. Die Person öffnet *Profil & Sicherheit → Benachrichtigungen* und tippt
   **„Push auf diesem Gerät aktivieren“**. Der Browser fragt um Erlaubnis.
   Das geht nur selbst, auf jedem Gerät einmal; eine Administratorin kann
   festlegen, *worüber* jemand Push bekommt, aber kein Gerät für andere
   anmelden.
2. **iPhone/iPad:** Push gibt es nur für Web-Apps auf dem Home-Bildschirm
   (ab iOS 16.4): in Safari *Teilen → Zum Home-Bildschirm*, das CRM von dort
   öffnen, anmelden, Push aktivieren. Das CRM bringt dafür ein Web-App-Manifest
   mit (`public/manifest.webmanifest`).
3. **„Test-Push senden“** prüft die Zustellung.

Technik:

- `public/sw.js` zeigt die Nachricht und öffnet beim Antippen die passende
  Seite. Kein Offline-Cache.
- Die VAPID-Schlüssel erzeugt der Server beim ersten Bedarf selbst
  (`PlatformSecret`, verschlüsselt mit `ENCRYPTION_KEY`). Feste Schlüssel
  über `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY`. Ändern sich die Schlüssel,
  müssen alle Geräte Push neu aktivieren.
- Angenommen werden nur Adressen der Push-Dienste der Browser-Hersteller
  (Google, Apple, Mozilla, Microsoft) — der Server schickt dorthin Anfragen,
  beliebige Adressen wären ein Einfallstor.
- Meldet der Push-Dienst ein Gerät als abgemeldet (404/410), wird es entfernt.
- Push geht im Hintergrund raus; das auslösende Ereignis wartet nie darauf.

| Datei | Inhalt |
| --- | --- |
| `src/lib/notification-events.ts` | Ereignisse, Gruppen, Voreinstellungen |
| `src/server/services/notifications.ts` | `notify()` nach Einstellung, `notifyWatchers()` für „Jeder neue Meta-Lead“ |
| `src/server/services/notification-preferences.ts` | Einstellungen lesen und speichern, Lead-E-Mail-Empfänger (`metaLeadEmailRecipients`) |
| `src/server/services/push-devices.ts` | Geräte an-/abmelden, Test-Push |
| `src/server/integrations/web-push.ts` | VAPID-Schlüssel, Versand |

## Aktivitäten je Person

*Einstellungen → Benutzer & Teams → „Aktivitäten ansehen“* (Recht
`audit.read`, also Manager und Administration) zeigt, was eine Person im CRM
getan hat, neueste zuerst und nach Tagen gruppiert:

- oben die Zahlen der letzten 30 Tage (Anmeldungen, angelegt, geändert,
  gelöscht, Aufgaben erledigt, Anrufe, E-Mails);
- darunter der Verlauf, wählbar heute, 7, 30, 90 Tage oder alles, mit
  „Mehr laden“: angelegt/geändert/gelöscht mit Namen und Link zum
  Datensatz (bei Änderungen die geänderten Felder), erledigte Aufgaben,
  Anmeldungen, Einstellungen, erfasste Anrufe und gesendete E-Mails.

Quellen: das Audit-Log (`actorId`) und erfasste Aktivitäten (`Activity` mit
`actorId`, Herkunft „von Hand“). Notizen und Termine aus ihren eigenen Masken
stehen schon im Audit-Log und zählen nicht doppelt. Was jemand nur
angesehen hat, wird nicht protokolliert. Dienst:
`src/server/services/member-activity.ts`, Schnittstelle
`GET /api/v1/users/{membershipId}/activity`.
