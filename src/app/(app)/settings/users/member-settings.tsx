"use client";

import * as React from "react";
import { Smartphone } from "lucide-react";
import type { Role } from "@/generated/prisma/enums";
import { api, ApiError } from "@/lib/api-client";
import { ROLE_DESCRIPTIONS, ROLE_LABELS } from "@/lib/rbac";
import { formatDateTime } from "@/lib/format";
import { Drawer } from "@/components/ui/modal";
import { Field, Select } from "@/components/ui/field";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/components/ui/toast";
import { NotificationMatrix, type NotificationSetting } from "@/components/settings/notification-matrix";
import { MemberActivity } from "./member-activity";

type Member = {
  id: string;
  userId: string;
  name: string;
  email: string;
  role: Role;
  status: string;
  team: { id: string; name: string } | null;
};

type Settings = {
  events: NotificationSetting[];
  devices: { id: string; label: string | null; createdAt: string; lastUsedAt: string | null }[];
};

export type MemberTab = "settings" | "activity";

/**
 * Ein Mitglied im Detail, in zwei Reitern:
 * - Einstellungen: Zugang (Rolle, Team) und Benachrichtigungen je Ereignis.
 *   Push-Geräte meldet jede Person selbst an — hier sieht man nur, ob sie es
 *   schon getan hat.
 * - Aktivitäten: was die Person im CRM getan hat (Recht `audit.read`).
 */
export function MemberSettingsDrawer<M extends Member>({
  member,
  teams,
  assignableRoles,
  isSelf,
  tab,
  onTabChange,
  canManage,
  canAudit,
  onClose,
  onUpdateMember,
}: {
  member: M | null;
  teams: { id: string; name: string }[];
  assignableRoles: Role[];
  isSelf: boolean;
  tab: MemberTab;
  onTabChange: (tab: MemberTab) => void;
  canManage: boolean;
  canAudit: boolean;
  onClose: () => void;
  onUpdateMember: (member: M, patch: Record<string, unknown>) => Promise<void>;
}) {
  const toast = useToast();
  const [settings, setSettings] = React.useState<Settings | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const shownTab: MemberTab = tab === "activity" && canAudit ? "activity" : canManage ? "settings" : "activity";
  const memberId = member?.id;

  React.useEffect(() => {
    setSettings(null);
    setError(null);
    if (!memberId || !canManage) return;
    api
      .get<Settings>(`/api/v1/users/${memberId}/notifications`)
      .then(setSettings)
      .catch((cause) => setError(cause instanceof ApiError ? cause.message : "Die Einstellungen konnten nicht geladen werden."));
  }, [memberId, canManage]);

  async function save(events: { key: string; inApp: boolean; push: boolean; email: boolean }[]) {
    if (!member) return;
    setSaving(true);
    try {
      setSettings(await api.put<Settings>(`/api/v1/users/${member.id}/notifications`, { events }));
      toast.success("Benachrichtigungen gespeichert", member.name);
    } catch (cause) {
      toast.error(cause instanceof ApiError ? cause.message : "Speichern fehlgeschlagen.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Drawer open={Boolean(member)} onClose={onClose} title={member?.name ?? ""} description={member?.email} width="lg">
      {member && canManage && canAudit ? (
        <div role="tablist" aria-label="Ansicht" className="mb-4 inline-flex rounded-md border border-ink-200 p-0.5">
          {(
            [
              ["settings", "Einstellungen"],
              ["activity", "Aktivitäten"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={shownTab === key}
              onClick={() => onTabChange(key)}
              className={`rounded px-3 py-1 text-xs font-medium transition-colors ${
                shownTab === key ? "bg-brand-500 text-white" : "text-ink-600 hover:bg-ink-50"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}
      {member && shownTab === "activity" ? <MemberActivity membershipId={member.id} /> : null}
      {member && shownTab === "settings" ? (
        <div className="space-y-6 text-sm">
          <section className="space-y-3">
            <p className="text-sm font-semibold text-ink-900">Zugang</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Rolle" htmlFor="member-role" hint={ROLE_DESCRIPTIONS[member.role]}>
                {isSelf ? (
                  <p className="pt-1">
                    <Badge tone="brand">{ROLE_LABELS[member.role]}</Badge>
                  </p>
                ) : (
                  <Select
                    id="member-role"
                    value={member.role}
                    onChange={(event) => void onUpdateMember(member, { role: event.target.value })}
                  >
                    {Array.from(new Set([member.role, ...assignableRoles])).map((role) => (
                      <option key={role} value={role} disabled={!assignableRoles.includes(role)}>
                        {ROLE_LABELS[role]}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <Field label="Team" htmlFor="member-team">
                <Select
                  id="member-team"
                  value={member.team?.id ?? ""}
                  onChange={(event) => void onUpdateMember(member, { teamId: event.target.value || null })}
                >
                  <option value="">— kein Team —</option>
                  {teams.map((team) => (
                    <option key={team.id} value={team.id}>
                      {team.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <p className="text-2xs text-ink-500">
              Was jede Rolle genau darf, steht unter Einstellungen → Rollen &amp; Rechte.
            </p>
          </section>

          <section className="space-y-3">
            <div>
              <p className="text-sm font-semibold text-ink-900">Benachrichtigungen</p>
              <p className="text-xs text-ink-500">
                Worüber {member.name} in der Glocke, per Push und per E-Mail ({member.email}) informiert wird. Die Person kann das
                unter Profil &amp; Sicherheit selbst anpassen.
              </p>
            </div>
            {error ? <p className="rounded-md bg-danger-50 px-3 py-2 text-xs text-danger-700">{error}</p> : null}
            {settings ? <NotificationMatrix events={settings.events} onSave={save} saving={saving} /> : !error ? <p className="text-xs text-ink-500">Lädt …</p> : null}
          </section>

          {settings ? (
            <section className="space-y-2">
              <p className="text-sm font-semibold text-ink-900">Push-Geräte</p>
              {settings.devices.length === 0 ? (
                <p className="rounded-md bg-warning-50 px-3 py-2 text-xs text-warning-800">
                  Noch kein Gerät angemeldet: Push-Nachrichten kommen erst an, wenn {member.name} Push einmal selbst aktiviert (Profil
                  &amp; Sicherheit → Benachrichtigungen → „Push auf diesem Gerät aktivieren“). Auf dem iPhone muss das CRM dafür auf
                  dem Home-Bildschirm liegen.
                </p>
              ) : (
                <ul className="divide-y divide-ink-100 rounded-md border border-ink-200">
                  {settings.devices.map((device) => (
                    <li key={device.id} className="flex items-center gap-2 px-3 py-2">
                      <Smartphone className="h-3.5 w-3.5 text-ink-400" aria-hidden />
                      <span className="text-xs text-ink-900">{device.label ?? "Gerät"}</span>
                      <span className="text-2xs text-ink-500">
                        {device.lastUsedAt ? `zuletzt benachrichtigt ${formatDateTime(device.lastUsedAt)}` : `angemeldet ${formatDateTime(device.createdAt)}`}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ) : null}
        </div>
      ) : null}
    </Drawer>
  );
}
