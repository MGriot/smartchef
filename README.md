# SmartChef

**A recipe library that works offline, belongs to you, and knows that a recipe
can be made of other recipes.**

[![Latest release](https://img.shields.io/github/v/release/MGriot/smartchef)](https://github.com/MGriot/smartchef/releases/latest)
[![CI](https://github.com/MGriot/smartchef/actions/workflows/ci.yml/badge.svg)](https://github.com/MGriot/smartchef/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

For Windows and Android, or on your own server with Docker. In English and Italian.

**[Website and guides](https://mgriot.github.io/smartchef/)** ·
**[Download](https://github.com/MGriot/smartchef/releases/latest)**

![The recipe gallery](docs/images/gallery.webp)

## What it does

**Recipes inside recipes.** A lasagne is fresh pasta, ragù and béchamel, each with
its own ingredients and steps. Change the portions of the lasagne and all three
follow, however deep they go. The shopping list, the nutrition figures and the
pantry search read the whole tree too.

![The lasagne scaled to 12 portions, with the ingredients of the pasta and the ragù inside it](docs/images/portions.webp)

**No server, no account.** The library lives in a database on your device. To have
it on more than one, sync through a folder you already share (Syncthing, a USB
stick), a private git repository, WebDAV such as Nextcloud, or Dropbox. Edits made
on two devices merge field by field. The new sync engine encrypts the synced copy.

**Import instead of retyping.** Paste a link, a photo of a cookbook page, a PDF or a
voice note, or bring in your library from Paprika, Mealie and other apps. SmartChef
matches the ingredients to the ones you already have, so you do not end up with four
kinds of "tomato". AI is optional: use a local Ollama model, or your own key for
Anthropic, Gemini or OpenAI.

**Made for the stove.** Kitchen mode shows the steps on the full screen with timers,
keeps the display on, and starts with the recipes inside the recipe. Each step tells
you how much of an ingredient it takes, not just the total.

![Kitchen mode, starting with the fresh pasta](docs/images/kitchen-mode.webp)

**The rest of the week.** A meal planner, shopping lists grouped by aisle that
the household ticks off together, seeing who took what, a pantry that answers "what can I cook?", and a map of where your recipes come from.

| Planner | Pantry |
|---|---|
| ![The weekly planner](docs/images/planner.webp) | ![Recipes you can cook with what is in the pantry](docs/images/pantry.webp) |
| **Shopping list** | **Atlas** |
| ![A shopping list grouped by aisle](docs/images/shopping.webp) | ![The map of recipe origins](docs/images/atlas.webp) |

**On the phone**

<p>
<img src="docs/images/phone-recipe.webp" width="200" alt="A recipe on a phone" />
<img src="docs/images/phone-portions.webp" width="200" alt="Changing the portions on a phone" />
<img src="docs/images/phone-method.webp" width="200" alt="Steps with the amount each one uses" />
<img src="docs/images/phone-dark.webp" width="200" alt="The dark theme" />
</p>

## Install

| | Windows | Android | Server (Docker) |
|---|---|---|---|
| Works offline, without a server | ✅ | ✅ | |
| Several devices | sync | sync | shared database |
| Several people | profiles | profiles | accounts |
| Public links to a recipe | | | ✅ |
| AI import | ✅ | ✅ | ✅ |

**Windows.** Download `SmartChef-Setup-<version>.exe` from
[Releases](https://github.com/MGriot/smartchef/releases/latest) and run it.

**Android.** Download `SmartChef-<version>-android.apk` from
[Releases](https://github.com/MGriot/smartchef/releases/latest) and open it. Needs
Android 7 or later.

**Android, through F-Droid**, which also tells you about updates. On the phone, open
[this link](https://fdroid.link/#https://mgriot.github.io/smartchef/fdroid-repo/repo?fingerprint=D589CBAAC32A0940AB54917019D3B7D4F2D9A8841B0E0F57AC2EA796EE14C634)
to add the SmartChef repository, or add this address in F-Droid under **Settings →
Repositories**:

```
https://mgriot.github.io/smartchef/fdroid-repo/repo
```

<details><summary>Fingerprint of the repository key</summary>

`D589CBAAC32A0940AB54917019D3B7D4F2D9A8841B0E0F57AC2EA796EE14C634`

</details>

**Server.**

```bash
git clone https://github.com/MGriot/smartchef.git
cd smartchef
cp docker/.env.example docker/.env   # then set the two secrets in it
docker compose up -d
```

The app opens at <http://localhost:8888>. See
[Running SmartChef as a server](docs/server-setup.md) for the rest.

## Documentation

The guides are also on the [website](https://mgriot.github.io/smartchef/).

| Guide | What it covers |
|---|---|
| [Getting recipes in, and out](docs/importing.md) | Links, photos, PDFs, other apps, the pantry, sharing a recipe |
| [Without a server: sync](docs/standalone-sync.md) | Folder, git, WebDAV and Dropbox sync, encryption, shared cookbooks, profiles |
| [The Android app](docs/android.md) | Installing, reaching a home server, building the APK |
| [Running as a server](docs/server-setup.md) | Docker, manual setup, common problems |
| [What works today](docs/status.md) | Every feature and its state |
| [How it is put together](docs/architecture.md) | Project layout, API, the engine that scales nested recipes, the MCP server |
| [Publishing on F-Droid](fdroid/README.md) | Where the submission stands and how to finish it |
| [Design decisions](docs/adr/) · [Vocabulary](CONTEXT.md) | Why sync works the way it does, and the words the code uses |
| [Privacy](PRIVACY.md) · [Security](SECURITY.md) | What leaves your device, and how to report a vulnerability |

## Contributing

One React and TypeScript frontend runs everywhere: inside Capacitor on Android,
Electron on Windows, and the browser when there is a server. The apps keep their data
in SQLite. The optional server is Express with PostgreSQL.

| Folder | What is in it |
|---|---|
| `frontend/` | The app. Local datastore in `src/db` and `src/services/*.local.ts`, sync in `src/lib/sync` |
| `frontend/electron/`, `frontend/android/` | The Windows and Android shells |
| `backend/`, `db/migrations/` | The optional server and its schema |
| `mcp/` | A Model Context Protocol server, so AI assistants can read the library |
| `docs/`, `docs/site/` | The guides, and the website built from them (`npm run build` in `docs/site`) |

```bash
cd frontend
npm install
npm run dev              # http://localhost:5173, needs a server for data
npm test
npm run electron:build   # Windows installer
```

Read [CONTEXT.md](CONTEXT.md) before changing the sync engine. It defines the terms
the code relies on.

## License

[MIT](LICENSE). The dishes in the screenshots are illustrations drawn for this
project, under the same licence.
