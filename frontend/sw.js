self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let data = { title: "TIVO ONE", body: "New alert", url: "/tivo-one.html" };
  try {
    if (event.data) {
      const parsed = event.data.json();
      const n = parsed.notification || parsed;
      data = {
        title: n.title || data.title,
        body: n.body || data.body,
        tag: (parsed.data && parsed.data.tag) || "tivo-bg-push",
        url: (parsed.data && parsed.data.url) || "/tivo-one.html"
      };
    }
  } catch (_) {
    if (event.data) data.body = event.data.text();
  }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: "/app-icon.svg",
      badge: "/app-icon.svg",
      tag: data.tag || "tivo-bg-push",
      renotify: true,
      vibrate: [160, 80, 160],
      data: { url: data.url }
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "/tivo-one.html";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if ("focus" in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});
