# Betrieb

Diese Anleitung beschreibt, was für einen produktiven Betrieb von OKUN CRM
nötig ist.

---

## 1. Voraussetzungen

- **Node.js 22** oder neuer
- **PostgreSQL 14** oder neuer
- **pnpm** (empfohlen; `corepack enable`)

Die Node-Anforderung ist keine Empfehlung, sondern eine harte Grenze: Prisma 7
verlangt `^20.19 || ^22.12 || >=24.0` und bricht sonst schon beim Installieren
ab. Sie steht deshalb in `package.json` unter `engines` und zusätzlich als `22`
in `.nvmrc`, damit Buildsysteme dieselbe Version wählen.

## 2. Umgebungsvariablen

Vorlage: `.env.example`.

| Variable | Pflicht | Bedeutung |
| --- | --- | --- |
| `DATABASE_URL` | ja | PostgreSQL-Verbindung für Prisma und den pg-Adapter |
| `APP_URL` | ja | Öffentliche Basis-URL; wird für Einladungslinks verwendet |
| `SESSION_SECRET` | ja | Mindestens 16 Zeichen. **Rotation meldet alle Sitzungen ab.** |
| `ENCRYPTION_KEY` | ja | AES-256-GCM-Schlüssel für Integrationsgeheimnisse. **Rotation macht gespeicherte Integrationszugänge unlesbar** – danach neu verbinden. |
| `STORAGE_DRIVER` | nein | Derzeit `local` |
| `STORAGE_LOCAL_PATH` | nein | Ablagepfad für Dateien (Standard `./storage`) |
| `TRUST_PROXY` | nein | `1` nur hinter einem vertrauenswürdigen Proxy: erst dann wird `X-Forwarded-For` ausgewertet |
| `RESEND_API_KEY`, `MAIL_FROM`, `MAIL_FROM_NAME` | nein | Versand von Einladungen über Resend — siehe „Betreiberzugang und Postausgang“ |
| `META_APP_ID`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN` | nein | Meta Lead Ads: Leads aus Facebook-/Instagram-Formularen — siehe [docs/META-LEAD-ADS.md](META-LEAD-ADS.md) |
| `ANTHROPIC_API_KEY`, `SETTER_AI_MODEL`, `SETTER_AI_MODE`, `SETTER_GLOBAL_STOP` | nein | KI-WhatsApp-Setter: ohne Schlüssel läuft er im Testmodus; `SETTER_GLOBAL_STOP=1` stoppt jeden Versand — siehe [docs/whatsapp-setter/UMSETZUNG.md](whatsapp-setter/UMSETZUNG.md) |
| `WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID` | nein | WhatsApp-Nummer per Embedded Signup verbinden — siehe [docs/whatsapp-setter/WHATSAPP-VERBINDEN.md](whatsapp-setter/WHATSAPP-VERBINDEN.md) |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_TENANT` | nein | Kalender für die Terminbuchung des Setters — siehe [docs/whatsapp-setter/KALENDER.md](whatsapp-setter/KALENDER.md) |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | nein | Push-Nachrichten. Ohne Angabe erzeugt der Server die Schlüssel selbst und legt sie verschlüsselt ab — siehe [docs/BENACHRICHTIGUNGEN.md](BENACHRICHTIGUNGEN.md) |
| `NODE_ENV` | ja | `production` im Betrieb (aktiviert HSTS und strengere CSP) |

Schlüssel erzeugen:

```bash
openssl rand -base64 32
```

Geheimnisse gehören in die Secret-Verwaltung der Plattform, nicht ins Repository.
`.env` ist per `.gitignore` ausgeschlossen.

## 3. Deployment

```bash
pnpm install --frozen-lockfile
pnpm db:deploy                  # prisma migrate deploy
pnpm build
pnpm start                      # oder: next start -p $PORT
```

Die Anwendung läuft als Node-Prozess (Server Components, Datei-Uploads und der
pg-Adapter brauchen die Node-Runtime – kein Edge-Deployment).

Hinter einem Reverse Proxy:

