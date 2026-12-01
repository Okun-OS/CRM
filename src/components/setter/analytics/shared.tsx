"use client";

import * as React from "react";
import { api, ApiError } from "@/lib/api-client";
import { formatDate } from "@/lib/format";
import { Select } from "@/components/ui/field";
import { useHydrated } from "@/components/ui/use-hydrated";
import type { SetterPeriod } from "@/lib/setter/analytics";

/**
 * Gemeinsame Bausteine der Setter-Auswertung: Zeitraum-Auswahl, Laden der
 * Daten und die Anzeige des Zeitraums (erst nach dem Laden im Browser, weil
 * Server und Browser in unterschiedlichen Zeitzonen rechnen).
 */

const DAY = 24 * 60 * 60 * 1000;

export function PeriodSelect({
  value,
  onChange,
  options,
  id,
}: {
  value: number;
  onChange: (days: number) => void;
  options: readonly number[];
  id?: string;
}) {
  return (
    <Select
      id={id}
      value={String(value)}
      onChange={(event) => onChange(Number(event.target.value))}
      className="h-8 w-40 text-xs"
      aria-label="Zeitraum"
    >
      {options.map((days) => (
        <option key={days} value={days}>
          Letzte {days} Tage
        </option>
      ))}
    </Select>
  );
}

/** „01.11.2026 – 01.12.2026“ — erst nach dem Laden im Browser. */
export function PeriodText({ period }: { period: SetterPeriod | null | undefined }) {
  const hydrated = useHydrated();
  if (!period || !hydrated) return <span>…</span>;
  return (
    <span className="tabular-nums">
      {formatDate(period.from)} – {formatDate(period.to)}
    </span>
  );
}

type LoadState<T> = { data: T | null; error: string | null; loading: boolean };

/**
 * Lädt eine Auswertung für die letzten `days` Tage. `mode = "period"` schickt
 * `from`/`to` (bis jetzt), `mode = "days"` nur `days`.
 */
export function useSetterAnalytics<T>(endpoint: "metrics" | "funnel" | "weaknesses", days: number, mode: "period" | "days"): LoadState<T> {
  const [state, setState] = React.useState<LoadState<T>>({ data: null, error: null, loading: true });

  React.useEffect(() => {
    const controller = new AbortController();
    const search = new URLSearchParams();
    if (mode === "period") {
      const to = new Date();
      search.set("from", new Date(to.getTime() - days * DAY).toISOString());
      search.set("to", to.toISOString());
    } else {
      search.set("days", String(days));
    }
    setState((current) => ({ ...current, loading: true, error: null }));
    api
      .get<T>(`/api/v1/setter/${endpoint}?${search.toString()}`, { signal: controller.signal })
      .then((data) => setState({ data, error: null, loading: false }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          data: null,
          error: error instanceof ApiError ? error.message : "Die Auswertung konnte nicht geladen werden.",
          loading: false,
        });
      });
    return () => controller.abort();
  }, [endpoint, days, mode]);

  return state;
}

export function ErrorNote({ message }: { message: string }) {
  return <p className="rounded-md bg-danger-50 px-3 py-2 text-xs text-danger-700">{message}</p>;
}
