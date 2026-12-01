"use client";

import * as React from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { SETTER_SOURCES, SOURCE_LABELS } from "@/lib/setter/definition";
import { Button } from "@/components/ui/button";
import { Field, Input, Select } from "@/components/ui/field";
import { Grid, HoursEditor, ListEditor, NumberField, Section, TemplatePicker, TextField, Toggle } from "./editors";
import { TemplatesPanel } from "./templates-panel";
import { ReactivationPanel } from "./reactivation-panel";
import type { DraftApi, SetterTemplate } from "./types";

const TIMEZONES = ["Europe/Berlin", "Europe/Vienna", "Europe/Zurich", "Europe/London", "Europe/Paris", "Europe/Madrid", "Europe/Rome", "Europe/Amsterdam", "Europe/Warsaw", "America/New_York", "UTC"];

export function FlowsTab({ draftApi, templates, onTemplatesChanged }: { draftApi: DraftApi; templates: SetterTemplate[]; onTemplatesChanged: () => Promise<void> }) {
  const { draft, update, canManage } = draftApi;
  const off = !canManage;
  const { timing } = draft;

  return (
    <div className="space-y-4">
      <Section title="Erstnachricht" description="Die erste Nachricht an einen neuen Lead ist immer eine von Meta genehmigte Vorlage (§5.1).">
        <TemplatePicker
          label="Vorlage der Erstnachricht"
          hint="Platzhalter: {{vorname}}, {{nachname}}, {{angebot}}, {{kampagne}}, {{unternehmen}} – fehlende Werte werden durch die Ersatzwerte unten ersetzt."
          value={draft.firstMessage.templateId}
          onChange={(value) => update((next) => void (next.firstMessage.templateId = value))}
          templates={templates}
          purpose="first_message"
          disabled={off}
        />
        <Grid>
          <TextField label="Ersatzwert für {{vorname}}" hint="Leer = Platzhalter entfällt" value={draft.firstMessage.fallbacks.vorname ?? ""} onChange={(value) => update((next) => void (next.firstMessage.fallbacks.vorname = value))} disabled={off} />
          <TextField label="Ersatzwert für {{angebot}}" value={draft.firstMessage.fallbacks.angebot ?? ""} onChange={(value) => update((next) => void (next.firstMessage.fallbacks.angebot = value))} disabled={off} />
        </Grid>
      </Section>

      <Section title="Versandzeitpunkt und Speed-to-Lead" description="Wann die Erstnachricht rausgeht und wie viele Kontaktversuche pro Tag höchstens.">
        <Grid cols={3}>
          <Field label="Erstnachricht">
            <Select value={timing.mode} disabled={off} onChange={(event) => update((next) => void (next.timing.mode = event.target.value as "immediate" | "delay"))}>
              <option value="immediate">Sofort</option>
              <option value="delay">Mit Verzögerung</option>
            </Select>
          </Field>
          {timing.mode === "delay" ? (
            <NumberField label="Verzögerung" suffix="Minuten" min={0} max={1440} value={timing.delayMinutes} onChange={(value) => update((next) => void (next.timing.delayMinutes = value ?? 0))} disabled={off} />
          ) : null}
          <NumberField label="Tageslimit Kontaktversuche" min={1} max={10000} value={timing.dailyLimit} onChange={(value) => update((next) => void (next.timing.dailyLimit = value ?? 1))} disabled={off} />
          <Field label="Zeitzone">
            <Select value={timing.timezone} disabled={off} onChange={(event) => update((next) => void (next.timing.timezone = event.target.value))}>
              {[timing.timezone, ...TIMEZONES.filter((zone) => zone !== timing.timezone)].map((zone) => (
                <option key={zone} value={zone}>{zone}</option>
              ))}
            </Select>
          </Field>
        </Grid>
        <HoursEditor label="Versandzeiten" hint="Follow-ups, Erinnerungen und Reaktivierungen gehen nur in diesem Fenster raus." value={timing.businessHours} onChange={(value) => update((next) => void (next.timing.businessHours = value))} disabled={off} />
        <Toggle
          label="Erstnachricht auch außerhalb der Versandzeiten (außer nachts 21–8 Uhr)"
          hint="Speed-to-Lead: Neue Leads werden sofort angeschrieben – nachts nie."
          checked={timing.firstMessageAnyTime}
          onChange={(value) => update((next) => void (next.timing.firstMessageAnyTime = value))}
          disabled={off}
        />
      </Section>

      <Section title="Quellen & Auslöser" description="Bei welchen neuen Leads der Setter startet. Ohne WhatsApp-Einwilligung startet er nie.">
        <div className="grid gap-2 sm:grid-cols-2">
          {SETTER_SOURCES.map((source) => (
            <Toggle
              key={source}
              label={SOURCE_LABELS[source]}
              checked={draft.triggers.sources.includes(source)}
              onChange={(value) =>
                update((next) => {
                  next.triggers.sources = value ? [...next.triggers.sources, source] : next.triggers.sources.filter((entry) => entry !== source);
                })
              }
              disabled={off}
            />
          ))}
        </div>
      </Section>

      <PhasesSection draftApi={draftApi} />
      <QualificationSection draftApi={draftApi} />

      <Section title="Follow-ups" description="Nachhaken, wenn der Lead nicht antwortet. Innerhalb von 24 Stunden nach seiner letzten Nachricht als freier Text, danach nur mit genehmigter Vorlage.">
        {draft.followups.map((followup, index) => (
          <div key={index} className="space-y-3 rounded-md border border-ink-200 p-3">
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium text-ink-800">Follow-up {index + 1}</span>
              {!off ? (
                <button type="button" aria-label="Entfernen" className="text-ink-400 hover:text-danger-600" onClick={() => update((next) => void next.followups.splice(index, 1))}>
                  <Trash2 className="h-4 w-4" />
                </button>
              ) : null}
            </div>
            <Grid>
              <NumberField label="Nach" suffix="Stunden ohne Antwort" min={1} max={1440} value={followup.afterHours} onChange={(value) => update((next) => void (next.followups[index].afterHours = value ?? 1))} disabled={off} />
              <TemplatePicker label="Vorlage (nach 24 Stunden)" value={followup.templateId} onChange={(value) => update((next) => void (next.followups[index].templateId = value))} templates={templates} purpose="followup" disabled={off} />
            </Grid>
            <TextField label="Text im 24-Stunden-Fenster" multiline value={followup.text} onChange={(value) => update((next) => void (next.followups[index].text = value))} disabled={off} />
          </div>
        ))}
        {!off && draft.followups.length < 5 ? (
          <Button size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => update((next) => void next.followups.push({ afterHours: (next.followups.at(-1)?.afterHours ?? 0) + 48, templateId: null, text: "" }))}>
            Follow-up hinzufügen
          </Button>
        ) : null}
      </Section>

      <Section title="Übergabe an den Vertrieb" description="Wann ein Mensch übernimmt. Bei Übergabe pausiert die KI und das Team bekommt eine Zusammenfassung.">
        <Grid>
          <NumberField label="Übergabepunkt (Score)" hint="Leer = kein automatischer Übergabepunkt" nullable min={1} max={100} value={draft.handoff.atScore} onChange={(value) => update((next) => void (next.handoff.atScore = value))} disabled={off} />
          <div className="pt-6">
            <Toggle label="Hot Leads melden" hint="Qualifiziert, aber noch ohne Termin → Benachrichtigung ans Team." checked={draft.handoff.notifyHotLeads} onChange={(value) => update((next) => void (next.handoff.notifyHotLeads = value))} disabled={off} />
          </div>
        </Grid>
        <ListEditor label="Übergabe-Bedingungen" hint="Wann der Setter an einen Menschen übergibt." items={draft.rules.escalation} onChange={(items) => update((next) => void (next.rules.escalation = items))} disabled={off} max={20} placeholder="z. B. Sonderwunsch beim Vertrag" />
        <ListEditor label="Abbruch-Bedingungen" items={draft.rules.abortConditions} onChange={(items) => update((next) => void (next.rules.abortConditions = items))} disabled={off} max={20} placeholder="z. B. Beschwerde" />
      </Section>

      <Section title="No-Show-Nachfassen" description="Nach einem verpassten Termin einmal nachfassen – nur mit genehmigter Vorlage.">
        <Toggle label="No-Show-Nachfassen aktiv" checked={draft.noShow.enabled} onChange={(value) => update((next) => void (next.noShow.enabled = value))} disabled={off} />
        {draft.noShow.enabled ? (
          <Grid>
            <NumberField label="Nach" suffix="Stunden" min={0} max={168} value={draft.noShow.delayHours} onChange={(value) => update((next) => void (next.noShow.delayHours = value ?? 0))} disabled={off} />
            <TemplatePicker label="Vorlage" value={draft.noShow.templateId} onChange={(value) => update((next) => void (next.noShow.templateId = value))} templates={templates} purpose="no_show" disabled={off} />
          </Grid>
        ) : null}
      </Section>

      <TemplatesPanel templates={templates} canManage={canManage} onChanged={onTemplatesChanged} />
      {canManage ? <ReactivationPanel templates={templates} /> : null}
    </div>
  );
}

