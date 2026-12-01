"use client";

import * as React from "react";
import { FlaskConical, Lightbulb, Play, Send, Star } from "lucide-react";
import { api } from "@/lib/api-client";
import { cn } from "@/lib/cn";
import { SIMULATION_SCENARIOS, scenarioOf } from "@/lib/setter/simulation";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Field, Input, Select, Textarea } from "@/components/ui/field";
import { EmptyState } from "@/components/ui/empty-state";
import { Modal } from "@/components/ui/modal";
import { useToast } from "@/components/ui/toast";
import { errorText } from "./client-utils";
import type { DraftApi, SetterOverview, SimulationRun } from "./types";

const STATE_LABELS: Record<string, { label: string; tone: "success" | "warning" | "danger" | "brand" }> = {
  active: { label: "Läuft", tone: "brand" },
  opt_out: { label: "Opt-out", tone: "danger" },
  handover: { label: "Übergabe", tone: "warning" },
  booked: { label: "Termin gebucht", tone: "success" },
};

const PLAN_LABELS: Record<string, string> = {
  first_message: "Erstnachricht",
  send: "Antwort",
  offer_slots: "Terminvorschläge",
  book: "Buchung",
  handover: "Übergabe",
  handoff_point: "Übergabepunkt",
  opt_out: "Opt-out",
  none: "Keine Antwort",
};

