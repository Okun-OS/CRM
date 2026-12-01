import Link from "next/link";
import { ChevronRight, MessageCircle } from "lucide-react";
import { prisma } from "@/lib/db";
import { Badge } from "@/components/ui/badge";
import { Card, CardBody, CardHeader } from "@/components/ui/card";

/** Karte im Integrationskatalog: WhatsApp Business für den KI-Setter. */
export async function WhatsAppCard({ organizationId }: { organizationId: string }) {
  const connections = await prisma.waConnection.findMany({
    where: { organizationId, status: { not: "DISCONNECTED" } },
    select: { mode: true, status: true, displayPhoneNumber: true, verifiedName: true },
  });
  const live = connections.filter((connection) => connection.mode === "LIVE");
  const failing = live.some((connection) => connection.status === "ERROR");
  const sandbox = connections.some((connection) => connection.mode === "SANDBOX");

  return (
    <Card>
      <CardHeader title="WhatsApp" />
      <CardBody className="p-0">
        <Link href="/settings/integrations/whatsapp" className="flex flex-wrap items-center gap-4 px-4 py-4 transition-colors hover:bg-ink-50">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-600">
            <MessageCircle className="h-4 w-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-ink-900">WhatsApp Business</span>
              {failing ? (
                <Badge tone="danger" dot>Fehler</Badge>
              ) : live.length > 0 ? (
                <Badge tone="success" dot>
                  {live.map((connection) => connection.displayPhoneNumber ?? connection.verifiedName ?? "Verbunden").join(", ")}
                </Badge>
              ) : sandbox ? (
                <Badge tone="warning" dot>Testmodus</Badge>
              ) : (
                <Badge tone="neutral">Nicht verbunden</Badge>
              )}
            </span>
            <span className="mt-1 block text-xs text-ink-600">
              Eigene WhatsApp-Business-Rufnummer für den KI-Setter: Erstnachricht an neue Leads, Gespräch, Terminbuchung.
            </span>
          </span>
          <ChevronRight className="h-4 w-4 shrink-0 text-ink-400" />
        </Link>
      </CardBody>
    </Card>
  );
}
