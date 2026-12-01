"use client";

import * as React from "react";
import Link from "next/link";
import { AlertTriangle, CheckCircle2, History, Info, Rocket, Save } from "lucide-react";
import { formatDateTime } from "@/lib/format";
import { useHydrated } from "@/components/ui/use-hydrated";
import { Button } from "@/components/ui/button";
import { Field, Select } from "@/components/ui/field";
import { Grid, HoursEditor, NumberField, Section, TemplatePicker, TextField, Toggle } from "./editors";
import type { CalendarOption, DraftApi, Member, SetterOverview, SetterTemplate } from "./types";

export function SettingsTab({
  draftApi,
  overview,
  templates,
  calendars,
  members,
  dirty,
  busy,
  onSave,
  onPublish,
  onRestore,
}: {
  draftApi: DraftApi;
  overview: SetterOverview;
  templates: SetterTemplate[];
  calendars: CalendarOption[];
  members: Member[];
  dirty: boolean;
  busy: boolean;
  onSave: () => Promise<boolean>;
  onPublish: () => Promise<void>;
  onRestore: (versionNo: number) => void;
}) {
  const { draft, update, canManage } = draftApi;
  const off = !canManage;
  const hydrated = useHydrated();
  const { identity, booking } = draft;
  const usable = calendars.filter((calendar) => calendar.status === "CONNECTED");

  return (
    <div className="space-y-4">
      <Section title="Freigabe und Versionen" description="Änderungen am Entwurf wirken erst nach der Freigabe. Vor der Freigabe wird geprüft; Blocker verhindern sie.">
        {overview.check.errors.length || overview.check.warnings.length ? (
          <div className="space-y-2">
            {overview.check.errors.map((error) => (
              <p key={error} className="flex items-start gap-2 text-sm text-danger-700">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {error}
              </p>
            ))}
            {overview.check.warnings.map((warning) => (
              <p key={warning} className="flex items-start gap-2 text-sm text-warning-700">
                <Info className="mt-0.5 h-4 w-4 shrink-0" /> {warning}
              </p>
            ))}
          </div>
        ) : (
          <p className="flex items-center gap-2 text-sm text-success-700">
            <CheckCircle2 className="h-4 w-4" /> Der gespeicherte Entwurf hat keine Blocker.
          </p>
        )}
        {dirty ? <p className="text-xs text-ink-500">Die Prüfung bezieht sich auf den zuletzt gespeicherten Entwurf. Beim Freigeben wird vorher gespeichert.</p> : null}
        {canManage ? (
          <div className="flex flex-wrap gap-2">
            {dirty ? (
              <Button icon={<Save className="h-4 w-4" />} disabled={busy} onClick={() => void onSave()}>
                Entwurf speichern
              </Button>
            ) : null}
            <Button variant="primary" icon={<Rocket className="h-4 w-4" />} loading={busy} disabled={!dirty && !overview.unpublishedChanges} onClick={() => void onPublish()}>
              Prüfen und freigeben
            </Button>
          </div>
        ) : null}
        {overview.versions.length ? (
          <ul className="divide-y divide-ink-100 rounded-md border border-ink-200 text-sm">
            {overview.versions.map((version) => (
              <li key={version.versionNo} className="flex items-center gap-3 px-3 py-2">
                <span className="font-medium text-ink-800">Version {version.versionNo}</span>
                {version.versionNo === overview.publishedVersionNo ? <span className="text-xs text-success-700">aktuell freigegeben</span> : null}
                <span className="text-xs text-ink-500">{hydrated ? formatDateTime(version.createdAt) : ""}</span>
                {canManage ? (
                  <Button size="sm" variant="ghost" className="ml-auto" icon={<History className="h-3.5 w-3.5" />} disabled={busy} onClick={() => onRestore(version.versionNo)}>
                    In Entwurf laden
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </Section>

      <Section title="Identität" description="Wie der Setter auftritt. Er gibt sich immer als digitaler Assistent zu erkennen.">
        <Grid>
          <TextField label="Name" value={identity.name} onChange={(value) => update((next) => void (next.identity.name = value))} disabled={off} />
          <TextField label="Rolle" value={identity.role} onChange={(value) => update((next) => void (next.identity.role = value))} disabled={off} />
          <Field label="Anrede">
            <Select value={identity.address} disabled={off} onChange={(event) => update((next) => void (next.identity.address = event.target.value as "du" | "sie"))}>
              <option value="du">Du</option>
              <option value="sie">Sie</option>
            </Select>
          </Field>
          <Field label="Emojis">
            <Select value={identity.emoji} disabled={off} onChange={(event) => update((next) => void (next.identity.emoji = event.target.value as "none" | "sparse" | "normal"))}>
              <option value="none">Keine</option>
              <option value="sparse">Sparsam</option>
              <option value="normal">Normal</option>
            </Select>
          </Field>
          <NumberField label="Höchstlänge je Nachricht" suffix="Zeichen" min={80} max={1000} value={identity.maxLength} onChange={(value) => update((next) => void (next.identity.maxLength = value ?? 400))} disabled={off} />
          <TextField label="Stil" value={identity.style} onChange={(value) => update((next) => void (next.identity.style = value))} disabled={off} />
        </Grid>
      </Section>

      <Section title="Terminbuchung" description="Der Setter bietet nur Zeiten an, die im Kalender wirklich frei sind, und bucht nur einen angebotenen Termin.">
        <Toggle label="Terminbuchung aktiv" checked={booking.enabled} onChange={(value) => update((next) => void (next.booking.enabled = value))} disabled={off} />
        {booking.enabled ? (
          <>
            <Grid>
              <Field label="Kalender" hint={usable.length ? undefined : "Noch kein Kalender verbunden."}>
                <Select value={booking.connectionId ?? ""} disabled={off} onChange={(event) => update((next) => void (next.booking.connectionId = event.target.value || null))}>
                  <option value="">— wählen —</option>
                  {usable.map((calendar) => (
                    <option key={calendar.id} value={calendar.id}>
                      {calendar.providerLabel}
                      {calendar.calendarName ? ` · ${calendar.calendarName}` : calendar.accountLabel ? ` · ${calendar.accountLabel}` : ""}
                    </option>
                  ))}
                </Select>
              </Field>
              <div className="flex items-end pb-1">
                <Link href="/settings/integrations/calendar" className="text-sm font-medium text-brand-600 hover:underline">
                  Kalender verbinden oder verwalten
                </Link>
              </div>
              <NumberField label="Dauer" suffix="Minuten" min={10} max={480} value={booking.durationMinutes} onChange={(value) => update((next) => void (next.booking.durationMinutes = value ?? 30))} disabled={off} />
              <NumberField label="Puffer" suffix="Minuten" min={0} max={240} value={booking.bufferMinutes} onChange={(value) => update((next) => void (next.booking.bufferMinutes = value ?? 0))} disabled={off} />
              <NumberField label="Vorlauf" suffix="Stunden" min={0} max={336} value={booking.leadTimeHours} onChange={(value) => update((next) => void (next.booking.leadTimeHours = value ?? 0))} disabled={off} />
              <NumberField label="Zeitraum" suffix="Tage" min={1} max={60} value={booking.horizonDays} onChange={(value) => update((next) => void (next.booking.horizonDays = value ?? 14))} disabled={off} />
              <NumberField label="Anzahl Vorschläge" min={1} max={5} value={booking.slotsToOffer} onChange={(value) => update((next) => void (next.booking.slotsToOffer = value ?? 2))} disabled={off} />
              <Field label="Termine für">
                <Select value={booking.staffUserId ?? ""} disabled={off} onChange={(event) => update((next) => void (next.booking.staffUserId = event.target.value || null))}>
                  <option value="">Lead-Inhaber bzw. Administrator</option>
                  {members.map((member) => (
                    <option key={member.id} value={member.id}>{member.name}</option>
                  ))}
                </Select>
              </Field>
            </Grid>
            <HoursEditor label="Buchungszeiten" value={booking.businessHours} onChange={(value) => update((next) => void (next.booking.businessHours = value))} disabled={off} />
            <Toggle label="Nur qualifizierte Leads buchen lassen" checked={booking.requireQualified} onChange={(value) => update((next) => void (next.booking.requireQualified = value))} disabled={off} />
            <Toggle label="Lead in den Kalendertermin einladen" checked={booking.inviteLead} onChange={(value) => update((next) => void (next.booking.inviteLead = value))} disabled={off} />
            <Grid>
              <NumberField label="Erinnerung vorher" suffix="Stunden" nullable min={1} max={168} value={booking.reminderHoursBefore} onChange={(value) => update((next) => void (next.booking.reminderHoursBefore = value))} disabled={off} />
              <TemplatePicker label="Vorlage für die Erinnerung" value={booking.reminderTemplateId} onChange={(value) => update((next) => void (next.booking.reminderTemplateId = value))} templates={templates} purpose="reminder" disabled={off} />
            </Grid>
          </>
        ) : null}
      </Section>
    </div>
  );
}
