import { Capacitor } from '@capacitor/core';
import { PushNotifications } from '@capacitor/push-notifications';

const API_URL = 'https://diaay-ma-api.onrender.com';
const TOKEN_KEY = 'diaay_ma_token';
const FCM_TOKEN_KEY = 'diaay_ma_fcm_token';

let listenersInstalled = false;
let registrationStarted = false;

function getAuthToken() {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch (_) {
    return null;
  }
}

async function sendPushTokenToServer(fcmToken) {
  const authToken = getAuthToken();
  if (!authToken || !fcmToken) return;

  try {
    const response = await fetch(`${API_URL}/api/push/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${authToken}`
      },
      body: JSON.stringify({ token: fcmToken, plateforme: 'android' })
    });

    if (!response.ok) {
      console.warn('DIAAY-MA: enregistrement push impossible:', response.status);
    }
  } catch (error) {
    console.warn('DIAAY-MA: erreur réseau push:', error);
  }
}

async function unregisterPushToken() {
  const authToken = getAuthToken();
  let fcmToken = null;

  try {
    fcmToken = localStorage.getItem(FCM_TOKEN_KEY);
  } catch (_) {}

  if (authToken && fcmToken) {
    try {
      await fetch(`${API_URL}/api/push/register`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify({ token: fcmToken })
      });
    } catch (error) {
      console.warn('DIAAY-MA: désinscription push impossible:', error);
    }
  }

  try {
    localStorage.removeItem(FCM_TOKEN_KEY);
  } catch (_) {}
}

async function registerPushForAccount() {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return;

  if (!getAuthToken()) return;

  if (!listenersInstalled) {
    listenersInstalled = true;

    await PushNotifications.addListener('registration', async (token) => {
      try {
        localStorage.setItem(FCM_TOKEN_KEY, token.value);
      } catch (_) {}
      await sendPushTokenToServer(token.value);
    });

    await PushNotifications.addListener('registrationError', (error) => {
      console.warn('DIAAY-MA: erreur notifications:', error);
    });

    await PushNotifications.addListener('pushNotificationReceived', () => {
      if (typeof window.loadNotifications === 'function') {
        window.loadNotifications();
      } else if (typeof window.chargerNotifications === 'function') {
        window.chargerNotifications();
      }
    });

    await PushNotifications.addListener('pushNotificationActionPerformed', () => {
      if (typeof window.openNotifications === 'function') {
        window.openNotifications();
      } else if (typeof window.ouvrirNotifications === 'function') {
        window.ouvrirNotifications();
      }
    });
  }

  if (registrationStarted) return;
  registrationStarted = true;

  try {
    let permission = await PushNotifications.checkPermissions();

    if (permission.receive !== 'granted') {
      permission = await PushNotifications.requestPermissions();
    }

    if (permission.receive === 'granted') {
      await PushNotifications.register();
    } else {
      registrationStarted = false;
    }
  } catch (error) {
    registrationStarted = false;
    console.warn('DIAAY-MA: démarrage notifications impossible:', error);
  }
}

window.DiaayPushStart = registerPushForAccount;
window.DiaayPushRegisterForAccount = registerPushForAccount;
window.DiaayPushUnregisterForAccount = unregisterPushToken;

window.addEventListener('load', () => {
  if (getAuthToken()) registerPushForAccount();
});
