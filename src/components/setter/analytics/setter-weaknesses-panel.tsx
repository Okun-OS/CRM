"use client";

import * as React from "react";
import { AlertTriangle } from "lucide-react";
import { cn } from "@/lib/cn";
import { formatCount, type SetterFinding, type SetterFindingAction, type SetterWeaknesses } from "@/lib/setter/analytics";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { SkeletonText } from "@/components/ui/skeleton";
import { ErrorNote, PeriodSelect, PeriodText, useSetterAnalytics } from "./shared";

/**
 * Schwachstellenanalyse (Leitfaden §9.4): Befunde aus den eigenen Daten mit
 * Datengrundlage, Nutzen, Vorschlägen und Risiken. Keine Branchenwerte, keine
 * Prognosen. Eine Aktion (z. B. Vorlage überarbeiten) bietet das Panel nur an,
 * wenn die einbettende Seite `onAction` übergibt.
 */

const PERIODS = [7, 30, 90, 180] as const;

const ACTION_LABELS: Record<SetterFindingAction["type"], string> = {
  revise_template: "Vorlage überarbeiten",
  edit_phases: "Gesprächsphasen bearbeiten",
  edit_followups: "Follow-ups bearbeiten",
  edit_knowledge: "Wissen & Inhalte öffnen",
};

function FindingList({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <p className="text-2xs font-semibold uppercase tracking-wide text-ink-500">{title}</p>
      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-ink-700">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

function FindingCard({ finding, onAction }: { finding: SetterFinding; onAction?: (finding: SetterFinding) => void }) {
  return (
    <li className="rounded-md border border-ink-200/80 bg-white p-4">
      <div className="flex items-start gap-3">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning-500" aria-hidden />
        <div className="min-w-0 flex-1 space-y-2.5">
          <div>
            <p className="text-sm font-semibold text-ink-900">{finding.title}</p>
            <p className="mt-0.5 text-xs text-ink-600">{finding.basis}</p>
          </div>
          <p className="text-xs text-ink-700">
            <span className="font-medium text-ink-800">Nutzen: </span>
            {finding.benefit}
          </p>
          <div className="grid gap-3 md:grid-cols-2">
            <FindingList title="Vorschläge" items={finding.suggestions} />
            <FindingList title="Risiken" items={finding.risks} />
          </div>
          {finding.action && onAction ? (
            <div>
              <Button size="sm" variant="outline" onClick={() => onAction(finding)}>
                {ACTION_LABELS[finding.action.type]}
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </li>
  );
}

export function SetterWeaknessesPanel({
  defaultDays = 30,
  onAction,
  className,
}: {
  defaultDays?: number;
  /** Wird für Befunde mit Aktion angeboten (z. B. Vorlage überarbeiten). */
  onAction?: (finding: SetterFinding) => void;
  className?: string;
}) {
  const [days, setDays] = React.useState(defaultDays);
  const { data, error, loading } = useSetterAnalytics<SetterWeaknesses>("weaknesses", days, "days");

  return (
    <Card className={className}>
      <CardHeader
        title="Schwachstellen"
        description={
          <>
            Vergleiche innerhalb der eigenen Daten · Zeitraum: <PeriodText period={data?.period} />
          </>
        }
        action={<PeriodSelect value={days} onChange={setDays} options={PERIODS} id="setter-weaknesses-period" />}
      />
      <CardBody className={cn("space-y-3", loading && data && "opacity-60")}>
        {error ? <ErrorNote message={error} /> : null}
        {!data && loading ? <SkeletonText lines={4} /> : null}
        {data && !data.enoughData ? (
          <div className="rounded-md bg-ink-50 px-4 py-3">
            <p className="text-sm font-medium text-ink-800">Zu wenig Daten (mindestens {formatCount(data.minConversations)} Gespräche)</p>
            <p className="mt-0.5 text-xs text-ink-500">
              Im Zeitraum: {formatCount(data.conversations)} {data.conversations === 1 ? "Gespräch" : "Gespräche"} mit gesendeter
              Erstnachricht. Ohne ausreichende Datengrundlage gibt es keine Befunde.
            </p>
          </div>
        ) : null}
        {data && data.enoughData && data.findings.length === 0 ? (
          <div className="rounded-md bg-success-50 px-4 py-3">
            <p className="text-sm font-medium text-success-700">Keine Auffälligkeiten</p>
            <p className="mt-0.5 text-xs text-ink-600">
              Geprüft in {formatCount(data.conversations)} Gesprächen: Antwortquote, Vorlagen, Phasen, Abmeldungen und Übergaben.
            </p>
          </div>
        ) : null}
        {data && data.enoughData && data.findings.length > 0 ? (
          <>
            <p className="text-xs text-ink-500">
              {formatCount(data.findings.length)} {data.findings.length === 1 ? "Befund" : "Befunde"} aus{" "}
              {formatCount(data.conversations)} Gesprächen.
            </p>
            <ul className="space-y-3">
              {data.findings.map((finding) => (
                <FindingCard key={finding.id} finding={finding} onAction={onAction} />
              ))}
            </ul>
          </>
        ) : null}
      </CardBody>
    </Card>
  );
}
