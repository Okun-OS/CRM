import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { createLead, getLead, updateLead } from "@/server/services/leads";
import { runDueJobs } from "@/server/jobs/queue";
import { registerSetterJobs } from "@/server/setter/jobs";
import { activateSetter, ensureSetterConfig, getSetterOverview, publishSetter, saveSetterDraft } from "@/server/setter/config";
import { applySimulationInsight, rateSimulation, simulateTurn, startSimulation } from "@/server/setter/simulation";
import { previewReactivation, startReactivation } from "@/server/setter/reactivation";
import { setSetterAiOverride } from "@/server/setter/ai";
import { sendJob } from "@/server/setter/engine";
import { reminderJob } from "@/server/setter/booking";
import { defaultDefinition } from "@/lib/setter/definition";
import type { SetterDecision } from "@/lib/setter/guards";
import { createTestOrganization } from "./setup/factories";

beforeAll(() => registerSetterJobs());
afterEach(() => setSetterAiOverride(null));

const decide = (partial: Partial<SetterDecision>): SetterDecision => ({
  reply: "",
  intent: "continue",
  phase: "needs",
  extracted: [],
  askedKey: null,
  bookSlotId: null,
  handoverReason: null,
  ...partial,
});

async function setup(options: { booking?: boolean; activate?: boolean } = {}) {
  const org = await createTestOrganization();
  const { ctx } = org;
  await prisma.waConnection.create({ data: { organizationId: ctx.organizationId, mode: "SANDBOX", status: "CONNECTED", label: "Test", connectedAt: new Date() } });
  const template = await prisma.waTemplate.create({
    data: {
      organizationId: ctx.organizationId,
      name: "erstnachricht",
      baseName: "erstnachricht",
      category: "marketing",
      purpose: "first_message",
      body: "Hallo {{vorname}}, schön, dass du dich für {{angebot}} interessierst!",
      variables: ["vorname", "angebot"],
      status: "APPROVED",
    },
  });
  const calendar = await prisma.calendarConnection.create({ data: { organizationId: ctx.organizationId, provider: "SANDBOX", status: "CONNECTED", calendarId: "sandbox", connectedAt: new Date() } });
  const config = await ensureSetterConfig(ctx.organizationId);
  const definition = defaultDefinition(ctx.organizationName);
  definition.firstMessage.templateId = template.id;
  definition.offer.name = "die Prozessberatung";
  definition.timing.businessHours = { days: [1, 2, 3, 4, 5, 6, 7], from: "00:00", to: "24:00" };
  definition.qualification.questions = [{ key: "mitarbeiter", label: "Wie viele Mitarbeitende habt ihr?", required: true, weight: 100, answerType: "number", options: [], disqualifying: [] }];
  if (options.booking) {
    definition.booking = { ...definition.booking, enabled: true, connectionId: calendar.id, requireQualified: false, leadTimeHours: 1, businessHours: { days: [1, 2, 3, 4, 5, 6, 7], from: "08:00", to: "18:00" } };
  }
  await saveSetterDraft(ctx, { definition, expectedRevision: config.revision });
  if (options.activate) {
    await publishSetter(ctx);
    await activateSetter(ctx);
  }
  return { ...org, template };
}

const counts = async (organizationId: string) => ({
  messages: await prisma.waMessage.count({ where: { organizationId } }),
  conversations: await prisma.waConversation.count({ where: { organizationId } }),
  leads: await prisma.lead.count({ where: { organizationId } }),
  meetings: await prisma.meeting.count({ where: { organizationId } }),
});

