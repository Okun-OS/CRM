import { route } from "@/lib/api/route";
import { getWhatsAppSettings } from "@/server/setter/whatsapp/connections";

/** Verbindungen (ohne Zugangsdaten), fehlende Variablen und Webhook-Adresse für die Einstellungsseite. */
export const GET = route(async ({ ctx }) => getWhatsAppSettings(ctx), { permission: "setter.read" });
