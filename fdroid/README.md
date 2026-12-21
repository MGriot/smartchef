# Publishing on F-Droid

There are three ways into F-Droid. This page says where SmartChef stands with
each one and what is left to do.

| | Official f-droid.org | Our own repository | IzzyOnDroid |
|---|---|---|---|
| Who can find the app | Everyone with F-Droid | People who add our address | People who enable Izzy's repository |
| Who builds the APK | F-Droid, from source | We do | We do |
| Status | Recipe ready and tested. Can go in from **11 February 2027** | **Online** since 21 December 2026 | **Not possible**, see below |

> Part of the [SmartChef documentation](../README.md#documentation).

---

## The official repository

An inclusion request is already open:
[fdroid/rfp #4541](https://gitlab.com/fdroid/rfp/-/work_items/4541). What gets an
app in, though, is a merge request to
[fdroid/fdroiddata](https://gitlab.com/fdroid/fdroiddata) that adds one file, the
build recipe. Ours is
[`metadata/com.smartchef.app.yml`](metadata/com.smartchef.app.yml).

### Where we stand

| F-Droid asks for | Status |
|---|---|
| Free licence, public source, no Google services or trackers | ✅ MIT |
| Descriptions, icon, screenshots and changelogs in the repository | ✅ [`fastlane/metadata/android/`](../fastlane/metadata/android/), English and Italian |
| The app builds on their server and passes their source scanner | ✅ Checked by the [F-Droid build workflow](../.github/workflows/fdroid-build.yml), in their own container image |
| Recipe passes `fdroid lint` and `rewritemeta` | ✅ Same workflow |
| Reproducible build, so F-Droid can ship our signature | ✅ When the release follows [the steps below](#releasing-so-that-f-droid-can-reproduce-it) |
| Non-free network services declared | ✅ `NonFreeNet`: Esri map tiles, optional cloud AI and Dropbox |
| **Six months of public development** | ⏳ The repository became public on 11 August 2026, so 11 February 2027 |

The six-month rule has an exception for apps that can show they already have
users. Without that, a merge request sent early will be asked to wait.

One thing a reviewer may ask about is the application ID, `com.smartchef.app`.
F-Droid advises using a domain the developer owns. It cannot be changed later
without every user reinstalling, so if it is going to change, it has to be before
the merge request.

### Sending the merge request

You need a GitLab account. Everything else is prepared.

1. Fork [fdroid/fdroiddata](https://gitlab.com/fdroid/fdroiddata) on GitLab. Keep
   the fork public.

2. Add the recipe to a new branch. F-Droid wants the full commit hash of the
   release, not the tag, so the second-to-last command writes it in:

   ```bash
   git clone --depth 1 https://gitlab.com/<your-user>/fdroiddata.git
   cd fdroiddata
   git checkout -b com.smartchef.app
   cp ../smartchef/fdroid/metadata/com.smartchef.app.yml metadata/
   HASH=$(git -C ../smartchef rev-parse "$(sed -n 's/^    commit: //p' metadata/com.smartchef.app.yml)^{commit}")
   sed -i "s/^    commit: .*/    commit: $HASH/" metadata/com.smartchef.app.yml
   git add metadata/com.smartchef.app.yml
   git commit -m "New app: SmartChef"
   git push origin com.smartchef.app
   ```

3. Open a merge request to `fdroid/fdroiddata` titled **New app: SmartChef**. The
   text to paste is in
   [docs/fdroid-submission.md](../docs/fdroid-submission.md).

4. Wait for the pipeline. It runs the same build as our workflow. Then answer the
   reviewer's questions in the merge request.

After the merge, F-Droid finds new versions by itself from the `v1.2.3` tags. You
do not have to send anything again.

### Releasing so that F-Droid can reproduce it

F-Droid builds the app, compares the result with the APK on our GitHub release,
and publishes ours if the two match. Users then get the same signature from both
places and can switch without reinstalling. An APK built on Windows does not
match, so the release APK comes from the workflow:

1. Raise `versionCode` and `versionName` in `frontend/android/app/build.gradle`,
   add `fastlane/metadata/android/<locale>/changelogs/<versionCode>.txt`, and
   update the version, code and tag in the recipe.
2. Push the commit and its `v<version>` tag. The
   [F-Droid build workflow](../.github/workflows/fdroid-build.yml) builds an
   unsigned APK and keeps it as the `unsigned-apk` artifact.
3. Download it and sign it on your own computer. The key never leaves it:

   ```bash
   gh run download <run-id> -n unsigned-apk
   apksigner sign --ks release.jks --alignment-preserved \
     --out SmartChef-<version>-android.apk com.smartchef.app_<versionCode>.apk
   ```

4. Attach `SmartChef-<version>-android.apk` to the GitHub release. The name
   matters, because the recipe's `Binaries` line looks for it.

If a release goes out with an APK built some other way, nothing breaks for people
who download it from GitHub, but F-Droid will skip that version.

---

## Our own repository

This works today, without a review. People open
[this link](https://fdroid.link/#https://mgriot.github.io/smartchef/fdroid-repo/repo?fingerprint=D589CBAAC32A0940AB54917019D3B7D4F2D9A8841B0E0F57AC2EA796EE14C634)
on the phone, or add one address to their F-Droid app:

```
https://mgriot.github.io/smartchef/fdroid-repo/repo
```

The fingerprint of its signing key is:

```
D589CBAAC32A0940AB54917019D3B7D4F2D9A8841B0E0F57AC2EA796EE14C634
```

[`fdroid-repo.yml`](../.github/workflows/fdroid-repo.yml) builds and signs it from
the APKs on the GitHub releases, every time a release is published. Without the key below it skips itself.

### Setting it up, once

Already done. This is for restoring it, or for a fork.

On Windows, signed in to the GitHub CLI (`gh auth login`), run this from the
repository folder:

```powershell
powershell -ExecutionPolicy Bypass -File fdroid/setup-repo-key.ps1
```

[The script](setup-repo-key.ps1) creates the repository's signing key, which is not
the app's key, saves it with its password in `Documents\SmartChef-fdroid-key`, stores
both as secrets on GitHub and starts the first publication.

Copy that folder somewhere safe. If the key is lost, everyone has to remove the
repository and add it again.

To do it by hand, create a PKCS12 key with `keytool`, add these under **Settings →
Secrets and variables → Actions**, and run the workflow from the Actions tab:

| Secret | Value |
|---|---|
| `FDROID_KEYSTORE_B64` | the key file in base64 |
| `FDROID_KEYSTORE_PASS` | the store password |
| `FDROID_KEY_PASS` | the key password |
| `FDROID_KEY_ALIAS` | only if it is not `fdroid-repo` |

Avoid `"` and `\` in the passwords.

The **dry_run** option builds everything with a throwaway key and publishes
nothing. The repository offers the last five releases, and only APKs signed with the app's release key.

---

## IzzyOnDroid

Earlier versions of this page recommended it. Its
[inclusion policy](https://izzyondroid.org/docs/general/AppInclusionPolicy/) now
rejects apps whose code was partly written by generative AI, and apps that
integrate with the large AI services. SmartChef is both, so a request would be
turned down.

---

## Signing a release build locally

For testing, or for a build that does not go through F-Droid. Create the app key
once:

```bash
keytool -genkey -v -keystore release.jks -keyalg RSA -keysize 2048 \
        -validity 10000 -alias release-alias
```

Copy `frontend/android/keystore.properties.example` to `keystore.properties` in
the same folder and fill in the passwords. Git ignores both files. Then, with
JDK 21:

```bash
cd frontend && npm run build && npx cap sync android
cd android && ./gradlew assembleRelease
```

Without a key the build still works and leaves the APK unsigned. Back the key up:
Android only accepts an update signed with the same one, so losing it means every
user has to reinstall.
