/* Web Push subscription management for authenticated Supabase users. */

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  return Uint8Array.from(rawData, ch => ch.charCodeAt(0));
}

async function requestNotificationPermission() {
  if (!('Notification' in window) || !('serviceWorker' in navigator) || !window.AcquireAuth || !AcquireAuth.token) {
    return false;
  }

  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return false;

    let registration = await navigator.serviceWorker.getRegistration();
    if (!registration) registration = await navigator.serviceWorker.register('./sw.js');
    registration = await navigator.serviceWorker.ready;
    if (!registration.pushManager) return false;

    let vapidPublicKey = AcquireAuth.config && AcquireAuth.config.vapidPublicKey;
    if (!vapidPublicKey) {
      const configResponse = await fetch('/api/public-config');
      const config = await configResponse.json();
      vapidPublicKey = config.vapidPublicKey;
    }
    if (!vapidPublicKey) return false;

    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey)
    });

    const json = subscription.toJSON();
    const response = await AcquireAuth.authFetch(`${API_URL}/api/push/subscribe`, {
      method: 'POST',
      body: { endpoint: json.endpoint, keys: json.keys }
    });
    return response.ok;
  } catch (error) {
    console.warn('Push subscription failed:', error);
    return false;
  }
}

async function unsubscribeNotifications() {
  if (!('serviceWorker' in navigator) || !window.AcquireAuth || !AcquireAuth.token) return false;
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return true;
  await AcquireAuth.authFetch(`${API_URL}/api/push/unsubscribe`, {
    method: 'POST',
    body: { endpoint: subscription.endpoint }
  });
  return subscription.unsubscribe();
}

window.requestNotificationPermission = requestNotificationPermission;
window.unsubscribeNotifications = unsubscribeNotifications;

/* Prompting UX: iOS only supports Web Push inside an installed home-screen
 * PWA, and permission requests work best from a real user tap, so show an
 * explicit button instead of auto-prompting. */
function notificationsSupported() {
  return 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;
}

function showEnableNotificationsButton() {
  if (document.getElementById('enable-notifications-btn')) return;
  const button = document.createElement('button');
  button.id = 'enable-notifications-btn';
  button.type = 'button';
  button.className = 'btn btn-primary';
  button.textContent = 'Enable Notifications';
  button.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:9999;padding:12px 16px;box-shadow:0 2px 10px rgba(0,0,0,0.35);border-radius:8px;';
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = 'Enabling...';
    const ok = await requestNotificationPermission();
    if (ok || Notification.permission !== 'default') {
      button.remove();
    } else {
      button.disabled = false;
      button.textContent = 'Enable Notifications';
    }
  });
  document.body.appendChild(button);
}

async function syncNotificationState() {
  if (!notificationsSupported() || !window.AcquireAuth || !AcquireAuth.token) return false;
  if (Notification.permission === 'granted') {
    // Already granted: silently make sure the subscription exists on the server.
    await requestNotificationPermission();
    return true;
  }
  if (Notification.permission === 'default') showEnableNotificationsButton();
  return true;
}



(function watchNotificationSetup() {
  let attempts = 0;
  const timer = setInterval(async () => {
    attempts++;
    try {
      if (await syncNotificationState() || attempts > 90) clearInterval(timer);
    } catch (error) {
      if (attempts > 90) clearInterval(timer);
    }
  }, 2000);
})();

// Clear the app-icon badge whenever the player is actually inside the app.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && 'clearAppBadge' in navigator) {
    navigator.clearAppBadge().catch(() => {});
  }
});
window.addEventListener('load', () => {
  if ('clearAppBadge' in navigator) navigator.clearAppBadge().catch(() => {});
});
