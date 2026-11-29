"use client";

import * as React from "react";
import Link from "next/link";
import { CalendarClock, CheckCircle2, LogIn, Mail, MessageCircle, Pencil, Phone, Plus, StickyNote, Trash2, Zap } from "lucide-react";
import { api, ApiError } from "@/lib/api-client";
import { auditActionLabel, auditChanges, auditEntityHref, auditEntityLabel } from "@/lib/audit-labels";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/field";

type Entry =
  | {
      kind: "audit";
      id: string;
      at: string;
      action: string;
      entityType: string;
      entityId: string | null;
      subject: string | null;
      origin: string | null;
      before: unknown;
      after: unknown;
      ip: string | null;
    }
  | {
      kind: "activity";
      id: string;
      at: string;
      type: "CALL" | "EMAIL" | "MEETING" | "NOTE" | "TASK" | "SYSTEM" | "WHATSAPP";
      subject: string | null;
      direction: string | null;
      outcome: string | null;
      durationMinutes: number | null;
      record: { type: "lead" | "contact" | "deal" | "company"; id: string; name: string } | null;
    };

type Summary = {
  days: number;
  logins: number;
  created: number;
  changed: number;
  deleted: number;
  tasksCompleted: number;
  calls: number;
  emails: number;
};

type Response = { items: Entry[]; nextBefore: string | null; summary: Summary | null };

const RECORD_PATH = { lead: "/leads", contact: "/contacts", deal: "/deals", company: "/companies" } as const;

const ACTIVITY_LABEL: Record<string, string> = {
  CALL: "Anruf erfasst",
  EMAIL: "E-Mail",
  MEETING: "Termin erfasst",
  NOTE: "Notiz erfasst",
  TASK: "Aufgabe erfasst",
  WHATSAPP: "WhatsApp erfasst",
  SYSTEM: "Aktivität erfasst",
};

function activityLabel(entry: Extract<Entry, { kind: "activity" }>): string {
  if (entry.type === "EMAIL") return entry.direction === "INBOUND" ? "E-Mail erfasst (eingehend)" : "E-Mail gesendet";
  if (entry.type === "CALL" && entry.direction) return entry.direction === "INBOUND" ? "Anruf erfasst (eingehend)" : "Anruf erfasst (ausgehend)";
  return ACTIVITY_LABEL[entry.type] ?? "Aktivität erfasst";
}

function iconFor(entry: Entry) {
  const className = "h-3.5 w-3.5";
  if (entry.kind === "activity") {
    if (entry.type === "CALL") return <Phone className={className} />;
    if (entry.type === "EMAIL") return <Mail className={className} />;
    if (entry.type === "WHATSAPP") return <MessageCircle className={className} />;
    if (entry.type === "MEETING") return <CalendarClock className={className} />;
    return <StickyNote className={className} />;
  }
  if (entry.action === "auth.login") return <LogIn className={className} />;
  if (entry.action === "task.completed") return <CheckCircle2 className={className} />;
  if (/\.(created|converted|uploaded|imported|invited)$/.test(entry.action)) return <Plus className={className} />;
  if (/\.(deleted|purged|removed|revoked)$/.test(entry.action)) return <Trash2 className={className} />;
  if (/\.(updated|status_changed|stage_changed|merged)$/.test(entry.action)) return <Pencil className={className} />;
  return <Zap className={className} />;
}

