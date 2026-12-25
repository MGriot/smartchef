# The Android app

Installing SmartChef on a phone or tablet, reaching a server at home from
outside, and building the app yourself.

> Part of the [SmartChef documentation](../README.md#documentation).

---

## Installing

1. On the phone, open the [latest release](https://github.com/MGriot/smartchef/releases/latest)
   and download `SmartChef-<version>-android.apk`.
2. Open the file. The first time, Android asks you to allow installs from your
   browser.
3. Choose how to use it:
   - **Use offline on this device** keeps everything on the phone. You can
     [sync it with your other devices](standalone-sync.md) whenever you like.
   - **Connect to a server** uses a [SmartChef server](server-setup.md) you run.
   - **I have a setup file** copies the sync settings from a device you already use.

### With F-Droid

F-Droid can install SmartChef and tell you about new versions. On the phone, open
[this link](https://fdroid.link/#https://mgriot.github.io/smartchef/fdroid-repo/repo?fingerprint=D589CBAAC32A0940AB54917019D3B7D4F2D9A8841B0E0F57AC2EA796EE14C634),
or in F-Droid go to **Settings → Repositories**, press **+** and enter:

```
https://mgriot.github.io/smartchef/fdroid-repo/repo
```

F-Droid shows the fingerprint of the key that signs the repository. It should be:

```
D589CBAAC32A0940AB54917019D3B7D4F2D9A8841B0E0F57AC2EA796EE14C634
```

Then search for SmartChef. If you already installed the APK from GitHub, F-Droid
updates it in place, because both carry the same signature.

### Updating

F-Droid tells you when there is a new version. Without it, install the newer APK over the old one. Your recipes stay.
The app needs Android 7 or later.

If you use it offline, you can stop here. The rest of this page is about servers and
building.

---

## Reaching a server from outside the house

The app needs an HTTPS address for the server. [Tailscale](https://tailscale.com)
gives you one that works the same at home and away, with no ports to open on the
router.

### 1. Install Tailscale on both devices

- **On the PC acting as server:** `winget install Tailscale.Tailscale`, then `tailscale up` (opens a login URL to complete in the browser).
- **On the phone:** install the Tailscale app from the Play Store, sign in with the same account.
- **Enable HTTPS certificates** (one-time, per tailnet) in the admin console: <https://login.tailscale.com/admin/dns> → "HTTPS Certificates" section → Enable.

### 2. Expose the app over HTTPS

```bash
tailscale serve --bg --https=443 http://127.0.0.1:8888
```

Makes the app reachable at `https://<machine-name>.<your-tailnet>.ts.net` with a real certificate (Let's Encrypt, auto-renewed by Tailscale) — no need to configure Caddy/nginx for certs. Verify with `tailscale serve status` and `tailscale status` (shows the exact machine name and whether the phone is already connected to the same tailnet).

### 3. Configure session cookies and CORS

The native app runs on a fixed origin (`https://localhost`, Capacitor's default `androidScheme`) different from the backend's — unlike a regular browser, which goes through the same domain via the frontend's nginx proxy. This needs explicit config in `docker/.env` (copy from `docker/.env.example`):

```bash
COOKIE_SAME_SITE=none
COOKIE_SECURE=true
CORS_ORIGIN=https://<machine-name>.<your-tailnet>.ts.net,https://localhost
```

`CORS_ORIGIN` accepts a comma-separated list — it must include **both** the Tailscale address (for browser access) **and** `https://localhost` (the Android WebView's fixed origin, independent of which server the app is configured to talk to). Then:

```bash
podman compose up -d --build backend
podman restart smartchef_frontend   # otherwise nginx keeps caching the backend's old IP
```

### 4. Connect the app to the server

On first launch the app shows a "Connect to your SmartChef server" screen — enter the Tailscale address (`https://<machine-name>.<your-tailnet>.ts.net`). The app checks `/health` before saving the address; if that check fails, confirm Tailscale is connected on the phone and steps 2–3 above are complete.

### Offline mode

Once logged in, the phone keeps a local cache (SQLite) of the whole library (recipes, ingredients, tags, tools, collections) and a queue of changes made without connectivity (creating/editing recipes and ingredients, ratings, deletions, logging a cook), automatically replayed against the backend as soon as the connection returns.

---

## Using an Ollama on your home network

In **Account → AI provider**, choose Ollama and enter the computer's address, for example `http://192.168.1.10:11434`. On that computer, Ollama must listen on the network and not only on itself: set `OLLAMA_HOST=0.0.0.0` (add `:<port>` for another port) and let the port through its firewall, for private networks only.

`http://` is unencrypted, so the app accepts it only for local addresses (including Tailscale's `100.64.0.0/10`), never sends a password or key over it, and does not follow redirects from it. Everything else needs `https://`.

---

## Building the app

You need Node 22, JDK 21 and the Android SDK.

```bash
cd frontend
npm install
npm run build
npx cap sync android
cd android
./gradlew assembleDebug
```

The APK is `frontend/android/app/build/outputs/apk/debug/app-debug.apk`. A debug
build cannot update an app installed from Releases, because the two are signed with
different keys. For a signed build, see [Publishing on F-Droid](../fdroid/README.md#signing-a-release-build-locally).
