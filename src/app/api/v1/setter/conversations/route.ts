import { route } from "@/lib/api/route";
import { listConversations } from "@/server/setter/inbox";

/** Team-Inbox: `?filter=&search=&source=&page=` */
export const GET = route(async ({ ctx, url }) => listConversations(ctx, Object.fromEntries(url.searchParams)), { permission: "setter.read" });
