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
