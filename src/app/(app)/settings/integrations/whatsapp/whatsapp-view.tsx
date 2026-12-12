"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Copy, ExternalLink, FlaskConical, KeyRound, MessageCircle, Trash2, X, XCircle } from "lucide-react";
import { api, ApiError } from "@/lib/api-client";
import { formatDateTime as formatDateTimeNow } from "@/lib/format";
import {
  NAME_STATUS_LABELS,
  NUMBER_STATUS_LABELS,
  QUALITY_RATING_LABELS,
  signupFailureText,
  WA_SETTINGS_PATH,
} from "@/lib/setter/whatsapp-connection";
import { useHydrated } from "@/components/ui/use-hydrated";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Field, Input } from "@/components/ui/field";
import { ConfirmDialog } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";

type Connection = {
  id: string;
  mode: "LIVE" | "SANDBOX";
  status: "CONNECTED" | "DISCONNECTED" | "ERROR";
  label: string | null;
  wabaId: string | null;
  wabaName: string | null;
  phoneNumberId: string | null;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  qualityRating: string | null;
  nameStatus: string | null;
  numberStatus: string | null;
  businessVerified: boolean | null;
  hasCredentials: boolean;
  liveReady: boolean;
  connectedAt: string | null;
  disconnectedAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  createdAt: string;
};

type Overview = {
  connections: Connection[];
  activeConnectionId: string | null;
  activeMode: "LIVE" | "SANDBOX" | null;
  missingConfig: string[];
  signupReady: boolean;
  signupStartPath: string;
  webhookUrl: string;
  oauthRedirectUri: string;
  sdkDomain: string;
  graphVersion: string;
  canManage: boolean;
};

type Result = { connect: "ok" | "failed"; reason: string | null };

const VARIABLES = [
  { name: "META_APP_ID", purpose: "App-ID der Meta-App" },
  { name: "META_APP_SECRET", purpose: "App-Geheimcode – Code-Tausch, Token-Prüfung, Webhook-Signatur" },
  { name: "WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID", purpose: "Konfigurations-ID aus „Facebook Login for Business“" },
  { name: "META_WEBHOOK_VERIFY_TOKEN", purpose: "Prüftoken für die Webhook-Bestätigung" },
];

export function WhatsAppView({ initial, result }: { initial: Overview; result: Result | null }) {
  const toast = useToast();
  const router = useRouter();
  const [overview, setOverview] = React.useState(initial);
  const [banner, setBanner] = React.useState(result);

  const reload = React.useCallback(async () => {
    setOverview(await api.get<Overview>("/api/v1/settings/setter/whatsapp"));
  }, []);

  const copy = React.useCallback(
    async (value: string, label = "Kopiert") => {
      try {
        await navigator.clipboard.writeText(value);
        toast.success(label);
      } catch {
        toast.error("Kopieren nicht möglich", "Bitte von Hand markieren.");
      }
    },
    [toast],
  );

  function dismissBanner() {
    setBanner(null);
    router.replace(WA_SETTINGS_PATH, { scroll: false });
  }

  return (
    <div className="space-y-5">
      {banner ? <ResultBanner result={banner} onDismiss={dismissBanner} /> : null}
      <ConnectionCard overview={overview} onChanged={reload} />
      {overview.canManage ? <OwnNumberCard onChanged={reload} /> : null}
      <NoticeCard />
      <SetupCard overview={overview} onCopy={copy} />
      <FormerConnections connections={overview.connections.filter((entry) => entry.mode === "LIVE" && entry.status === "DISCONNECTED")} />
    </div>
  );
}

