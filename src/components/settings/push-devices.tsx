"use client";

import * as React from "react";
import { BellRing, Send, Smartphone, Trash2 } from "lucide-react";
import { api, ApiError } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";
import { useHydrated } from "@/components/ui/use-hydrated";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/components/ui/toast";

type Device = { id: string; label: string | null; createdAt: string; lastUsedAt: string | null };

/** VAPID-Schlüssel (Base64url) → Bytes für `pushManager.subscribe`. */
function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const base64 = (base64url + "=".repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let index = 0; index < raw.length; index++) bytes[index] = raw.charCodeAt(index);
  return bytes;
}

function deviceLabel(): string {
  const ua = navigator.userAgent;
  const platform = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Macintosh/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows"
            : /Linux/.test(ua)
              ? "Linux"
              : "Gerät";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua) || /CriOS\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  return `${platform} · ${browser}`;
}

type Support = "unknown" | "supported" | "ios-install" | "unsupported";

function detectSupport(): Support {
  const ios = /iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const standalone =
    window.matchMedia?.("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
  if ("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) return "supported";
  // iPhone/iPad: Push gibt es nur für Web-Apps auf dem Home-Bildschirm (ab iOS 16.4).
  if (ios && !standalone) return "ios-install";
  return "unsupported";
}

/**
 * Push auf diesem Gerät an- und abmelden, Test-Push, Liste der Geräte.
 * Nur für die eigene Person — der Browser fragt dabei um Erlaubnis.
 */
export function PushDevices() {
  const hydrated = useHydrated();
  const toast = useToast();
  const [support, setSupport] = React.useState<Support>("unknown");
  const [devices, setDevices] = React.useState<Device[]>([]);
  const [publicKey, setPublicKey] = React.useState<string | null>(null);
  const [thisDevice, setThisDevice] = React.useState<PushSubscription | null>(null);
  const [permission, setPermission] = React.useState<NotificationPermission | null>(null);
  const [busy, setBusy] = React.useState<"enable" | "disable" | "test" | string | null>(null);

  const refresh = React.useCallback(async () => {
    const setup = await api.get<{ publicKey: string; devices: Device[] }>("/api/v1/notifications/push");
    setPublicKey(setup.publicKey);
    setDevices(setup.devices);
  }, []);

  React.useEffect(() => {
    const detected = detectSupport();
    setSupport(detected);
    if (detected === "supported") setPermission(Notification.permission);
    void refresh().catch(() => undefined);
    if (detected === "supported") {
      void navigator.serviceWorker
        .getRegistration("/")
        .then((registration) => registration?.pushManager.getSubscription())
        .then((subscription) => setThisDevice(subscription ?? null))
        .catch(() => undefined);
    }
  }, [refresh]);

  async function enable() {
    if (!publicKey) return;
    setBusy("enable");
    try {
      const result = await Notification.requestPermission();
      setPermission(result);
      if (result !== "granted") {
        toast.error(
          "Push nicht erlaubt",
          "Der Browser hat keine Erlaubnis für Benachrichtigungen. Sie lässt sich in den Website-Einstellungen des Browsers wieder erteilen.",
        );
        return;
      }
      const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      await navigator.serviceWorker.ready;
      const key = keyBytes(publicKey);
      let subscription = await registration.pushManager.getSubscription();
      if (subscription) {
        // Mit einem anderen Schlüssel angemeldet (z. B. nach einem Server-Wechsel): neu anmelden.
        const current = subscription.options.applicationServerKey;
        const same = current && new Uint8Array(current).every((byte, index) => byte === key[index]);
        if (!same) {
          await subscription.unsubscribe();
          subscription = null;
        }
      }
      subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const json = subscription.toJSON();
      const response = await api.post<{ devices: Device[] }>("/api/v1/notifications/push", {
        endpoint: json.endpoint,
        keys: json.keys,
        label: deviceLabel(),
      });
      setDevices(response.devices);
      setThisDevice(subscription);
      toast.success("Push aktiviert", "Dieses Gerät bekommt jetzt Benachrichtigungen.");
    } catch (cause) {
      toast.error("Push ließ sich nicht aktivieren", cause instanceof ApiError ? cause.message : (cause as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function disableHere() {
    if (!thisDevice) return;
    setBusy("disable");
    try {
      const endpoint = thisDevice.endpoint;
      await thisDevice.unsubscribe().catch(() => undefined);
      const response = await api.post<{ devices: Device[] }>("/api/v1/notifications/push/remove", { endpoint });
      setDevices(response.devices);
      setThisDevice(null);
      toast.success("Push auf diesem Gerät abgemeldet");
    } catch (cause) {
      toast.error(cause instanceof ApiError ? cause.message : "Abmelden fehlgeschlagen.");
    } finally {
      setBusy(null);
    }
  }

  async function remove(device: Device) {
    setBusy(device.id);
    try {
      const response = await api.post<{ devices: Device[] }>("/api/v1/notifications/push/remove", { id: device.id });
      setDevices(response.devices);
      toast.success("Gerät abgemeldet", device.label ?? undefined);
    } catch (cause) {
      toast.error(cause instanceof ApiError ? cause.message : "Abmelden fehlgeschlagen.");
    } finally {
      setBusy(null);
    }
  }

  async function test() {
    setBusy("test");
    try {
      const result = await api.post<{ sent: number; failed: number; devices: Device[] }>("/api/v1/notifications/push/test", {});
      setDevices(result.devices);
      if (result.sent > 0) toast.success("Test-Push verschickt", result.sent === 1 ? "an 1 Gerät" : `an ${result.sent} Geräte`);
      else toast.error("Test-Push nicht angekommen", "Kein Gerät war erreichbar. Bitte Push auf dem Gerät neu aktivieren.");
    } catch (cause) {
      toast.error(cause instanceof ApiError ? cause.message : "Der Test-Push ist fehlgeschlagen.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-ink-800">Dieses Gerät:</span>
        {support === "unknown" ? null : thisDevice && permission === "granted" ? (
          <Badge tone="success" dot>
            Push aktiv
          </Badge>
        ) : permission === "denied" ? (
          <Badge tone="danger">Im Browser blockiert</Badge>
        ) : support === "supported" ? (
          <Badge tone="neutral">Push aus</Badge>
        ) : (
          <Badge tone="warning">Push hier nicht möglich</Badge>
        )}
      </div>

      {support === "ios-install" ? (
        <p className="rounded-md bg-brand-50 px-3 py-2 text-xs leading-relaxed text-ink-700">
          <strong>Auf dem iPhone/iPad:</strong> Push gibt es nur, wenn das CRM als App auf dem Home-Bildschirm liegt. In Safari auf{" "}
          <em>Teilen</em> tippen, <em>Zum Home-Bildschirm</em> wählen, das CRM dann vom Home-Bildschirm aus öffnen, anmelden und hier Push
          aktivieren (ab iOS 16.4).
        </p>
      ) : null}
      {support === "unsupported" ? (
        <p className="text-xs text-ink-500">Dieser Browser unterstützt keine Push-Nachrichten. Chrome, Edge, Firefox und Safari können es.</p>
      ) : null}
      {permission === "denied" ? (
        <p className="text-xs text-danger-700">
          Benachrichtigungen sind für das CRM in diesem Browser blockiert. Bitte in den Website-Einstellungen des Browsers erlauben und
          die Seite neu laden.
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {support === "supported" && !(thisDevice && permission === "granted") ? (
          <Button
            size="sm"
            variant="primary"
            icon={<BellRing className="h-3.5 w-3.5" />}
            loading={busy === "enable"}
            disabled={!publicKey || permission === "denied"}
            onClick={() => void enable()}
          >
            Push auf diesem Gerät aktivieren
          </Button>
        ) : null}
        {thisDevice ? (
          <Button size="sm" loading={busy === "disable"} onClick={() => void disableHere()}>
            Auf diesem Gerät abmelden
          </Button>
        ) : null}
        <Button
          size="sm"
          icon={<Send className="h-3.5 w-3.5" />}
          loading={busy === "test"}
          disabled={devices.length === 0}
          onClick={() => void test()}
        >
          Test-Push senden
        </Button>
      </div>

      <div>
        <p className="mb-1 text-xs font-medium text-ink-800">Angemeldete Geräte ({devices.length})</p>
        {devices.length === 0 ? (
          <p className="text-xs text-ink-500">Noch kein Gerät. Push auf jedem Gerät, auf dem du Nachrichten möchtest, einmal aktivieren.</p>
        ) : (
          <ul className="divide-y divide-ink-100 rounded-md border border-ink-200">
            {devices.map((device) => (
              <li key={device.id} className="flex items-center justify-between gap-2 px-3 py-2">
                <span className="flex min-w-0 items-center gap-2">
                  <Smartphone className="h-3.5 w-3.5 shrink-0 text-ink-400" aria-hidden />
                  <span className="min-w-0">
                    <span className="block truncate text-xs text-ink-900">{device.label ?? "Gerät"}</span>
                    <span className="block text-2xs text-ink-500">
                      {hydrated
                        ? `angemeldet ${formatDateTime(device.createdAt)}${device.lastUsedAt ? ` · zuletzt benachrichtigt ${formatDateTime(device.lastUsedAt)}` : ""}`
                        : ""}
                    </span>
                  </span>
                </span>
                <Button
                  size="icon"
                  variant="ghost"
                  loading={busy === device.id}
                  onClick={() => void remove(device)}
                  aria-label={`${device.label ?? "Gerät"} abmelden`}
                >
                  <Trash2 className="h-3.5 w-3.5 text-ink-400" />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
