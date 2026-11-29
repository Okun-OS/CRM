"use client";

import * as React from "react";
import { Bell, Mail, Smartphone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/field";

export type NotificationSetting = {
  key: string;
  group: string;
  label: string;
  description: string;
  inApp: boolean;
  push: boolean;
  email: boolean;
  /** Gibt es für dieses Ereignis eine E-Mail? (bisher nur Meta-Leads) */
  emailAvailable: boolean;
  isDefault?: boolean;
};

/**
 * Ereignisse × Kanäle (Glocke, Push, E-Mail) zum An- und Abhaken. Speichert erst auf
 * Knopfdruck; „Speichern“ ist nur aktiv, wenn sich etwas geändert hat.
 */
export function NotificationMatrix({
  events,
  onSave,
  saving,
}: {
  events: NotificationSetting[];
  onSave: (events: { key: string; inApp: boolean; push: boolean; email: boolean }[]) => Promise<void>;
  saving?: boolean;
}) {
  const [draft, setDraft] = React.useState(events);
  React.useEffect(() => setDraft(events), [events]);

  const dirty = draft.some((entry) => {
    const original = events.find((event) => event.key === entry.key);
    return !original || original.inApp !== entry.inApp || original.push !== entry.push || original.email !== entry.email;
  });

  function toggle(key: string, channel: "inApp" | "push" | "email") {
    setDraft((current) => current.map((entry) => (entry.key === key ? { ...entry, [channel]: !entry[channel] } : entry)));
  }

  const groups = Array.from(new Set(draft.map((entry) => entry.group)));

  return (
    <div className="space-y-3">
      <div className="overflow-hidden rounded-md border border-ink-200">
        <table className="w-full text-left text-sm">
          <thead className="bg-ink-50 text-2xs font-medium uppercase tracking-wide text-ink-500">
            <tr>
              <th className="px-3 py-2">Ereignis</th>
              <th className="w-20 px-2 py-2 text-center">
                <span className="inline-flex items-center gap-1">
                  <Bell className="h-3 w-3" aria-hidden /> Glocke
                </span>
              </th>
              <th className="w-20 px-2 py-2 text-center">
                <span className="inline-flex items-center gap-1">
                  <Smartphone className="h-3 w-3" aria-hidden /> Push
                </span>
              </th>
              <th className="w-20 px-2 py-2 text-center">
                <span className="inline-flex items-center gap-1">
                  <Mail className="h-3 w-3" aria-hidden /> E-Mail
                </span>
              </th>
            </tr>
          </thead>
          {groups.map((group) => (
            <tbody key={group} className="divide-y divide-ink-100 border-t border-ink-200">
              <tr>
                <td colSpan={4} className="bg-ink-50/50 px-3 py-1.5 text-2xs font-semibold text-ink-600">
                  {group}
                </td>
              </tr>
              {draft
                .filter((entry) => entry.group === group)
                .map((entry) => (
                  <tr key={entry.key}>
                    <td className="px-3 py-2">
                      <span className="block text-xs font-medium text-ink-900">{entry.label}</span>
                      <span className="block text-2xs leading-relaxed text-ink-500">{entry.description}</span>
                    </td>
                    <td className="px-2 py-2 text-center">
                      <Checkbox
                        checked={entry.inApp}
                        onChange={() => toggle(entry.key, "inApp")}
                        aria-label={`${entry.label}: Glocke`}
                      />
                    </td>
                    <td className="px-2 py-2 text-center">
                      <Checkbox checked={entry.push} onChange={() => toggle(entry.key, "push")} aria-label={`${entry.label}: Push`} />
                    </td>
                    <td className="px-2 py-2 text-center">
                      {entry.emailAvailable ? (
                        <Checkbox checked={entry.email} onChange={() => toggle(entry.key, "email")} aria-label={`${entry.label}: E-Mail`} />
                      ) : (
                        <span className="text-xs text-ink-300" title="Für dieses Ereignis gibt es keine E-Mail.">—</span>
                      )}
                    </td>
                  </tr>
                ))}
            </tbody>
          ))}
        </table>
      </div>
      <p className="text-2xs text-ink-500">
        E-Mails gehen an die Anmelde-Adresse der Person. Bei Meta-Leads ist es die ausführliche Lead-Mail mit Kontaktdaten und Antworten
        aus dem Formular.
      </p>
      <div className="flex items-center gap-2">
        <Button
          variant="primary"
          size="sm"
          loading={saving}
          disabled={!dirty}
          onClick={() => void onSave(draft.map(({ key, inApp, push, email }) => ({ key, inApp, push, email })))}
        >
          Speichern
        </Button>
        {dirty ? (
          <Button size="sm" variant="ghost" onClick={() => setDraft(events)}>
            Verwerfen
          </Button>
        ) : null}
      </div>
    </div>
  );
}
