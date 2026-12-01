import { z } from "zod";
import { route, readBody } from "@/lib/api/route";
import { restoreSetterVersion } from "@/server/setter/config";

/** Frühere Version in den Entwurf zurückholen. */
export const POST = route(
  async ({ req, ctx }) => restoreSetterVersion(ctx, (await readBody(req, z.object({ versionNo: z.number().int().min(1) }))).versionNo),
  { permission: "setter.manage" },
);
