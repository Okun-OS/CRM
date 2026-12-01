import type { Metadata } from "next";
import { getActor } from "@/lib/auth/session";
import { can } from "@/lib/context";
import { prisma } from "@/lib/db";
import { getSetterOverview } from "@/server/setter/config";
import { listTemplates } from "@/server/setter/templates";
import { listCalendarConnections } from "@/server/setter/calendar/settings";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/misc";
import { LeadsSubnav } from "../leads-subnav";
import { SetterView } from "./setter-view";
import { SETTER_TABS, type SetterTab } from "./tabs";

export const metadata: Metadata = { title: "WhatsApp-Setter" };
export const dynamic = "force-dynamic";

export default async function SetterPage({ searchParams }: { searchParams: Promise<{ tab?: string | string[] }> }) {
  const actor = await getActor();
  if (!actor) return null;
  if (!can(actor, "setter.read")) {
    return (
      <div className="space-y-5">
        <LeadsSubnav active="setter" showSetter={false} />
        <Card>
          <EmptyState title="Keine Berechtigung" description="Den WhatsApp-Setter sehen nur Personen mit Zugriff auf den Setter." />
        </Card>
      </div>
    );
  }
  const params = await searchParams;
  const requested = typeof params.tab === "string" ? params.tab : "conversations";
  const tab = (SETTER_TABS.some((entry) => entry.key === requested) ? requested : "conversations") as SetterTab;

  const [overview, templates, calendars, members] = await Promise.all([
    getSetterOverview(actor),
    listTemplates(actor),
    listCalendarConnections(actor),
    prisma.membership.findMany({
      where: { organizationId: actor.organizationId, status: "ACTIVE" },
      select: { user: { select: { id: true, name: true } } },
      orderBy: { user: { name: "asc" } },
    }),
  ]);

  return (
    <div className="space-y-5">
      <LeadsSubnav active="setter" showSetter />
      <PageHeader
        title="WhatsApp-Setter"
        description="Schreibt neue Leads mit Einwilligung über WhatsApp an, qualifiziert sie und bucht Termine – Änderungen wirken erst nach Freigabe."
      />
      <SetterView
        initialTab={tab}
        initialOverview={overview}
        initialTemplates={templates}
        calendars={calendars.map(({ id, providerLabel, status, isSandbox, accountLabel, calendarName }) => ({ id, providerLabel, status, isSandbox, accountLabel, calendarName }))}
        members={members.map((member) => ({ id: member.user.id, name: member.user.name }))}
        canSend={can(actor, "whatsapp.send")}
        currentUserId={actor.userId}
      />
    </div>
  );
}
