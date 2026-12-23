# iOS build

The iOS client is a **from-scratch native SwiftUI app**, not a web wrapper. It
lives in [`ios-native/`](./ios-native) and talks directly to the
same REST API and WebSocket gateway, with native LiveKit voice/video,
end-to-end-encrypted DMs and calls, APNs push, and CallKit/PushKit call UI.

**To build the iOS app, see [`ios-native/README.md`](./ios-native/README.md).**
In short:

```bash
brew install xcodegen        # once
cd ios-native
xcodegen generate            # creates Zekktris.xcodeproj from project.yml
open Zekktris.xcodeproj
```

Then set your signing Team in **Signing & Capabilities**, pick a simulator or
device, and Run (iOS 17.0+). There is nothing to edit to use your own server:
pick it from the server chip on the sign-in screen (a home-network
`http://LAN_IP:5550` from the installer's `--lan` mode works too). The
README covers the watch app and extensions, and the App Group they share.
