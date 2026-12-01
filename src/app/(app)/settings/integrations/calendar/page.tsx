import type { Metadata } from "next";
import { getActor } from "@/lib/auth/session";
import { can } from "@/lib/context";
import { getCalendarSettings } from "@/server/setter/calendar/settings";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/misc";
import { Breadcrumb } from "@/components/crm/record-detail";
import { CalendarView } from "./calendar-view";

export const metadata: Metadata = { title: "Kalender für den WhatsApp-Setter" };
export const dynamic = "force-dynamic";

type SearchParams = { connect?: string | string[]; reason?: string | string[]; provider?: string | string[] };

function single(value: string | string[] | undefined): string | null {
  return typeof value === "string" ? value : null;
}

export default async function SetterCalendarSettingsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const actor = await getActor();
  if (!actor) return null;

  if (!can(actor, "setter.read")) {
    return (
      <Card>
        <EmptyState
          title="Keine Berechtigung"
          description="Die Kalender des WhatsApp-Setters sehen nur Personen mit Zugriff auf den Setter."
        />
      </Card>
    );
  }

  const params = await searchParams;
  const connect = single(params.connect);
  return (
    <div className="space-y-5">
      <PageHeader
        breadcrumb={<Breadcrumb items={[{ label: "Integrationen", href: "/settings/integrations" }, { label: "Kalender" }]} />}
        title="Kalender für den WhatsApp-Setter"
        description="In diesen Kalender bucht der WhatsApp-Setter Termine – nur zu Zeiten, die dort wirklich frei sind."
      />
      <CalendarView
        initial={await getCalendarSettings(actor)}
        canManage={can(actor, "setter.manage")}
        result={
          connect === "ok" || connect === "failed"
            ? { connect, reason: single(params.reason), provider: single(params.provider) }
            : null
        }
      />
    </div>
  );
}
