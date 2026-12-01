"use client";

import * as React from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Grid, ListEditor, Section, TextField } from "./editors";
import type { DraftApi } from "./types";

/**
 * Wissen & Inhalte: Was der Setter sagen darf. Fakten nur aus diesen Inhalten –
 * alles andere übergibt er an einen Menschen (Schutzregeln §8.4).
 */
export function KnowledgeTab({ draftApi }: { draftApi: DraftApi }) {
  const { draft, update, canManage } = draftApi;
  const off = !canManage;
  return (
    <div className="space-y-4">
      <Section title="Angebot" description="Name, Beschreibung, Preis und Vorteile – die einzige Quelle für Aussagen über das Angebot.">
        <Grid>
          <TextField label="Name des Angebots" hint="Wird auch für {{angebot}} verwendet." value={draft.offer.name} onChange={(value) => update((next) => void (next.offer.name = value))} disabled={off} />
          <TextField label="Preisangabe" hint="Nur, was der Setter nennen darf." value={draft.offer.priceText} onChange={(value) => update((next) => void (next.offer.priceText = value))} disabled={off} />
        </Grid>
        <TextField label="Beschreibung" multiline rows={4} value={draft.offer.description} onChange={(value) => update((next) => void (next.offer.description = value))} disabled={off} />
        <TextField label="Konditionen" multiline value={draft.offer.conditions} onChange={(value) => update((next) => void (next.offer.conditions = value))} disabled={off} />
        <Grid>
          <ListEditor label="Vorteile" items={draft.offer.benefits} onChange={(items) => update((next) => void (next.offer.benefits = items))} disabled={off} max={20} />
          <ListEditor label="Alleinstellungsmerkmale" items={draft.offer.sellingPoints} onChange={(items) => update((next) => void (next.offer.sellingPoints = items))} disabled={off} max={20} />
        </Grid>
      </Section>

      <Section title="Einwände" description="Typische Einwände mit freigegebenen Antworten. Der Setter nutzt nur diese Antworten.">
        {draft.objections.map((entry, index) => (
          <div key={index} className="space-y-2 rounded-md border border-ink-200 p-3">
            <TextField label="Einwand" value={entry.objection} onChange={(value) => update((next) => void (next.objections[index].objection = value))} disabled={off} placeholder="z. B. Das ist uns zu teuer." />
            <TextField label="Freigegebene Antwort" multiline value={entry.response} onChange={(value) => update((next) => void (next.objections[index].response = value))} disabled={off} />
            {!off ? (
              <Button size="sm" variant="ghost" icon={<Trash2 className="h-4 w-4" />} onClick={() => update((next) => void next.objections.splice(index, 1))}>
                Entfernen
              </Button>
            ) : null}
          </div>
        ))}
        {!off && draft.objections.length < 50 ? (
          <Button size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => update((next) => void next.objections.push({ objection: "", response: "" }))}>
            Einwand hinzufügen
          </Button>
        ) : null}
      </Section>

      <Section title="Zulässige und verbotene Aussagen" description="Alles, was nicht aus freigegebenen Inhalten stammt (z. B. Preise, Rabatte, Garantien), wird vor dem Versand blockiert und an einen Menschen übergeben.">
        <ListEditor label="Zulässige Aussagen" items={draft.rules.allowed} onChange={(items) => update((next) => void (next.rules.allowed = items))} disabled={off} max={50} />
        <ListEditor label="Verbotene Aussagen" items={draft.rules.forbidden} onChange={(items) => update((next) => void (next.rules.forbidden = items))} disabled={off} max={50} />
        <TextField label="Preis- und Rabattgrenzen" multiline value={draft.rules.priceLimits} onChange={(value) => update((next) => void (next.rules.priceLimits = value))} disabled={off} />
      </Section>

      <Section title="Wissensbasis" description="Fragen und Antworten, Abläufe, Rahmenbedingungen. Der Setter sucht passende Einträge zu jeder Nachricht.">
        {draft.knowledge.map((entry, index) => (
          <div key={index} className="space-y-2 rounded-md border border-ink-200 p-3">
            <TextField label="Titel" value={entry.title} onChange={(value) => update((next) => void (next.knowledge[index].title = value))} disabled={off} />
            <TextField label="Inhalt" multiline rows={4} value={entry.content} onChange={(value) => update((next) => void (next.knowledge[index].content = value))} disabled={off} />
            {!off ? (
              <Button size="sm" variant="ghost" icon={<Trash2 className="h-4 w-4" />} onClick={() => update((next) => void next.knowledge.splice(index, 1))}>
                Entfernen
              </Button>
            ) : null}
          </div>
        ))}
        {!off && draft.knowledge.length < 100 ? (
          <Button size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => update((next) => void next.knowledge.push({ title: "", content: "" }))}>
            Eintrag hinzufügen
          </Button>
        ) : null}
      </Section>
    </div>
  );
}
