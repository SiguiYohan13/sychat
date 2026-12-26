/* SY Chat service worker: shows device notifications. */
"use strict";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
    let data = {};
    try { data = event.data.json(); } catch (_) {}

    event.waitUntil(
        self.registration.showNotification(data.title || "SY Chat", {
            body: data.body || "",
            icon: "/icon-192.png",
            tag: data.tag,
            renotify: Boolean(data.tag),
            data: { url: data.url || "/" }
        })
    );
});

self.addEventListener("notificationclick", (event) => {
    event.notification.close();
    const url = new URL(event.notification.data?.url || "/", self.location.origin).href;

    event.waitUntil((async () => {
        const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        const chat = windows.find((w) => !new URL(w.url).pathname.startsWith("/admin"));
        if (chat) return chat.focus();
        return self.clients.openWindow(url);
    })());
});
