import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db";
import { notify, settlePushes } from "@/server/services/notifications";
import {
  getMemberNotificationSettings,
  getMyNotificationSettings,
  updateMemberNotificationSettings,
  updateMyNotificationSettings,
} from "@/server/services/notification-preferences";
import { getPushSetup, registerPushDevice, removePushDevice, sendTestPush } from "@/server/services/push-devices";
import { connectMetaPages, getMetaOverview } from "@/server/services/meta-settings";
import { recordMetaWebhook, processMetaLeadEvent } from "@/server/services/meta-leads";
import { addMember, createTestOrganization } from "./setup/factories";

/**
 * Benachrichtigungen je Person: Glocke und Push je Ereignis, „Jeder neue
 * Meta-Lead“ und Push-Geräte. Die Push-Dienste sind nachgebildet.
 */
const pushes = vi.hoisted(() => ({
  sent: [] as { endpoint: string; payload: Record<string, unknown> }[],
  failWith: null as number | null,
}));

vi.mock("web-push", () => ({
  default: {
    generateVAPIDKeys: () => ({ publicKey: `BPUB${Math.random().toString(36).slice(2)}`, privateKey: "PRIVATE-KEY-SECRET" }),
    sendNotification: async (subscription: { endpoint: string }, payload: string) => {
      if (pushes.failWith) throw Object.assign(new Error("push failed"), { statusCode: pushes.failWith });
      pushes.sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) });
      return { statusCode: 201 };
    },
  },
}));

