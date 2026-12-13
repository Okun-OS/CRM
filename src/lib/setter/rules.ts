/**
 * Deterministische Regeln des Setters — unabhängig von der KI (Leitfaden §5.2,
 * §6, §7.8, §8.4). Reine Funktionen, von Server und Simulation gleich genutzt.
 */

/* ── Erkennung in Lead-Nachrichten (§5.2) ─────────────────────────────── */

const OPT_OUT_WHOLE = /^\s*(stop|stopp|abmelden|abbestellen|austragen|unsubscribe|opt[- ]?out)\s*[.!]*\s*$/i;
const OPT_OUT_PHRASES = [
  /keine\s+(weiteren\s+)?(nachrichten|whatsapps?|kontaktaufnahmen?|werbung)\s+mehr/i,
  /keine\s+weiteren\s+(nachrichten|whatsapps?|kontaktaufnahmen?)/i,
  /(schick|send)\w*\s+(mir|uns)\s+(bitte\s+)?(keine|nichts)/i,
  /nicht\s+mehr\s+(kontaktieren|anschreiben|anrufen|schreiben)/i,
  /(schreib|meld)\w*\s+(\w+\s+){0,3}nicht\s+mehr/i,
  /lösch\w*\s+(\w+\s+){0,2}(meine|unsere)\s+(daten|nummer|telefonnummer|kontaktdaten)/i,
  /widerruf\w*\s+(\w+\s+){0,2}einwilligung/i,
];
const HUMAN_OR_COMPLAINT =
  /(mit (einem|einer) (menschen|mitarbeiter(in)?|echten person|person) (sprechen|reden|schreiben)|echte(n)? person|kein(en)? bot|ruf(t|en sie)? (mich )?(bitte )?an|rückruf|beschwerde|anwalt|unverschämt)/i;
const RESCHEDULE =
  /(verschieb|verleg|umbuch|umleg|(ander|neu|späte?r|früher)\w*\s+(termin|tag|uhrzeit|zeitpunkt)|geht\s+(es|das)\s+auch\s+(später|früher|an\s+einem\s+anderen))/i;
const CANCEL =
  /(\babsag|stornier|termin\s+(fällt|faellt)\s+aus|kann\s+(\w+\s+){0,3}nicht\s+(kommen|teilnehmen|wahrnehmen|dabei\s+sein)|schaffe?\s+(\w+\s+){0,3}nicht|komme\s+(\w+\s+){0,2}nicht\b)/i;

export function detectOptOut(text: string): boolean {
  return OPT_OUT_WHOLE.test(text) || OPT_OUT_PHRASES.some((pattern) => pattern.test(text));
}

export function detectHumanRequest(text: string): boolean {
  return HUMAN_OR_COMPLAINT.test(text);
}

/** Umbuchung hat Vorrang vor Absage. Nur auswerten, wenn ein künftiger Termin besteht. */
export function detectAppointmentChange(text: string): "reschedule" | "cancel" | null {
  if (RESCHEDULE.test(text)) return "reschedule";
  if (CANCEL.test(text)) return "cancel";
  return null;
}

/* ── Vorlagen (§6) ────────────────────────────────────────────────────── */

export const TEMPLATE_VARIABLES = ["vorname", "nachname", "angebot", "kampagne", "unternehmen", "termin_datum", "termin_uhrzeit"] as const;
/** Termin-Platzhalter gibt es nur, wo es einen Termin gibt — sonst bliebe der Wert leer und Meta lehnte die Nachricht ab. */
export const APPOINTMENT_VARIABLES = ["termin_datum", "termin_uhrzeit"] as const;
export const APPOINTMENT_TEMPLATE_PURPOSES = ["reminder", "no_show"] as const;
export type TemplateVariable = (typeof TEMPLATE_VARIABLES)[number];
export const TEMPLATE_NAME = /^[a-z0-9_]{1,100}$/;
const VARIABLE = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

/** Variablen in der Reihenfolge ihres ersten Auftretens. */
export function templateVariables(body: string): string[] {
  const seen: string[] = [];
  for (const match of body.matchAll(VARIABLE)) if (!seen.includes(match[1])) seen.push(match[1]);
  return seen;
}

