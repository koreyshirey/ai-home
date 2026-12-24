// Push-only service worker: no fetch handler, so nothing is cached or
// intercepted and the app always loads fresh. skipWaiting + claim so a new
// worker takes over without force-quitting the home-screen app.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : "" };
  }
  const url = data.url || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      // Looking at that session right now? Then the screen already says it.
      const onScreen = list.some((c) => c.visibilityState === "visible" && data.sessionId && c.url.includes(`/s/${data.sessionId}`));
      if (onScreen) return;
      return self.registration.showNotification(data.title || "AI Home", {
        body: data.body || "",
        tag: data.tag || undefined,
        renotify: true,
        icon: "/icon-192.png",
        badge: "/icon-192.png",
        data: { url },
      });
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    // iOS drops a postMessage to a suspended home-screen app, and a cold launch
    // can land on start_url instead of openWindow's url. So the target is also
    // parked in Cache Storage (the app re-checks it for a few seconds after it
    // comes forward, since it can wake before this write lands) and broadcast.
    caches
      .open("aihome-open")
      .then((c) => c.put("/__open", new Response(JSON.stringify({ url, at: Date.now() }))))
      .catch(() => {})
      .then(() => {
        try {
          const bc = new BroadcastChannel("aihome-open");
          bc.postMessage({ type: "open", url });
          bc.close();
        } catch {
          /* no BroadcastChannel here */
        }
        return self.clients.matchAll({ type: "window", includeUncontrolled: true });
      })
      .then((list) => {
        if (!list.length) return self.clients.openWindow(url);
        // Every window gets the target (the first one listed may be a stale,
        // frozen one); the visible or focused one is brought forward.
        for (const client of list) client.postMessage({ type: "open", url });
        const best = list.find((c) => c.focused) || list.find((c) => c.visibilityState === "visible") || list[0];
        return "focus" in best ? best.focus() : self.clients.openWindow(url);
      }),
  );
});