function dayLabel(iso: string): string {
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  const same = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  if (same(date, today)) return "Heute";
  if (same(date, yesterday)) return "Gestern";
  return new Intl.DateTimeFormat("de-DE", { weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(date);
}

const time = (iso: string) => new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

/** Verlauf: was ein Mitglied im CRM getan hat, nach Tagen gruppiert. */
export function MemberActivity({ membershipId }: { membershipId: string }) {
  const [days, setDays] = React.useState("30");
  const [items, setItems] = React.useState<Entry[] | null>(null);
  const [summary, setSummary] = React.useState<Summary | null>(null);
  const [nextBefore, setNextBefore] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const load = React.useCallback(
    async (before?: string) => {
      setLoading(true);
      setError(null);
      const params = new URLSearchParams({ limit: "50" });
      if (days !== "all") params.set("days", days);
      if (before) params.set("before", before);
      try {
        const response = await api.get<Response>(`/api/v1/users/${membershipId}/activity?${params.toString()}`);
        setItems((current) => (before && current ? [...current, ...response.items] : response.items));
        if (response.summary) setSummary(response.summary);
        setNextBefore(response.nextBefore);
      } catch (cause) {
        setError(cause instanceof ApiError ? cause.message : "Der Verlauf konnte nicht geladen werden.");
      } finally {
        setLoading(false);
      }
    },
    [membershipId, days],
  );

  React.useEffect(() => {
    setItems(null);
    void load();
  }, [load]);

  const groups: { day: string; entries: Entry[] }[] = [];
  for (const entry of items ?? []) {
    const day = dayLabel(entry.at);
    const last = groups[groups.length - 1];
    if (last?.day === day) last.entries.push(entry);
    else groups.push({ day, entries: [entry] });
  }

  return (
    <div className="space-y-4 text-sm">
      {summary ? (
        <div>
          <p className="mb-1.5 text-2xs font-medium uppercase tracking-wide text-ink-500">Letzte {summary.days} Tage</p>
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-7">
            {[
              ["Anmeldungen", summary.logins],
              ["Angelegt", summary.created],
              ["Geändert", summary.changed],
              ["Gelöscht", summary.deleted],
              ["Aufgaben erledigt", summary.tasksCompleted],
              ["Anrufe", summary.calls],
              ["E-Mails", summary.emails],
            ].map(([label, value]) => (
              <div key={label} className="rounded-md border border-ink-200 px-2 py-1.5">
                <p className="text-base font-semibold text-ink-900">{value}</p>
                <p className="text-2xs leading-tight text-ink-500">{label}</p>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold text-ink-900">Verlauf</p>
        <Select value={days} onChange={(event) => setDays(event.target.value)} className="h-8 w-40 text-xs" aria-label="Zeitraum">
          <option value="1">Heute</option>
          <option value="7">Letzte 7 Tage</option>
          <option value="30">Letzte 30 Tage</option>
          <option value="90">Letzte 90 Tage</option>
          <option value="all">Alles</option>
        </Select>
      </div>

      {error ? <p className="rounded-md bg-danger-50 px-3 py-2 text-xs text-danger-700">{error}</p> : null}
      {items === null && !error ? <p className="text-xs text-ink-500">Lädt …</p> : null}
      {items?.length === 0 ? <p className="text-xs text-ink-500">In diesem Zeitraum hat die Person nichts im CRM getan.</p> : null}

      {groups.map((group) => (
        <div key={group.day}>
          <p className="sticky top-0 z-10 bg-white py-1 text-2xs font-semibold text-ink-600">{group.day}</p>
          <ul className="space-y-1">
            {group.entries.map((entry) => (
              <EntryRow key={`${entry.kind}-${entry.id}`} entry={entry} />
            ))}
          </ul>
        </div>
      ))}

      {nextBefore ? (
        <Button size="sm" variant="ghost" loading={loading} onClick={() => void load(nextBefore)}>
          Mehr laden
        </Button>
      ) : null}
    </div>
  );
}

function EntryRow({ entry }: { entry: Entry }) {
  if (entry.kind === "activity") {
    const details = [entry.outcome, entry.durationMinutes ? `${entry.durationMinutes} Min.` : null].filter(Boolean).join(" · ");
    return (
      <li className="flex gap-2 rounded-md px-2 py-1.5 hover:bg-ink-50">
        <span className="mt-0.5 text-ink-400">{iconFor(entry)}</span>
        <span className="min-w-0 flex-1">
          <span className="text-xs text-ink-900">
            {activityLabel(entry)}
            {entry.record ? (
              <>
                {" · "}
                <Link href={`${RECORD_PATH[entry.record.type]}/${entry.record.id}`} className="text-brand-600 hover:text-brand-700">
                  {entry.record.name}
                </Link>
              </>
            ) : null}
          </span>
          {entry.subject || details ? (
            <span className="block truncate text-2xs text-ink-500">{[entry.subject, details].filter(Boolean).join(" · ")}</span>
          ) : null}
        </span>
        <span className="shrink-0 text-2xs text-ink-400">{time(entry.at)}</span>
      </li>
    );
  }

  const href = auditEntityHref(entry.entityType, entry.entityId);
  const changes = /\.(updated|status_changed|stage_changed)$/.test(entry.action) ? auditChanges(entry.before, entry.after).slice(0, 3) : [];
  return (
    <li className="flex gap-2 rounded-md px-2 py-1.5 hover:bg-ink-50">
      <span className="mt-0.5 text-ink-400">{iconFor(entry)}</span>
      <span className="min-w-0 flex-1">
        <span className="text-xs text-ink-900">
          {auditActionLabel(entry.action)}
          {entry.subject ? (
            <>
              {" · "}
              {href ? (
                <Link href={href} className="text-brand-600 hover:text-brand-700">
                  {entry.subject}
                </Link>
              ) : (
                <span className="text-ink-700">{entry.subject}</span>
              )}
            </>
          ) : entry.action !== "auth.login" ? (
            <span className="text-ink-500"> · {auditEntityLabel(entry.entityType)}</span>
          ) : null}
          {entry.origin === "mailwin" ? (
            <span className="ml-1.5 rounded bg-brand-50 px-1.5 py-0.5 text-2xs font-medium text-brand-700">über Mailwin</span>
          ) : null}
        </span>
        {changes.length > 0 ? (
          <span className="block truncate text-2xs text-ink-500">
            {changes
              .map((change) => (change.before !== null && change.after !== null ? `${change.label}: ${change.before} → ${change.after}` : `${change.label}: ${change.after ?? change.before}`))
              .join(" · ")}
          </span>
        ) : null}
        {entry.action === "auth.login" && entry.ip ? <span className="block text-2xs text-ink-500">von {entry.ip}</span> : null}
      </span>
      <span className="shrink-0 text-2xs text-ink-400">{time(entry.at)}</span>
    </li>
  );
}