export function validateTemplate(input: { name: string; body: string; purpose?: string }): string[] {
  const errors: string[] = [];
  if (!TEMPLATE_NAME.test(input.name)) errors.push("Name: nur Kleinbuchstaben, Ziffern und _ (höchstens 100 Zeichen).");
  const body = input.body.trim();
  if (body.length < 1 || body.length > 1024) errors.push("Text: 1 bis 1024 Zeichen.");
  const unknown = templateVariables(body).filter((name) => !(TEMPLATE_VARIABLES as readonly string[]).includes(name));
  if (unknown.length) errors.push(`Unbekannte Variablen: ${unknown.map((name) => `{{${name}}}`).join(", ")}.`);
  if (/^\{\{/.test(body) || /\}\}$/.test(body)) errors.push("Eine Variable darf nicht am Anfang oder Ende stehen.");
  if (/\}\}\s*\{\{/.test(body)) errors.push("Zwischen zwei Variablen muss Text stehen.");
  const usesAppointment = templateVariables(body).some((name) => (APPOINTMENT_VARIABLES as readonly string[]).includes(name));
  if (usesAppointment && input.purpose && !(APPOINTMENT_TEMPLATE_PURPOSES as readonly string[]).includes(input.purpose)) {
    errors.push("{{termin_datum}} und {{termin_uhrzeit}} gibt es nur in Vorlagen für Terminerinnerung und No-Show-Nachfassen.");
  }
  return errors;
}

/** Benannte Variablen → {{1}}, {{2}} … in Reihenfolge des ersten Auftretens. */
export function toPositional(body: string): { text: string; order: string[] } {
  const order = templateVariables(body);
  const text = body.replace(VARIABLE, (_match, name: string) => `{{${order.indexOf(name) + 1}}}`);
  return { text, order };
}

export const TEMPLATE_EXAMPLES: Record<string, string> = {
  vorname: "Max",
  nachname: "Mustermann",
  angebot: "unser Angebot",
  kampagne: "Frühjahrsaktion",
  termin_datum: "Dienstag, 15. Dezember",
  termin_uhrzeit: "14:30 Uhr",
};

