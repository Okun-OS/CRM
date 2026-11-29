import { describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { listMemberActivity } from "@/server/services/member-activity";
import { createLead, deleteLead, updateLead } from "@/server/services/leads";
import { createActivity } from "@/server/services/activities";
import { createNote } from "@/server/services/notes";
import { createTask, updateTask } from "@/server/services/tasks";
import { updateMemberNotificationSettings } from "@/server/services/notification-preferences";
import { addMember, createTestOrganization } from "./setup/factories";

/**
 * Verlauf je Mitglied: was jemand im CRM getan hat — aus Audit-Log und
 * erfassten Aktivitäten, ohne Doppelte, neueste zuerst.
 */
async function membershipOf(organizationId: string, userId: string) {
  return prisma.membership.findFirstOrThrow({ where: { organizationId, userId } });
}

describe("Aktivitäten eines Mitglieds", () => {
  it("zeigt, was die Person getan hat, mit Namen der Datensätze und Überblick", async () => {
    const { ctx } = await createTestOrganization();
    const sales = await addMember(ctx, "MANAGER");
    const membership = await membershipOf(ctx.organizationId, sales.user.id);

    const lead = await createLead(sales.ctx, { firstName: "Lea", lastName: "Muster", email: "lea@muster.test", status: "new" });
    await updateLead(sales.ctx, lead.id, { phone: "+49 30 123456" });
    await createActivity(sales.ctx, {
      type: "CALL",
      direction: "OUTBOUND",
      subject: "Erstgespräch",
      outcome: "Rückruf vereinbart",
      durationMinutes: 12,
      leadId: lead.id,
    });
    await createNote(sales.ctx, { leadId: lead.id, body: "Interessiert an Wartungsvertrag" });
    const task = await createTask(sales.ctx, { title: "Angebot schicken", leadId: lead.id });
    await updateTask(sales.ctx, task.id, { status: "COMPLETED" });
    // Etwas, das jemand anderes tut, gehört nicht in diesen Verlauf.
    await createLead(ctx, { lastName: "Fremd", status: "new" });

    const result = await listMemberActivity(ctx, membership.id, {});
    const lines = result.items.map((item) =>
      item.kind === "audit" ? `${item.action} · ${item.subject}` : `${item.type} · ${item.record?.name} · ${item.subject}`,
    );
    expect(lines).toEqual([
      "task.completed · Angebot schicken",
      "task.created · Angebot schicken",
      "note.created · null",
      "CALL · Lea Muster · Erstgespräch",
      "lead.updated · Lea Muster",
      "lead.created · Lea Muster",
    ]);
    // Die Notiz steht einmal da, nicht zusätzlich als Aktivität.
    expect(result.items.filter((item) => item.kind === "activity")).toHaveLength(1);
    expect(result.summary).toMatchObject({ created: 3, changed: 1, deleted: 0, tasksCompleted: 1, calls: 1, emails: 0 });
    expect(result.nextBefore).toBeNull();

    // Die Administration stellt etwas an der Person ein: in ihrem eigenen
    // Verlauf steht der Name der Person statt „Mitgliedschaft“.
    await updateMemberNotificationSettings(ctx, membership.id, { events: [{ key: "TASK_DUE", inApp: true, push: true }] });
    const admin = await membershipOf(ctx.organizationId, ctx.userId);
    expect((await listMemberActivity(ctx, admin.id, {})).items[0]).toMatchObject({
      action: "user.notifications_updated",
      subject: sales.user.name,
    });

    // Gelöscht bleibt der Name lesbar.
    await deleteLead(sales.ctx, lead.id);
    const after = await listMemberActivity(ctx, membership.id, {});
    expect(after.items[0]).toMatchObject({ kind: "audit", action: "lead.deleted", subject: "Lea Muster" });
  });

  it("blättert rückwärts ohne Lücken und Doppelte und grenzt den Zeitraum ein", async () => {
    const { ctx } = await createTestOrganization();
    const sales = await addMember(ctx, "SALES");
    const membership = await membershipOf(ctx.organizationId, sales.user.id);
    const anchor = await createLead(ctx, { lastName: "Anker", status: "new" });
    for (let index = 0; index < 14; index++) {
      if (index % 2) await createLead(sales.ctx, { lastName: `Lead ${index}`, status: "new" });
      else await createActivity(sales.ctx, { type: "EMAIL", direction: "OUTBOUND", subject: `Mail ${index}`, leadId: anchor.id });
    }

    const first = await listMemberActivity(ctx, membership.id, { limit: 10 });
    expect(first.items).toHaveLength(10);
    expect(first.nextBefore).not.toBeNull();
    const second = await listMemberActivity(ctx, membership.id, { limit: 10, before: first.nextBefore! });
    expect(second.summary).toBeNull();
    const ids = [...first.items, ...second.items].map((item) => item.id);
    expect(new Set(ids).size).toBe(14);
    expect(ids).toHaveLength(14);

    // Ältere Einträge fallen aus einem kurzen Zeitraum heraus.
    await prisma.auditLog.updateMany({ where: { actorId: sales.user.id }, data: { createdAt: new Date(Date.now() - 10 * 86_400_000) } });
    const week = await listMemberActivity(ctx, membership.id, { days: 7 });
    expect(week.items.every((item) => item.kind === "activity")).toBe(true);
    expect(week.items).toHaveLength(7);
  });

  it("ist nur mit Leserecht für das Audit-Log und nur im eigenen Arbeitsbereich zu sehen", async () => {
    const { ctx } = await createTestOrganization();
    const sales = await addMember(ctx, "SALES");
    const membership = await membershipOf(ctx.organizationId, sales.user.id);
    await expect(listMemberActivity(sales.ctx, membership.id, {})).rejects.toMatchObject({ code: "FORBIDDEN" });

    const other = await createTestOrganization();
    await expect(listMemberActivity(other.ctx, membership.id, {})).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
