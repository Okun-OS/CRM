# Meta Lead Ads: Leads aus Facebook und Instagram automatisch ins CRM

Füllt jemand ein Lead-Formular in einer Facebook- oder Instagram-Anzeige aus,
steht er wenige Sekunden später als Lead im CRM. Die eingestellten Adressen
bekommen eine E-Mail mit Name, Telefon, E-Mail, den Antworten aus dem Formular
und einem Knopf zur Akte.

## Was im CRM passiert

1. Meta meldet die Einsendung an
   `https://<CRM-Adresse>/api/integrations/meta/webhook`. Die Meldung ist mit dem
   App-Geheimnis signiert. Das CRM prüft die Signatur und antwortet sofort.
2. Das CRM holt die Angaben mit dem gespeicherten Seiten-Token ab
   (`GET /{leadgen_id}`) und legt den Lead an:
   - Name, E-Mail, Telefon, Unternehmen und Position aus den Standardfragen
     (`full_name`, `email`, `phone_number` …) und aus eigenen Fragen wie
     „Vollständiger Name“, „Telefonnummer“, „E-Mail-Adresse“, „Vorname“,
     „Firma“ (deutsch und englisch, auch mit „Ihr/Ihre …“ davor). Fragen, die
     nur nach Telefon oder E-Mail *klingen*, zählen nur, wenn die Antwort auch
     wie eine Nummer bzw. Adresse aussieht.
   - Antwortoptionen kommen von Meta als Schlüssel
     (`zeit_im_arbeitsalltag_sparen`); in Notiz und E-Mail stehen sie lesbar
     („Zeit im arbeitsalltag sparen“).
   - Quelle `Meta Lead Ads (Facebook)` bzw. `(Instagram)`, Status „Neu“.
   - Verantwortlich ist die in den Einstellungen gewählte Person, sonst die
     Person, die verbunden hat.
   - Eine Notiz mit allen weiteren Antworten, Formular, Kampagne,
     Anzeigengruppe und Anzeige.
   - Gibt es schon einen Kontakt mit dieser E-Mail-Adresse, wird der Lead
     mit ihm verknüpft.
3. Hat dieselbe Person schon einen **offenen** Lead (gleiche E-Mail, letzte
   90 Tage), entsteht kein zweiter: Die neue Anfrage kommt als Notiz dazu,
   die E-Mail heißt dann „Erneute Anfrage“.
4. Benachrichtigung (Glocke/Push) an die verantwortliche Person und alle mit
   „Jeder neue Meta-Lead“, je nach ihren Benutzer-Einstellungen (siehe
   [BENACHRICHTIGUNGEN.md](BENACHRICHTIGUNGEN.md)). Eine E-Mail an die
   Adressen der Seite und an alle, die die Lead-E-Mail in ihren
   Benutzer-Einstellungen eingeschaltet haben, über Resend bzw. den
   Postausgang des Betriebs (siehe OPERATIONS.md).

**Eigener Abgleich:** Zusätzlich fragt das CRM je Seite alle 5 Minuten selbst
bei Meta nach neuen Einsendungen (`GET /{form-id}/leads` der aktiven
Formulare, seit dem letzten Abgleich mit 15 Minuten Überlappung). So kommen
Leads auch an, wenn Meta keine Webhooks schickt, etwa solange die App im
Entwicklungsmodus ist oder das Abo fehlt. Gefundenes läuft denselben Weg wie
eine Webhook-Meldung, mit Benachrichtigung und E-Mail; Einsendungen, die
älter als 24 Stunden sind, kommen still dazu wie beim Import. Gelöschte
Leads bleiben gelöscht. In den Einstellungen stehen je Seite die letzte
Webhook-Meldung und der letzte Abgleich, dazu **„Jetzt abgleichen“**. Ist kein
E-Mail-Versand eingerichtet, weist die Seite darauf hin.

Meta wiederholt eine Meldung bis zu 36 Stunden. Jede Einsendung wird über
ihre `leadgen_id` genau einmal angelegt. Scheitert das Abholen (Meta nicht
erreichbar, Token abgelaufen), versucht das CRM es automatisch erneut: nach
1, 5, 15 Minuten, 1, 3, 6 und 12 Stunden. Unter *Einstellungen →
Integrationen → Meta Lead Ads* stehen die letzten Einsendungen mit Status,
der Grund eines Fehlers und „Jetzt erneut versuchen“.

