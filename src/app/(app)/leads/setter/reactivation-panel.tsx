"use client";

import * as React from "react";
import { Eye, Rocket } from "lucide-react";
import { api } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";
import { REACTIVATION_SEGMENTS, REACTIVATION_SKIP_REASONS, type ReactivationSegment, type ReactivationSkipReason } from "@/lib/setter/reactivation";
import { useHydrated } from "@/components/ui/use-hydrated";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Checkbox, Field, Select } from "@/components/ui/field";
import { useToast } from "@/components/ui/toast";
import { NumberField } from "./editors";
import { errorText } from "./client-utils";
import type { SetterTemplate } from "./types";

type Preview = { considered: number; selected: number; skipped: Partial<Record<ReactivationSkipReason, number>>; sample: { id: string; name: string }[] };
type Run = { id: string; segment: string; status: string; selected: number; queued: number; skipped: Partial<Record<ReactivationSkipReason, number>>; createdAt: string };

/** Reaktivierung (§7.14): Vorschau ohne Versand, Start nur mit Bestätigung. */
export function ReactivationPanel({ templates }: { templates: SetterTemplate[] }) {
  const toast = useToast();
  const hydrated = useHydrated();
  const [segment, setSegment] = React.useState<ReactivationSegment>("not_reached");
  const [minAgeDays, setMinAgeDays] = React.useState(14);
  const [maxLeads, setMaxLeads] = React.useState(100);
  const [templateId, setTemplateId] = React.useState("");
  const [confirm, setConfirm] = React.useState(false);
  const [preview, setPreview] = React.useState<Preview | null>(null);
  const [runs, setRuns] = React.useState<Run[]>([]);
  const [busy, setBusy] = React.useState<string | null>(null);
  const approved = templates.filter((template) => template.status === "APPROVED");

  React.useEffect(() => {
    void api.get<Run[]>("/api/v1/setter/reactivation").then(setRuns).catch(() => undefined);
  }, []);
  React.useEffect(() => setPreview(null), [segment, minAgeDays, maxLeads]);

  const criteria = { segment, minAgeDays, maxLeads };
  return (
    <Card>
      <CardHeader title="Reaktivierung von Bestandsleads" description="Leads mit Einwilligung, die nie geantwortet, keinen Termin oder ihren Termin verpasst haben, erneut anschreiben – mit genehmigter Vorlage." />
      <CardBody className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Segment">
            <Select value={segment} onChange={(event) => setSegment(event.target.value as ReactivationSegment)}>
              {Object.entries(REACTIVATION_SEGMENTS).map(([key, label]) => (
                <option key={key} value={key}>{label}</option>
              ))}
            </Select>
          </Field>
          <NumberField label="Mindestalter" suffix="Tage" min={7} max={730} value={minAgeDays} onChange={(value) => setMinAgeDays(Math.min(730, Math.max(7, value ?? 14)))} />
          <NumberField label="Höchstens" suffix="Leads" min={1} max={500} value={maxLeads} onChange={(value) => setMaxLeads(Math.min(500, Math.max(1, value ?? 100)))} />
        </div>
        <Button
          icon={<Eye className="h-4 w-4" />}
          loading={busy === "preview"}
          onClick={async () => {
            setBusy("preview");
            try {
              setPreview(await api.post<Preview>("/api/v1/setter/reactivation/preview", criteria));
            } catch (error) {
              toast.error("Keine Vorschau", errorText(error));
            } finally {
              setBusy(null);
            }
          }}
        >
          Vorschau (ohne Versand)
        </Button>

        {preview ? (
          <div className="space-y-3 rounded-md border border-ink-200 bg-ink-50/50 p-3 text-sm">
            <p>
              <strong>{preview.selected}</strong> von {preview.considered} Leads im Segment würden angeschrieben.
              {preview.sample.length ? ` Zum Beispiel: ${preview.sample.map((entry) => entry.name).join(", ")}.` : ""}
            </p>
            {Object.keys(preview.skipped).length ? (
              <ul className="grid gap-1 text-xs text-ink-600 sm:grid-cols-2">
                {Object.entries(preview.skipped).map(([reason, count]) => (
                  <li key={reason}>{REACTIVATION_SKIP_REASONS[reason as ReactivationSkipReason] ?? reason}: {count}</li>
                ))}
              </ul>
            ) : null}
            {preview.selected > 0 ? (
              <>
                <Field label="Vorlage">
                  <Select value={templateId} onChange={(event) => setTemplateId(event.target.value)}>
                    <option value="">Genehmigte Vorlage wählen …</option>
                    {approved.map((template) => (
                      <option key={template.id} value={template.id}>{template.name}</option>
                    ))}
                  </Select>
                </Field>
                <label className="flex items-start gap-2 text-xs text-ink-700">
                  <Checkbox className="mt-0.5" checked={confirm} onChange={(event) => setConfirm(event.target.checked)} />
                  Ich bestätige den Versand an {preview.selected} Leads. Meta berechnet Vorlagen-Nachrichten; das Tageslimit verteilt den Rest auf die Folgetage.
                </label>
                <Button
                  variant="primary"
                  icon={<Rocket className="h-4 w-4" />}
                  disabled={!templateId || !confirm}
                  loading={busy === "start"}
                  onClick={async () => {
                    setBusy("start");
                    try {
                      const run = await api.post<Run & { scheduledFor: string }>("/api/v1/setter/reactivation", { ...criteria, templateId, confirm: true });
                      toast.success(`${run.queued} Nachrichten eingeplant`, "Versand zur nächsten Geschäftszeit.");
                      setRuns((previous) => [run, ...previous]);
                      setPreview(null);
                      setConfirm(false);
                    } catch (error) {
                      toast.error("Nicht gestartet", errorText(error));
                    } finally {
                      setBusy(null);
                    }
                  }}
                >
                  Reaktivierung starten
                </Button>
              </>
            ) : null}
          </div>
        ) : null}

        {runs.length ? (
          <div>
            <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-ink-500">Bisherige Läufe</div>
            <ul className="divide-y divide-ink-100 text-sm">
              {runs.map((run) => (
                <li key={run.id} className="flex flex-wrap gap-x-3 py-2">
                  <span className="text-ink-800">{REACTIVATION_SEGMENTS[run.segment as ReactivationSegment] ?? run.segment}</span>
                  <span className="text-ink-500">ausgewählt {run.selected} · eingeplant {run.queued}</span>
                  <span className="ml-auto text-xs text-ink-400">{hydrated ? formatDateTime(run.createdAt) : ""}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </CardBody>
    </Card>
  );
}