- TLS terminieren, HTTP auf HTTPS umleiten.
- `X-Forwarded-For` setzen und `TRUST_PROXY=1` konfigurieren, damit IP-Angaben
  im Audit Log stimmen.
- Upload-Limit mindestens 25 MB zulassen (`client_max_body_size`).

### Build ohne Datenbank

Der Build braucht **keine** Datenbankverbindung. `prisma generate` erzeugt nur
den Client aus dem Schema, und alle Seiten sind serverseitig dynamisch, es wird
also nichts vorgerendert. Entsprechend liest `prisma.config.ts` die
`DATABASE_URL` direkt aus der Umgebung, statt sie beim Laden der Konfiguration
zu erzwingen — sonst scheitert jeder Build in einer Umgebung, in der die
Variable erst zur Laufzeit gesetzt wird.

Damit das trägt, wird der Prisma-Client erst beim ersten Zugriff erzeugt und
nicht beim Import von `src/lib/db.ts`: Beim Sammeln der Seitendaten lädt Next
jeden Route-Handler, und ein beim Import erzeugter Client würde dort eine
Datenbank verlangen, die es in der Bauumgebung nicht gibt.

### Prüfen wie das Buildsystem

Ein Build im Arbeitsverzeichnis beweist wenig: Dort liegen `.env`, ein warmer
`.next`-Cache und Dateien, die vielleicht gar nicht im Repository sind. Vor
einem Deployment deshalb gegen einen frischen Klon prüfen — genau das, was das
Buildsystem auscheckt:

```bash
git clone --depth 1 --branch <branch> <repo-url> /tmp/buildcheck
cd /tmp/buildcheck
pnpm install --frozen-lockfile
env -u DATABASE_URL -u SESSION_SECRET -u ENCRYPTION_KEY pnpm build
```

Dieser Lauf hat vier Fehler gefunden, die lokal unsichtbar waren: eine durch
`.gitignore` nie eingecheckte Quelldatei, die Auswertung der Umgebung beim
Import, eine zu alte Node-Version und die zur Bauzeit von Google Fonts
geladene Schriftart.

Der Build kommt zudem ohne Netzwerk aus: Die Schriftart liegt als woff2 im
Repository (`src/app/fonts/`, SIL Open Font License 1.1) und wird über
`next/font/local` eingebunden. `next/font/google` würde sie bei jedem Build
erneut abrufen.

Zur **Laufzeit** ist die Datenbank zwingend: `DATABASE_URL`, `SESSION_SECRET`
und `ENCRYPTION_KEY` müssen gesetzt sein, sonst bricht der erste Request mit
„Invalid environment configuration" ab (Abschnitt 2).

### Railway

Im Repository liegen `Dockerfile` und `railway.json`. Gebaut wird bewusst mit
dem eigenen Dockerfile und nicht mit Nixpacks: Node-Version, Paketmanager und
Buildschritte stehen damit im Repository und sind dieselben wie lokal geprüft.
Gestartet wird mit `pnpm start:migrate` (`prisma migrate deploy && next start`),
sodass jedes Deployment die Migrationen vorab anwendet. Healthcheck ist
`/login`, weil `/` auf die Anmeldung umleitet (307).

`NODE_ENV` darf dabei ein beliebiger Wert sein: Die Anwendung behandelt alles
außer `development` und `test` als Produktion, statt über ein Etikett zu
scheitern.

Damit das Deployment läuft, im Railway-Projekt:

