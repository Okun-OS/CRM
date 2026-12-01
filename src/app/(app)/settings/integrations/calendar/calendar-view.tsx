"use client";

import * as React from "react";
import { AlertTriangle, CalendarDays, CheckCircle2, Copy, FlaskConical, Trash2, X, XCircle } from "lucide-react";
import { api, ApiError } from "@/lib/api-client";
import { formatDateTime as formatDateTimeNow } from "@/lib/format";
import { useHydrated } from "@/components/ui/use-hydrated";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Field, Select } from "@/components/ui/field";
import { EmptyState } from "@/components/ui/empty-state";
import { ConfirmDialog } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";

type ProviderKind = "GOOGLE" | "MICROSOFT" | "SANDBOX";

type Connection = {
  id: string;
  provider: ProviderKind;
  providerLabel: string;
  status: "CONNECTED" | "DISCONNECTED" | "ERROR";
  isSandbox: boolean;
  accountLabel: string | null;
  calendarId: string | null;
  calendarName: string | null;
  connectedAt: string | null;
  connectedByName: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
};

type Settings = {
  connections: Connection[];
  setup: {
    google: { missing: string[]; redirectUri: string };
    microsoft: { missing: string[]; redirectUri: string; tenant: string };
  };
  sandboxNote: string;
};

type CalendarChoice = { id: string; name: string; label: string; primary: boolean };

type ConnectResult = { connect: "ok" | "failed"; reason: string | null; provider: string | null };

const START_URLS: Record<"GOOGLE" | "MICROSOFT", string> = {
  GOOGLE: "/api/integrations/google_calendar/start",
  MICROSOFT: "/api/integrations/microsoft_calendar/start",
};

const PROVIDER_NAMES: Record<string, string> = {
  google_calendar: "Google Kalender",
  microsoft_calendar: "Outlook / Microsoft 365",
};

/** Gründe aus `?connect=failed&reason=…` (siehe server/setter/calendar/oauth.ts). */
const FAILURE_REASONS: Record<string, string> = {
  cancelled: "Die Anmeldung wurde abgebrochen. Es wurde nichts verbunden.",
  state: "Der Anmeldevorgang ist abgelaufen oder ungültig. Bitte erneut auf „verbinden“ klicken.",
  session: "Die Anmeldung passt nicht zu Ihrer aktuellen Sitzung. Bitte im CRM angemeldet bleiben und erneut verbinden.",
  permission: "Zum Verbinden fehlt Ihnen das Recht, den Setter zu verwalten.",
  not_configured: "Auf dem Server fehlen die Zugangsdaten der App. Was zu tun ist, steht unten unter „Einrichtung auf dem Server“.",
  scopes: "Es wurden nicht alle Berechtigungen erteilt. Bitte erneut anmelden und alle Häkchen setzen.",
  token_exchange: "Der Anbieter hat die Anmeldung nicht bestätigt. Bitte erneut versuchen.",
  no_refresh_token: "Der Anbieter hat keinen dauerhaften Zugriff erteilt. Bitte erneut verbinden und dem Zugriff zustimmen.",
  no_calendar: "In diesem Konto gibt es keinen Kalender, in den Termine eingetragen werden dürfen.",
  provider_error: "Der Anbieter hat einen Fehler gemeldet. Bitte später erneut versuchen.",
  rate_limited: "Zu viele Versuche in kurzer Zeit. Bitte in einigen Minuten erneut versuchen.",
};

