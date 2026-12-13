"use client";

import * as React from "react";
import { Pencil, Plus, RefreshCw, Send, Trash2 } from "lucide-react";
import { api } from "@/lib/api-client";
import { TEMPLATE_PURPOSES } from "@/lib/setter/codes";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardHeader } from "@/components/ui/card";
import { Field, Input, Select, Textarea } from "@/components/ui/field";
import { EmptyState } from "@/components/ui/empty-state";
import { ConfirmDialog, Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { errorText } from "./client-utils";
import type { SetterTemplate } from "./types";

const STATUS_TONE: Record<string, "neutral" | "warning" | "success" | "danger"> = {
  DRAFT: "neutral",
  SUBMITTED: "warning",
  APPROVED: "success",
  REJECTED: "danger",
  PAUSED: "warning",
  DISABLED: "danger",
};

type Form = { id: string | null; baseName: string; category: "marketing" | "utility" | "authentication"; purpose: string; body: string };
const EMPTY: Form = { id: null, baseName: "", category: "marketing", purpose: "first_message", body: "" };

/** Vorlagenverwaltung (§6): anlegen, bearbeiten, einreichen, Status. */
export function TemplatesPanel({ templates, canManage, onChanged }: { templates: SetterTemplate[]; canManage: boolean; onChanged: () => Promise<void> }) {
  const toast = useToast();
  const [form, setForm] = React.useState<Form | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [deleting, setDeleting] = React.useState<SetterTemplate | null>(null);

  const act = async (key: string, call: () => Promise<unknown>, success: string) => {
    setBusy(key);
    try {
      await call();
      toast.success(success);
      await onChanged();
      return true;
    } catch (error) {
      toast.error("Nicht möglich", errorText(error));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    if (!form) return;
    const ok = form.id
      ? await act("save", () => api.patch(`/api/v1/setter/templates/${form.id}`, { body: form.body, category: form.category, purpose: form.purpose }), "Vorlage gespeichert")
      : await act("save", () => api.post("/api/v1/setter/templates", { baseName: form.baseName, category: form.category, purpose: form.purpose, body: form.body, language: "de" }), "Vorlage angelegt");
    if (ok) setForm(null);
  };

  return (
    <Card>
      <CardHeader
        title="WhatsApp-Vorlagen"
        description="Nachrichten außerhalb des 24-Stunden-Fensters brauchen eine von Meta genehmigte Vorlage. Eine genehmigte Vorlage zu ändern erzeugt eine neue Version, die erneut geprüft wird."
        action={canManage ? <Button size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => setForm(EMPTY)}>Vorlage anlegen</Button> : undefined}
      />
      {templates.length ? (
        <ul className="divide-y divide-ink-100">
          {templates.map((template) => (
            <li key={template.id} className="space-y-1.5 px-5 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-ink-900">{template.name}</span>
                <Badge tone={STATUS_TONE[template.status] ?? "neutral"}>{template.statusLabel}</Badge>
                <span className="text-xs text-ink-500">{TEMPLATE_PURPOSES[template.purpose] ?? template.purpose} · {template.category}</span>
                {canManage ? (
                  <div className="ml-auto flex flex-wrap gap-1">
                    {template.status === "DRAFT" || template.status === "REJECTED" ? (
                      <Button size="sm" variant="outline" icon={<Send className="h-3.5 w-3.5" />} loading={busy === `submit:${template.id}`} onClick={() => void act(`submit:${template.id}`, () => api.post(`/api/v1/setter/templates/${template.id}/submit`), "Zur Prüfung eingereicht")}>
                        Einreichen
                      </Button>
                    ) : null}
                    {template.status === "SUBMITTED" ? (
                      <Button size="sm" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} loading={busy === `refresh:${template.id}`} onClick={() => void act(`refresh:${template.id}`, () => api.post(`/api/v1/setter/templates/${template.id}/refresh`), "Status abgefragt")}>
                        Status abfragen
                      </Button>
                    ) : null}
                    <Button size="sm" variant="ghost" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setForm({ id: template.id, baseName: template.baseName, category: template.category as Form["category"], purpose: template.purpose, body: template.body })}>
                      Bearbeiten
                    </Button>
                    <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setDeleting(template)}>
                      Löschen
                    </Button>
                  </div>
                ) : null}
              </div>
              <p className="whitespace-pre-wrap text-sm text-ink-600">{template.body}</p>
              {template.rejectionReason ? <p className="text-xs text-danger-600">Abgelehnt: {template.rejectionReason}</p> : null}
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState compact title="Noch keine Vorlage" description="Lege zuerst die Vorlage für die Erstnachricht an und reiche sie bei Meta ein." />
      )}

      <Modal
        open={Boolean(form)}
        onClose={() => setForm(null)}
        title={form?.id ? "Vorlage bearbeiten" : "Vorlage anlegen"}
        description="Platzhalter: {{vorname}}, {{nachname}}, {{angebot}}, {{kampagne}}, {{unternehmen}} – in Terminerinnerung und No-Show-Nachfassen zusätzlich {{termin_datum}} und {{termin_uhrzeit}}. Nicht am Anfang oder Ende, nicht direkt hintereinander."
        size="lg"
        footer={
          <>
            <Button onClick={() => setForm(null)}>Abbrechen</Button>
            <Button variant="primary" loading={busy === "save"} disabled={!form?.body.trim() || (!form?.id && !form?.baseName.trim())} onClick={() => void save()}>
              Speichern
            </Button>
          </>
        }
      >
        {form ? (
          <div className="space-y-3">
            <Field label="Name" hint="Kleinbuchstaben, Ziffern und _ — wird bei Meta als Vorlagenname verwendet.">
              <Input value={form.baseName} disabled={Boolean(form.id)} onChange={(event) => setForm({ ...form, baseName: event.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "_") })} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Zweck">
                <Select value={form.purpose} onChange={(event) => setForm({ ...form, purpose: event.target.value })}>
                  {Object.entries(TEMPLATE_PURPOSES).map(([key, label]) => (
                    <option key={key} value={key}>{label}</option>
                  ))}
                </Select>
              </Field>
              <Field label="Kategorie bei Meta">
                <Select value={form.category} onChange={(event) => setForm({ ...form, category: event.target.value as Form["category"] })}>
                  <option value="marketing">Marketing</option>
                  <option value="utility">Service (Utility)</option>
                </Select>
              </Field>
            </div>
            <Field label="Text">
              <Textarea rows={5} value={form.body} onChange={(event) => setForm({ ...form, body: event.target.value })} />
            </Field>
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={Boolean(deleting)}
        onClose={() => setDeleting(null)}
        title="Vorlage löschen?"
        description={`„${deleting?.name ?? ""}“ wird gelöscht. Abläufe, die sie verwenden, senden danach nichts mehr, bis eine andere Vorlage gewählt ist.`}
        loading={busy === "delete"}
        onConfirm={async () => {
          if (deleting && (await act("delete", () => api.delete(`/api/v1/setter/templates/${deleting.id}`), "Vorlage gelöscht"))) setDeleting(null);
        }}
      />
    </Card>
  );
}
