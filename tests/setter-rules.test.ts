import { describe, expect, it } from "vitest";
import {
  isQuietHours,
  isServiceWindowOpen,
  isWithinBusinessHours,
  nextBusinessTime,
  nextDayBusinessStart,
  nextOutsideQuietHours,
  startOfLocalDay,
  zonedToUtc,
} from "@/lib/setter/time";
import {
  computeQualification,
  detectAppointmentChange,
  detectHumanRequest,
  detectOptOut,
  findUnapprovedClaims,
  normalizePhone,
  renderTemplate,
  templateVariables,
  toPositional,
  truncateMessage,
  validateTemplate,
} from "@/lib/setter/rules";
import { computeFreeSlots, slotListText } from "@/lib/setter/slots";
import { checkDefinition, defaultDefinition, parseDefinition } from "@/lib/setter/definition";

/** Reine Logik des WhatsApp-Setters (Leitfaden §5, §6, §7.8, §7.11, §8.4, §4.2). */

const TZ = "Europe/Berlin";
const hours = { days: [1, 2, 3, 4, 5], from: "08:00", to: "19:00" };
const iso = (date: Date) => date.toISOString();

describe("Zeitzonen und Geschäftszeiten", () => {
  it("rechnet lokale Zeit sommerzeitsicher in UTC um", () => {
    expect(iso(zonedToUtc(2027, 1, 15, 9, 0, TZ))).toBe("2027-01-15T08:00:00.000Z");
    expect(iso(zonedToUtc(2027, 7, 15, 9, 0, TZ))).toBe("2027-07-15T07:00:00.000Z");
    // Montag nach der Umstellung (28.03.2027)
    expect(iso(zonedToUtc(2027, 3, 29, 8, 0, TZ))).toBe("2027-03-29T06:00:00.000Z");
    expect(iso(zonedToUtc(2027, 3, 26, 8, 0, TZ))).toBe("2027-03-26T07:00:00.000Z");
  });

  it("verschiebt auf die nächste Geschäftszeit", () => {
    // Samstag 27.03.2027 10:00 Berlin → Montag 29.03. 08:00 (Sommerzeit)
    expect(iso(nextBusinessTime(new Date("2027-03-27T09:00:00Z"), hours, TZ))).toBe("2027-03-29T06:00:00.000Z");
    // Freitag 06:00 Berlin → 08:00 desselben Tages
    expect(iso(nextBusinessTime(new Date("2027-03-26T05:00:00Z"), hours, TZ))).toBe("2027-03-26T07:00:00.000Z");
    // Innerhalb bleibt es dabei
    const inside = new Date("2027-03-26T10:00:00Z");
    expect(nextBusinessTime(inside, hours, TZ)).toEqual(inside);
    expect(isWithinBusinessHours(inside, hours, TZ)).toBe(true);
    // Freitag 19:30 Berlin → Montag 08:00
    expect(iso(nextBusinessTime(new Date("2027-03-26T18:30:00Z"), hours, TZ))).toBe("2027-03-29T06:00:00.000Z");
    expect(iso(nextDayBusinessStart(new Date("2027-03-25T10:00:00Z"), hours, TZ))).toBe("2027-03-26T07:00:00.000Z");
    // 23:30 Berlin am 15.07. → Tagesbeginn 15.07. 00:00 Berlin
    expect(iso(startOfLocalDay(new Date("2027-07-15T21:30:00Z"), TZ))).toBe("2027-07-14T22:00:00.000Z");
  });

  it("hält die Nachtruhe von 22 bis 7 Uhr ein", () => {
    const late = new Date("2027-01-15T22:30:00Z"); // 23:30 Berlin
    expect(isQuietHours(late, TZ)).toBe(true);
    expect(iso(nextOutsideQuietHours(late, TZ))).toBe("2027-01-16T06:00:00.000Z");
    const early = new Date("2027-01-15T04:00:00Z"); // 05:00 Berlin
    expect(iso(nextOutsideQuietHours(early, TZ))).toBe("2027-01-15T06:00:00.000Z");
    const day = new Date("2027-01-15T12:00:00Z");
    expect(nextOutsideQuietHours(day, TZ)).toEqual(day);
  });

  it("öffnet das 24-Stunden-Fenster nur nach einer Nachricht des Leads", () => {
    const inbound = new Date("2027-01-15T10:00:00Z");
    expect(isServiceWindowOpen(inbound, new Date("2027-01-16T09:59:00Z"))).toBe(true);
    expect(isServiceWindowOpen(inbound, new Date("2027-01-16T10:00:00Z"))).toBe(false);
    expect(isServiceWindowOpen(null, new Date())).toBe(false);
  });
});

