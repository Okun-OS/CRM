"use client";

import * as React from "react";
import { Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/cn";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Checkbox, Field, Input, Select, Textarea } from "@/components/ui/field";
import type { SetterTemplate } from "./types";

/** Bausteine für die Setter-Formulare. */

export function Section({ title, description, action, children }: { title: string; description?: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <Card>
      <CardHeader title={title} description={description} action={action} />
      <CardBody className="space-y-4">{children}</CardBody>
    </Card>
  );
}

export function Grid({ children, cols = 2 }: { children: React.ReactNode; cols?: 2 | 3 }) {
  return <div className={cn("grid gap-4", cols === 3 ? "sm:grid-cols-3" : "sm:grid-cols-2")}>{children}</div>;
}

export function Toggle({ label, hint, checked, onChange, disabled }: { label: string; hint?: string; checked: boolean; onChange: (value: boolean) => void; disabled?: boolean }) {
  return (
    <label className={cn("flex items-start gap-2.5 text-sm", disabled ? "opacity-70" : "cursor-pointer")}>
      <Checkbox className="mt-0.5" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <span>
        <span className="font-medium text-ink-800">{label}</span>
        {hint ? <span className="block text-xs text-ink-500">{hint}</span> : null}
      </span>
    </label>
  );
}

export function NumberField({
  label,
  hint,
  value,
  onChange,
  min,
  max,
  disabled,
  nullable,
  suffix,
}: {
  label: string;
  hint?: string;
  value: number | null;
  onChange: (value: number | null) => void;
  min?: number;
  max?: number;
  disabled?: boolean;
  nullable?: boolean;
  suffix?: string;
}) {
  return (
    <Field label={label} hint={hint}>
      <div className="flex items-center gap-2">
        <Input
          type="number"
          inputMode="numeric"
          value={value ?? ""}
          min={min}
          max={max}
          disabled={disabled}
          placeholder={nullable ? "aus" : undefined}
          onChange={(event) => {
            const raw = event.target.value;
            if (raw === "") return onChange(nullable ? null : (min ?? 0));
            const parsed = Number(raw);
            if (Number.isFinite(parsed)) onChange(Math.round(parsed));
          }}
        />
        {suffix ? <span className="shrink-0 text-xs text-ink-500">{suffix}</span> : null}
      </div>
    </Field>
  );
}

export function TextField({ label, hint, value, onChange, disabled, placeholder, multiline, rows }: { label: string; hint?: string; value: string; onChange: (value: string) => void; disabled?: boolean; placeholder?: string; multiline?: boolean; rows?: number }) {
  return (
    <Field label={label} hint={hint}>
      {multiline ? (
        <Textarea value={value} rows={rows ?? 3} disabled={disabled} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />
      ) : (
        <Input value={value} disabled={disabled} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />
      )}
    </Field>
  );
}

/** Liste einfacher Texte (Aussagen, Bedingungen …). */
export function ListEditor({ label, hint, items, onChange, disabled, placeholder, max = 50 }: { label: string; hint?: string; items: string[]; onChange: (items: string[]) => void; disabled?: boolean; placeholder?: string; max?: number }) {
  const [next, setNext] = React.useState("");
  const add = () => {
    const value = next.trim();
    if (!value || items.includes(value) || items.length >= max) return;
    onChange([...items, value]);
    setNext("");
  };
  return (
    <Field label={label} hint={hint}>
      <ul className="space-y-1.5">
        {items.map((item, index) => (
          <li key={`${item}-${index}`} className="flex items-start gap-2 rounded-md border border-ink-200 bg-ink-50/50 px-2.5 py-1.5 text-sm text-ink-800">
            <span className="min-w-0 flex-1 break-words">{item}</span>
            {!disabled ? (
              <button type="button" aria-label="Entfernen" className="text-ink-400 hover:text-danger-600" onClick={() => onChange(items.filter((_, position) => position !== index))}>
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </li>
        ))}
        {items.length === 0 ? <li className="text-xs text-ink-400">Noch keine Einträge.</li> : null}
      </ul>
      {!disabled ? (
        <div className="mt-1.5 flex gap-2">
          <Input
            value={next}
            placeholder={placeholder}
            onChange={(event) => setNext(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                add();
              }
            }}
          />
          <Button size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={add} disabled={!next.trim()}>
            Hinzufügen
          </Button>
        </div>
      ) : null}
    </Field>
  );
}

const DAYS = [
  { value: 1, label: "Mo" },
  { value: 2, label: "Di" },
  { value: 3, label: "Mi" },
  { value: 4, label: "Do" },
  { value: 5, label: "Fr" },
  { value: 6, label: "Sa" },
  { value: 7, label: "So" },
];

export function HoursEditor({ label, hint, value, onChange, disabled }: { label: string; hint?: string; value: { days: number[]; from: string; to: string }; onChange: (value: { days: number[]; from: string; to: string }) => void; disabled?: boolean }) {
  return (
    <Field label={label} hint={hint}>
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex gap-1">
          {DAYS.map((day) => {
            const active = value.days.includes(day.value);
            return (
              <button
                key={day.value}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                onClick={() => onChange({ ...value, days: active ? value.days.filter((entry) => entry !== day.value) : [...value.days, day.value].sort() })}
                className={cn(
                  "h-8 w-9 rounded-md border text-xs font-medium transition-colors",
                  active ? "border-brand-500 bg-brand-50 text-brand-700" : "border-ink-200 text-ink-500 hover:border-ink-300",
                )}
              >
                {day.label}
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-2 text-sm text-ink-600">
          <Input type="time" className="w-28" value={value.from} disabled={disabled} onChange={(event) => onChange({ ...value, from: event.target.value })} />
          bis
          <Input type="time" className="w-28" value={value.to === "24:00" ? "23:59" : value.to} disabled={disabled} onChange={(event) => onChange({ ...value, to: event.target.value })} />
          Uhr
        </div>
      </div>
    </Field>
  );
}

/** Auswahl einer Vorlage; nicht genehmigte sind markiert. */
export function TemplatePicker({ label, hint, value, onChange, templates, purpose, disabled }: { label: string; hint?: string; value: string | null; onChange: (value: string | null) => void; templates: SetterTemplate[]; purpose?: string; disabled?: boolean }) {
  const options = templates.filter((template) => !purpose || template.purpose === purpose || template.id === value);
  return (
    <Field label={label} hint={hint}>
      <Select value={value ?? ""} disabled={disabled} onChange={(event) => onChange(event.target.value || null)}>
        <option value="">— keine —</option>
        {options.map((template) => (
          <option key={template.id} value={template.id}>
            {template.name} · {template.statusLabel}
          </option>
        ))}
      </Select>
    </Field>
  );
}