export function SimulationTab({ overview, draftApi, onDraftChanged, dirty }: { overview: SetterOverview; draftApi: DraftApi; onDraftChanged: (next: SetterOverview) => void; dirty: boolean }) {
  const toast = useToast();
  const [runs, setRuns] = React.useState<SimulationRun[] | null>(null);
  const [run, setRun] = React.useState<SimulationRun | null>(null);
  const [source, setSource] = React.useState<"draft" | "published">("draft");
  const [scenario, setScenario] = React.useState<string>("interested");
  const [firstName, setFirstName] = React.useState("Mia");
  const [company, setCompany] = React.useState("Muster GmbH");
  const [answers, setAnswers] = React.useState<Record<string, string>>({});
  const [message, setMessage] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);
  const [insight, setInsight] = React.useState<{ kind: "objection" | "allowed" | "forbidden"; objection: string; response: string; text: string } | null>(null);
  const canManage = draftApi.canManage;
  const questions = draftApi.draft.qualification.questions;

  React.useEffect(() => {
    void api.get<SimulationRun[]>("/api/v1/setter/simulations").then(setRuns).catch(() => setRuns([]));
  }, []);

  const scriptedLeft = React.useMemo(() => {
    if (!run) return [];
    const lines = scenarioOf(run.scenario).lines as readonly string[];
    const sent = run.transcript.filter((entry) => entry.role === "lead").length;
    return lines.slice(sent);
  }, [run]);

  const start = async () => {
    setBusy("start");
    try {
      const created = await api.post<SimulationRun>("/api/v1/setter/simulations", { source, scenario, testLead: { firstName, company, answers } });
      setRun(created);
      setRuns((previous) => [created, ...(previous ?? [])]);
    } catch (error) {
      toast.error("Simulation nicht gestartet", errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const turn = async (text: string) => {
    if (!run) return null;
    setBusy("turn");
    try {
      const next = await api.post<SimulationRun>(`/api/v1/setter/simulations/${run.id}/turn`, { text });
      setRun(next);
      setRuns((previous) => (previous ?? []).map((entry) => (entry.id === next.id ? next : entry)));
      return next;
    } catch (error) {
      toast.error("Keine Antwort", errorText(error));
      return null;
    } finally {
      setBusy(null);
    }
  };

  const playScenario = async () => {
    let current = run;
    for (const line of scriptedLeft) {
      if (!current || current.outcome.state !== "active") break;
      current = await turn(line);
    }
  };

  const feedback = async (body: unknown) => {
    if (!run) return;
    try {
      const next = await api.patch<SimulationRun>(`/api/v1/setter/simulations/${run.id}`, body);
      setRun(next);
      toast.success("Gespeichert");
    } catch (error) {
      toast.error("Nicht gespeichert", errorText(error));
    }
  };

  const applyInsight = async () => {
    if (!insight) return;
    setBusy("insight");
    try {
      const body =
        insight.kind === "objection"
          ? { kind: "objection", objection: insight.objection, response: insight.response, expectedRevision: overview.revision }
          : { kind: insight.kind, text: insight.text, expectedRevision: overview.revision };
      onDraftChanged(await api.post<SetterOverview>("/api/v1/setter/insights", body));
      toast.success("In den Entwurf übernommen", "Wirkt erst nach der Freigabe.");
      setInsight(null);
    } catch (error) {
      toast.error("Nicht übernommen", errorText(error));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-2 rounded-lg border border-brand-200 bg-brand-50/60 px-4 py-3 text-sm text-brand-800">
        <FlaskConical className="mt-0.5 h-4 w-4 shrink-0" />
        Vollständig isoliert: keine WhatsApp-Nachricht, keine Kalenderabfrage oder Buchung, kein Lead. Dieselbe KI und dieselben Schutzregeln wie im Echtbetrieb; der Kalender ist simuliert.
      </div>

      {canManage ? (
        <Card>
          <CardHeader title="Neue Simulation" description={dirty ? "Hinweis: Simuliert wird der zuletzt gespeicherte Entwurf." : undefined} />
          <CardBody className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <Field label="Stand">
                <Select value={source} onChange={(event) => setSource(event.target.value as "draft" | "published")}>
                  <option value="draft">Entwurf</option>
                  <option value="published" disabled={!overview.publishedVersionNo}>Freigegebene Version{overview.publishedVersionNo ? ` ${overview.publishedVersionNo}` : " (keine)"}</option>
                </Select>
              </Field>
              <Field label="Szenario">
                <Select value={scenario} onChange={(event) => setScenario(event.target.value)}>
                  {SIMULATION_SCENARIOS.map((entry) => (
                    <option key={entry.key} value={entry.key}>{entry.label}</option>
                  ))}
                </Select>
              </Field>
              <Field label="Vorname (Testlead)"><Input value={firstName} onChange={(event) => setFirstName(event.target.value)} /></Field>
              <Field label="Firma (Testlead)"><Input value={company} onChange={(event) => setCompany(event.target.value)} /></Field>
            </div>
            {questions.length ? (
              <div className="grid gap-3 sm:grid-cols-2">
                {questions.map((question) => (
                  <Field key={question.key} label={`Vorhandene Antwort: ${question.label}`} hint="Leer lassen, wenn der Setter danach fragen soll.">
                    <Input value={answers[question.key] ?? ""} onChange={(event) => setAnswers({ ...answers, [question.key]: event.target.value })} />
                  </Field>
                ))}
              </div>
            ) : null}
            <Button variant="primary" icon={<Play className="h-4 w-4" />} loading={busy === "start"} onClick={() => void start()}>
              Simulation starten
            </Button>
          </CardBody>
        </Card>
      ) : null}

      {run ? (
        <Card>
          <CardHeader
            title={`${run.scenarioLabel} · ${run.source === "draft" ? "Entwurf" : `Version ${run.versionNo}`}`}
            description={`Score ${run.outcome.score ?? "—"} · Qualifizierung: ${run.outcome.qualificationStatus} · Phase: ${run.outcome.phase ?? "—"}`}
            action={<Badge tone={STATE_LABELS[run.outcome.state]?.tone ?? "brand"}>{STATE_LABELS[run.outcome.state]?.label ?? run.outcome.state}</Badge>}
          />
          <CardBody className="space-y-3">
            <div className="max-h-[560px] space-y-2 overflow-y-auto rounded-md bg-ink-50/60 p-3">
              {run.transcript.map((entry, index) => {
                const correction = run.corrections.find((item) => item.index === index);
                if (entry.role === "system") {
                  return (
                    <p key={index} className="text-center text-2xs text-ink-500">
                      {entry.text}
                    </p>
                  );
                }
                const setter = entry.role === "setter";
                return (
                  <div key={index} className={cn("flex", setter ? "justify-start" : "justify-end")}>
                    <div className={cn("max-w-[85%] rounded-lg px-3 py-2 text-sm shadow-sm", setter ? "bg-white" : "bg-brand-50")}>
                      <div className="whitespace-pre-wrap break-words">{entry.text}</div>
                      {setter && entry.meta ? (
                        <div className="mt-1 flex flex-wrap gap-x-2 text-2xs text-ink-500">
                          <span>{PLAN_LABELS[entry.meta.plan ?? ""] ?? entry.meta.plan}</span>
                          {entry.meta.phase ? <span>· Phase {entry.meta.phase}</span> : null}
                          {entry.meta.extracted?.length ? <span>· erfasst: {entry.meta.extracted.map((item) => `${item.key}=${item.value}`).join(", ")}</span> : null}
                          {entry.meta.sandbox ? <span className="text-warning-700">· Testmodus ohne KI-Schlüssel</span> : null}
                        </div>
                      ) : null}
                      {entry.meta?.draft ? (
                        <div className="mt-1 rounded bg-danger-50 px-2 py-1 text-2xs text-danger-700">
                          Von den Schutzregeln verworfen: „{entry.meta.draft}“{entry.meta.claimIssues?.length ? ` (${entry.meta.claimIssues.join(", ")})` : ""}
                        </div>
                      ) : null}
                      {correction ? <div className="mt-1 rounded bg-success-50 px-2 py-1 text-2xs text-success-700">Besser wäre: {correction.better}</div> : null}
                      {setter && canManage ? <CorrectionInput onSave={(better) => void feedback({ correction: { index, better } })} /> : null}
                    </div>
                  </div>
                );
              })}
            </div>

            {run.outcome.state === "active" && canManage ? (
              <div className="space-y-2">
                {scriptedLeft.length ? (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-ink-600">
                    Nächste Zeile im Szenario:
                    <Button size="sm" variant="outline" loading={busy === "turn"} onClick={() => void turn(scriptedLeft[0])}>
                      „{scriptedLeft[0]}“
                    </Button>
                    <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void playScenario()}>
                      Szenario durchspielen
                    </Button>
                  </div>
                ) : null}
                <div className="flex gap-2">
                  <Input
                    value={message}
                    placeholder="Als Lead antworten …"
                    onChange={(event) => setMessage(event.target.value)}
                    onKeyDown={async (event) => {
                      if (event.key === "Enter" && message.trim()) {
                        event.preventDefault();
                        if (await turn(message.trim())) setMessage("");
                      }
                    }}
                  />
                  <Button variant="primary" icon={<Send className="h-4 w-4" />} loading={busy === "turn"} disabled={!message.trim()} onClick={async () => { if (await turn(message.trim())) setMessage(""); }}>
                    Senden
                  </Button>
                </div>
              </div>
            ) : null}

            {canManage ? (
              <div className="flex flex-wrap items-center gap-3 border-t border-ink-200/70 pt-3">
                <span className="text-xs text-ink-600">Bewertung:</span>
                <div className="flex gap-0.5">
                  {[1, 2, 3, 4, 5].map((value) => (
                    <button key={value} type="button" aria-label={`${value} von 5`} onClick={() => void feedback({ rating: value })}>
                      <Star className={cn("h-5 w-5", (run.rating ?? 0) >= value ? "fill-warning-400 text-warning-500" : "text-ink-300")} />
                    </button>
                  ))}
                </div>
                <Button size="sm" variant="outline" className="ml-auto" icon={<Lightbulb className="h-4 w-4" />} onClick={() => setInsight({ kind: "objection", objection: run.transcript.filter((entry) => entry.role === "lead").at(-1)?.text ?? "", response: run.corrections.at(-1)?.better ?? "", text: "" })}>
                  Erkenntnis übernehmen
                </Button>
              </div>
            ) : null}
          </CardBody>
        </Card>
      ) : null}

      <Card>
        <CardHeader title="Bisherige Simulationen" />
        {runs && runs.length ? (
          <ul className="divide-y divide-ink-100">
            {runs.map((entry) => (
              <li key={entry.id}>
                <button type="button" onClick={() => setRun(entry)} className={cn("flex w-full flex-wrap items-center gap-2 px-5 py-2.5 text-left text-sm hover:bg-ink-50", run?.id === entry.id && "bg-brand-50/60")}>
                  <span className="font-medium text-ink-800">{entry.scenarioLabel}</span>
                  <span className="text-xs text-ink-500">{entry.source === "draft" ? "Entwurf" : `Version ${entry.versionNo}`}</span>
                  <Badge tone={STATE_LABELS[entry.outcome.state]?.tone ?? "brand"}>{STATE_LABELS[entry.outcome.state]?.label ?? entry.outcome.state}</Badge>
                  {entry.rating ? <span className="ml-auto text-xs text-ink-500">{entry.rating}/5</span> : null}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <CardBody>
            <EmptyState compact title="Noch keine Simulation" description="Starte oben ein Szenario, um den Setter gefahrlos zu testen." />
          </CardBody>
        )}
      </Card>

      <Modal
        open={Boolean(insight)}
        onClose={() => setInsight(null)}
        title="Erkenntnis übernehmen"
        description="Schreibt in den Entwurf – wirkt erst nach der Freigabe."
        footer={
          <>
            <Button onClick={() => setInsight(null)}>Abbrechen</Button>
            <Button
              variant="primary"
              loading={busy === "insight"}
              disabled={!insight || (insight.kind === "objection" ? !insight.objection.trim() || !insight.response.trim() : !insight.text.trim())}
              onClick={() => void applyInsight()}
            >
              In den Entwurf übernehmen
            </Button>
          </>
        }
      >
        {insight ? (
          <div className="space-y-3">
            <Field label="Art">
              <Select value={insight.kind} onChange={(event) => setInsight({ ...insight, kind: event.target.value as "objection" | "allowed" | "forbidden" })}>
                <option value="objection">Einwand mit freigegebener Antwort</option>
                <option value="allowed">Zulässige Aussage</option>
                <option value="forbidden">Verbotene Aussage</option>
              </Select>
            </Field>
            {insight.kind === "objection" ? (
              <>
                <Field label="Einwand"><Input value={insight.objection} onChange={(event) => setInsight({ ...insight, objection: event.target.value })} /></Field>
                <Field label="Freigegebene Antwort"><Textarea rows={3} value={insight.response} onChange={(event) => setInsight({ ...insight, response: event.target.value })} /></Field>
              </>
            ) : (
              <Field label="Aussage"><Textarea rows={3} value={insight.text} onChange={(event) => setInsight({ ...insight, text: event.target.value })} /></Field>
            )}
          </div>
        ) : null}
      </Modal>
    </div>
  );
}

function CorrectionInput({ onSave }: { onSave: (better: string) => void }) {
  const [open, setOpen] = React.useState(false);
  const [value, setValue] = React.useState("");
  if (!open) {
    return (
      <button type="button" className="mt-1 text-2xs font-medium text-brand-600 hover:underline" onClick={() => setOpen(true)}>
        Korrektur: besser wäre …
      </button>
    );
  }
  return (
    <div className="mt-1 flex gap-1">
      <Input className="h-7 text-xs" autoFocus value={value} placeholder="Besser wäre …" onChange={(event) => setValue(event.target.value)} />
      <Button
        size="sm"
        disabled={!value.trim()}
        onClick={() => {
          onSave(value.trim());
          setOpen(false);
          setValue("");
        }}
      >
        Speichern
      </Button>
    </div>
  );
}