describe("Erkennung in Lead-Nachrichten", () => {
  it("erkennt Opt-out", () => {
    for (const text of ["STOP", "stopp!", "Abmelden", "Bitte keine Nachrichten mehr.", "Schreibt mir bitte nicht mehr", "Löschen Sie bitte meine Daten", "Ich widerrufe hiermit meine Einwilligung", "schick mir nichts mehr"]) {
      expect(detectOptOut(text), text).toBe(true);
    }
    for (const text of ["Stoppuhr ist kaputt", "Ja gerne", "Wir wollen nicht mehr lange warten"]) {
      expect(detectOptOut(text), text).toBe(false);
    }
  });

  it("erkennt den Wunsch nach einem Menschen und Beschwerden", () => {
    for (const text of ["Kann ich mit einem Menschen sprechen?", "Bist du ein Bot? Ich will eine echte Person", "Ruft mich bitte an", "Ich habe eine Beschwerde"]) {
      expect(detectHumanRequest(text), text).toBe(true);
    }
    expect(detectHumanRequest("Wir sind 40 Leute")).toBe(false);
  });

  it("unterscheidet Umbuchung und Absage", () => {
    expect(detectAppointmentChange("Können wir den Termin verschieben?")).toBe("reschedule");
    expect(detectAppointmentChange("Geht auch ein anderer Tag?")).toBe("reschedule");
    expect(detectAppointmentChange("Ich kann morgen leider nicht kommen")).toBe("cancel");
    expect(detectAppointmentChange("Bitte den Termin absagen")).toBe("cancel");
    expect(detectAppointmentChange("Passt, bis dann!")).toBeNull();
  });
});

describe("Vorlagen", () => {
  it("prüft Name, Länge, Variablen und Stellung", () => {
    expect(validateTemplate({ name: "erstnachricht", body: "Hallo {{vorname}}, danke für dein Interesse an {{angebot}}!" })).toEqual([]);
    // Termin-Platzhalter nur in Erinnerung und No-Show-Nachfassen
    const reminder = "Hallo {{vorname}}, dein Termin ist am {{termin_datum}} um {{termin_uhrzeit}}. Bis dann!";
    expect(validateTemplate({ name: "terminerinnerung", body: reminder, purpose: "reminder" })).toEqual([]);
    expect(validateTemplate({ name: "noshow", body: reminder, purpose: "no_show" })).toEqual([]);
    expect(validateTemplate({ name: "erstnachricht", body: reminder, purpose: "first_message" }).join(" ")).toMatch(/nur in Vorlagen für Terminerinnerung/);
    const errors = validateTemplate({ name: "Erst-Nachricht", body: "{{vorname}}{{nachname}} hallo {{rabatt}}" });
    expect(errors.join(" ")).toMatch(/Kleinbuchstaben/);
    expect(errors.join(" ")).toMatch(/Unbekannte Variablen: \{\{rabatt\}\}/);
    expect(errors.join(" ")).toMatch(/Anfang oder Ende/);
    expect(errors.join(" ")).toMatch(/Zwischen zwei Variablen/);
  });

  it("wandelt in Positionen um und füllt mit Fallbacks", () => {
    const body = "Hallo {{vorname}}, danke für {{angebot}}. Bis bald, {{vorname}}!";
    expect(templateVariables(body)).toEqual(["vorname", "angebot"]);
    expect(toPositional(body)).toEqual({ text: "Hallo {{1}}, danke für {{2}}. Bis bald, {{1}}!", order: ["vorname", "angebot"] });
    const rendered = renderTemplate(body, { vorname: "" }, { vorname: "", angebot: "unserem Angebot" });
    expect(rendered.text).toBe("Hallo, danke für unserem Angebot. Bis bald!");
    expect(rendered.params).toEqual(["", "unserem Angebot"]);
    expect(rendered.missing).toEqual(["vorname", "angebot"]);
    expect(renderTemplate(body, { vorname: "Mia", angebot: "der Beratung" }).text).toBe("Hallo Mia, danke für der Beratung. Bis bald, Mia!");
  });
});