1. **PostgreSQL-Service hinzufügen** (Add Service → Database → PostgreSQL).
2. Beim CRM-Service unter *Variables* setzen:

   | Variable | Wert |
   | --- | --- |
   | `DATABASE_URL` | **Referenz** auf die Datenbank, wörtlich `${{Postgres.DATABASE_URL}}` — keine abgetippte Verbindung. Ein Wert mit `localhost` ist in einem Container immer falsch: Dort ist `localhost` die Anwendung selbst, die Datenbank läuft als eigener Dienst. Der Start bricht in diesem Fall mit einer erklärenden Meldung ab statt mit einem rohen Prisma-Fehler — unabhängig von `NODE_ENV`, weil Plattformen dort eigene Werte setzen. Wer lokal bewusst gegen localhost starten will, setzt `NODE_ENV=development` oder `ALLOW_LOCALHOST_DB=1`. |
   | `SESSION_SECRET` | `openssl rand -base64 32` — **zwingend**. Fehlt er, startet der Container gar nicht erst; ein späterer Wechsel meldet alle Sitzungen ab. |
   | `ENCRYPTION_KEY` | `openssl rand -base64 32`, ein **anderer** Wert — ebenfalls zwingend. Ein späterer Wechsel macht gespeicherte Integrationsgeheimnisse unlesbar. |
   | `APP_URL` | die öffentliche Domain des Dienstes, z. B. `https://crm.example.com` |
   | `NODE_ENV` | `production` |
   | `TRUST_PROXY` | `1` (Railway terminiert TLS und setzt `X-Forwarded-For`) |

3. **Domain erzeugen:** Unter *Settings → Networking → Generate Service Domain*
   fragt Railway nach dem Zielport. Dort **3000** eintragen — der Port, auf dem
   der Container lauscht (`ENV PORT=3000` im Dockerfile). Gibt die Plattform
   über die Variable `PORT` einen anderen Wert vor, folgt die Anwendung diesem;
   der Startbefehl bindet ausdrücklich an `0.0.0.0` und an `${PORT:-3000}`.
4. **Dateiablage beachten:** Der Container hat kein dauerhaftes Dateisystem.
   Für Uploads ein Railway-Volume einhängen und `STORAGE_LOCAL_PATH` darauf
   zeigen lassen — sonst gehen hochgeladene Dateien bei jedem Deployment
   verloren. Ohne Volume bleibt der Rest des Produkts funktionsfähig.
5. **Kein Autoscaling über eine Instanz hinaus**, solange Rate Limiting im
   Prozessspeicher liegt und die Dateiablage lokal ist (Abschnitt 8).

`prisma` und `dotenv` stehen bewusst in den `dependencies`: Der Startbefehl
ruft die Prisma-CLI auf, und Buildsysteme entfernen `devDependencies` im
Laufzeit-Image.

### Dateiablage

Mit `STORAGE_DRIVER=local` schreibt die Anwendung nach `STORAGE_LOCAL_PATH`.
Bei mehreren Instanzen muss dieses Verzeichnis geteilt werden (NFS o. ä.) oder
ein Objekt-Storage-Treiber ergänzt werden (`src/server/storage/driver.ts`
definiert den Vertrag: `put`, `get`, `remove`).

## 4. Migrationen

- Entwicklung: `pnpm db:migrate` erzeugt und wendet eine Migration an.
- Betrieb: `pnpm db:deploy` wendet ausstehende Migrationen an.
- Migrationen sind versioniert und liegen in `prisma/migrations`.
- Vor jedem Deployment mit Schemaänderung: **Backup einspielen können.**
  Für Rückwärtskompatibilität empfiehlt sich der zweistufige Weg
  (erst additive Migration ausrollen, Code nachziehen, dann aufräumen).
- Bestehende Daten werden nie ungeprüft gelöscht; destruktive Schritte gehören
  in eine eigene, dokumentierte Migration.

## 5. Wiederkehrende Aufgaben

| Aufgabe | Wer | Takt |
| --- | --- | --- |
| Webhook-Zustellung und -Wiederholungen | Zustell-Worker im Serverprozess (`src/server/services/webhook-worker.ts`, gestartet in `src/instrumentation.ts`) | alle 15 Sekunden, automatisch |
| Aufräumen (abgelaufene `Idempotency-Key`s, Aufrufprotokolle > 30 Tage) | derselbe Worker | stündlich, automatisch |
| WhatsApp-Setter: fällige Jobs (Start, Versand, Antworten, Follow-ups, Erinnerungen) | derselbe Worker (Tabelle `Job`) | alle 15 Sekunden, automatisch |
| WhatsApp-Setter: hängende Sendungen aufräumen, Wochenbericht | derselbe Worker | alle 5 Minuten bzw. stündliche Prüfung |
| Durchlauf des aktiven CRM | externer Scheduler: `POST /api/v1/scheduler/run` | alle 15 Minuten |