function ResultBanner({ result, onDismiss }: { result: Result; onDismiss: () => void }) {
  const ok = result.connect === "ok";
  return (
    <div
      role="status"
      className={
        ok
          ? "flex items-start gap-3 rounded-lg border border-success-500/30 bg-success-50 px-4 py-3 text-sm text-success-700"
          : "flex items-start gap-3 rounded-lg border border-danger-500/30 bg-danger-50 px-4 py-3 text-sm text-danger-700"
      }
    >
      {ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0" />}
      <div className="min-w-0 flex-1">
        <p className="font-medium">{ok ? "WhatsApp Business ist verbunden." : "Die Verbindung mit WhatsApp hat nicht geklappt."}</p>
        <p className="mt-0.5 text-xs">
          {ok
            ? "Prüfen Sie unten die Angaben zur Rufnummer und die Hinweise von Meta."
            : signupFailureText(result.reason)}
        </p>
      </div>
      <button type="button" onClick={onDismiss} className="rounded p-0.5 opacity-70 hover:opacity-100" aria-label="Hinweis schließen">
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}

function ConnectionCard({ overview, onChanged }: { overview: Overview; onChanged: () => Promise<void> }) {
  const toast = useToast();
  const [busy, setBusy] = React.useState<"sandbox" | "remove-sandbox" | null>(null);
  const [removingSandbox, setRemovingSandbox] = React.useState(false);
  const live = overview.connections.filter((entry) => entry.mode === "LIVE" && entry.status !== "DISCONNECTED");
  const sandbox = overview.connections.find((entry) => entry.mode === "SANDBOX" && entry.status === "CONNECTED") ?? null;

  function connect() {
    // Eigene Seite mit Facebook-SDK — darum eine echte Navigation, kein Client-Routing.
    window.location.assign(overview.signupStartPath);
  }

  async function createSandbox() {
    setBusy("sandbox");
    try {
      await api.post("/api/v1/settings/setter/whatsapp/sandbox", {});
      toast.success("Testverbindung angelegt", "Nachrichten werden nur simuliert, nichts wird zugestellt.");
      await onChanged();
    } catch (cause) {
      toast.error(cause instanceof ApiError ? cause.message : "Die Testverbindung konnte nicht angelegt werden.");
    } finally {
      setBusy(null);
    }
  }

  async function removeSandbox() {
    if (!sandbox) return;
    setBusy("remove-sandbox");
    try {
      await api.delete(`/api/v1/settings/setter/whatsapp/${sandbox.id}`);
      toast.success("Testverbindung entfernt");
      setRemovingSandbox(false);
      await onChanged();
    } catch (cause) {
      toast.error(cause instanceof ApiError ? cause.message : "Die Testverbindung konnte nicht entfernt werden.");
    } finally {
      setBusy(null);
    }
  }

  const headerBadge =
    overview.activeMode === "LIVE" ? (
      <Badge tone="success" dot>Live verbunden</Badge>
    ) : overview.activeMode === "SANDBOX" ? (
      <Badge tone="warning" dot>Testmodus</Badge>
    ) : (
      <Badge tone="neutral">Nicht verbunden</Badge>
    );

  return (
    <Card>
      <CardHeader
        title="WhatsApp-Verbindung"
        description="Das CRM nutzt Metas offizielle WhatsApp Cloud API. Sie verbinden Ihr eigenes WhatsApp-Business-Konto – Nachrichten gehen in Ihrem Namen raus."
        action={headerBadge}
      />
      <CardBody className="space-y-4">
        {live.length > 0 ? (
          live.map((connection) => (
            <LiveConnection key={connection.id} connection={connection} overview={overview} onChanged={onChanged} />
          ))
        ) : (
          <div className="flex items-start gap-3 rounded-lg border border-dashed border-ink-200 px-4 py-4">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-600">
              <MessageCircle className="h-4 w-4" />
            </span>
            <div className="text-sm text-ink-700">
              <p className="font-medium text-ink-900">Noch keine Rufnummer verbunden</p>
              <p className="mt-0.5 text-xs text-ink-600">
                Mit „WhatsApp Business verbinden“ öffnet sich das Fenster von Meta. Dort melden Sie sich mit Facebook an, wählen
                oder erstellen Ihr WhatsApp-Business-Konto und bestätigen die Rufnummer per SMS oder Anruf. Danach sind Sie
                wieder hier.
              </p>
            </div>
          </div>
        )}

        {overview.canManage ? (
          <div className="space-y-2">
            <Button
              variant={live.length > 0 ? "secondary" : "primary"}
              icon={<MessageCircle className="h-4 w-4" />}
              disabled={!overview.signupReady}
              onClick={connect}
            >
              {live.length > 0 ? "Weitere Nummer verbinden" : "WhatsApp Business verbinden"}
            </Button>
            {!overview.signupReady ? (
              <p className="text-xs text-warning-700">
                Erst die Einrichtung unten abschließen: Es fehlen Variablen auf dem Server, ohne die Meta das Fenster nicht öffnet.
              </p>
            ) : null}
          </div>
        ) : (
          <p className="text-xs text-ink-500">
            Verbinden und Trennen dürfen Personen mit dem Recht „Setter verwalten“ (z. B. Manager und Administratoren).
          </p>
        )}

        <div className="rounded-lg border border-ink-200 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-warning-50 text-warning-700">
                <FlaskConical className="h-4 w-4" />
              </span>
              <div className="min-w-0 text-sm">
                <p className="flex flex-wrap items-center gap-2 font-medium text-ink-900">
                  Testverbindung
                  {sandbox ? <Badge tone="warning" dot>Testmodus – keine echte Zustellung</Badge> : <Badge tone="neutral">Keine</Badge>}
                </p>
                <p className="mt-0.5 text-xs text-ink-600">
                  Zum Ausprobieren ohne Meta: Der Setter arbeitet wie gewohnt, Nachrichten werden aber nur simuliert und
                  überall als Testmodus gekennzeichnet.
                  {sandbox && live.some((entry) => entry.status === "CONNECTED")
                    ? " Solange eine Live-Nummer verbunden ist, nutzt der Setter diese – die Testverbindung greift dann nicht."
                    : ""}
                </p>
              </div>
            </div>
            {overview.canManage ? (
              sandbox ? (
                <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setRemovingSandbox(true)}>
                  Testverbindung entfernen
                </Button>
              ) : (
                <Button size="sm" icon={<FlaskConical className="h-3.5 w-3.5" />} loading={busy === "sandbox"} onClick={() => void createSandbox()}>
                  Testverbindung anlegen
                </Button>
              )
            ) : null}
          </div>
        </div>
      </CardBody>

      <ConfirmDialog
        open={removingSandbox}
        onClose={() => setRemovingSandbox(false)}
        onConfirm={() => void removeSandbox()}
        loading={busy === "remove-sandbox"}
        title="Testverbindung entfernen?"
        description="Ohne Live-Nummer kann der Setter danach keine Nachrichten mehr – auch keine simulierten – verschicken."
        confirmLabel="Entfernen"
      />
    </Card>
  );
}

type OwnNumberResult = { ok: true; connectionId: string | null; hints: string[] } | { ok: false; reason: string; message: string };

/**
 * Für das Unternehmen, dem die Meta-App gehört: Meta lässt es im Embedded
 * Signup nicht auswählen („This Meta Business Account owns the app“). Es
 * verbindet seine Nummer hier direkt mit IDs und dauerhaftem Zugriffsschlüssel.
 */
function OwnNumberCard({ onChanged }: { onChanged: () => Promise<void> }) {
  const toast = useToast();
  const [open, setOpen] = React.useState(false);
  const [form, setForm] = React.useState({ wabaId: "", phoneNumberId: "", accessToken: "", pin: "" });
  const [busy, setBusy] = React.useState(false);
  const [outcome, setOutcome] = React.useState<OwnNumberResult | null>(null);
  const set = (key: keyof typeof form) => (event: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [key]: event.target.value });

  async function submit() {
    setBusy(true);
    setOutcome(null);
    try {
      const result = await api.post<OwnNumberResult>("/api/v1/settings/setter/whatsapp/own-number", form);
      setOutcome(result);
      if (result.ok) {
        toast.success("WhatsApp-Nummer verbunden");
        setForm({ wabaId: "", phoneNumberId: "", accessToken: "", pin: "" });
        await onChanged();
      }
    } catch (cause) {
      setOutcome({ ok: false, reason: "error", message: cause instanceof ApiError ? cause.message : "Die Verbindung ist fehlgeschlagen." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader
        title="Eigene Nummer direkt verbinden"
        description="Für das Unternehmen, dem die Meta-App gehört. Meta lässt es im Fenster „WhatsApp Business verbinden“ nicht auswählen („This Meta Business Account owns the app“)."
        action={
          open ? null : (
            <Button size="sm" icon={<KeyRound className="h-3.5 w-3.5" />} onClick={() => setOpen(true)}>
              Direkt verbinden
            </Button>
          )
        }
      />
      {open ? (
        <CardBody className="space-y-4">
          <div className="space-y-2 rounded-lg bg-ink-50 px-4 py-3 text-xs text-ink-700">
            <p className="font-medium text-ink-900">So finden Sie die Werte (developers.facebook.com → Ihre App → WhatsApp):</p>
            <ol className="list-decimal space-y-1 pl-4">
              <li>
                Unter „Produktionseinrichtung“ die eigene Rufnummer hinzufügen und per SMS oder Anruf bestätigen (die Nummer darf nicht mehr in der
                WhatsApp-App laufen). Fragt Meta nach einer 6-stelligen PIN, diese unten mit eintragen.
              </li>
              <li>
                Bei „Nachricht senden“ unter „Von“ die Nummer auswählen – darunter stehen die <strong>Telefonnummer-ID</strong> und die{" "}
                <strong>WhatsApp-Unternehmenskonto-ID</strong>.
              </li>
              <li>
                Zugriffsschlüssel über einen <strong>Systemnutzer</strong>: business.facebook.com/settings → Systemnutzer → „Hinzufügen“ (Rolle
                Admin) → Systemnutzer anklicken → „Assets zuweisen“ → Ihre App mit „App verwalten“ → Seite neu laden → „Token generieren“: App
                wählen, Ablauf „Nie“ (oder 60 Tage – das CRM erneuert ihn dann automatisch), Berechtigungen business_management,
                whatsapp_business_management und whatsapp_business_messaging.
              </li>
            </ol>
            <p>Der Schlüssel gehört nur in dieses Feld: Er wird geprüft, verschlüsselt gespeichert und nie wieder angezeigt.</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="WhatsApp-Unternehmenskonto-ID" htmlFor="own-waba-id" required>
              <Input id="own-waba-id" inputMode="numeric" autoComplete="off" value={form.wabaId} onChange={set("wabaId")} placeholder="z. B. 102345678901234" />
            </Field>
            <Field label="Telefonnummer-ID" htmlFor="own-phone-id" required>
              <Input id="own-phone-id" inputMode="numeric" autoComplete="off" value={form.phoneNumberId} onChange={set("phoneNumberId")} placeholder="z. B. 109876543210987" />
            </Field>
          </div>
          <Field label="Zugriffsschlüssel des Systemnutzers" htmlFor="own-token" required hint="Beginnt meist mit „EAA…“. Wird nur verschlüsselt gespeichert; 60-Tage-Schlüssel erneuert das CRM selbst.">
            <Input id="own-token" type="password" autoComplete="off" spellCheck={false} value={form.accessToken} onChange={set("accessToken")} />
          </Field>
          <Field label="Zwei-Schritt-PIN (optional)" htmlFor="own-pin" hint="Nur nötig, wenn Meta beim Registrieren der Nummer eine 6-stellige PIN verlangt hat.">
            <Input id="own-pin" inputMode="numeric" autoComplete="off" maxLength={6} className="max-w-[160px]" value={form.pin} onChange={set("pin")} />
          </Field>
          {outcome && !outcome.ok ? (
            <p className="flex items-start gap-2 rounded-lg border border-danger-500/30 bg-danger-50 px-3 py-2 text-sm text-danger-700" role="alert">
              <XCircle className="mt-0.5 h-4 w-4 shrink-0" /> {outcome.message}
            </p>
          ) : null}
          {outcome && outcome.ok ? (
            <div className="space-y-1 rounded-lg border border-success-500/30 bg-success-50 px-3 py-2 text-sm text-success-700">
              <p className="flex items-center gap-2 font-medium">
                <CheckCircle2 className="h-4 w-4" /> Verbunden – die Nummer steht oben unter „WhatsApp-Verbindung“.
              </p>
              {outcome.hints.map((hint) => (
                <p key={hint} className="text-xs text-warning-700">{hint}</p>
              ))}
            </div>
          ) : null}
          <div className="flex gap-2">
            <Button
              variant="primary"
              loading={busy}
              disabled={!form.wabaId.trim() || !form.phoneNumberId.trim() || !form.accessToken.trim()}
              onClick={() => void submit()}
            >
              Prüfen und verbinden
            </Button>
            <Button variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
              Schließen
            </Button>
          </div>
        </CardBody>
      ) : null}
    </Card>
  );
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-2xs uppercase tracking-wide text-ink-500">{label}</dt>
      <dd className="mt-0.5 break-words text-sm text-ink-900">{children}</dd>
    </div>
  );
}

function LiveConnection({ connection, overview, onChanged }: { connection: Connection; overview: Overview; onChanged: () => Promise<void> }) {
  const hydrated = useHydrated();
  const formatDateTime = (value: string | null) => (value && hydrated ? formatDateTimeNow(value) : "");
  const toast = useToast();
  const [confirming, setConfirming] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const quality = connection.qualityRating ? QUALITY_RATING_LABELS[connection.qualityRating] : undefined;
  const name = connection.displayPhoneNumber ?? connection.verifiedName ?? connection.label ?? "WhatsApp-Rufnummer";

  async function disconnect() {
    setBusy(true);
    try {
      const result = await api.delete<{ warning: string | null }>(`/api/v1/settings/setter/whatsapp/${connection.id}`);
      if (result?.warning) toast.error("Getrennt – mit Hinweis", result.warning);
      else toast.success("Getrennt", name);
      setConfirming(false);
      await onChanged();
    } catch (cause) {
      toast.error(cause instanceof ApiError ? cause.message : "Trennen fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  const notReady =
    connection.status === "CONNECTED" && !connection.liveReady
      ? overview.missingConfig.includes("META_APP_SECRET")
        ? "Der Live-Versand ist noch nicht bereit: Auf dem Server fehlt META_APP_SECRET."
        : !connection.hasCredentials
          ? "Für diese Nummer sind keine Zugangsdaten gespeichert. Bitte erneut verbinden."
          : "Der Live-Versand ist noch nicht bereit."
      : null;

  return (
    <div className="rounded-lg border border-ink-200 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-ink-900">
            {name}
            {connection.status === "ERROR" ? (
              <Badge tone="danger" dot>Fehler</Badge>
            ) : connection.id === overview.activeConnectionId ? (
              <Badge tone="success" dot>Aktiv für den Setter</Badge>
            ) : (
              <Badge tone="success" dot>Verbunden</Badge>
            )}
          </p>
          {connection.connectedAt ? <p className="mt-0.5 text-2xs text-ink-500">Verbunden {formatDateTime(connection.connectedAt)}</p> : null}
        </div>
        {overview.canManage ? (
          <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setConfirming(true)}>
            Trennen
          </Button>
        ) : null}
      </div>

      <dl className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Detail label="Rufnummer">{connection.displayPhoneNumber ?? "–"}</Detail>
        <Detail label="Angezeigter Name">
          {connection.verifiedName ?? "–"}
          {connection.nameStatus ? (
            <span className="ml-1 text-xs text-ink-500">({NAME_STATUS_LABELS[connection.nameStatus] ?? connection.nameStatus})</span>
          ) : null}
        </Detail>
        <Detail label="Qualitätsbewertung">
          {quality ? <Badge tone={quality.tone}>{quality.label}</Badge> : (connection.qualityRating ?? "–")}
        </Detail>
        <Detail label="Status der Nummer">
          {connection.numberStatus ? (NUMBER_STATUS_LABELS[connection.numberStatus] ?? connection.numberStatus) : "–"}
        </Detail>
        <Detail label="WhatsApp-Business-Konto">{connection.wabaName ?? connection.wabaId ?? "–"}</Detail>
        <Detail label="Unternehmensverifizierung">
          {connection.businessVerified === true ? (
            <Badge tone="success">Verifiziert</Badge>
          ) : (
            <Badge tone="warning">Nicht verifiziert</Badge>
          )}
        </Detail>
      </dl>

      {connection.businessVerified !== true ? (
        <p className="mt-3 rounded-md bg-warning-50 px-3 py-2 text-xs text-warning-800">
          Ihr Unternehmen ist bei Meta noch nicht verifiziert – bis dahin gelten <strong>niedrige Versandgrenzen</strong> für neue
          Gespräche. Die Verifizierung beantragen Sie im Meta Business Manager unter <em>Sicherheitscenter</em>.
        </p>
      ) : null}
      {connection.lastError ? (
        <p className="mt-3 rounded-md bg-danger-50 px-3 py-2 text-xs text-danger-700">
          {connection.lastError}
          {connection.lastErrorAt ? <span className="block text-2xs opacity-75">{formatDateTime(connection.lastErrorAt)}</span> : null}
        </p>
      ) : null}
      {notReady ? <p className="mt-3 rounded-md bg-warning-50 px-3 py-2 text-xs text-warning-800">{notReady}</p> : null}

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => void disconnect()}
        loading={busy}
        title="WhatsApp-Nummer trennen?"
        description={`Der Setter schreibt danach nicht mehr über ${name}, und neue Nachrichten an diese Nummer kommen nicht mehr im CRM an. Die gespeicherten Zugangsdaten werden gelöscht; bisherige Gespräche bleiben erhalten.`}
        confirmLabel="Trennen"
      />
    </div>
  );
}

/** Hinweise für den Kunden (Leitfaden §5.3, §13.1). */
function NoticeCard() {
  return (
    <Card>
      <CardHeader title="Gut zu wissen" />
      <CardBody>
        <ul className="list-disc space-y-1.5 pl-5 text-xs text-ink-700">
          <li>
            <strong>Eigenes Konto, eigene Kosten:</strong> Die Rufnummer gehört zu Ihrem WhatsApp-Business-Konto. Meta rechnet die
            Nachrichten direkt mit Ihnen ab – über die Zahlungsmethode, die Sie im WhatsApp Manager hinterlegen. Vorlagen-Nachrichten
            kosten je nach Kategorie unterschiedlich viel; die aktuellen Preise nennt Meta.
          </li>
          <li>
            <strong>Nicht gleichzeitig in der App:</strong> Die Rufnummer darf nicht zugleich in der normalen WhatsApp- oder
            WhatsApp-Business-App genutzt werden. Wird sie dort noch verwendet, löschen Sie das Konto in der App, bevor Sie
            verbinden.
          </li>
          <li>
            <strong>Unternehmensverifizierung:</strong> Ohne Verifizierung Ihres Unternehmens bei Meta gelten niedrige
            Versandgrenzen. Für den Livebetrieb empfiehlt sich die Verifizierung im Meta Business Manager.
          </li>
          <li>
            <strong>Erstnachrichten nur mit Vorlage:</strong> Neue Leads schreibt der Setter mit einer von Meta genehmigten Vorlage
            an, und nur mit dokumentierter WhatsApp-Einwilligung. Freier Text ist erst möglich, wenn der Lead geantwortet hat
            (24-Stunden-Fenster).
          </li>
          <li>
            <strong>Sicherheit:</strong> Das Zugriffstoken von Meta und die Registrierungs-PIN speichert das CRM nur verschlüsselt.
            Beides wird nie angezeigt.
          </li>
        </ul>
      </CardBody>
    </Card>
  );
}

function CopyLine({ value, label, onCopy }: { value: string; label: string; onCopy: (value: string, label?: string) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <code className="break-all rounded-md bg-ink-50 px-3 py-2 text-xs text-ink-800">{value}</code>
      <Button size="sm" icon={<Copy className="h-3.5 w-3.5" />} onClick={() => onCopy(value, label)}>
        Kopieren
      </Button>
    </div>
  );
}

/** Einrichtung bei Meta — einmalig durch den Betreiber des CRM (Leitfaden §13.1). */
function SetupCard({ overview, onCopy }: { overview: Overview; onCopy: (value: string, label?: string) => void }) {
  const ready = overview.missingConfig.length === 0;
  return (
    <Card>
      <CardHeader
        title="Einrichtung bei Meta"
        description="Einmalig durch den Betreiber des CRM: eine Meta-App als Tech Provider, vier Variablen auf dem Server und die Webhook-Adresse."
        action={ready ? <Badge tone="success" dot>Bereit</Badge> : <Badge tone="warning" dot>Unvollständig</Badge>}
      />
      <CardBody className="space-y-4 text-xs text-ink-700">
        <ul className="space-y-1.5">
          {VARIABLES.map((variable) => {
            const missing = overview.missingConfig.includes(variable.name);
            return (
              <li key={variable.name} className="flex flex-wrap items-center gap-2">
                {missing ? <XCircle className="h-4 w-4 text-danger-500" /> : <CheckCircle2 className="h-4 w-4 text-success-500" />}
                <code className="font-mono">{variable.name}</code>
                <span className="text-ink-500">
                  {missing ? "fehlt" : "gesetzt"} · {variable.purpose}
                </span>
              </li>
            );
          })}
        </ul>

        <div className="space-y-1.5">
          <p className="font-medium text-ink-800">Webhook-Adresse für die Meta-App</p>
          <CopyLine value={overview.webhookUrl} label="Adresse kopiert" onCopy={onCopy} />
          <p className="text-ink-500">
            In der Meta-App unter <strong>WhatsApp → Konfiguration</strong> bzw. <strong>Webhooks</strong> das Objekt{" "}
            <strong>„WhatsApp Business Account“</strong> wählen, diese Adresse und als Bestätigungs-Token den Wert von{" "}
            <code className="font-mono">META_WEBHOOK_VERIFY_TOKEN</code> eintragen und das Feld <code className="font-mono">messages</code>{" "}
            abonnieren.
          </p>
        </div>

        <details>
          <summary className="cursor-pointer font-medium text-brand-600 hover:text-brand-700">Schritt für Schritt</summary>
          <ol className="mt-2 list-decimal space-y-2 pl-5 text-ink-600">
            <li>
              Auf{" "}
              <a href="https://developers.facebook.com/apps" target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-1 text-brand-600 hover:underline">
                developers.facebook.com/apps <ExternalLink className="h-3 w-3" />
              </a>{" "}
              eine App vom Typ <strong>Business</strong> anlegen; das eigene Business-Portfolio bei Meta verifizieren lassen.
            </li>
            <li>
              Das Produkt <strong>WhatsApp</strong> hinzufügen und die App als <strong>Tech Provider</strong> registrieren.
            </li>
            <li>
              <strong>Facebook Login for Business → Konfigurationen:</strong> eine Konfiguration „WhatsApp Embedded Signup“ anlegen –
              Zugriffsschlüssel „System-User“, Ablauf „Nie“, Assets „WhatsApp-Konten“, Berechtigungen{" "}
              <code className="font-mono">whatsapp_business_management</code>,{" "}
              <code className="font-mono">whatsapp_business_messaging</code> (und <code className="font-mono">business_management</code>).
              Deren ID als <code className="font-mono">WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID</code> setzen.
            </li>
            <li className="space-y-1.5">
              <span>
                <strong>Facebook Login for Business → Einstellungen:</strong> unter „Zulässige Domains für das JavaScript-SDK“
              </span>
              <CopyLine value={overview.sdkDomain} label="Domain kopiert" onCopy={onCopy} />
              <span>und unter „Gültige OAuth-Weiterleitungs-URIs“</span>
              <CopyLine value={overview.oauthRedirectUri} label="Adresse kopiert" onCopy={onCopy} />
            </li>
            <li>
              <strong>Webhooks:</strong> wie oben beschrieben (Objekt „WhatsApp Business Account“, Feld <code className="font-mono">messages</code>).
            </li>
            <li>
              Unter <em>App-Einstellungen → Erweitert</em> „App-Geheimnis erforderlich“ einschalten – jeder Aufruf des CRM sendet{" "}
              <code className="font-mono">appsecret_proof</code>.
            </li>
            <li>
              <strong>App-Prüfung (Advanced Access)</strong> für <code className="font-mono">whatsapp_business_management</code> und{" "}
              <code className="font-mono">whatsapp_business_messaging</code> beantragen.
            </li>
            <li>
              Die Variablen setzen (App-ID und App-Geheimcode unter <em>App-Einstellungen → Allgemein</em>; für{" "}
              <code className="font-mono">META_WEBHOOK_VERIFY_TOKEN</code> eine beliebige lange Zeichenfolge), neu deployen, mit einer
              eigenen Testnummer verbinden – erst simulieren, dann eine echte Testnachricht an die eigene Nummer.
            </li>
          </ol>
          <p className="mt-2 text-ink-500">Graph-API-Version: {overview.graphVersion} (Variable <code className="font-mono">META_GRAPH_VERSION</code>).</p>
        </details>
      </CardBody>
    </Card>
  );
}

function FormerConnections({ connections }: { connections: Connection[] }) {
  const hydrated = useHydrated();
  if (connections.length === 0) return null;
  return (
    <Card>
      <CardHeader title="Früher verbunden" description="Getrennte Nummern. Zugangsdaten sind gelöscht; neu verbinden geht jederzeit über den Knopf oben." />
      <CardBody className="p-0">
        <ul className="divide-y divide-ink-100">
          {connections.map((connection) => (
            <li key={connection.id} className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 text-sm">
              <span className="text-ink-800">
                {connection.displayPhoneNumber ?? connection.verifiedName ?? connection.label ?? "WhatsApp-Rufnummer"}
                {connection.verifiedName && connection.displayPhoneNumber ? (
                  <span className="ml-1 text-xs text-ink-500">({connection.verifiedName})</span>
                ) : null}
              </span>
              <span className="text-2xs text-ink-500">
                {connection.disconnectedAt && hydrated ? `Getrennt ${formatDateTimeNow(connection.disconnectedAt)}` : "Getrennt"}
              </span>
            </li>
          ))}
        </ul>
      </CardBody>
    </Card>
  );
}
