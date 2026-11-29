import type { Metadata } from "next";
import { getActor } from "@/lib/auth/session";
import { listSessions } from "@/server/services/auth";
import { prisma } from "@/lib/db";
import { PageHeader } from "@/components/ui/misc";
import { getMyNotificationSettings } from "@/server/services/notification-preferences";
import { ProfileForms } from "./profile-forms";
import { NotificationSettings } from "./notification-settings";

export const metadata: Metadata = { title: "Profil & Sicherheit" };
export const dynamic = "force-dynamic";

export default async function ProfileSettingsPage() {
  const actor = await getActor();
  if (!actor) return null;

  const [user, sessions, notifications] = await Promise.all([
    prisma.user.findUnique({
      where: { id: actor.userId },
      select: { name: true, email: true, timezone: true, locale: true, twoFactorEnabledAt: true },
    }),
    listSessions(actor),
    getMyNotificationSettings(actor),
  ]);

  return (
    <div className="space-y-5">
      <PageHeader title="Profil & Sicherheit" description="Deine persönlichen Angaben, dein Passwort, deine aktiven Sitzungen und deine Benachrichtigungen." />
      <ProfileForms
        profile={{
          name: user?.name ?? actor.name,
          email: user?.email ?? actor.email,
          timezone: user?.timezone ?? "Europe/Berlin",
          locale: user?.locale ?? "de-DE",
        }}
        twoFactorEnabled={Boolean(user?.twoFactorEnabledAt)}
        sessions={sessions}
      />
      <NotificationSettings initial={notifications.events} />
    </div>
  );
}
