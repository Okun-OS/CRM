import type { getSetterOverview } from "@/server/setter/config";
import type { listTemplates } from "@/server/setter/templates";
import type { getConversation, listConversations } from "@/server/setter/inbox";
import type { SimulationRunView } from "@/server/setter/simulation";
import type { CalendarConnectionView } from "@/server/setter/calendar/settings";
import type { SetterDefinition } from "@/lib/setter/definition";

export type SetterOverview = Awaited<ReturnType<typeof getSetterOverview>>;
export type SetterTemplate = Awaited<ReturnType<typeof listTemplates>>[number];
export type ConversationList = Awaited<ReturnType<typeof listConversations>>;
export type ConversationItem = ConversationList["items"][number];
export type ConversationDetail = Awaited<ReturnType<typeof getConversation>>;
export type SimulationRun = SimulationRunView;
export type CalendarOption = Pick<CalendarConnectionView, "id" | "providerLabel" | "status" | "isSandbox" | "accountLabel" | "calendarName">;
export type Member = { id: string; name: string };

/** Gemeinsamer Zugriff der Reiter auf den Entwurf. */
export type DraftApi = {
  draft: SetterDefinition;
  update: (change: (draft: SetterDefinition) => void) => void;
  canManage: boolean;
};
