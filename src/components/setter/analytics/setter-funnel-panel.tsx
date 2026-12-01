"use client";

import * as React from "react";
import { cn } from "@/lib/cn";
import {
  OUTCOME_LABELS,
  formatCount,
  formatDuration,
  formatPercent,
  type EndedOutcome,
  type FunnelEnded,
  type SetterFunnel,
} from "@/lib/setter/analytics";
import { Badge, type BadgeTone } from "@/components/ui/badge";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { SkeletonTable } from "@/components/ui/skeleton";
import { DataTable, Td, Th, Tr } from "@/components/ui/table";
import { ErrorNote, PeriodSelect, PeriodText, useSetterAnalytics } from "./shared";

/**
 * Gesprächs-Funnel (Leitfaden §9.2): je Phase erreicht, Verweildauer, geendet
 * nach beobachtbarem Grund und aktuell aktiv. „Keine Antwort“ beschreibt den
 * Zustand (letzte Setter-Nachricht seit mehr als 72 Stunden unbeantwortet),
 * nicht die Ursache.
 */

const PERIODS = [7, 30, 90] as const;
/** Reihenfolge = Priorität der Ergebnisse. */
const ENDED_ORDER: EndedOutcome[] = ["opt_out", "booked", "handover", "closed", "no_answer"];
const ENDED_TONE: Record<EndedOutcome, BadgeTone> = {
  opt_out: "danger",
  booked: "success",
  handover: "warning",
  closed: "neutral",
  no_answer: "neutral",
};

function EndedCell({ ended }: { ended: FunnelEnded }) {
  if (ended.total === 0) return <span className="text-ink-400">0</span>;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="mr-1 font-medium tabular-nums text-ink-900">{formatCount(ended.total)}</span>
      {ENDED_ORDER.filter((outcome) => ended[outcome] > 0).map((outcome) => (
        <Badge key={outcome} tone={ENDED_TONE[outcome]}>
          {OUTCOME_LABELS[outcome]} {formatCount(ended[outcome])}
        </Badge>
      ))}
    </div>
  );
}

export function SetterFunnelPanel({ defaultDays = 30, className }: { defaultDays?: number; className?: string }) {
  const [days, setDays] = React.useState(defaultDays);
  const { data, error, loading } = useSetterAnalytics<SetterFunnel>("funnel", days, "period");

  return (
    <Card className={className}>
      <CardHeader
        title="Gesprächs-Funnel"
        description={
          <>
            {data ? `${formatCount(data.conversations)} Gespräche begonnen · ` : null}Nur echte Gespräche · Zeitraum:{" "}
            <PeriodText period={data?.period} />
          </>
        }
        action={<PeriodSelect value={days} onChange={setDays} options={PERIODS} id="setter-funnel-period" />}
      />
      {error ? (
        <CardBody>
          <ErrorNote message={error} />
        </CardBody>
      ) : null}
      {!data && loading ? <SkeletonTable rows={6} /> : null}
      {data && data.conversations === 0 ? (
        <CardBody>
          <p className="text-sm text-ink-500">Keine Daten – im Zeitraum hat kein echtes Gespräch begonnen.</p>
        </CardBody>
      ) : null}
      {data && data.conversations > 0 ? (
        <div className={cn(loading && "opacity-60")} aria-busy={loading}>
          <DataTable>
            <thead>
              <tr>
                <Th>Phase</Th>
                <Th align="right">Erreicht</Th>
                <Th align="right">Verweildauer</Th>
                <Th>Geendet</Th>
                <Th align="right">Aktuell aktiv</Th>
              </tr>
            </thead>
            <tbody>
              {data.phases.map((phase) => (
                <Tr key={phase.key}>
                  <Td>
                    <span className="font-medium text-ink-900">{phase.label}</span>
                    {!phase.configured ? (
                      <span className="ml-2 align-middle">
                        <Badge>nicht in der Konfiguration</Badge>
                      </span>
                    ) : null}
                  </Td>
                  <Td align="right" className="tabular-nums">
                    {formatCount(phase.reached)}
                    <span className="block text-2xs text-ink-400">
                      {phase.reachedRate.rate === null ? "Keine Daten" : formatPercent(phase.reachedRate.rate)} von{" "}
                      {formatCount(phase.reachedRate.denominator)}
                    </span>
                  </Td>
                  <Td align="right" className="tabular-nums">
                    {phase.dwell.value === null ? <span className="text-ink-400">Keine Daten</span> : formatDuration(phase.dwell.value)}
                    <span className="block text-2xs text-ink-400">Median · n = {formatCount(phase.dwell.n)}</span>
                  </Td>
                  <Td>
                    <EndedCell ended={phase.ended} />
                  </Td>
                  <Td align="right" className="tabular-nums">
                    {formatCount(phase.active)}
                  </Td>
                </Tr>
              ))}
              {data.withoutPhase.conversations > 0 ? (
                <Tr>
                  <Td>
                    <span className="text-ink-600">Ohne Phase</span>
                    <span className="block text-2xs text-ink-400">noch keine Phase erreicht</span>
                  </Td>
                  <Td align="right" className="tabular-nums">
                    {formatCount(data.withoutPhase.conversations)}
                  </Td>
                  <Td align="right">
                    <span className="text-ink-400">–</span>
                  </Td>
                  <Td>
                    <EndedCell ended={data.withoutPhase.ended} />
                  </Td>
                  <Td align="right" className="tabular-nums">
                    {formatCount(data.withoutPhase.active)}
                  </Td>
                </Tr>
              ) : null}
            </tbody>
          </DataTable>
          <p className="px-5 py-3 text-2xs leading-relaxed text-ink-400">
            Kohorte: Gespräche, die im Zeitraum begonnen haben. Verweildauer: Median bis zum nächsten Phasenwechsel. Ergebnis je
            Gespräch in dieser Reihenfolge: Opt-out, gebucht, Übergabe, geschlossen, keine Antwort (letzte Setter-Nachricht seit mehr
            als 72 Stunden unbeantwortet – beschreibt den Zustand, nicht die Ursache), sonst aktiv.
          </p>
        </div>
      ) : null}
    </Card>
  );
}
