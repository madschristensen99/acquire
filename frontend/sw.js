const CACHE_NAME = 'acquire-v3';
const urlsToCache = [
  '/index.html',
  '/manifest.json',
  '/vendor/supabase.js',
  '/vendor/591.supabase.js',
  '/acquire-engine.js',
  '/supabase-auth.js',
  '/online-client.js',
  '/notifications.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => {
        console.log('Opened cache');
        return cache.addAll(urlsToCache.filter(url => url !== '/'));
      })
      .catch(err => console.log('Cache addAll error:', err))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          if (cacheName !== CACHE_NAME) {
            console.log('Deleting old cache:', cacheName);
            return caches.delete(cacheName);
          }
        })
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  // Skip caching for chrome-extension and non-http(s) requests
  if (!event.request.url.startsWith('http')) {
    return;
  }
  
  event.respondWith(
    // Always fetch fresh, only use cache as fallback
    fetch(event.request)
      .then((response) => {
        // Don't cache if not successful
        if (!response || response.status !== 200 || response.type !== 'basic') {
          return response;
        }
        
        // Only cache static assets, not API calls
        if (event.request.url.includes('/api/')) {
          return response;
        }
        
        const responseToCache = response.clone();
        caches.open(CACHE_NAME)
          .then((cache) => {
            cache.put(event.request, responseToCache);
          });
        return response;
      })
      .catch(() => {
        // Fallback to cache only on network error
        return caches.match(event.request).then(cached => {
          return cached || caches.match('/index.html');
        });
      })
  );
});

self.addEventListener('push', (event) => {
  console.log('Push notification received:', event);
  
  let data = {
    title: 'Acquire',
    body: 'It\'s your turn!',
    icon: './icons/icon-192x192.png',
    badge: './icons/icon-72x72.png',
    tag: 'turn-notification',
    requireInteraction: true,
    data: {
      url: '/'
    }
  };

  if (event.data) {
    try {
      const payload = event.data.json();
      data = { ...data, ...payload };
    } catch (e) {
      data.body = event.data.text();
    }
  }

  const options = {
    body: data.body,
    icon: data.icon,
    badge: data.badge,
    tag: data.tag,
    requireInteraction: data.requireInteraction,
    vibrate: [200, 100, 200],
    data: data.data,
    actions: [
      {
        action: 'open',
        title: 'Play Now'
      },
      {
        action: 'close',
        title: 'Dismiss'
      }
    ]
  };

  event.waitUntil((async () => {
    // If the player is already inside the app looking at it, a push is noise.
    try {
      const clientList = await clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (clientList.some(client => client.visibilityState === 'visible')) return;
    } catch (visibilityError) {}
    // Best-effort app-icon badge (supported on iOS 16.4+ PWAs and Chromium).
    try {
      if (self.navigator && typeof self.navigator.setAppBadge === 'function') {
        await self.navigator.setAppBadge(1);
      }
    } catch (badgeError) {}
    await self.registration.showNotification(data.title, options);
  })());
});

self.addEventListener('notificationclick', (event) => {
  console.log('Notification clicked:', event);
  event.notification.close();

  if (event.action === 'close') {
    return;
  }

  const urlToOpen = event.notification.data?.url || '/';

  event.waitUntil((async () => {
    const joinMatch = urlToOpen.match(/[?&]join=([A-Za-z0-9]+)/);
    const clientList = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (clientList.length) {
      const client = clientList[0];
      // Tell the already-open app which game to open - no reload needed.
      if (joinMatch) client.postMessage({ type: 'join-game', code: joinMatch[1].toUpperCase() });
      return client.focus();
    }
    if (clients.openWindow) return clients.openWindow(urlToOpen);
  })());
});

self.addEventListener('pushsubscriptionchange', () => {
  console.log('Push subscription changed; open the app to refresh it.');
});