function PhasesSection({ draftApi }: { draftApi: DraftApi }) {
  const { draft, update, canManage } = draftApi;
  const off = !canManage;
  const move = (index: number, delta: number) =>
    update((next) => {
      const target = index + delta;
      if (target < 0 || target >= next.phases.length) return;
      const [phase] = next.phases.splice(index, 1);
      next.phases.splice(target, 0, phase);
    });
  return (
    <Section title="Gesprächsphasen" description="Reihenfolge und Ziel jeder Phase. Der Setter führt flexibel, kehrt aber immer zum Gesprächsziel zurück.">
      <ul className="space-y-2">
        {draft.phases.map((phase, index) => (
          <li key={phase.key} className="space-y-2 rounded-md border border-ink-200 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="checkbox"
                className="h-4 w-4 rounded border-ink-300 text-brand-500"
                aria-label="Phase aktiv"
                checked={phase.enabled}
                disabled={off}
                onChange={(event) => update((next) => void (next.phases[index].enabled = event.target.checked))}
              />
              <Input className="h-8 max-w-[220px]" value={phase.label} disabled={off} onChange={(event) => update((next) => void (next.phases[index].label = event.target.value))} />
              <span className="text-2xs text-ink-400">{phase.key}</span>
              {!off ? (
                <div className="ml-auto flex gap-1">
                  <Button size="icon" variant="ghost" aria-label="Nach oben" onClick={() => move(index, -1)} disabled={index === 0}><ArrowUp className="h-4 w-4" /></Button>
                  <Button size="icon" variant="ghost" aria-label="Nach unten" onClick={() => move(index, 1)} disabled={index === draft.phases.length - 1}><ArrowDown className="h-4 w-4" /></Button>
                </div>
              ) : null}
            </div>
            <Input value={phase.goal} placeholder="Ziel der Phase" disabled={off} onChange={(event) => update((next) => void (next.phases[index].goal = event.target.value))} />
          </li>
        ))}
      </ul>
    </Section>
  );
}

