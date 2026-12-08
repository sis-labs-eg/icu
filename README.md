# SGH ICU

تطبيق إدارة العناية المركزة (SGH ICU): نسخة ويب ونسخة أندرويد من نفس التطبيق.

A single-page ICU management app: bed board, patient chart (info, vitals, lines, labs, imaging, pharmacy, physio, diet, respiratory, AMS, notes, updates, handover), timeline, meetings and reports. React 18 + Firebase 10 (Auth + Firestore), Arabic-first RTL interface.

## Layout

| path | what |
| --- | --- |
| `index.html` | the whole app in one file (React + Babel compiled in the browser) |
| `firebase.js` | backend module: Firebase Auth + Firestore access, mirroring the security rules |
| `sw.js` | self-destructing service worker, used by the Android build only |
| `manifest.json`, `icon-*.png` | app metadata and icons |
| `android/` | Capacitor Android wrapper (Gradle project) |

## Web app

https://sis-labs-eg.github.io/icu/

GitHub Pages serves `index.html` from `main`, so the web app updates with every push.

## Android releases

Every build publishes a new GitHub Release with the APK attached under the fixed asset name `SGH-ICU.apk`, so these two links always point at the newest build without changing:

- newest APK: https://github.com/sis-labs-eg/icu/releases/latest/download/SGH-ICU.apk
- newest release: https://github.com/sis-labs-eg/icu/releases/latest

## Configuration and keys

The Firebase web config inside `firebase.js` is the app's public client config. That is normal for a Firebase web app and it is not a secret: access is enforced by Firebase Auth and the Firestore security rules, not by hiding the config.

The Android signing keystore and its passwords are **not** in this repository and must never be added. `android/app/build.gradle` reads them from environment variables (`SGH_KS`, `SGH_KS_PASS`, `SGH_KEY_PASS`).

## Notes

- `index.html` here carries one added line, `<meta name="robots" content="noindex,nofollow">`, so search engines do not index the login page. The copy inside the APK has no meta tag.
- No patient data is stored in this repository.
- The app needs a network connection: React, Babel and the Firebase SDK load from public CDNs.