describe("Simulation & Training", () => {
  it("läuft mit denselben Schutzregeln, aber ohne jede Außenwirkung", async () => {
    const { ctx } = await setup({ booking: true });
    const before = await counts(ctx.organizationId);
    let run = await startSimulation(ctx, { source: "draft", scenario: "interested", testLead: { firstName: "Mia", company: "", answers: {} } });
    expect(run.transcript[1]).toMatchObject({ role: "setter", text: "Hallo Mia, schön, dass du dich für die Prozessberatung interessierst!" });

    setSetterAiOverride(() => decide({ reply: "Danke! Wollen wir einen Termin finden?", intent: "offer_slots", phase: "appointment", extracted: [{ key: "mitarbeiter", value: "40" }] }));
    run = await simulateTurn(ctx, run.id, { text: "Wir sind 40 Leute, ein Termin wäre gut." });
    expect(run.outcome).toMatchObject({ state: "active", collected: { mitarbeiter: "40" }, score: 100, qualificationStatus: "qualified" });
    expect(run.outcome.offeredSlots).toHaveLength(2);
    expect(run.transcript.at(-1)?.text).toMatch(/\n1\. .+\n2\. .+\nWelcher Termin passt dir\?$/);

    setSetterAiOverride(() => decide({ intent: "book_slot", bookSlotId: "s1", phase: "appointment" }));
    run = await simulateTurn(ctx, run.id, { text: "Der erste passt." });
    expect(run.outcome.state).toBe("booked");
    expect(run.transcript.at(-2)?.text).toMatch(/^Dein Termin ist bestätigt: .+ Wir freuen uns auf das Gespräch!$/);
    expect(run.transcript.at(-1)?.text).toMatch(/kein Kalendereintrag/);
    await expect(simulateTurn(ctx, run.id, { text: "Hallo?" })).rejects.toMatchObject({ code: "CONFLICT" });

    expect(await counts(ctx.organizationId)).toEqual(before);
  });

  it("verwirft nicht freigegebene Zusagen und zeigt den verworfenen Entwurf", async () => {
    const { ctx } = await setup();
    let run = await startSimulation(ctx, { source: "draft", scenario: "price", testLead: { firstName: "Mia", company: "", answers: {} } });
    setSetterAiOverride(() => decide({ reply: "Für dich gibt es 20 % Rabatt!" }));
    run = await simulateTurn(ctx, run.id, { text: "Gibt es einen Rabatt?" });
    expect(run.outcome).toMatchObject({ state: "handover", handoverReason: "Nicht freigegebene Aussage im KI-Entwurf" });
    const handover = run.transcript.find((entry) => entry.meta?.plan === "handover");
    expect(handover?.meta?.draft).toBe("Für dich gibt es 20 % Rabatt!");
    expect(handover?.text).not.toMatch(/Rabatt/);
  });

  it("erkennt Opt-out per Regel, auch ohne KI", async () => {
    const { ctx } = await setup();
    setSetterAiOverride(() => decide({ reply: "Schade!" }));
    let run = await startSimulation(ctx, { source: "draft", scenario: "opt_out", testLead: { firstName: "Mia", company: "", answers: {} } });
    run = await simulateTurn(ctx, run.id, { text: "Bitte keine Nachrichten mehr." });
    expect(run.outcome.state).toBe("opt_out");
    expect(run.transcript.some((entry) => entry.role === "setter" && entry.text === "Schade!")).toBe(false);
  });

  it("übergibt bei leerem Kalender statt Termine zu erfinden; bekannte Antworten werden nicht erneut gefragt", async () => {
    const { ctx } = await setup({ booking: true });
    let captured: { known: Record<string, string>; available: number } | null = null;
    setSetterAiOverride((input) => {
      captured = { known: input.known, available: input.booking.available.length };
      return decide({ reply: "Gern!", intent: "offer_slots", phase: "appointment" });
    });
    let run = await startSimulation(ctx, { source: "draft", scenario: "no_slots", testLead: { firstName: "Mia", company: "", answers: { mitarbeiter: "12" } } });
    run = await simulateTurn(ctx, run.id, { text: "Ja, gerne einen Termin." });
    expect(captured).toEqual({ known: { mitarbeiter: "12" }, available: 0 });
    expect(run.outcome).toMatchObject({ state: "handover", handoverReason: "Kein freier Termin im Buchungszeitraum" });
  });

  it("speichert Bewertung und Korrektur und übernimmt Erkenntnisse in den Entwurf", async () => {
    const { ctx } = await setup();
    setSetterAiOverride(() => decide({ reply: "Das kann ich leider nicht sagen." }));
    let run = await startSimulation(ctx, { source: "draft", scenario: "skeptical", testLead: { firstName: "Mia", company: "", answers: {} } });
    run = await simulateTurn(ctx, run.id, { text: "Woher haben Sie meine Nummer?" });
    const index = run.transcript.length - 1;
    run = await rateSimulation(ctx, run.id, { rating: 2, correction: { index, better: "Du hast uns über das Formular auf unserer Website kontaktiert." } });
    expect(run).toMatchObject({ rating: 2, corrections: [{ index, better: "Du hast uns über das Formular auf unserer Website kontaktiert." }] });
    await expect(rateSimulation(ctx, run.id, { correction: { index: 2, better: "x" } })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const overview = await getSetterOverview(ctx);
    const next = await applySimulationInsight(ctx, {
      kind: "objection",
      objection: "Woher haben Sie meine Nummer?",
      response: "Du hast uns über das Formular auf unserer Website kontaktiert.",
      expectedRevision: overview.revision,
    });
    expect(next.draft.objections).toContainEqual({ objection: "Woher haben Sie meine Nummer?", response: "Du hast uns über das Formular auf unserer Website kontaktiert." });
    expect(next.revision).toBe(overview.revision + 1);
    await expect(applySimulationInsight(ctx, { kind: "forbidden", text: "Garantien", expectedRevision: overview.revision })).rejects.toMatchObject({ code: "CONFLICT" });
    // Freigabe nötig: die veröffentlichte Version kennt den Einwand noch nicht.
    expect(next.unpublishedChanges).toBe(true);
  });

  it("simuliert eine freigegebene Version nur, wenn es eine gibt", async () => {
    const { ctx } = await setup();
    await expect(startSimulation(ctx, { source: "published", scenario: "custom", testLead: { firstName: "", company: "", answers: {} } })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});

describe("Reaktivierung", () => {
  async function oldLead(ctx: Awaited<ReturnType<typeof setup>>["ctx"], phone: string, options: { consent?: boolean; lastOutboundDaysAgo?: number; replied?: boolean } = {}) {
    const lead = await createLead(ctx, { firstName: "Alt", lastName: phone.slice(-4), phone, status: "new", whatsappConsent: options.consent !== false });
    await prisma.lead.update({ where: { id: lead.id }, data: { createdAt: new Date(Date.now() - 60 * 86_400_000) } });
    if (options.lastOutboundDaysAgo !== undefined) {
      await prisma.waConversation.create({
        data: {
          organizationId: ctx.organizationId,
          leadId: lead.id,
          phone: `+49${phone.replace(/\D/g, "").replace(/^0/, "")}`,
          openKey: `${ctx.organizationId}:old:${lead.id}`,
          source: "crm",
          aiState: "ACTIVE",
          lastOutboundAt: new Date(Date.now() - options.lastOutboundDaysAgo * 86_400_000),
          lastInboundAt: options.replied ? new Date(Date.now() - 50 * 86_400_000) : null,
        },
      });
    }
    return lead;
  }

  it("zeigt eine Vorschau ohne Versand und plant erst nach Bestätigung ein", async () => {
    const { ctx, template } = await setup({ activate: true });
    // Laufende Erstnachrichten neuer Leads nicht mitzählen
    const reached = await oldLead(ctx, "0151 1110001", { lastOutboundDaysAgo: 30 });
    await oldLead(ctx, "0151 1110002", { lastOutboundDaysAgo: 30, consent: false });
    await oldLead(ctx, "0151 1110003", { lastOutboundDaysAgo: 3 });
    await oldLead(ctx, "0151 1110004", { lastOutboundDaysAgo: 30, replied: true });
    await prisma.waMessage.deleteMany({ where: { organizationId: ctx.organizationId } });
    await prisma.job.deleteMany({ where: { organizationId: ctx.organizationId } });

    const preview = await previewReactivation(ctx, { segment: "not_reached", minAgeDays: 14, maxLeads: 100 });
    expect(preview).toMatchObject({ considered: 3, selected: 1, skipped: { no_opt_in: 1, recently_contacted: 1 } });
    expect(await prisma.waMessage.count({ where: { organizationId: ctx.organizationId } })).toBe(0);

    const run = await startReactivation(ctx, { segment: "not_reached", minAgeDays: 14, maxLeads: 100, templateId: template.id });
    expect(run).toMatchObject({ status: "completed", selected: 1, queued: 1 });
    const message = await prisma.waMessage.findFirstOrThrow({ where: { organizationId: ctx.organizationId, purpose: "reactivation" } });
    expect(message).toMatchObject({ kind: "template", status: "QUEUED", idempotencyKey: `react:${run.id}:${reached.id}` });

    await runDueJobs(50, new Date(Date.now() + 60_000));
    expect(await prisma.waMessage.findUniqueOrThrow({ where: { id: message.id } })).toMatchObject({ status: "SENT" });
  });

  it("startet nicht ohne genehmigte Vorlage oder aktiven Setter", async () => {
    const { ctx, template } = await setup();
    await expect(startReactivation(ctx, { segment: "no_appointment", minAgeDays: 14, maxLeads: 10, templateId: template.id })).rejects.toThrow(/nicht aktiv/);
  });
});

describe("Terminerinnerung", () => {
  it("geht nicht raus, wenn der Termin inzwischen abgesagt ist", async () => {
    const { ctx, template } = await setup({ activate: true });
    const lead = await createLead(ctx, { firstName: "Mia", lastName: "Muster", phone: "0151 5556667", status: "new", whatsappConsent: true });
    const conversation = await prisma.waConversation.create({
      data: { organizationId: ctx.organizationId, leadId: lead.id, phone: "+491515556667", openKey: `${ctx.organizationId}:+491515556667`, source: "crm", aiState: "ACTIVE" },
    });
    const meeting = await prisma.meeting.create({
      data: { organizationId: ctx.organizationId, leadId: lead.id, title: "Erstgespräch", startAt: new Date(Date.now() + 86_400_000), endAt: new Date(Date.now() + 88_200_000), status: "CANCELLED", ownerId: ctx.userId },
    });
    await prisma.waTemplate.update({ where: { id: template.id }, data: { purpose: "reminder" } });
    const message = await prisma.waMessage.create({
      data: {
        organizationId: ctx.organizationId,
        conversationId: conversation.id,
        direction: "OUT",
        author: "ai",
        body: "Erinnerung",
        kind: "template",
        templateId: template.id,
        purpose: "reminder",
        status: "QUEUED",
        meta: { appointmentId: meeting.id },
      },
    });
    expect(await sendJob({ messageId: message.id })).toBe("cancel:appointment_not_upcoming");
    expect(await prisma.waMessage.findUniqueOrThrow({ where: { id: message.id } })).toMatchObject({ status: "CANCELLED", blockReason: "appointment_not_upcoming" });
  });
});

describe("Terminerinnerung mit Datum und Uhrzeit", () => {
  it("füllt {{termin_datum}} und {{termin_uhrzeit}} in der Zeitzone des Setters", async () => {
    const { ctx } = await setup({ activate: true });
    const reminder = await prisma.waTemplate.create({
      data: {
        organizationId: ctx.organizationId,
        name: "terminerinnerung",
        baseName: "terminerinnerung",
        category: "utility",
        purpose: "reminder",
        body: "Hallo {{vorname}}, kurze Erinnerung: Dein Termin ist am {{termin_datum}} um {{termin_uhrzeit}}. Bis dann!",
        variables: ["vorname", "termin_datum", "termin_uhrzeit"],
        status: "APPROVED",
      },
    });
    const overview = await getSetterOverview(ctx);
    const draft = structuredClone(overview.draft);
    draft.booking.reminderTemplateId = reminder.id;
    draft.booking.reminderHoursBefore = 24;
    await saveSetterDraft(ctx, { definition: draft, expectedRevision: overview.revision });
    await publishSetter(ctx);

    const lead = await createLead(ctx, { firstName: "Mia", lastName: "Muster", phone: "0151 7778889", status: "new", whatsappConsent: true });
    await prisma.waConversation.create({
      data: { organizationId: ctx.organizationId, leadId: lead.id, phone: "+491517778889", openKey: `${ctx.organizationId}:+491517778889`, source: "crm", aiState: "ACTIVE" },
    });
    // Dienstag, 16. März 2027, 14:30 Uhr in Berlin (Winterzeit, UTC+1)
    const meeting = await prisma.meeting.create({
      data: { organizationId: ctx.organizationId, leadId: lead.id, title: "Erstgespräch", startAt: new Date("2027-03-16T13:30:00Z"), endAt: new Date("2027-03-16T14:00:00Z"), status: "SCHEDULED", ownerId: ctx.userId },
    });
    await reminderJob({ meetingId: meeting.id });
    const message = await prisma.waMessage.findFirstOrThrow({ where: { organizationId: ctx.organizationId, purpose: "reminder" } });
    expect(message.body).toBe("Hallo Mia, kurze Erinnerung: Dein Termin ist am Dienstag, 16. März um 14:30 Uhr. Bis dann!");
    expect(message.templateParams).toEqual(["Mia", "Dienstag, 16. März", "14:30 Uhr"]);
  });
});

describe("WhatsApp-Einwilligung am Lead", () => {
  it("wird mit Zeitpunkt und Quelle erfasst, bleibt beim erneuten Speichern und lässt sich entfernen", async () => {
    const { ctx } = await createTestOrganization();
    const lead = await createLead(ctx, { lastName: "Muster", phone: "0151 2223334", status: "new", whatsappConsent: true, answers: [{ key: "mitarbeiter", value: "40" }] });
    const stored = await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } });
    expect(stored.whatsappConsentAt).not.toBeNull();
    expect(stored.whatsappConsentSource).toMatch(/^crm: /);
    expect(stored.answers).toEqual([{ key: "mitarbeiter", value: "40" }]);

    await updateLead(ctx, lead.id, { whatsappConsent: true });
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).whatsappConsentAt).toEqual(stored.whatsappConsentAt);

    const updated = await updateLead(ctx, lead.id, { whatsappConsent: false });
    expect(updated.whatsappConsentAt).toBeNull();
    const detail = await getLead(ctx, lead.id);
    expect(detail.whatsappConsentText).toBeNull();
    const subjects = (await prisma.activity.findMany({ where: { leadId: lead.id } })).map((row) => row.subject);
    expect(subjects).toContain("WhatsApp-Einwilligung entfernt");
  });
});
