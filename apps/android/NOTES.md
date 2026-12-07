# Android build handoff

The native sources and instrumentation cases await an Android toolchain run. Use JDK 17, Android SDK Platform 35, SDK Build Tools and Platform Tools, and Gradle 8.9 or a compatible newer version for Android Gradle Plugin 8.7.3. Attach an API 26 or newer device or emulator to run the instrumentation cases. The offline commands require the project's existing Gradle dependencies in the local Gradle cache.

From `apps/android`, run:

```sh
gradle --offline :app:assembleDebug
gradle --offline :app:connectedAndroidTest
```

The debug APK goes to `app/build/outputs/apk/debug/app-debug.apk`. The connected run invokes `onl.cortex.android.CortexTestRunner`. Record both command outputs and check the case results.

On Android, open a current phone pairing link through a camera or scanner that opens custom schemes. The link can be HTTPS, or HTTP on a local address. The app shows that an HTTP connection is not encrypted and that the device token goes to whatever answers at that address, including after the phone moves to another network, before the person confirms. Also exercise manual paste, replacing a pending link, activity recreation after process death, and dismissing a pending link before recreation. On a deny-only approval with relative input, verify the displayed working directory and the Deny action. Open the recent and older event views on a session that spans pages.

For the web app, use Chrome on Android to install the HTTPS host and launch it from the home screen. Opt into notifications and grant permission on a browser with Web Push and Web Locks support, then verify an approval notification reaches the installed app.

## Cleartext on a local address

The platform network security configuration and the Kotlin origin rule divide the work.

Android's network security configuration can turn cleartext on or off for a hostname. It cannot match an IP address, and the host's own pairing link uses an IP. `res/xml/network_security_config.xml` therefore sets `cleartextTrafficPermitted="true"` on the base config. The manifest sets `android:usesCleartextTraffic="true"` and points at that file, so the two platform switches agree. That is as far as Android's network security configuration can permit the host link. It is not the gate.

`PairingInvite.parseOrigin` is the gate. It accepts `https` for any host. It accepts `http` only for a local address: loopback (`127/8` and `::1`), `10/8`, `172.16/12`, `192.168/16`, link-local `169.254/16` and `fe80::/10`, unique local `fc00::/7`, the shared range `100.64/10`, a `.local` name, or a name without a dot. `HostClient.call` runs that rule before it opens a socket. `PairingStore.load` runs it before a saved origin is used. Any other `http` origin is refused with a message that names HTTPS. The gate checks the address as written. It does not check where a name resolves, whether a proxy carries the request, or which network the phone is on. For an `http` origin, the pairing dialog shows that the connection is not encrypted and that the device token goes to whatever answers at that address, including after the phone moves to another network, before the person confirms.

The instrumentation cases in `CortexTestRunner` are source until a device or emulator runs them. This note does not claim that the Android project was built.
