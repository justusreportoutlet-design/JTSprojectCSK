import { initializeApp, getApps, getApp } from "firebase/app";
import { 
  getFirestore, 
  initializeFirestore, 
  persistentLocalCache, 
  persistentMultipleTabManager, 
  memoryLocalCache 
} from "firebase/firestore";
import { getAuth } from "firebase/auth";
import firebaseConfig from "./firebase-applet-config.json";

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

// Explicitly target the configured Firestore database
export const FIRESTORE_DATABASE_ID = firebaseConfig.firestoreDatabaseId || "(default)";

let firestoreDb: any;
try {
  firestoreDb = initializeFirestore(
    app,
    {
      experimentalAutoDetectLongPolling: true,
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
        cacheSizeBytes: 40 * 1024 * 1024
      })
    },
    FIRESTORE_DATABASE_ID
  );
} catch {
  try {
    firestoreDb = initializeFirestore(
      app,
      {
        experimentalAutoDetectLongPolling: true,
        localCache: memoryLocalCache()
      },
      FIRESTORE_DATABASE_ID
    );
  } catch {
    firestoreDb = getFirestore(app, FIRESTORE_DATABASE_ID);
  }
}

export const db = firestoreDb;
export const auth = getAuth(app);
export { app };