# Android build handoff

The native sources and instrumentation cases await an Android toolchain run. Use JDK 17, Android SDK Platform 35, SDK Build Tools and Platform Tools, and Gradle 8.9 or a compatible newer version for Android Gradle Plugin 8.7.3. Attach an API 26 or newer device or emulator to run the instrumentation cases. The offline commands require the project's existing Gradle dependencies in the local Gradle cache.

From `apps/android`, run:

```sh
gradle --offline :app:assembleDebug
gradle --offline :app:connectedAndroidTest
```

The debug APK goes to `app/build/outputs/apk/debug/app-debug.apk`. The connected run invokes `onl.cortex.android.CortexTestRunner`. Record both command outputs and check the case results.

On Android, open a current HTTPS phone pairing link through a camera or scanner that opens custom schemes. Also exercise manual paste, replacing a pending link, activity recreation after process death, and dismissing a pending link before recreation. On a deny-only approval with relative input, verify the displayed working directory and the Deny action. Open the recent and older event views on a session that spans pages.

For the web app, use Chrome on Android to install the HTTPS host and launch it from the home screen. Opt into notifications and grant permission on a browser with Web Push and Web Locks support, then verify an approval notification reaches the installed app.
