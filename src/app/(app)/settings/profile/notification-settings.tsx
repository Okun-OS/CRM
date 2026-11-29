"use client";

import * as React from "react";
import { api, ApiError } from "@/lib/api-client";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { useToast } from "@/components/ui/toast";
import { NotificationMatrix, type NotificationSetting } from "@/components/settings/notification-matrix";
import { PushDevices } from "@/components/settings/push-devices";

/** Profil → Benachrichtigungen: worüber und wie, dazu die eigenen Push-Geräte. */
export function NotificationSettings({ initial }: { initial: NotificationSetting[] }) {
  const toast = useToast();
  const [events, setEvents] = React.useState(initial);
  const [saving, setSaving] = React.useState(false);

  async function save(next: { key: string; inApp: boolean; push: boolean; email: boolean }[]) {
    setSaving(true);
    try {
      const result = await api.put<{ events: NotificationSetting[] }>("/api/v1/notifications/settings", { events: next });
      setEvents(result.events);
      toast.success("Benachrichtigungen gespeichert");
    } catch (cause) {
      toast.error(cause instanceof ApiError ? cause.message : "Speichern fehlgeschlagen.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card id="benachrichtigungen">
      <CardHeader
        title="Benachrichtigungen"
        description="Worüber du informiert wirst: in der Glocke oben im CRM, als Push-Nachricht auf Handy oder Rechner und bei Meta-Leads auch per E-Mail."
      />
      <CardBody className="space-y-6">
        <NotificationMatrix events={events} onSave={save} saving={saving} />
        <div className="border-t border-ink-100 pt-4">
          <p className="mb-2 text-sm font-semibold text-ink-900">Push-Nachrichten</p>
          <PushDevices />
        </div>
      </CardBody>
    </Card>
  );
}