const ANSWER_TYPES = { text: "Text", number: "Zahl", choice: "Auswahl", yes_no: "Ja/Nein" } as const;

function QualificationSection({ draftApi }: { draftApi: DraftApi }) {
  const { draft, update, canManage } = draftApi;
  const off = !canManage;
  const questions = draft.qualification.questions;
  const addQuestion = () =>
    update((next) => {
      let n = next.qualification.questions.length + 1;
      while (next.qualification.questions.some((question) => question.key === `frage_${n}`)) n++;
      next.qualification.questions.push({ key: `frage_${n}`, label: "", required: false, weight: 10, answerType: "text", options: [], disqualifying: [] });
    });
  return (
    <Section title="Qualifizierung" description="Fragen, Gewichtung, Pflicht und Ausschlussantworten. Bekannte Antworten (z. B. aus dem Lead-Formular) fragt der Setter nicht erneut.">
      <NumberField label="Schwelle „qualifiziert“ (Score)" min={0} max={100} value={draft.qualification.qualifiedThreshold} onChange={(value) => update((next) => void (next.qualification.qualifiedThreshold = value ?? 0))} disabled={off} />
      {questions.map((question, index) => (
        <div key={index} className="space-y-3 rounded-md border border-ink-200 p-3">
          <div className="grid gap-3 sm:grid-cols-[1fr_160px]">
            <TextField label="Frage" value={question.label} onChange={(value) => update((next) => void (next.qualification.questions[index].label = value))} disabled={off} placeholder="z. B. Wie viele Mitarbeitende habt ihr?" />
            <TextField
              label="Schlüssel"
              hint="a–z, 0–9, _ — passend zum Feld im Lead-Formular"
              value={question.key}
              onChange={(value) => update((next) => void (next.qualification.questions[index].key = value.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 40)))}
              disabled={off}
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Antworttyp">
              <Select value={question.answerType} disabled={off} onChange={(event) => update((next) => void (next.qualification.questions[index].answerType = event.target.value as keyof typeof ANSWER_TYPES))}>
                {Object.entries(ANSWER_TYPES).map(([key, label]) => (
                  <option key={key} value={key}>{label}</option>
                ))}
              </Select>
            </Field>
            <NumberField label="Gewichtung" min={0} max={100} value={question.weight} onChange={(value) => update((next) => void (next.qualification.questions[index].weight = value ?? 0))} disabled={off} />
            <div className="pt-6">
              <Toggle label="Pflicht" checked={question.required} onChange={(value) => update((next) => void (next.qualification.questions[index].required = value))} disabled={off} />
            </div>
          </div>
          {question.answerType === "choice" ? (
            <ListEditor label="Auswahlmöglichkeiten" items={question.options} onChange={(items) => update((next) => void (next.qualification.questions[index].options = items))} disabled={off} max={20} />
          ) : null}
          <ListEditor label="Ausschluss-Antworten" hint="Enthält die Antwort einen dieser Begriffe, ist der Lead nicht qualifiziert." items={question.disqualifying} onChange={(items) => update((next) => void (next.qualification.questions[index].disqualifying = items))} disabled={off} max={20} />
          {!off ? (
            <Button size="sm" variant="ghost" icon={<Trash2 className="h-4 w-4" />} onClick={() => update((next) => void next.qualification.questions.splice(index, 1))}>
              Frage entfernen
            </Button>
          ) : null}
        </div>
      ))}
      {!off && questions.length < 20 ? (
        <Button size="sm" icon={<Plus className="h-4 w-4" />} onClick={addQuestion}>
          Frage hinzufügen
        </Button>
      ) : null}
      <ListEditor label="Muss-Fragen (frei formuliert)" items={draft.rules.mustAsk} onChange={(items) => update((next) => void (next.rules.mustAsk = items))} disabled={off} max={20} />
    </Section>
  );
}