export function CalendarView({ initial, canManage, result }: { initial: Settings; canManage: boolean; result: ConnectResult | null }) {
  const toast = useToast();
  const [settings, setSettings] = React.useState(initial);
  const [banner, setBanner] = React.useState(result);
  const [creatingSandbox, setCreatingSandbox] = React.useState(false);

  // Das Ergebnis nur einmal zeigen: nach dem Laden die Parameter aus der Adresse nehmen.
  React.useEffect(() => {
    if (result) window.history.replaceState(null, "", window.location.pathname);
  }, [result]);

  const reload = React.useCallback(async () => {
    setSettings(await api.get<Settings>("/api/v1/settings/setter/calendars"));
  }, []);

  async function createSandbox() {
    setCreatingSandbox(true);
    try {
      const created = await api.post<{ id: string; created: boolean }>("/api/v1/settings/setter/calendars/sandbox", {});
      toast.success(created.created ? "Testkalender angelegt" : "Testkalender ist bereits angelegt", settings.sandboxNote);
      await reload();
    } catch (cause) {
      toast.error(cause instanceof ApiError ? cause.message : "Der Testkalender konnte nicht angelegt werden.");
    } finally {
      setCreatingSandbox(false);
    }
  }

  const googleReady = settings.setup.google.missing.length === 0;
  const microsoftReady = settings.setup.microsoft.missing.length === 0;

  return (
    <div className="space-y-5">
      {banner ? <ResultBanner result={banner} onClose={() => setBanner(null)} /> : null}

      <Card>
        <CardHeader
          title="Kalender verbinden"
          description="Der Setter bietet Leads nur Zeiten an, die in diesem Kalender frei sind, prüft direkt vor der Buchung noch einmal und trägt den Termin mit Einladung an den Lead ein. Gespeichert wird nur ein verschlüsselter Zugriffsschlüssel – nie Ihr Passwort."
        />
        <CardBody className="space-y-3">
          <div className="flex flex-wrap gap-2">
            <Button
              variant="primary"
              icon={<CalendarDays className="h-4 w-4" />}
              disabled={!canManage || !googleReady}
              onClick={() => window.location.assign(START_URLS.GOOGLE)}
            >
              Google Kalender verbinden
            </Button>
            <Button
              variant="primary"
              icon={<CalendarDays className="h-4 w-4" />}
              disabled={!canManage || !microsoftReady}
              onClick={() => window.location.assign(START_URLS.MICROSOFT)}
            >
              Outlook / Microsoft 365 verbinden
            </Button>
            <Button
              icon={<FlaskConical className="h-4 w-4" />}
              disabled={!canManage}
              loading={creatingSandbox}
              onClick={() => void createSandbox()}
            >
              Testkalender anlegen
            </Button>
          </div>
          {!googleReady || !microsoftReady ? (
            <p className="rounded-md bg-warning-50 px-3 py-2 text-xs text-warning-800">
              {!googleReady && !microsoftReady
                ? "Google Kalender und Outlook sind auf dem Server noch nicht eingerichtet."
                : !googleReady
                  ? "Google Kalender ist auf dem Server noch nicht eingerichtet."
                  : "Outlook / Microsoft 365 ist auf dem Server noch nicht eingerichtet."}{" "}
              Es fehlen auf Railway (Dienst → Variables):{" "}
              {[...settings.setup.google.missing, ...settings.setup.microsoft.missing].map((name, index) => (
                <React.Fragment key={name}>
                  {index > 0 ? ", " : null}
                  <code className="font-mono">{name}</code>
                </React.Fragment>
              ))}
              . Details unten unter „Einrichtung auf dem Server“.
            </p>
          ) : null}
          <p className="text-xs text-ink-500">
            Der <strong>Testkalender</strong> bucht keine echten Termine: Er dient zum Ausprobieren und ist überall als „{settings.sandboxNote}“
            gekennzeichnet. Welche Verbindung der Setter nutzt, legen Sie in den Setter-Einstellungen unter Terminbuchung fest.
          </p>
          {!canManage ? (
            <p className="text-xs text-ink-500">Verbinden, Kalender wählen und Trennen dürfen nur Personen, die den Setter verwalten.</p>
          ) : null}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Verbundene Kalender" />
        {settings.connections.length === 0 ? (
          <EmptyState
            compact
            icon={<CalendarDays className="h-5 w-5" />}
            title="Noch kein Kalender verbunden"
            description="Ohne Kalender kann der Setter keine Termine buchen. Verbinden Sie Google Kalender oder Outlook – oder legen Sie zum Ausprobieren einen Testkalender an."
          />
        ) : (
          <CardBody className="space-y-3">
            {settings.connections.map((connection) => (
              <ConnectionRow key={connection.id} connection={connection} canManage={canManage} sandboxNote={settings.sandboxNote} onChanged={reload} />
            ))}
          </CardBody>
        )}
      </Card>

      <SetupCard setup={settings.setup} />
    </div>
  );
}

