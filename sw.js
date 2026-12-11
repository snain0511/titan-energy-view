/*
 * Service worker: shows the notifications the display sends (Web Push), and makes the page load fresh.
 */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (ev) => ev.waitUntil(self.clients.claim()));

// The page's own files always come from the network, never from the browser cache: a Home Screen app
// would otherwise keep running an old copy for up to 10 minutes after an update.
self.addEventListener("fetch", (ev) => {
  const u = new URL(ev.request.url);
  if (ev.request.method === "GET" && u.origin === self.location.origin) {
    ev.respondWith(fetch(ev.request, {cache: "no-store"}).catch(() => fetch(ev.request)));
  }
});

self.addEventListener("push", (ev) => {
  let d = {};
  try {
    d = ev.data ? ev.data.json() : {};
  } catch (e) {
    d = {body: ev.data ? ev.data.text() : ""};
  }
  ev.waitUntil(self.registration.showNotification(d.title || "Titan", {
    body: d.body || "",
    tag: d.tag || "titan",  // a newer alert of the same kind replaces the older one
    icon: "icon-192.png",
    badge: "icon-192.png",
  }));
});

self.addEventListener("notificationclick", (ev) => {
  ev.notification.close();
  ev.waitUntil(self.clients.matchAll({type: "window", includeUncontrolled: true}).then((wins) =>
    wins.length ? wins[0].focus() : self.clients.openWindow("./")));
});