describe("Nicht freigegebene Aussagen", () => {
  it("findet Preise, Prozente und Zusagen, die nicht freigegeben sind", () => {
    expect(findUnapprovedClaims("Heute gibt es 20 % Rabatt und eine Garantie!", [])).toEqual([
      "Prozentangabe „20 %“ ist nicht freigegeben",
      "Zusage „Rabatt“ ist nicht freigegeben",
      "Zusage „Garantie“ ist nicht freigegeben",
    ]);
    expect(findUnapprovedClaims("Das kostet 99 €.", ["Preis: ab 1.499 Euro"])).toEqual(["Preisangabe „99 €“ ist nicht freigegeben"]);
  });

  it("lässt Freigegebenes durch", () => {
    const approved = ["Preis: ab 1.499 Euro netto", "Das Erstgespräch ist kostenlos.", "Frühbucher sparen 10 %"];
    expect(findUnapprovedClaims("Das Paket kostet ab 1499 €, das Erstgespräch ist kostenlos und Frühbucher sparen 10 Prozent.", approved)).toEqual([]);
  });
});

describe("Kürzen", () => {
  it("endet an einer Satzgrenze oder am Wort mit „…“", () => {
    expect(truncateMessage("Kurz.", 400)).toBe("Kurz.");
    expect(truncateMessage("Erster Satz ist da. Zweiter Satz ist deutlich länger als erlaubt", 40)).toBe("Erster Satz ist da.");
    expect(truncateMessage("Einwortohneende und noch mehr Worte hier dran", 20)).toBe("Einwortohneende und …");
  });
});

describe("Qualifizierung", () => {
  const questions = [
    { key: "mitarbeiter", label: "Mitarbeitende", required: true, weight: 40, disqualifying: ["privat"] },
    { key: "budget", label: "Budget", required: true, weight: 40 },
    { key: "start", label: "Start", required: false, weight: 20 },
  ];
  it("berechnet Score und Status", () => {
    expect(computeQualification([], {}, 60)).toMatchObject({ score: null, status: "unknown" });
    expect(computeQualification(questions, { mitarbeiter: "40", budget: "ja" }, 60)).toMatchObject({ score: 80, status: "qualified" });
    expect(computeQualification(questions, { mitarbeiter: "40" }, 60)).toMatchObject({ score: 40, status: "unknown", requiredMissing: true });
    expect(computeQualification(questions, { mitarbeiter: "nur privat", budget: "ja" }, 60)).toMatchObject({ status: "not_qualified", disqualified: true });
    expect(computeQualification(questions, { mitarbeiter: "5", budget: "ja", start: "" }, 90)).toMatchObject({ score: 80, status: "not_qualified" });
  });
});

describe("Telefonnummern", () => {
  it("bringt Nummern in E.164", () => {
    expect(normalizePhone("0151 123 456 78")).toBe("+4915112345678");
    expect(normalizePhone("+49 (0)151-12345678")).toBe("+490151" + "12345678");
    expect(normalizePhone("0043 688 64111317")).toBe("+4368864111317");
    expect(normalizePhone("4915112345678")).toBe("+4915112345678");
    expect(normalizePhone("12")).toBeNull();
    expect(normalizePhone("")).toBeNull();
  });
});

