import { initializeApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import { getFirestore, enableMultiTabIndexedDbPersistence } from 'firebase/firestore';
import { getStorage } from 'firebase/storage';
import { getFunctions } from 'firebase/functions';
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from 'firebase/app-check';
import { getAnalytics, isSupported, logEvent as firebaseLogEvent } from 'firebase/analytics';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);

// App Check (захист callable-функцій від викликів не з нашого застосунку).
// Вмикається, коли задано site key reCAPTCHA Enterprise; для localhost - debug token.
const appCheckSiteKey = import.meta.env.VITE_RECAPTCHA_ENTERPRISE_SITE_KEY as string | undefined;
if (appCheckSiteKey) {
  if (import.meta.env.DEV) {
    (self as any).FIREBASE_APPCHECK_DEBUG_TOKEN = import.meta.env.VITE_APPCHECK_DEBUG_TOKEN || true;
  }
  initializeAppCheck(app, {
    provider: new ReCaptchaEnterpriseProvider(appCheckSiteKey),
    isTokenAutoRefreshEnabled: true,
  });
}

export const db = getFirestore(app);

// Enable offline persistence
enableMultiTabIndexedDbPersistence(db).catch((err) => {
  console.warn("Firestore persistence failed:", err.code);
});

export const auth = getAuth();
export const storage = getStorage(app);
export const functions = getFunctions(app, 'europe-west3');

export const analyticsPromise = isSupported().then(yes => yes ? getAnalytics(app) : null);

import { getMessaging, isSupported as isMessagingSupported } from 'firebase/messaging';
export const messagingPromise = isMessagingSupported().then(yes => yes ? getMessaging(app) : null);

export const logEvent = async (eventName: string, eventParams?: any) => {
  const analytics = await analyticsPromise;
  if (analytics) {
    firebaseLogEvent(analytics, eventName, eventParams);
  }
};
