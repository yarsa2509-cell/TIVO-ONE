importScripts("https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js");

firebase.initializeApp({
  apiKey: "AIzaSyA1UP_9sDZm_ThhIIOJZjeEK-J7qBxSv94",
  authDomain: "tivo-one.firebaseapp.com",
  projectId: "tivo-one",
  storageBucket: "tivo-one.firebasestorage.app",
  messagingSenderId: "662260357859",
  appId: "1:662260357859:web:9c08a67b4d98ba06ad43d6"
});

const messaging = firebase.messaging();

messaging.onBackgroundMessage((payload) => {
  const n = payload.notification || {};
  const d = payload.data || {};
  const title = n.title || d.title || "TIVO ONE";
  const options = {
    body: n.body || d.body || "New notification received",
    icon: "/app-logo.png",
    badge: "/app-logo.png",
    tag: d.tag || "tivo-one-push",
    renotify: true,
    requireInteraction: d.type === "call" || d.urgent === "true",
    vibrate: [180, 90, 180],
    data: { url: d.url || "/tivo-one.html", type: d.type || "notice" }
  };
  self.registration.showNotification(title, options);
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "/tivo-one.html";
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (client.url.includes("tivo-one") && "focus" in client) return client.focus();
      }
      if (clients.openWindow) return clients.openWindow(targetUrl);
    })
  );
});