/** Leerzeichen vor Satzzeichen und doppelte Leerzeichen entfernen. */
export function cleanSpacing(text: string): string {
  return text
    .replace(/[ \t]+([,.!?;:])/g, "$1")
    // „Bis bald, !“ (leere Variable) → „Bis bald!“
    .replace(/,([.!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
}

/**
 * Vorlage füllen: Werte, sonst Fallback; `params` in Positionsreihenfolge
 * (so geht es an Meta), `missing` = Variablen ohne eigenen Wert.
 */
export function renderTemplate(
  body: string,
  values: Partial<Record<string, string | null | undefined>>,
  fallbacks: Partial<Record<string, string>> = {},
): { text: string; params: string[]; missing: string[] } {
  const order = templateVariables(body);
  const missing: string[] = [];
  const resolved: Record<string, string> = {};
  for (const name of order) {
    const own = values[name]?.trim();
    if (!own) missing.push(name);
    resolved[name] = own || fallbacks[name]?.trim() || "";
  }
  const text = cleanSpacing(body.replace(VARIABLE, (_match, name: string) => resolved[name] ?? ""));
  return { text, params: order.map((name) => resolved[name]), missing };
}

/* ── Nicht freigegebene Aussagen (§8.4) ───────────────────────────────── */

const NUMBER = "(\\d{1,3}(?:[.\\s]\\d{3})*(?:,\\d{1,2})?|\\d+(?:,\\d{1,2})?)";
const MONEY = () => new RegExp(`${NUMBER}\\s?(?:€|eur\\b|euro\\b)|(?:€|eur)\\s?${NUMBER}`, "gi");
const PERCENT = () => /(\d+(?:,\d+)?)\s?(%|prozent)/gi;
const PROMISE = () => /\b(rabatt\w*|gutschein\w*|garanti\w*|kostenlos\w*|gratis|geld[- ]zurück\w*)/gi;

const digits = (value: string) => value.replace(/\D/g, "");

/** Befunde zu Preisen, Prozenten und Zusagen, die nicht in den freigegebenen Texten stehen. */
export function findUnapprovedClaims(text: string, approvedTexts: string[]): string[] {
  const approved = approvedTexts.join("\n").toLowerCase();
  const approvedMoney = new Set([...approved.matchAll(MONEY())].map((match) => digits(match[1] ?? match[2] ?? "")));
  const approvedPercent = new Set([...approved.matchAll(PERCENT())].map((match) => match[1].replace(/\s/g, "")));
  const issues: string[] = [];
  for (const match of text.matchAll(MONEY())) {
    const amount = digits(match[1] ?? match[2] ?? "");
    if (!approvedMoney.has(amount)) issues.push(`Preisangabe „${match[0].trim()}“ ist nicht freigegeben`);
  }
  for (const match of text.matchAll(PERCENT())) {
    if (!approvedPercent.has(match[1].replace(/\s/g, ""))) issues.push(`Prozentangabe „${match[0].trim()}“ ist nicht freigegeben`);
  }
  for (const match of text.matchAll(PROMISE())) {
    const stem = match[1].toLowerCase().slice(0, 6);
    if (!approved.includes(stem)) issues.push(`Zusage „${match[1]}“ ist nicht freigegeben`);
  }
  return Array.from(new Set(issues));
}

/* ── Kürzen (§8.4) ────────────────────────────────────────────────────── */

export function truncateMessage(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const cut = text.slice(0, maxLength);
  const boundary = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "), cut.lastIndexOf("\n"));
  if (boundary >= maxLength * 0.4) return cut.slice(0, boundary + 1).trimEnd();
  const space = cut.lastIndexOf(" ");
  return `${(space > 0 ? cut.slice(0, space) : cut.slice(0, maxLength - 2)).trimEnd()} …`;
}

/* ── Qualifizierung und Score (§7.8) ──────────────────────────────────── */

export type QualificationQuestion = {
  key: string;
  label: string;
  required: boolean;
  weight: number;
  answerType?: "text" | "number" | "choice" | "yes_no";
  options?: string[];
  disqualifying?: string[];
};

export type QualificationResult = {
  score: number | null;
  status: "unknown" | "qualified" | "not_qualified";
  disqualified: boolean;
  requiredMissing: boolean;
  details: { criterion: string; points: number; source: "setter" }[];
};

export function computeQualification(
  questions: QualificationQuestion[],
  known: Record<string, string | null | undefined>,
  threshold: number,
): QualificationResult {
  if (questions.length === 0) return { score: null, status: "unknown", disqualified: false, requiredMissing: false, details: [] };
  const total = questions.reduce((sum, question) => sum + Math.max(0, question.weight), 0);
  let points = 0;
  let disqualified = false;
  let requiredMissing = false;
  const details: QualificationResult["details"] = [];
  for (const question of questions) {
    const answer = known[question.key]?.toString().trim() ?? "";
    if (!answer) {
      if (question.required) requiredMissing = true;
      continue;
    }
    const lower = answer.toLowerCase();
    if ((question.disqualifying ?? []).some((value) => value.trim() && lower.includes(value.trim().toLowerCase()))) {
      disqualified = true;
      details.push({ criterion: question.label, points: 0, source: "setter" });
      continue;
    }
    points += Math.max(0, question.weight);
    details.push({ criterion: question.label, points: Math.max(0, question.weight), source: "setter" });
  }
  const score = total > 0 ? Math.round((points / total) * 100) : 0;
  const status = disqualified ? "not_qualified" : requiredMissing ? "unknown" : score >= threshold ? "qualified" : "not_qualified";
  return { score, status, disqualified, requiredMissing, details };
}

/* ── Telefonnummern ───────────────────────────────────────────────────── */

/**
 * In E.164 bringen: „0151 123 456 78“ → „+4915112345678“, „0049…“ → „+49…“,
 * WhatsApp-Kennung „4915…“ → „+4915…“. Ohne Ländervorwahl gilt Deutschland.
 */
export function normalizePhone(raw: string | null | undefined, defaultCountry = "49"): string | null {
  if (!raw) return null;
  let value = raw.trim().replace(/[\s()./-]/g, "");
  if (!value) return null;
  if (value.startsWith("00")) value = `+${value.slice(2)}`;
  if (value.startsWith("+")) value = `+${value.slice(1).replace(/\D/g, "")}`;
  else if (value.startsWith("0")) value = `+${defaultCountry}${value.slice(1).replace(/\D/g, "")}`;
  else value = `+${value.replace(/\D/g, "")}`;
  const count = value.length - 1;
  return count >= 8 && count <= 15 && !value.startsWith("+0") ? value : null;
}