## Einrichtung (einmalig, ca. 20 Minuten)

### 1. Meta-App anlegen

1. Auf [developers.facebook.com/apps](https://developers.facebook.com/apps)
   eine neue App anlegen, Typ **Business**, und mit dem Business-Portfolio
   verknüpfen, dem die Facebook-Seite gehört.
2. *App-Einstellungen → Allgemein*: App-ID und App-Geheimcode notieren.
   Dort auch die Adresse der Datenschutzerklärung eintragen.

### 2. Variablen auf Railway

Beim CRM-Dienst unter *Variables* (nicht in einen Chat kopieren):

| Variable | Wert |
| --- | --- |
| `META_APP_ID` | App-ID |
| `META_APP_SECRET` | App-Geheimcode |
| `META_WEBHOOK_VERIFY_TOKEN` | eine selbst gewählte, lange Zeichenfolge |

Railway startet den Dienst danach neu.

### 3. Webhook in der Meta-App

1. In der App das Produkt **Webhooks** hinzufügen.
2. Objekt **Page** wählen, *Callback-URL*:
   `https://crm-production-8f9e.up.railway.app/api/integrations/meta/webhook`
   (steht auch zum Kopieren in den CRM-Einstellungen),
   *Bestätigungs-Token*: der Wert von `META_WEBHOOK_VERIFY_TOKEN`.
3. Das Feld **leadgen** abonnieren.
4. Für echte Leads: App-Prüfung und Unternehmensverifizierung beantragen und
   die App danach auf **Live** stellen (siehe „Zugriff und Prüfung durch
   Meta“). Zum Testen geht es vorher schon im Entwicklungsmodus.

### 4. Seite im CRM verbinden

1. Im [Graph API Explorer](https://developers.facebook.com/tools/explorer/)
   oben die eigene App wählen, *Nutzer-Token* erzeugen und diese
   Berechtigungen erlauben: `leads_retrieval`, `pages_manage_metadata`,
   `pages_show_list`, `pages_read_engagement`, `pages_manage_ads`,
   `ads_management`, bei Seiten in einem Business-Portfolio zusätzlich
   `business_management`. Beim Bestätigen das Portfolio und die
   Facebook-Seite auswählen.
2. Im CRM unter *Einstellungen → Integrationen → Meta Lead Ads* das Token
   einfügen, **Seiten laden**, Seite ankreuzen, **Verbinden**.
   Das CRM tauscht das Token gegen ein dauerhaftes Seiten-Token (läuft nicht
   ab), speichert nur dieses verschlüsselt und abonniert die Seite.
3. Verantwortliche Person und Empfänger der E-Mail wählen, **Test-E-Mail
   senden**.

Die Person, deren Token verwendet wird, braucht auf der Seite die Aufgabe
„Werbeanzeigen erstellen“. Ist im Business-Manager der *Lead-Zugriff*
(Leads Access Manager) eingeschränkt, muss sie dort freigegeben sein.

**„Keine Facebook-Seite erreichbar“:** Das CRM fragt zuerst `me/accounts`.
Ist die Liste leer, versucht es die beim Bestätigen gewählten Seiten
(`debug_token` → `granular_scopes`) und die Seiten der Business-Portfolios
(`me/businesses` → `owned_pages`/`client_pages`) einzeln. Findet es auch so
nichts, nennt die Meldung den Grund, soweit Meta ihn verrät:

- `pages_show_list` fehlt oder wurde abgelehnt;
- `business_management` fehlt (Seite gehört einem Portfolio);
- die Seite ist sichtbar, aber Meta gibt kein Seiten-Token heraus: Die Person
  hat auf der Seite keinen vollen Zugriff;
- sonst: Meta merkt sich die Auswahl vom ersten Bestätigen. Bei Facebook
  unter *Einstellungen → Unternehmensintegrationen* die App entfernen, ein
  neues Token erzeugen und im Fenster Portfolio und Seite auswählen.

Fehlt dem Token eine der Berechtigungen fürs Abholen der Leads, warnt das
CRM schon bei „Seiten laden“.

### 5. Testen

Im Entwicklungsmodus das eigene Formular selbst ausfüllen (Vorschau der
Anzeige), mit einem Konto, das in der App eine Rolle hat. Ist die App live,
geht es auch mit dem
[Lead-Ads-Testtool](https://developers.facebook.com/tools/lead-ads-testing)
(je Formular ein Testlead; vor dem nächsten den alten löschen). Der Lead
erscheint nach wenigen Sekunden in den Einstellungen unter „Zuletzt
eingegangen“ und im CRM, die E-Mail geht an die eingestellten Adressen.

## Bestehende Leads importieren

In den Einstellungen bei der verbundenen Seite: **Bestehende Leads
importieren**. Das CRM holt die Einsendungen aller Lead-Formulare der Seite
(`GET /{form-id}/leads`, seitenweise) und übernimmt jede, die es noch nicht
kennt, über denselben Weg wie live gemeldete Leads, mit drei Unterschieden:

- keine einzelne E-Mail und kein Hinweis je Lead, stattdessen am Ende eine
  Zusammenfassung in der Glocke („12 neu angelegt, 2 zu offenen Leads
  hinzugefügt“);
- der Lead trägt das ursprüngliche Eingangsdatum;
- eine Person mit mehreren Einsendungen wird zu einem Lead zusammengeführt,
  auch über die 90 Tage hinaus.

Zeitraum wählbar (alles, 30 oder 90 Tage, ab Datum). Ein zweiter Import
übernimmt nur, was neu ist, und ergänzt bei schon übernommenen Leads fehlende
Angaben (Name, E-Mail, Telefon, Firma, Position), etwa wenn eine frühere
Version eine eigene Frage nicht erkannt hat. Was schon dasteht, auch von Hand
Eingetragenes, bleibt unverändert; nur der Platzhalter „Unbekannt“ gilt als
leer.

Im CRM gelöschte Leads bleiben beim Import gelöscht (das CRM merkt sich jede
Einsendung, damit nichts doppelt entsteht). Mit dem Haken **„Gelöschte Leads
erneut anlegen“** laufen ihre Einsendungen noch einmal durch und entstehen
neu, mehrere Einsendungen derselben Person wieder an einem Lead. Ohne Haken
nennt das Ergebnis, wie viele wegen Löschung übersprungen wurden. Je Lauf höchstens 5000 Einsendungen. Gibt Meta
die Liste der Formulare nicht heraus, fragt das CRM nach der Formular-ID
(Werbeanzeigenmanager → Formulare). Wie weit zurück Meta Einsendungen über
die Schnittstelle herausgibt, ist in Metas Doku nicht festgelegt.

## Zugriff und Prüfung durch Meta

Laut Metas Doku zu Lead Ads (Stand November 2026):

- **Entwicklungsmodus:** Meta schickt Webhooks nur für Test-Leads und
  Personen mit einer Rolle in der App. Echte Einsendungen kommen dann über
  den eigenen Abgleich (bis zu 5 Minuten Verzögerung); der Abruf mit dem
  Seiten-Token funktionierte im Betrieb auch im Entwicklungsmodus.
- **Echte Leads:** Dafür muss die App **live** sein, und Meta verlangt eine
  **App-Prüfung** für `leads_retrieval` und `pages_manage_ads` sowie die
  **Unternehmensverifizierung** (Handelsregisterauszug o. Ä.). Für die
  Prüfung will Meta eine kurze Bildschirmaufnahme sehen: Seite im CRM
  verbinden, Testlead abschicken, Lead erscheint im CRM.

## Technik

| Datei | Inhalt |
| --- | --- |
| `src/app/api/integrations/meta/webhook/route.ts` | Webhook: Bestätigung (GET), Meldungen mit Signaturprüfung (POST) |
| `src/server/integrations/meta.ts` | Graph API: Token tauschen und prüfen, Seiten (auch aus Portfolios), Abo, Lead abrufen |
| `src/server/services/meta-leads.ts` | Meldung festhalten, eigener Abgleich, Lead anlegen, Dubletten, Benachrichtigung, Wiederholung |
| `src/server/services/meta-settings.ts` | Einstellungen: verbinden, Empfänger, Test-E-Mail, Neuversuch |
| `src/server/integrations/lead-notification-mail.ts` | E-Mail „Neuer Lead“ |
| Tabellen `MetaLeadPage`, `MetaLeadEvent` | verbundene Seiten (Token verschlüsselt) und jede Einsendung genau einmal |

Graph-API-Version: `v27.0`, änderbar mit `META_GRAPH_VERSION`. Jeder Aufruf
geht mit `appsecret_proof`.