Der Zustell-Worker braucht keinen externen Cron. Er reserviert jede Zustellung
vor dem Senden, mehrere Instanzen verschicken also nichts doppelt. Abschalten
lässt er sich mit `WEBHOOK_WORKER=off` (etwa für eine reine Lese-Instanz).
Normale Webhooks werden bis zu fünfmal versucht, Webhooks an Mailwin mit
wachsendem Abstand bis zu 24 Stunden (siehe `docs/MAILWIN.md`).

Der Durchlauf des aktiven CRM prüft fällige nächste Aktionen, erkennt
Stagnation und führt geplante Automationen aus. Er wird mit einem API-Key mit
dem Scope `scheduler:run` aufgerufen (Einstellungen → API-Keys) und gilt immer
genau für die Organisation dieses Schlüssels — bei mehreren Mandanten also ein
Schlüssel und ein Job je Organisation:

```bash
curl -sS -X POST "$APP_URL/api/v1/scheduler/run" \
  -H "Authorization: Bearer $OKUN_SCHEDULER_KEY"
```

Der Aufruf ist gefahrlos wiederholbar: Jede Automation wird vor der Ausführung
beansprucht, und der Abgleich ist idempotent. Ohne diesen Job reagiert das
System weiterhin auf Ereignisse, aber nicht auf reinen Zeitablauf — Fristen
und Stagnation bleiben dann liegen.

### Einmalig: Bestandsdaten nachziehen

Datensätze, die vor der Next Action Engine angelegt wurden, tragen noch keinen
operativen Zustand. Ein Durchlauf holt das nach:

```bash
DATABASE_URL=… pnpm backfill:active-crm
```

Das Skript gleicht ausschließlich ab — es führt keine Automation aus und
versendet nichts. Es ist gefahrlos wiederholbar.

### Betreiberzugang und Postausgang

Der erste Betreiberzugang entsteht über die Konsole — siehe
[docs/PLATFORM.md](PLATFORM.md).

**Einladungen per E-Mail** gehen über den Postausgang des Betriebs: die
Einladung eines neuen Kunden aus dem Backoffice ebenso wie die Einladung eines
Teammitglieds unter *Einstellungen → Benutzer & Teams*. Empfohlen ist
**Resend**:

