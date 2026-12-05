const TIVO_SW_VERSION = "36.0.0";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("push", (event) => {
  let data = { title: "TIVO ONE", body: "New alert", url: "/tivo-one.html", tag: "tivo-bg-push" };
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
      icon: "/app-logo.png",
      badge: "/app-logo.png",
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
  const tab = (event.notification.data && event.notification.data.tab) || "";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if ("focus" in client) {
          if (tab) client.postMessage({ type: "OPEN_TAB", tab });
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl + (tab ? ("#tab=" + tab) : ""));
    })
  );
});
