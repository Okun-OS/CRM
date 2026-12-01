import type { Metadata } from "next";
import { getActor } from "@/lib/auth/session";
import { can } from "@/lib/context";
import { getWhatsAppSettings } from "@/server/setter/whatsapp/connections";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/misc";
import { Breadcrumb } from "@/components/crm/record-detail";
import { WhatsAppView } from "./whatsapp-view";

export const metadata: Metadata = { title: "WhatsApp Business" };
export const dynamic = "force-dynamic";

export default async function WhatsAppSettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ connect?: string; reason?: string }>;
}) {
  const actor = await getActor();
  if (!actor) return null;

  if (!can(actor, "setter.read")) {
    return (
      <Card>
        <EmptyState title="Keine Berechtigung" description="Die WhatsApp-Verbindung des Setters ist für Ihre Rolle nicht freigegeben." />
      </Card>
    );
  }

  // Rückmeldung aus dem Embedded Signup (?provider=whatsapp&connect=ok|failed&reason=…)
  const params = await searchParams;
  const connect: "ok" | "failed" | null = params.connect === "ok" ? "ok" : params.connect === "failed" ? "failed" : null;
  const result = connect ? { connect, reason: typeof params.reason === "string" ? params.reason.slice(0, 40) : null } : null;

  return (
    <div className="space-y-5">
      <PageHeader
        breadcrumb={<Breadcrumb items={[{ label: "Integrationen", href: "/settings/integrations" }, { label: "WhatsApp Business" }]} />}
        title="WhatsApp Business für den Setter"
        description="Verbinden Sie Ihre eigene WhatsApp-Business-Rufnummer. Über sie schreibt der KI-Setter neue Leads an, führt das Gespräch und bucht Termine."
      />
      <WhatsAppView initial={await getWhatsAppSettings(actor)} result={result} />
    </div>
  );
}