1. In [resend.com](https://resend.com) unter *Domains* die Absenderdomain
   anlegen (z. B. `okun-systems.com`) und die angezeigten DNS-Einträge
   (SPF/DKIM) beim Domain-Anbieter setzen, bis Resend sie als *Verified* zeigt.
2. Unter *API Keys* einen Schlüssel mit Berechtigung *Sending access* erzeugen.
3. Auf Railway beim CRM-Dienst unter *Variables* setzen — danach startet der
   Dienst neu:

| Variable | Bedeutung |
| --- | --- |
| `RESEND_API_KEY` | Schlüssel aus Resend (`re_…`) |
| `MAIL_FROM` | Absenderadresse auf der bestätigten Domain, z. B. `einladung@okun-systems.com` |
| `MAIL_FROM_NAME` | Optionaler Absendername, Standard „OKUN CRM“ |

Antworten auf eine Team-Einladung gehen an die Person, die eingeladen hat.
Statt Resend geht auch ein beliebiger SMTP-Postausgang (`SMTP_HOST`,
`SMTP_PORT` — Standard 587, 465 für implizites TLS mit `SMTP_SECURE=1` —,
`SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`, `SMTP_FROM_NAME`); ist
`RESEND_API_KEY` gesetzt, hat Resend Vorrang.

Ohne Postausgang funktioniert alles unverändert — der Einladungslink wird dann
angezeigt statt verschickt; Team-Einladungen gehen notfalls über den
Postausgang, den die Organisation selbst unter *Integrationen* verbunden hat.
Schlägt der Versand fehl (etwa wegen einer nicht bestätigten Domain), nennt
die Oberfläche den Grund und zeigt den Link zum Weitergeben.

### Anmelde-E-Mail eines Kontos ändern

Die Oberfläche kann das bewusst nicht: Die E-Mail ist die Anmeldeidentität,
und ohne Bestätigungsmail wäre eine Selbstbedienung ein Weg zur
Kontoübernahme. Für den Betrieb — etwa den ersten Administrator auf eine
echte Adresse umstellen — gibt es ein Skript. Auf Railway im Reiter
*Console* des CRM-Dienstes:

```bash
pnpm admin:set-email alt@beispiel.de kontakt@example.com
```

Es prüft, ob die neue Adresse frei ist, schreibt einen Audit-Eintrag in jede
Organisation des Kontos und beendet alle Sitzungen — danach ist eine
Neuanmeldung mit der neuen Adresse und dem **bisherigen Passwort** nötig.
Existiert die alte Adresse nicht, listet das Skript die vorhandenen Konten.

### Passwort vergessen oder Konto gesperrt

Das CRM verschickt keine E-Mails, ein „Passwort vergessen“ per Link gibt es
deshalb nicht. Auf Railway im Reiter *Console* des CRM-Dienstes:

```bash
pnpm admin:set-password kontakt@example.com      # neues Zufallspasswort
pnpm admin:unlock       kontakt@example.com      # nur entsperren, Passwort bleibt
```

`admin:set-password` zeigt das neue Passwort genau einmal in der Konsole, hebt
eine Sperre auf, meldet alle Sitzungen des Kontos ab und schreibt einen
Audit-Eintrag (bei Betreibern zusätzlich ins Betreiber-Protokoll). Danach
anmelden und unter *Profil & Sicherheit* ein eigenes Passwort setzen. Ein
eigenes Passwort lässt sich als zweites Argument übergeben
(`"EigenesPasswort2026"`), landet dann aber im Befehlsverlauf der Konsole.
Ist die Adresse unbekannt, listet das Skript die vorhandenen Konten.

**Wann gesperrt wird:** 10 falsche Passwörter innerhalb von 15 Minuten sperren
das Konto für 15 Minuten. Ältere Fehlversuche verfallen, nach Ablauf der Sperre
beginnt die Zählung neu. Ab drei verbleibenden Versuchen warnt die Anmeldung,
die Sperrmeldung nennt die Restzeit. Beides lautet für unbekannte Adressen
gleich — die Anmeldung verrät weiterhin nicht, ob es ein Konto gibt.

## 6. Backups

- **Datenbank**: regelmäßige Dumps (`pg_dump`), Wiederherstellung testen.
- **Dateien**: `STORAGE_LOCAL_PATH` mitsichern – Datenbank und Dateien gehören
  zum selben Wiederherstellungspunkt.

## 7. Betriebskennzahlen

Unter **Einstellungen → System** stehen aktive Workflows, fehlgeschlagene
Ausführungen und der Zustand der Webhook-Zustellung. Anwendungsseitige Logs
werden als eine JSON-Zeile je Ereignis ausgegeben (`src/lib/logger.ts`);
Passwörter, Tokens und Secrets werden dabei redigiert.

## 8. Skalierung

Der Prozess ist zustandslos bis auf zwei Punkte:

1. **Rate Limiting** liegt im Prozessspeicher. Bei mehreren Instanzen ist die
   Begrenzung pro Instanz wirksam; für eine gemeinsame Zählung ist
   `consumeRateLimit` auf einen geteilten Speicher umzustellen.
2. **Dateiablage** siehe oben.

Sitzungen liegen in der Datenbank und funktionieren über Instanzen hinweg.

## 9. Tests im CI

```bash
pnpm lint
pnpm typecheck
pnpm test          # benötigt eine PostgreSQL-Instanz (TEST_DATABASE_URL)
pnpm build
pnpm test:e2e      # startet den gebauten Server selbst (E2E_DATABASE_URL)
```

Für eine lokale Datenbank inklusive Test- und E2E-Datenbank:

```bash
./scripts/dev-db.sh
```

Die Testdatenbanken müssen leer angelegt werden können; Migrationen werden von
den Suiten selbst angewendet.
