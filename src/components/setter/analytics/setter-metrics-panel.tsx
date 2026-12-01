"use client";

import * as React from "react";
import { cn } from "@/lib/cn";
import {
  formatCount,
  formatDuration,
  formatPercent,
  type SetterCount,
  type SetterMedian,
  type SetterMetrics,
  type SetterRate,
} from "@/lib/setter/analytics";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { StatTile } from "@/components/ui/stat-tile";
import { ErrorNote, PeriodSelect, PeriodText, useSetterAnalytics } from "./shared";

/**
 * Kennzahlen des WhatsApp-Setters (Leitfaden §9.1). Jede Quote mit Zähler und
 * Nenner, jeder Wert mit Zeitraum; ohne Datengrundlage steht „Keine Daten“ —
 * nie eine geschätzte Zahl.
 */

const PERIODS = [7, 30, 90] as const;
const NO_DATA = "Keine Daten";

type Tile = { label: string; value: string; hint: string; tone?: "neutral" | "danger" | "warning" | "success" };

function fraction(numerator: number | undefined, denominator: number | undefined, unit: string): string {
  return `${formatCount(numerator ?? 0)}/${formatCount(denominator ?? 0)} ${unit}`;
}

function countTile(label: string, metric: SetterCount, unit: string | null, fallbackHint: string): Tile {
  return {
    label,
    value: formatCount(metric.value),
    hint: unit && metric.denominator !== undefined ? fraction(metric.numerator ?? metric.value, metric.denominator, unit) : fallbackHint,
  };
}

function rateTile(label: string, metric: SetterRate, unit: string): Tile {
  return {
    label,
    value: metric.rate === null ? NO_DATA : formatPercent(metric.rate),
    hint: fraction(metric.numerator, metric.denominator, unit),
  };
}

function medianTile(label: string, metric: SetterMedian, unit: string): Tile {
  return {
    label,
    value: metric.value === null ? NO_DATA : formatDuration(metric.value),
    hint: `Median · n = ${formatCount(metric.n)} ${unit}`,
  };
}

function tilesOf(metrics: SetterMetrics): Tile[] {
  return [
    countTile("Bearbeitete Leads", metrics.leadsProcessed, null, "Gespräche mit Erstnachricht im Zeitraum"),
    countTile("Touchpoints", metrics.touchpoints, null, "gesendete Nachrichten an Leads"),
    medianTile("Speed-to-Lead", metrics.speedToLead, "Leads"),
    countTile("Kontaktversuche", metrics.contactAttempts, null, "Erstnachrichten + Follow-ups"),
    rateTile("Zustellquote", metrics.deliveryRate, "Kontaktversuchen"),
    { ...countTile("Fehlgeschlagen", metrics.failed, "Kontaktversuchen", ""), tone: metrics.failed.value > 0 ? "danger" : "neutral" },
    rateTile("Antwortquote", metrics.replyRate, "Gesprächen"),
    countTile("Qualifiziert", metrics.qualified, "bearbeiteten Leads", ""),
    countTile("Hot Leads", metrics.hotLeads, "qualifizierten Leads", ""),
    countTile("Gebuchte Termine", metrics.bookedAppointments, "bearbeiteten Leads", ""),
    rateTile("Setting-Rate", metrics.settingRate, "bearbeiteten Leads"),
    rateTile("Terminquote", metrics.appointmentRate, "qualifizierten Leads"),
    rateTile("Show-Rate", metrics.showRate, "vergangenen Terminen"),
    countTile("No-Shows", metrics.noShows, "vergangenen Terminen", ""),
    medianTile("Reaktionszeit", metrics.responseTime, "Antworten"),
  ];
}

export function SetterMetricsPanel({ defaultDays = 30, className }: { defaultDays?: number; className?: string }) {
  const [days, setDays] = React.useState(defaultDays);
  const { data, error, loading } = useSetterAnalytics<SetterMetrics>("metrics", days, "period");
  const periodLabel = `letzte ${days} Tage`;

  return (
    <Card className={className}>
      <CardHeader
        title="Kennzahlen"
        description={
          <>
            Nur echte Gespräche · Zeitraum: <PeriodText period={data?.period} />
          </>
        }
        action={<PeriodSelect value={days} onChange={setDays} options={PERIODS} id="setter-metrics-period" />}
      />
      <CardBody className="space-y-3">
        {error ? <ErrorNote message={error} /> : null}
        {!data && loading ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {Array.from({ length: 15 }).map((_, index) => (
              <Skeleton key={index} className="h-[74px]" />
            ))}
          </div>
        ) : null}
        {data ? (
          <div className={cn("grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5", loading && "opacity-60")} aria-busy={loading}>
            {tilesOf(data).map((tile) => (
              <StatTile
                key={tile.label}
                label={tile.label}
                value={tile.value}
                hint={tile.hint ? `${tile.hint} · ${periodLabel}` : periodLabel}
                tone={tile.tone}
              />
            ))}
          </div>
        ) : null}
        {data ? (
          <p className="text-2xs leading-relaxed text-ink-400">
            Kohorte: Gespräche, deren Erstnachricht im Zeitraum gesendet wurde; deren Antworten, Qualifizierung und Termine zählen
            bis heute. Touchpoints und Kontaktversuche zählen die im Zeitraum gesendeten Nachrichten.
          </p>
        ) : null}
      </CardBody>
    </Card>
  );
}
