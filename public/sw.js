/*
 * OKUN CRM – Service Worker für Push-Nachrichten.
 *
 * Zeigt Benachrichtigungen an, die der Server per Web Push schickt, und
 * öffnet beim Antippen die passende Seite im CRM. Sonst tut er nichts
 * (kein Offline-Cache), damit nie eine veraltete Version des CRM erscheint.
 */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: "OKUN CRM", body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "OKUN CRM";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || "",
      icon: "/brand/okun-crm/icon-192.png",
      badge: "/brand/okun-crm/icon-192.png",
      tag: data.tag || undefined,
      renotify: Boolean(data.tag),
      data: { url: data.url || "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || "/", self.location.origin).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        if (new URL(client.url).origin === self.location.origin && "focus" in client) {
          await client.focus();
          if ("navigate" in client) await client.navigate(target);
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