const device = (name: string = randomUUID()) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/${name}`,
  keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" },
  label: "Testgerät",
});

beforeEach(() => {
  pushes.sent = [];
  pushes.failWith = null;
});

const bell = (organizationId: string, userId: string) => prisma.notification.count({ where: { organizationId, userId } });

describe("Einstellungen je Person", () => {
  it("folgt ohne eigene Einstellung den Voreinstellungen und speichert Änderungen", async () => {
    const { ctx, organization } = await createTestOrganization();
    const settings = await getMyNotificationSettings(ctx);
    expect(settings.events.find((event) => event.key === "META_LEAD_OWN")).toMatchObject({ inApp: true, push: true, isDefault: true });
    expect(settings.events.find((event) => event.key === "META_LEAD_ALL")).toMatchObject({ inApp: false, push: false });

    await notify(ctx, { userId: ctx.userId, type: "TASK_DUE", title: "Fällig" });
    expect(await bell(organization.id, ctx.userId)).toBe(1);

    const saved = await updateMyNotificationSettings(ctx, { events: [{ key: "TASK_DUE", inApp: false, push: false }] });
    expect(saved.events.find((event) => event.key === "TASK_DUE")).toMatchObject({ inApp: false, push: false, isDefault: false });
    await notify(ctx, { userId: ctx.userId, type: "TASK_DUE", title: "Fällig" });
    expect(await bell(organization.id, ctx.userId)).toBe(1);
  });

  it("bietet nur Ereignisse an, die die Rolle betreffen; Administration braucht users.manage", async () => {
    const { ctx } = await createTestOrganization();
    const reader = await addMember(ctx, "USER");
    const membership = await prisma.membership.findFirstOrThrow({ where: { userId: reader.user.id, organizationId: ctx.organizationId } });

    const own = await getMyNotificationSettings(reader.ctx);
    expect(own.events.map((event) => event.key)).not.toContain("REPLY_RECEIVED");

    await expect(getMemberNotificationSettings(reader.ctx, membership.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const updated = await updateMemberNotificationSettings(ctx, membership.id, {
      events: [{ key: "META_LEAD_ALL", inApp: true, push: true }],
    });
    expect(updated.member.email).toBe(reader.user.email);
    expect(updated.events.find((event) => event.key === "META_LEAD_ALL")).toMatchObject({ inApp: true, push: true });
    expect(await prisma.auditLog.count({ where: { organizationId: ctx.organizationId, action: "user.notifications_updated" } })).toBe(1);
  });
});

describe("Push", () => {
  it("meldet Geräte an, schickt Push nach Einstellung und räumt abgelaufene Geräte weg", async () => {
    const { ctx, organization } = await createTestOrganization();
    const setup = await getPushSetup(ctx);
    expect(setup).toMatchObject({ devices: [] });
    // Der Schlüssel wird einmal erzeugt und verschlüsselt abgelegt.
    expect((await getPushSetup(ctx)).publicKey).toBe(setup.publicKey);
    const stored = await prisma.platformSecret.findUniqueOrThrow({ where: { key: "vapid" } });
    expect(stored.value).not.toContain("PRIVATE-KEY-SECRET");

    const phone = device();
    expect((await registerPushDevice(ctx, phone)).devices).toHaveLength(1);

    // Aufgabe zugewiesen: Glocke und Push (Voreinstellung).
    await notify(ctx, { userId: ctx.userId, type: "TASK_ASSIGNED", title: "Neue Aufgabe", body: "Angebot schicken", link: "/tasks" });
    await settlePushes();
    expect(pushes.sent).toEqual([
      { endpoint: phone.endpoint, payload: { title: "Neue Aufgabe", body: "Angebot schicken", url: "/tasks" } },
    ]);
    // Fällige Aufgabe: nur Glocke (Voreinstellung).
    await notify(ctx, { userId: ctx.userId, type: "TASK_DUE", title: "Fällig" });
    await settlePushes();
    expect(pushes.sent).toHaveLength(1);
    expect(await bell(organization.id, ctx.userId)).toBe(2);

    // Nur Push, keine Glocke.
    await updateMyNotificationSettings(ctx, { events: [{ key: "DEAL_ASSIGNED", inApp: false, push: true }] });
    await notify(ctx, { userId: ctx.userId, type: "DEAL_ASSIGNED", title: "Deal übernommen" });
    await settlePushes();
    expect(pushes.sent.map((entry) => entry.payload.title)).toEqual(["Neue Aufgabe", "Deal übernommen"]);
    expect(await bell(organization.id, ctx.userId)).toBe(2);

    // Test-Push; danach meldet der Dienst das Gerät als abgemeldet (410).
    expect(await sendTestPush(ctx)).toMatchObject({ sent: 1, failed: 0 });
    pushes.failWith = 410;
    expect(await sendTestPush(ctx)).toMatchObject({ sent: 0, failed: 1, devices: [] });
    await expect(sendTestPush(ctx)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("nimmt nur Adressen bekannter Push-Dienste an und meldet nur eigene Geräte ab", async () => {
    const { ctx } = await createTestOrganization();
    const other = await addMember(ctx, "SALES");
    // Der Server schickt an diese Adresse — nur Push-Dienste der Browser-Hersteller (kein SSRF).
    for (const endpoint of [
      "https://evil.example.com/push",
      "http://fcm.googleapis.com/fcm/send/x",
      "https://fcm.googleapis.com:8443/x",
      "https://169.254.169.254/latest",
      "https://fcm.googleapis.com.evil.example/x",
    ]) {
      await expect(registerPushDevice(ctx, { ...device(), endpoint })).rejects.toThrow(/bekannten Push-Dienst/);
    }
    for (const endpoint of [
      "https://web.push.apple.com/QGuQyavXutnMdQh",
      "https://updates.push.services.mozilla.com/wpush/v2/abc",
      "https://wns2-par02p.notify.windows.com/w/?token=abc",
    ]) {
      await registerPushDevice(ctx, { ...device(), endpoint });
    }

    const mine = (await getPushSetup(ctx)).devices;
    expect(mine).toHaveLength(3);
    await removePushDevice(other.ctx, { id: mine[0].id });
    expect((await getPushSetup(ctx)).devices).toHaveLength(3);
    await removePushDevice(ctx, { id: mine[0].id });
    expect((await getPushSetup(ctx)).devices).toHaveLength(2);
  });
});

describe("Meta-Leads", () => {
  const APP_SECRET = "meta-app-geheimnis-test";
  beforeEach(() => {
    process.env.META_APP_ID = "1234567890";
    process.env.META_APP_SECRET = APP_SECRET;
    process.env.RESEND_API_KEY = "re_test";
    process.env.MAIL_FROM = "crm@okun.test";
    mails = [];
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      const path = url.pathname.replace(/^\/v[\d.]+\//, "");
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      if (url.host === "api.resend.com") {
        mails.push(JSON.parse(String(init?.body)));
        return json({ id: "re_1" });
      }
      if (path === "oauth/access_token") return json({ access_token: "LANGLEBIG" });
      if (path === "me/accounts") return json({ data: [{ id: currentPage, name: "OKUN Systems", access_token: "SEITEN_TOKEN" }] });
      if (path.endsWith("/subscribed_apps")) return json({ success: true });
      if (path.startsWith("L-")) {
        return json({
          id: path,
          created_time: "2026-11-29T09:00:00+0000",
          form_id: "FORM1",
          platform: "fb",
          field_data: [{ name: "full_name", values: ["Lea Muster"] }],
        });
      }
      if (path === "FORM1") return json({ id: "FORM1", name: "Rückruf" });
      return original(input, init);
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.META_APP_ID;
    delete process.env.META_APP_SECRET;
    delete process.env.RESEND_API_KEY;
    delete process.env.MAIL_FROM;
  });
  let currentPage = "";
  let mails: { to: string | string[]; subject: string }[] = [];
  const recipients = () => mails.flatMap((mail) => (Array.isArray(mail.to) ? mail.to : [mail.to])).map((to) => to.toLowerCase()).sort();

  async function leadArrives(ctx: Parameters<typeof connectMetaPages>[0], notifyEmails?: string[]) {
    currentPage = `PAGE${randomUUID().slice(0, 8)}`;
    await connectMetaPages(ctx, { accessToken: "KURZLEBIGES_NUTZER_TOKEN_1234567890", pageIds: [currentPage] });
    const page = await prisma.metaLeadPage.findUniqueOrThrow({ where: { pageId: currentPage } });
    if (notifyEmails) await prisma.metaLeadPage.update({ where: { id: page.id }, data: { notifyEmails } });
    const { recorded } = await recordMetaWebhook({
      object: "page",
      entry: [{ id: currentPage, changes: [{ field: "leadgen", value: { leadgen_id: `L-${randomUUID()}`, page_id: currentPage, form_id: "FORM1" } }] }],
    });
    await processMetaLeadEvent(recorded[0]);
    await settlePushes();
    await prisma.metaLeadPage.delete({ where: { pageId: currentPage } });
  }

  it("schickt die Lead-E-Mail an alle, die es in ihren Benutzer-Einstellungen wollen — zusätzlich zur Liste der Seite", async () => {
    const { ctx } = await createTestOrganization();
    const chef = await addMember(ctx, "MANAGER");
    const vertrieb = await addMember(ctx, "SALES");
    const ohne = await addMember(ctx, "SALES");
    const chefMembership = await prisma.membership.findFirstOrThrow({ where: { userId: chef.user.id, organizationId: ctx.organizationId } });

    // Die Administration stellt für den Chef ein: jede Lead-E-Mail, ohne Glocke.
    await updateMemberNotificationSettings(ctx, chefMembership.id, {
      events: [{ key: "META_LEAD_ALL", inApp: false, push: false, email: true }],
    });
    // Eine Vertriebsperson will nur die E-Mail zu eigenen Leads — sie ist hier nicht verantwortlich.
    await updateMyNotificationSettings(vertrieb.ctx, { events: [{ key: "META_LEAD_OWN", inApp: true, push: false, email: true }] });
    // Die verantwortliche Person (Owner) will die E-Mail zu eigenen Leads; sie steht auch in der Liste der Seite.
    await updateMyNotificationSettings(ctx, { events: [{ key: "META_LEAD_OWN", inApp: true, push: true, email: true }] });

    const overview = await getMetaOverview(ctx);
    expect(overview.memberRecipients).toEqual([{ name: chef.user.name, email: chef.user.email }]);

    await leadArrives(ctx, [ctx.email, "sammel@firma.test"]);
    // Owner nur einmal, obwohl doppelt berechtigt; Vertrieb und „ohne“ nicht.
    expect(recipients()).toEqual([chef.user.email, ctx.email, "sammel@firma.test"].map((address) => address.toLowerCase()).sort());
    expect(recipients()).not.toContain(vertrieb.user.email.toLowerCase());
    expect(recipients()).not.toContain(ohne.user.email.toLowerCase());
    expect(mails[0].subject).toBe("Neuer Lead: Lea Muster");
    // Keine Glocke für den Chef, er wollte nur E-Mail.
    expect(await bell(ctx.organizationId, chef.user.id)).toBe(0);

    // Ohne Liste an der Seite kommt die E-Mail trotzdem bei den Eingestellten an.
    mails = [];
    await leadArrives(ctx, []);
    expect(recipients()).toEqual([chef.user.email, ctx.email].map((address) => address.toLowerCase()).sort());
  });

  it("speichert E-Mail nur, wo es eine gibt", async () => {
    const { ctx } = await createTestOrganization();
    const saved = await updateMyNotificationSettings(ctx, {
      events: [
        { key: "TASK_DUE", inApp: true, push: false, email: true },
        { key: "META_LEAD_ALL", inApp: false, push: false, email: true },
      ],
    });
    expect(saved.events.find((event) => event.key === "TASK_DUE")).toMatchObject({ email: false, emailAvailable: false });
    expect(saved.events.find((event) => event.key === "META_LEAD_ALL")).toMatchObject({ email: true, emailAvailable: true });
  });

  it("benachrichtigt die verantwortliche Person und alle, die jeden Meta-Lead sehen wollen", async () => {
    const { ctx, organization } = await createTestOrganization();
    const watcher = await addMember(ctx, "SALES");
    const quiet = await addMember(ctx, "SALES");
    await updateMyNotificationSettings(watcher.ctx, { events: [{ key: "META_LEAD_ALL", inApp: true, push: true }] });
    await registerPushDevice(watcher.ctx, device("watcher"));
    // Die verantwortliche Person will keine eigenen Lead-Hinweise in der Glocke, aber Push.
    await updateMyNotificationSettings(ctx, { events: [{ key: "META_LEAD_OWN", inApp: false, push: true }] });
    await registerPushDevice(ctx, device("owner"));

    currentPage = `PAGE${randomUUID().slice(0, 8)}`;
    await connectMetaPages(ctx, { accessToken: "KURZLEBIGES_NUTZER_TOKEN_1234567890", pageIds: [currentPage] });
    const leadgenId = `L-${randomUUID()}`;
    const { recorded } = await recordMetaWebhook({
      object: "page",
      entry: [{ id: currentPage, changes: [{ field: "leadgen", value: { leadgen_id: leadgenId, page_id: currentPage, form_id: "FORM1" } }] }],
    });
    await processMetaLeadEvent(recorded[0]);
    await settlePushes();

    expect(await bell(organization.id, ctx.userId)).toBe(0);
    expect(await bell(organization.id, watcher.user.id)).toBe(1);
    expect(await bell(organization.id, quiet.user.id)).toBe(0);
    expect(pushes.sent.map((entry) => [entry.endpoint.split("/").pop(), entry.payload.title]).sort()).toEqual([
      ["owner", "Neuer Lead: Lea Muster"],
      ["watcher", "Neuer Lead: Lea Muster"],
    ]);
    await prisma.metaLeadPage.delete({ where: { pageId: currentPage } });
  });
});