describe("Freie Termine", () => {
  const rules = {
    durationMinutes: 30,
    bufferMinutes: 15,
    leadTimeHours: 12,
    businessHours: { days: [1, 2, 3, 4, 5], from: "09:00", to: "17:00" },
    slotsToOffer: 2,
    horizonDays: 14,
  };
  const now = new Date("2027-03-22T07:00:00Z"); // Montag 08:00 Berlin

  it("verteilt Vorschläge auf verschiedene Tage und hält Vorlauf und Puffer ein", () => {
    const slots = computeFreeSlots({ busy: [], now, rules, timeZone: TZ });
    expect(slots.map((slot) => slot.label)).toEqual(["Dienstag, 23. März, 09:00–09:30 Uhr", "Mittwoch, 24. März, 09:00–09:30 Uhr"]);
    expect(slots[0]).toMatchObject({ id: "s1", start: "2027-03-23T08:00:00.000Z", end: "2027-03-23T08:30:00.000Z" });

    const busy = [{ start: "2027-03-23T08:00:00.000Z", end: "2027-03-23T09:00:00.000Z" }]; // Di 09–10 Uhr belegt
    const withBusy = computeFreeSlots({ busy, now, rules, timeZone: TZ });
    expect(withBusy[0].label).toBe("Dienstag, 23. März, 10:30–11:00 Uhr");

    const excluded = computeFreeSlots({ busy: [], now, rules, timeZone: TZ, excludeStarts: ["2027-03-23T08:00:00.000Z"] });
    expect(excluded[0].label).toBe("Dienstag, 23. März, 09:30–10:00 Uhr");
  });

  it("rechnet über die Zeitumstellung und füllt auf", () => {
    const friday = new Date("2027-03-25T22:00:00Z"); // Donnerstag 23:00 → Vorlauf bis Fr 11:00
    const slots = computeFreeSlots({ busy: [], now: friday, rules: { ...rules, slotsToOffer: 3, horizonDays: 5 }, timeZone: TZ });
    expect(slots.map((slot) => slot.label)).toEqual([
      "Freitag, 26. März, 11:00–11:30 Uhr",
      "Montag, 29. März, 09:00–09:30 Uhr",
      "Dienstag, 30. März, 09:00–09:30 Uhr",
    ]);
    expect(slots[1].start).toBe("2027-03-29T07:00:00.000Z");
    // Nur zwei Tage im Zeitraum: Der dritte Vorschlag füllt am ersten Tag auf.
    const short = computeFreeSlots({ busy: [], now: friday, rules: { ...rules, slotsToOffer: 3, horizonDays: 4 }, timeZone: TZ });
    expect(short.map((slot) => slot.label)).toEqual([
      "Freitag, 26. März, 11:00–11:30 Uhr",
      "Freitag, 26. März, 11:30–12:00 Uhr",
      "Montag, 29. März, 09:00–09:30 Uhr",
    ]);
    expect(slotListText(slots.slice(0, 1), "sie")).toBe("1. Freitag, 26. März, 11:00–11:30 Uhr\nWelcher Termin passt Ihnen?");
  });
});

describe("Prüfung der Definition", () => {
  const context = { templates: [{ id: "t1", status: "APPROVED", name: "erstnachricht" }], calendarConnected: () => false };

  it("blockiert ohne genehmigte Erstnachricht und meldet Hinweise", () => {
    const check = checkDefinition(defaultDefinition("OKUN"), context);
    expect(check.errors).toEqual(["Für die Erstnachricht ist keine WhatsApp-Vorlage gewählt."]);
    expect(check.warnings.join(" ")).toMatch(/Follow-up 1 hat keine genehmigte Vorlage/);
  });

  it("prüft Abstände, Buchung, Schwelle und Übergabepunkt", () => {
    const definition = defaultDefinition();
    definition.firstMessage.templateId = "t1";
    definition.followups = [
      { afterHours: 48, templateId: null, text: "a" },
      { afterHours: 24, templateId: null, text: "b" },
    ];
    definition.booking.enabled = true;
    definition.qualification.qualifiedThreshold = 120;
    definition.handoff.atScore = 0;
    const { errors } = checkDefinition(definition, context);
    expect(errors).toEqual([
      "Die Abstände der Follow-ups müssen streng steigen.",
      "Die Terminbuchung ist aktiv, aber kein Kalender verbunden.",
      "Die Schwelle „qualifiziert“ muss zwischen 0 und 100 liegen.",
      "Der Übergabepunkt muss zwischen 1 und 100 liegen.",
    ]);
  });

  it("ergänzt fehlende Felder aus den Standardwerten", () => {
    const parsed = parseDefinition({ identity: { name: "Mia" }, timing: { dailyLimit: 50 } });
    expect(parsed.identity.name).toBe("Mia");
    expect(parsed.identity.address).toBe("du");
    expect(parsed.timing.dailyLimit).toBe(50);
    expect(parsed.phases).toHaveLength(6);
  });
});
