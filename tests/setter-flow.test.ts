import { createHmac, randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { encryptSecret } from "@/lib/crypto";
import { createLead } from "@/server/services/leads";
import { runDueJobs } from "@/server/jobs/queue";
import { registerSetterJobs } from "@/server/setter/jobs";
import { activateSetter, ensureSetterConfig, publishSetter, saveSetterDraft } from "@/server/setter/config";
import { sandboxInbound, recordWhatsAppWebhook } from "@/server/setter/inbound";
import { maintenanceJob, sendJob } from "@/server/setter/engine";
import { getConversation, resumeAi, sendManualMessage, takeOverConversation } from "@/server/setter/inbox";
import { setSetterAiOverride } from "@/server/setter/ai";
import { settlePushes } from "@/server/services/notifications";
import { defaultDefinition, type SetterDefinition } from "@/lib/setter/definition";
import type { SetterDecision } from "@/lib/setter/guards";
import { GET as verifyWebhook, POST as postWebhook } from "@/app/api/webhooks/whatsapp/route";
import { createTestOrganization } from "./setup/factories";

/**
 * WhatsApp-Setter von Lead-Eingang bis Termin — gegen die echte Datenbank,
 * mit Testverbindung, Testkalender und festen KI-Entscheidungen.
 */

beforeAll(() => registerSetterJobs());
afterEach(() => {
  setSetterAiOverride(null);
  vi.unstubAllGlobals();
  delete process.env.META_APP_SECRET;
  delete process.env.META_WEBHOOK_VERIFY_TOKEN;
});

async function drain(rounds = 12) {
  for (let round = 0; round < rounds; round++) {
    const ran = await runDueJobs(50, new Date(Date.now() + 5_000));
    if (ran === 0) break;
  }
}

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

async function setup(customize: (definition: SetterDefinition, ids: { calendarId: string }) => void = () => undefined) {
  const org = await createTestOrganization();
  const { ctx } = org;
  await prisma.waConnection.create({
    data: { organizationId: ctx.organizationId, mode: "SANDBOX", status: "CONNECTED", label: "Testverbindung", connectedAt: new Date() },
  });
  const template = await prisma.waTemplate.create({
    data: {
      organizationId: ctx.organizationId,
      name: "erstnachricht",
      baseName: "erstnachricht",
      category: "marketing",
      purpose: "first_message",
      body: "Hallo {{vorname}}, danke für dein Interesse an {{angebot}}! Ich bin der digitale Assistent von {{unternehmen}}.",
      variables: ["vorname", "angebot", "unternehmen"],
      status: "APPROVED",
    },
  });
  const calendar = await prisma.calendarConnection.create({
    data: { organizationId: ctx.organizationId, provider: "SANDBOX", status: "CONNECTED", accountLabel: "Testkalender", connectedAt: new Date() },
  });
  const config = await ensureSetterConfig(ctx.organizationId);
  const definition = defaultDefinition(org.ctx.organizationName ?? "");
  definition.firstMessage.templateId = template.id;
  definition.triggers.sources = ["meta", "okun", "crm", "inbound_whatsapp"];
  // Rund um die Uhr, damit der Test zu jeder Tageszeit gleich läuft.
  definition.timing.firstMessageAnyTime = false;
  definition.timing.businessHours = { days: [1, 2, 3, 4, 5, 6, 7], from: "00:00", to: "24:00" };
  definition.offer.name = "der Prozessberatung";
  definition.qualification.questions = [
    { key: "mitarbeiter", label: "Wie viele Mitarbeitende habt ihr?", required: true, weight: 50, answerType: "number", options: [], disqualifying: ["privat"] },
    { key: "start", label: "Wann wollt ihr starten?", required: true, weight: 50, answerType: "text", options: [], disqualifying: [] },
  ];
  customize(definition, { calendarId: calendar.id });
  await saveSetterDraft(ctx, { definition, expectedRevision: config.revision });
  await publishSetter(ctx);
  await activateSetter(ctx);
  return { ...org, template, calendarId: calendar.id };
}

async function newLead(ctx: Awaited<ReturnType<typeof setup>>["ctx"], overrides: { consent?: boolean; phone?: string; isTest?: boolean } = {}) {
  const phone = overrides.phone ?? `0151 ${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
  const lead = await createLead(ctx, { firstName: "Mia", lastName: "Muster", phone, status: "new", source: "Website-Formular", email: "mia@example.test" });
  await prisma.lead.update({
    where: { id: lead.id },
    data: { whatsappConsentAt: overrides.consent === false ? null : new Date(), whatsappConsentText: "WhatsApp ok", isTest: overrides.isTest ?? false },
  });
  return lead;
}

const conversationOf = (leadId: string) => prisma.waConversation.findFirstOrThrow({ where: { leadId } });
const messagesOf = (conversationId: string) => prisma.waMessage.findMany({ where: { conversationId }, orderBy: { createdAt: "asc" } });
const timelineOf = (leadId: string) => prisma.activity.findMany({ where: { leadId }, orderBy: { createdAt: "asc" } }).then((rows) => rows.map((row) => row.subject ?? ""));

describe("Start und Versand", () => {
  it("schreibt einen neuen Lead mit der genehmigten Vorlage an und plant das Nachhaken", async () => {
    const { ctx } = await setup();
    const lead = await newLead(ctx);
    await drain();

    const conversation = await conversationOf(lead.id);
    const [first] = await messagesOf(conversation.id);
    const company = ctx.organizationName;
    expect(first).toMatchObject({ purpose: "first_message", kind: "template", status: "SENT", direction: "OUT" });
    expect(first.body).toBe(`Hallo Mia, danke für dein Interesse an der Prozessberatung! Ich bin der digitale Assistent von ${company}.`);
    expect(first.externalMessageId).toMatch(/^wamid\.sandbox\./);
    expect(conversation.awaitingReplySince).not.toBeNull();
    expect(await prisma.job.count({ where: { singletonKey: { startsWith: `wa-followup:${conversation.id}:` }, status: "PENDING" } })).toBe(1);
    expect(await timelineOf(lead.id)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^WhatsApp-Erstnachricht geplant .*Testmodus/), "WhatsApp-Erstnachricht gesendet (Testmodus – keine echte Zustellung)"]),
    );
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).status).toBe("attempted");
  });

  it("startet nicht ohne Einwilligung, bei Testleads und gesperrten Nummern — mit Grund in der Zeitleiste", async () => {
    const { ctx } = await setup();
    const noConsent = await newLead(ctx, { consent: false });
    const testLead = await newLead(ctx, { isTest: true });
    const blockedPhone = "+4915199988877";
    await prisma.suppressionEntry.create({ data: { organizationId: ctx.organizationId, scope: "PHONE", value: blockedPhone, reason: "UNSUBSCRIBED" } });
    const suppressed = await newLead(ctx, { phone: blockedPhone });
    await drain();
    expect(await timelineOf(noConsent.id)).toContain("WhatsApp-Setter nicht gestartet: Kein gültiges WhatsApp-Opt-in");
    expect(await timelineOf(testLead.id)).toContain("WhatsApp-Setter nicht gestartet: Testlead – nur isolierte Simulation");
    expect(await timelineOf(suppressed.id)).toContain("WhatsApp-Setter nicht gestartet: Rufnummer steht auf der Sperrliste");
    expect(await prisma.waMessage.count({ where: { organizationId: ctx.organizationId } })).toBe(0);
  });

  it("räumt hängende Sendungen auf, ohne nachzusenden", async () => {
    const { ctx } = await setup();
    const lead = await newLead(ctx);
    await drain();
    const conversation = await conversationOf(lead.id);
    const message = await prisma.waMessage.create({
      data: { organizationId: ctx.organizationId, conversationId: conversation.id, direction: "OUT", author: "ai", body: "x", kind: "text", purpose: "reply", status: "SENDING" },
    });
    await prisma.$executeRaw`UPDATE "WaMessage" SET "updatedAt" = now() - interval '20 minutes' WHERE id = ${message.id}`;
    await maintenanceJob();
    expect(await prisma.waMessage.findUniqueOrThrow({ where: { id: message.id } })).toMatchObject({ status: "FAILED" });
    expect(await sendJob({ messageId: message.id })).toBe("not_queued");
  });
});

describe("Antworten, Schutzregeln, Übergabe, Opt-out", () => {
  it("beantwortet eine Nachricht, übernimmt Antworten und stoppt das Nachhaken", async () => {
    const { ctx } = await setup();
    const lead = await newLead(ctx);
    await drain();
    const conversation = await conversationOf(lead.id);
    setSetterAiOverride(() => decide({ reply: "Super! Wann wollt ihr starten?", phase: "qualification", extracted: [{ key: "mitarbeiter", value: "40" }], askedKey: "start" }));

    await sandboxInbound(ctx, { conversationId: conversation.id, text: "Ja gerne, wir sind 40 Leute." });
    await drain();
    const messages = await messagesOf(conversation.id);
    expect(messages.map((message) => [message.direction, message.purpose, message.status])).toEqual([
      ["OUT", "first_message", "SENT"],
      ["IN", "inbound", "DELIVERED"],
      ["OUT", "reply", "SENT"],
    ]);
    const after = await conversationOf(lead.id);
    expect(after.collected).toEqual({ mitarbeiter: "40" });
    expect(after.phase).toBe("qualification");
    // Nachhaken zur Erstnachricht ist hinfällig, für die KI-Antwort neu geplant.
    expect(await prisma.job.count({ where: { singletonKey: { startsWith: `wa-followup:${conversation.id}:` }, status: "PENDING" } })).toBe(1);

    // Zweite Antwort macht den Lead qualifiziert → Hot Lead
    setSetterAiOverride(() => decide({ reply: "Danke! Das klingt gut.", phase: "appointment", extracted: [{ key: "start", value: "nächstes Quartal" }] }));
    await sandboxInbound(ctx, { conversationId: conversation.id, text: "Im nächsten Quartal" });
    await drain();
    const qualified = await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } });
    expect(qualified).toMatchObject({ qualificationStatus: "qualified", score: 100, status: "qualified" });
    expect((await conversationOf(lead.id)).hotSince).not.toBeNull();
    expect(await prisma.notification.count({ where: { organizationId: ctx.organizationId, type: "SETTER_HOT_LEAD" } })).toBe(1);
  });

  it("sendet keine nicht freigegebenen Zusagen, sondern übergibt mit Zusammenfassung", async () => {
    const { ctx } = await setup();
    const lead = await newLead(ctx);
    await drain();
    const conversation = await conversationOf(lead.id);
    setSetterAiOverride(() => decide({ reply: "Heute bekommst du 20 % Rabatt!" }));
    await sandboxInbound(ctx, { conversationId: conversation.id, text: "Was kostet das?" });
    await drain();
    await settlePushes();
    const after = await conversationOf(lead.id);
    expect(after).toMatchObject({ aiState: "PAUSED", handoverReason: "Nicht freigegebene Aussage im KI-Entwurf" });
    const sent = (await messagesOf(conversation.id)).filter((message) => message.direction === "OUT").map((message) => message.body);
    expect(sent.join(" ")).not.toMatch(/Rabatt/);
    expect(sent.at(-1)).toMatch(/gebe dein Anliegen an eine Kollegin/);
    const note = await prisma.note.findFirstOrThrow({ where: { leadId: lead.id }, orderBy: { createdAt: "desc" } });
    expect(note.body).toMatch(/^Übergabe-Zusammenfassung/);
    expect(note.body).toMatch(/Offene Kriterien: Wie viele Mitarbeitende habt ihr\? \(Pflicht\)/);
    expect(await prisma.notification.count({ where: { organizationId: ctx.organizationId, type: "SETTER_HANDOVER" } })).toBe(1);
  });

  it("Opt-out wirkt sofort: Sperrliste, Kontaktstopp, nichts mehr senden — auch nicht manuell", async () => {
    const { ctx } = await setup();
    const lead = await newLead(ctx);
    await drain();
    const conversation = await conversationOf(lead.id);
    await sandboxInbound(ctx, { conversationId: conversation.id, text: "STOP" });
    await drain();
    const after = await conversationOf(lead.id);
    expect(after.aiState).toBe("STOPPED");
    expect(after.optOutAt).not.toBeNull();
    expect((await prisma.lead.findUniqueOrThrow({ where: { id: lead.id } })).contactStoppedAt).not.toBeNull();
    expect(await prisma.suppressionEntry.count({ where: { organizationId: ctx.organizationId, scope: "PHONE", value: after.phone } })).toBe(1);
    expect(await prisma.job.count({ where: { singletonKey: { startsWith: `wa-followup:${conversation.id}:` }, status: "PENDING" } })).toBe(0);
    await expect(sendManualMessage(ctx, conversation.id, { text: "Hallo?", requestId: randomUUID() })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(resumeAi(ctx, conversation.id)).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("Übernahme durch einen Menschen storniert geplante KI-Antworten — nichts wird nachgesendet", async () => {
    const { ctx } = await setup();
    const lead = await newLead(ctx);
    await drain();
    const conversation = await conversationOf(lead.id);
    setSetterAiOverride(() => decide({ reply: "Darf nicht raus." }));
    await sandboxInbound(ctx, { conversationId: conversation.id, text: "Hallo" });
    await takeOverConversation(ctx, conversation.id); // bevor die KI-Antwort läuft
    await drain();
    const bodies = (await messagesOf(conversation.id)).map((message) => message.body);
    expect(bodies).not.toContain("Darf nicht raus.");
    const detail = await getConversation(ctx, conversation.id);
    expect(detail).toMatchObject({ aiState: "PAUSED", windowOpen: true });
    await sendManualMessage(ctx, conversation.id, { text: "Hier ist Anna vom Team.", requestId: randomUUID() });
    await drain();
    const manual = (await messagesOf(conversation.id)).find((message) => message.purpose === "manual");
    expect(manual).toMatchObject({ status: "SENT", author: "user", authorUserId: ctx.userId });
  });
});

describe("Terminbuchung (Testkalender)", () => {
  it("bietet freie Termine an, bucht nur aus dem Angebot und sagt im Chat ab", async () => {
    const { ctx } = await setup((definition, ids) => {
      definition.booking.enabled = true;
      definition.booking.connectionId = ids.calendarId;
      definition.booking.requireQualified = false;
      definition.booking.leadTimeHours = 1;
      definition.booking.businessHours = { days: [1, 2, 3, 4, 5, 6, 7], from: "00:00", to: "24:00" };
    });
    const lead = await newLead(ctx);
    await drain();
    const conversation = await conversationOf(lead.id);

    setSetterAiOverride(() => decide({ reply: "Gern, lass uns einen Termin finden.", intent: "offer_slots", phase: "appointment" }));
    await sandboxInbound(ctx, { conversationId: conversation.id, text: "Ja, ein Termin wäre gut." });
    await drain();
    const offered = (await conversationOf(lead.id)).offeredSlots as { id: string; start: string; label: string }[];
    expect(offered).toHaveLength(2);
    const offerMessage = (await messagesOf(conversation.id)).at(-1)!;
    expect(offerMessage.body).toMatch(/^Gern, lass uns einen Termin finden\.\n1\. .+\n2\. .+\nWelcher Termin passt dir\?$/);

    // Nicht angebotener Slot → kein Buchen, Liste erneut
    setSetterAiOverride(() => decide({ intent: "book_slot", bookSlotId: "s9" }));
    await sandboxInbound(ctx, { conversationId: conversation.id, text: "Morgen um 3" });
    await drain();
    expect(await prisma.meeting.count({ where: { leadId: lead.id } })).toBe(0);
    expect((await messagesOf(conversation.id)).at(-1)!.body).toMatch(/^Welchen der folgenden Termine möchtest du nehmen\?/);

    setSetterAiOverride(() => decide({ intent: "book_slot", bookSlotId: "s1", phase: "appointment" }));
    await sandboxInbound(ctx, { conversationId: conversation.id, text: "Der erste passt mir." });
    await drain();
    const meeting = await prisma.meeting.findFirstOrThrow({ where: { leadId: lead.id } });
    expect(meeting).toMatchObject({ bookedBy: "setter", status: "SCHEDULED", calendarProvider: "sandbox", startAt: new Date(offered[0].start) });
    const confirmation = (await messagesOf(conversation.id)).at(-1)!;
    expect(confirmation).toMatchObject({ purpose: "booking_confirmation", status: "SENT" });
    expect(confirmation.body).toMatch(/^Dein Termin ist bestätigt: .+ Wir freuen uns auf das Gespräch!$/);
    expect(await timelineOf(lead.id)).toEqual(expect.arrayContaining([expect.stringMatching(/^Termin gebucht: .+\(Testkalender – kein echter Termin\)$/)]));
    expect(await prisma.job.count({ where: { singletonKey: { startsWith: `wa-followup:${conversation.id}:` }, status: "PENDING" } })).toBe(0);

    // Absage im Chat — deterministisch, ohne KI
    setSetterAiOverride(() => {
      throw new Error("Die KI darf hier nicht gefragt werden.");
    });
    await sandboxInbound(ctx, { conversationId: conversation.id, text: "Ich kann leider nicht kommen, bitte absagen." });
    await drain();
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).status).toBe("CANCELLED");
    expect((await messagesOf(conversation.id)).at(-1)!.body).toMatch(/^Alles klar – dein Termin am .+ ist abgesagt\./);
  });
});

describe("Webhook (live)", () => {
  const SECRET = "wa-app-secret-test";

  async function liveSetup() {
    process.env.META_APP_SECRET = SECRET;
    process.env.META_WEBHOOK_VERIFY_TOKEN = "verify-123";
    const org = await setup();
    const phoneNumberId = `PN${randomUUID().slice(0, 10)}`;
    await prisma.waConnection.updateMany({ where: { organizationId: org.ctx.organizationId }, data: { status: "DISCONNECTED" } });
    await prisma.waConnection.create({
      data: {
        organizationId: org.ctx.organizationId,
        mode: "LIVE",
        status: "CONNECTED",
        phoneNumberId,
        wabaId: "WABA1",
        credentialsCipher: encryptSecret(JSON.stringify({ accessToken: "BUSINESS_TOKEN", pin: "123456" })),
        connectedAt: new Date(),
      },
    });
    return { ...org, phoneNumberId };
  }

  const signed = (body: string) => `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
  const post = (payload: unknown, signature?: string) => {
    const body = JSON.stringify(payload);
    return postWebhook(new NextRequest("http://localhost/api/webhooks/whatsapp", { method: "POST", body, headers: { "x-hub-signature-256": signature ?? signed(body) } }));
  };

  it("bestätigt die Einrichtung nur mit dem richtigen Token und prüft die Signatur", async () => {
    process.env.META_WEBHOOK_VERIFY_TOKEN = "verify-123";
    process.env.META_APP_SECRET = SECRET;
    const ok = await verifyWebhook(new NextRequest("http://localhost/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-123&hub.challenge=42"));
    expect(await ok.text()).toBe("42");
    expect((await verifyWebhook(new NextRequest("http://localhost/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42"))).status).toBe(403);
    expect((await post({ object: "whatsapp_business_account", entry: [] }, "sha256=00")).status).toBe(401);
  });

  it("sendet live über die Cloud API, ordnet Eingänge zu, dedupliziert und klärt Status nur vorwärts", async () => {
    const graph: { url: string; body: Record<string, unknown> }[] = [];
    const run = randomUUID().slice(0, 8);
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      graph.push({ url: input, body: init?.body ? JSON.parse(String(init.body)) : {} });
      return new Response(JSON.stringify({ messages: [{ id: `wamid.LIVE${graph.length}.${run}` }] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const { ctx, phoneNumberId } = await liveSetup();
    const lead = await newLead(ctx);
    await drain();
    const conversation = await conversationOf(lead.id);
    const [first] = await messagesOf(conversation.id);
    const firstId = `wamid.LIVE1.${run}`;
    expect(first).toMatchObject({ status: "SENT", externalMessageId: firstId });
    expect(graph[0].url).toContain(`/${phoneNumberId}/messages`);
    expect(graph[0].url).toContain("appsecret_proof=");
    expect(graph[0].body).toMatchObject({ type: "template", template: { name: "erstnachricht", components: [{ type: "body" }] }, biz_opaque_callback_data: `first:${lead.id}` });

    const value = (messages: unknown[], statuses: unknown[] = []) => ({
      object: "whatsapp_business_account",
      entry: [{ id: "WABA1", changes: [{ field: "messages", value: { metadata: { phone_number_id: phoneNumberId }, contacts: [{ wa_id: conversation.phone.slice(1), profile: { name: "Mia Muster" } }], messages, statuses } }] }],
    });
    // Status: zugestellt, dann ein verspätetes „sent“ (bleibt zugestellt), dann „failed“ (wird ignoriert)
    await post(value([], [{ id: firstId, status: "delivered", timestamp: "1767225601" }]));
    await post(value([], [{ id: firstId, status: "sent", timestamp: "1767225600" }, { id: firstId, status: "failed", errors: [{ title: "x" }] }]));
    expect((await prisma.waMessage.findUniqueOrThrow({ where: { id: first.id } })).status).toBe("DELIVERED");

    setSetterAiOverride(() => decide({ reply: "Danke für deine Nachricht!" }));
    const inbound = { id: `wamid.IN.${randomUUID()}`, from: conversation.phone.slice(1), timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "Hallo!" } };
    const response = await post(value([inbound]));
    expect(await response.json()).toMatchObject({ ok: true, messages: 1 });
    expect(await (await post(value([inbound]))).json()).toMatchObject({ duplicates: 1, messages: 0 });
    await drain();
    expect((await messagesOf(conversation.id)).map((message) => message.purpose)).toEqual(["first_message", "inbound", "reply"]);

    // Unbekannte Rufnummer → ignoriert
    const unknown = { ...value([{ ...inbound, id: `wamid.IN.${randomUUID()}` }]) };
    (unknown.entry[0].changes[0].value.metadata as { phone_number_id: string }).phone_number_id = "UNKNOWN";
    expect(await (await post(unknown)).json()).toMatchObject({ ignored: 1 });
  });

  it("ungeklärte Sendungen werden nicht wiederholt, der Status-Webhook klärt sie", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: "Service unavailable" } }), { status: 503 }));
    const { ctx, phoneNumberId } = await liveSetup();
    const lead = await newLead(ctx);
    await drain();
    const conversation = await conversationOf(lead.id);
    const [first] = await messagesOf(conversation.id);
    expect(first.status).toBe("FAILED");
    expect(first.error).toMatch(/Zustellstatus ungeklärt/);
    const lateId = `wamid.LATE.${randomUUID()}`;
    await recordWhatsAppWebhook({
      object: "whatsapp_business_account",
      entry: [{ id: "WABA1", changes: [{ field: "messages", value: { metadata: { phone_number_id: phoneNumberId }, statuses: [{ id: lateId, status: "delivered", biz_opaque_callback_data: `first:${lead.id}`, timestamp: "1767225601" }] } }] }],
    });
    expect(await prisma.waMessage.findUniqueOrThrow({ where: { id: first.id } })).toMatchObject({ status: "DELIVERED", externalMessageId: lateId, error: null });
  });
});

