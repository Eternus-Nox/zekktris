# Android build

The Android app is the **native Kotlin/Jetpack Compose client** in
[`android-native/`](./android-native) (application id `com.zekktris.android`).
Like the native iOS app it connects to **any** Zekktris server: the sign-in
screen's "Server · Change" chip
([`ServerPicker.kt`](./android-native/app/src/main/kotlin/com/zekktris/ui/screens/ServerPicker.kt))
takes zekktris.com or the address of a self-hosted server.

## Prerequisites

- **Android Studio** with its bundled **JDK 17**, and the Android SDK for
  `compileSdk` 36 (`minSdk` 26). From the CLI, set `ANDROID_HOME` or create
  `android-native/local.properties` with `sdk.dir=…`.
- **`google-services.json`** for FCM in `android-native/app/` (see
  [Push notifications](#push-notifications-fcm)). The Google Services Gradle
  plugin is applied unconditionally in `app/build.gradle.kts`, so the build
  stops without the file. The repo's copy is the upstream Firebase project's;
  for your own push setup replace it with yours.

## Build & run

```bash
cd android-native
./gradlew :app:assembleDebug      # or open the folder in Android Studio → Run ▶
```

Mic, camera and voice need a real device; the emulator is fine for UI. Release
builds are sideloaded APKs: `desktop/release.sh` copies the APK named by
`ZK_APK_PATH` to the server's `/desktop/updates/Zekktris.apk` (the download
link on the landing page). Bump `versionCode` / `versionName` in
`app/build.gradle.kts` for every published build (Android refuses to install an
older `versionCode` over a newer one). `app/build.gradle.kts` has no release signing config yet — sign the APK
yourself (Android Studio → **Build → Generate Signed App Bundle / APK**) and
keep the keystore out of git.

## Push notifications (FCM)

Two halves. Pushes are data-only and drawn by `push/ZekMessagingService.kt`, so
they arrive with the app in the background or killed.

1. **The app.** `android-native/app/google-services.json` **is committed**
   (Firebase project `zekktris`), so a fresh clone builds. That is deliberate:
   an Android Firebase client config is not a secret. It ships inside every APK
   and only names the project; what authorises *sending* is the server's
   service-account key below, which is never committed. Still restrict the
   project's API key to the app's package and signing certificate in the Google
   Cloud console, so a copy of the file can't be used against the project from
   anywhere else.

   **Your own server, your own push:** your server can't send through a project
   it holds no service account for. Create a Firebase project, add an Android
   app with package `com.zekktris.android` (or your own `applicationId`),
   download its `google-services.json` and **overwrite** the committed one before
   building. Then use that same project for step 2.

2. **The server.** Firebase console → Project settings → Service accounts →
   *Generate new private key* gives a JSON file with the values for
   - `FCM_PROJECT_ID`
   - `FCM_CLIENT_EMAIL`
   - `FCM_PRIVATE_KEY` (raw PEM, or base64 of it to avoid trouble with newlines)

   See [`apps/api/src/services/fcm.ts`](./apps/api/src/services/fcm.ts). Without
   them registering an Android device answers 503 and nothing is sent.

> The Capacitor wrapper around the web app (`com.zekktris.app`) that came before
> this app is gone from the repo. Whoever still has it installed should get the
> current APK from the server's landing page.
