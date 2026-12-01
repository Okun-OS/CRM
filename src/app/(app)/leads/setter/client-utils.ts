import { ApiError } from "@/lib/api-client";

/** Fehlermeldung der API für einen Hinweis — sonst eine allgemeine. */
export function errorText(error: unknown): string {
  return error instanceof ApiError ? error.message : "Es ist ein unerwarteter Fehler aufgetreten.";
}
