import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { logError, logWarn } from "@/lib/logger";

/**
 * Einfache Job-Warteschlange in Postgres.
 *
 * - `enqueue(type, payload, { runAt, singletonKey, maxAttempts, priority })`
 * - `singletonKey` ist eindeutig, solange ein Job wartet oder läuft: Ein
 *   zweiter Aufruf mit demselben Schlüssel legt nichts an. Nach dem Ende wird
 *   der Schlüssel geleert, ein späterer Job darf ihn wieder benutzen.
 * - Der Zustell-Worker (webhook-worker.ts) ruft `runDueJobs` alle 15 s auf.
 *   Jeder Job wird vor der Ausführung reserviert (`lockedUntil`), mehrere
 *   Instanzen stören sich nicht.
 * - Fehler → neuer Versuch mit Backoff (30 s · 2^n, höchstens 30 min), bis
 *   `maxAttempts` erreicht ist.
 */

export type JobHandler = (payload: Record<string, unknown>, job: { id: string; attempts: number; maxAttempts: number }) => Promise<void>;

const state = globalThis as unknown as { okunJobHandlers?: Map<string, JobHandler> };
const handlers = (state.okunJobHandlers ??= new Map());

export function registerJobHandler(type: string, handler: JobHandler): void {
  handlers.set(type, handler);
}

export type EnqueueOptions = {
  runAt?: Date;
  singletonKey?: string;
  maxAttempts?: number;
  priority?: number;
  organizationId?: string | null;
};

export async function enqueue(type: string, payload: Record<string, unknown>, options: EnqueueOptions = {}): Promise<{ id: string; created: boolean }> {
  try {
    const job = await prisma.job.create({
      data: {
        type,
        payload: payload as Prisma.InputJsonValue,
        runAt: options.runAt ?? new Date(),
        singletonKey: options.singletonKey ?? null,
        maxAttempts: options.maxAttempts ?? 5,
        priority: options.priority ?? 0,
        organizationId: options.organizationId ?? null,
      },
      select: { id: true },
    });
    return { id: job.id, created: true };
  } catch (error) {
    if (options.singletonKey && error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const existing = await prisma.job.findUnique({ where: { singletonKey: options.singletonKey }, select: { id: true } });
      return { id: existing?.id ?? "", created: false };
    }
    throw error;
  }
}

/** Wartende Jobs mit Schlüssel-Präfix abbrechen (z. B. alle Follow-ups eines Gesprächs). */
export async function cancelJobs(singletonKeyPrefix: string): Promise<number> {
  const result = await prisma.job.updateMany({
    where: { status: "PENDING", singletonKey: { startsWith: singletonKeyPrefix } },
    data: { status: "CANCELLED", singletonKey: null, finishedAt: new Date() },
  });
  return result.count;
}

const LOCK_MS = 5 * 60_000;

function backoffMs(attempt: number): number {
  return Math.min(30 * 60_000, 30_000 * 2 ** Math.max(0, attempt - 1));
}

/** Einen Job ausführen, wenn er fällig und frei ist. Gibt zurück, ob er lief. */
export async function runJob(id: string, now = new Date()): Promise<boolean> {
  const claimed = await prisma.job.updateMany({
    where: {
      id,
      runAt: { lte: now },
      OR: [{ status: "PENDING" }, { status: "RUNNING", lockedUntil: { lt: now } }],
    },
    data: { status: "RUNNING", lockedUntil: new Date(now.getTime() + LOCK_MS), attempts: { increment: 1 } },
  });
  if (claimed.count === 0) return false;
  const job = await prisma.job.findUniqueOrThrow({ where: { id } });
  const handler = handlers.get(job.type);
  try {
    if (!handler) throw new Error(`Kein Handler für Job-Typ „${job.type}“.`);
    await handler((job.payload ?? {}) as Record<string, unknown>, { id: job.id, attempts: job.attempts, maxAttempts: job.maxAttempts });
    await prisma.job.update({
      where: { id },
      data: { status: "DONE", finishedAt: new Date(), singletonKey: null, lockedUntil: null, lastError: null },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 1000) : String(error);
    const giveUp = job.attempts >= job.maxAttempts;
    if (giveUp) logError("job.failed", error, { type: job.type, jobId: job.id });
    else logWarn("job.retry", { type: job.type, jobId: job.id, attempt: job.attempts, error: message });
    await prisma.job.update({
      where: { id },
      data: giveUp
        ? { status: "FAILED", finishedAt: new Date(), singletonKey: null, lockedUntil: null, lastError: message }
        : { status: "PENDING", runAt: new Date(Date.now() + backoffMs(job.attempts)), lockedUntil: null, lastError: message },
    });
  }
  return true;
}

/** Fällige Jobs abarbeiten — höhere Priorität zuerst, dann nach Fälligkeit. */
export async function runDueJobs(limit = 25, now = new Date(), types?: string[]): Promise<number> {
  const due = await prisma.job.findMany({
    where: {
      runAt: { lte: now },
      OR: [{ status: "PENDING" }, { status: "RUNNING", lockedUntil: { lt: now } }],
      ...(types ? { type: { in: types } } : {}),
    },
    orderBy: [{ priority: "desc" }, { runAt: "asc" }],
    take: limit,
    select: { id: true },
  });
  let ran = 0;
  for (const job of due) if (await runJob(job.id, now)) ran++;
  return ran;
}