function ResultBanner({ result, onClose }: { result: ConnectResult; onClose: () => void }) {
  const name = (result.provider && PROVIDER_NAMES[result.provider]) || "Kalender";
  const ok = result.connect === "ok";
  return (
    <div
      role="status"
      className={`flex items-start gap-3 rounded-lg border px-4 py-3 text-sm ${ok ? "border-success-500/30 bg-success-50 text-success-700" : "border-danger-500/30 bg-danger-50 text-danger-700"}`}
    >
      {ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0" />}
      <div className="min-w-0 flex-1">
        <p className="font-medium">{ok ? `${name} ist verbunden.` : `${name} wurde nicht verbunden.`}</p>
        <p className="mt-0.5 text-xs">
          {ok
            ? "Bitte prüfen Sie unten, ob der richtige Kalender gewählt ist."
            : FAILURE_REASONS[result.reason ?? ""] ?? "Die Verbindung ist fehlgeschlagen. Bitte erneut versuchen."}
        </p>
      </div>
      <button type="button" onClick={onClose} className="rounded p-0.5 opacity-70 transition-opacity hover:opacity-100" aria-label="Schließen">
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

function ConnectionRow({
  connection,
  canManage,
  sandboxNote,
  onChanged,
}: {
  connection: Connection;
  canManage: boolean;
  sandboxNote: string;
  onChanged: () => Promise<void>;
}) {
  const hydrated = useHydrated();
  const toast = useToast();
  const [removing, setRemoving] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  async function disconnect() {
    setBusy(true);
    try {
      await api.delete(`/api/v1/settings/setter/calendars/${connection.id}`);
      toast.success("Getrennt", connection.accountLabel ?? connection.providerLabel);
      setRemoving(false);
      await onChanged();
    } catch (cause) {
      toast.error(cause instanceof ApiError ? cause.message : "Trennen fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-lg border border-ink-200 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-ink-900">
            {connection.providerLabel}
            {connection.isSandbox ? (
              <Badge tone="warning">
                <FlaskConical className="h-3 w-3" />
                {sandboxNote}
              </Badge>
            ) : null}
            {connection.status === "CONNECTED" ? (
              <Badge tone="success" dot>Verbunden</Badge>
            ) : (
              <Badge tone="danger" dot>Fehler – bitte neu verbinden</Badge>
            )}
          </p>
          <p className="mt-0.5 text-xs text-ink-600">
            {connection.isSandbox ? "Keine echten Termine, keine Einladungen." : `Konto: ${connection.accountLabel ?? "unbekannt"}`}
          </p>
          {connection.connectedAt ? (
            <p className="mt-0.5 text-2xs text-ink-500">
              Verbunden {hydrated ? formatDateTimeNow(connection.connectedAt) : ""}
              {connection.connectedByName ? ` von ${connection.connectedByName}` : ""}
            </p>
          ) : null}
        </div>
        {canManage ? (
          <div className="flex gap-1.5">
            {connection.status === "ERROR" && !connection.isSandbox ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => window.location.assign(START_URLS[connection.provider === "GOOGLE" ? "GOOGLE" : "MICROSOFT"])}
              >
                Neu verbinden
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setRemoving(true)}>
              Trennen
            </Button>
          </div>
        ) : null}
      </div>

      {connection.lastError ? (
        <p className="mt-2 rounded-md bg-danger-50 px-3 py-2 text-xs text-danger-700">
          {connection.lastError}
          {connection.lastErrorAt && hydrated ? <span className="block text-2xs opacity-75">{formatDateTimeNow(connection.lastErrorAt)}</span> : null}
        </p>
      ) : null}

      <div className="mt-3 max-w-md">
        {connection.isSandbox ? (
          <Field label="Kalender">
            <p className="text-sm text-ink-800">{sandboxNote}</p>
          </Field>
        ) : (
          <CalendarPicker connection={connection} canManage={canManage} onChanged={onChanged} />
        )}
      </div>

      <ConfirmDialog
        open={removing}
        onClose={() => setRemoving(false)}
        onConfirm={() => void disconnect()}
        loading={busy}
        title="Kalender trennen?"
        description={`Der Setter kann danach nicht mehr in „${connection.calendarName ?? connection.providerLabel}“ buchen. Bereits gebuchte Termine bleiben im Kalender und im CRM bestehen. Die gespeicherten Zugangsdaten werden gelöscht.`}
        confirmLabel="Trennen"
      />
    </div>
  );
}

/** Auswahl des Kalenders, in den gebucht wird — nur solche, in die das Konto schreiben darf. */
function CalendarPicker({ connection, canManage, onChanged }: { connection: Connection; canManage: boolean; onChanged: () => Promise<void> }) {
  const toast = useToast();
  const [calendars, setCalendars] = React.useState<CalendarChoice[] | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const live = canManage && connection.status === "CONNECTED";

  React.useEffect(() => {
    if (!live) return;
    let cancelled = false;
    api
      .get<CalendarChoice[]>(`/api/v1/settings/setter/calendars/${connection.id}/calendars`)
      .then((list) => {
        if (!cancelled) setCalendars(list);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof ApiError ? cause.message : "Die Kalender konnten nicht geladen werden.");
      });
    return () => {
      cancelled = true;
    };
  }, [connection.id, live]);

  async function choose(calendarId: string) {
    if (!calendarId || calendarId === connection.calendarId) return;
    setSaving(true);
    try {
      const result = await api.post<{ calendarName: string }>(`/api/v1/settings/setter/calendars/${connection.id}/select`, { calendarId });
      toast.success("Kalender gewählt", result.calendarName);
      await onChanged();
    } catch (cause) {
      toast.error(cause instanceof ApiError ? cause.message : "Der Kalender konnte nicht gewählt werden.");
    } finally {
      setSaving(false);
    }
  }

  const current = connection.calendarName ?? "Noch kein Kalender gewählt";
  if (!live) {
    return (
      <Field label="Kalender">
        <p className="text-sm text-ink-800">{current}</p>
      </Field>
    );
  }
  if (error) {
    return (
      <Field label="Kalender">
        <p className="text-sm text-ink-800">{current}</p>
        <p className="flex items-start gap-1.5 text-xs text-danger-600">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {error}
        </p>
      </Field>
    );
  }
  return (
    <Field
      label="Kalender, in den der Setter bucht"
      htmlFor={`calendar-${connection.id}`}
      hint="Nur Kalender, in die das Konto Termine eintragen darf. Belegte Zeiten werden aus genau diesem Kalender gelesen."
    >
      <Select
        id={`calendar-${connection.id}`}
        value={connection.calendarId ?? ""}
        disabled={!calendars || saving}
        onChange={(event) => void choose(event.target.value)}
      >
        {!calendars ? <option value={connection.calendarId ?? ""}>{current} (wird geladen …)</option> : null}
        {calendars && !connection.calendarId ? <option value="">Bitte wählen</option> : null}
        {calendars?.map((calendar) => (
          <option key={calendar.id} value={calendar.id}>
            {calendar.label}
          </option>
        ))}
      </Select>
    </Field>
  );
}

function SetupCard({ setup }: { setup: Settings["setup"] }) {
  const toast = useToast();

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast.success("Adresse kopiert");
    } catch {
      toast.error("Kopieren nicht möglich", "Bitte von Hand markieren.");
    }
  }

  const ready = setup.google.missing.length === 0 && setup.microsoft.missing.length === 0;
  return (
    <Card>
      <CardHeader
        title="Einrichtung auf dem Server"
        description="Einmalig durch den Betreiber des CRM: je eine App bei Google und Microsoft und die Zugangsdaten als Variablen auf Railway."
        action={ready ? <Badge tone="success" dot>Bereit</Badge> : <Badge tone="warning" dot>Unvollständig</Badge>}
      />
      <CardBody className="grid gap-5 text-xs text-ink-700 md:grid-cols-2">
        <SetupProvider
          title="Google Kalender"
          variables={["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET"]}
          missing={setup.google.missing}
          redirectUri={setup.google.redirectUri}
          onCopy={copy}
          steps={
            <>
              <li>In der Google Cloud Console die <strong>Google Calendar API</strong> aktivieren.</li>
              <li>
                Unter <em>APIs &amp; Dienste → Anmeldedaten</em> einen OAuth-Client vom Typ <strong>Webanwendung</strong> anlegen und die
                Adresse oben als autorisierte Weiterleitungs-URI eintragen.
              </li>
              <li>
                Im Zustimmungsbildschirm die Bereiche <code className="font-mono">calendar.readonly</code> und{" "}
                <code className="font-mono">calendar.events</code> hinzufügen (sensibel – Google prüft die App vor der Freigabe).
              </li>
              <li>Client-ID und Clientschlüssel auf Railway eintragen und neu deployen.</li>
            </>
          }
        />
        <SetupProvider
          title="Outlook / Microsoft 365"
          variables={["MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_SECRET"]}
          missing={setup.microsoft.missing}
          redirectUri={setup.microsoft.redirectUri}
          onCopy={copy}
          note={
            <>
              Optional <code className="font-mono">MICROSOFT_TENANT</code> – aktuell <code className="font-mono">{setup.microsoft.tenant}</code>{" "}
              (Standard <code className="font-mono">common</code>: alle Organisationen und persönliche Konten).
            </>
          }
          steps={
            <>
              <li>
                Im Microsoft Entra Admin Center eine <strong>App-Registrierung</strong> für „Konten in allen Organisationsverzeichnissen und
                persönliche Microsoft-Konten“ anlegen.
              </li>
              <li>Die Adresse oben als Umleitungs-URI der Plattform <strong>Web</strong> eintragen.</li>
              <li>
                Einen <strong>geheimen Clientschlüssel</strong> erzeugen und die delegierten Berechtigungen{" "}
                <code className="font-mono">Calendars.ReadWrite</code>, <code className="font-mono">User.Read</code> und{" "}
                <code className="font-mono">offline_access</code> hinzufügen.
              </li>
              <li>Anwendungs-ID (Client-ID) und Schlüssel auf Railway eintragen und neu deployen; Herausgeber verifizieren.</li>
            </>
          }
        />
      </CardBody>
    </Card>
  );
}

function SetupProvider({
  title,
  variables,
  missing,
  redirectUri,
  note,
  steps,
  onCopy,
}: {
  title: string;
  variables: string[];
  missing: string[];
  redirectUri: string;
  note?: React.ReactNode;
  steps: React.ReactNode;
  onCopy: (value: string) => Promise<void>;
}) {
  return (
    <div className="space-y-3">
      <p className="text-sm font-semibold text-ink-900">{title}</p>
      <ul className="space-y-1.5">
        {variables.map((name) => {
          const absent = missing.includes(name);
          return (
            <li key={name} className="flex items-center gap-2">
              {absent ? <XCircle className="h-4 w-4 text-danger-500" /> : <CheckCircle2 className="h-4 w-4 text-success-500" />}
              <code className="font-mono">{name}</code>
              <span className="text-ink-500">{absent ? "fehlt auf Railway" : "gesetzt"}</span>
            </li>
          );
        })}
      </ul>
      {note ? <p className="text-ink-500">{note}</p> : null}
      <div className="space-y-1.5">
        <p className="font-medium text-ink-800">Weiterleitungs-URI</p>
        <div className="flex flex-wrap items-center gap-2">
          <code className="break-all rounded-md bg-ink-50 px-3 py-2 text-xs text-ink-800">{redirectUri}</code>
          <Button size="sm" icon={<Copy className="h-3.5 w-3.5" />} onClick={() => void onCopy(redirectUri)}>
            Kopieren
          </Button>
        </div>
      </div>
      <details>
        <summary className="cursor-pointer font-medium text-brand-600 hover:text-brand-700">Schritt für Schritt</summary>
        <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-ink-600">{steps}</ol>
      </details>
    </div>
  );
}
