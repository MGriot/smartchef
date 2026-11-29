# 🍳 SmartChef

**A recipe library that works without the internet, belongs to you, and
understands that a recipe can be made of other recipes.**

Self-hosted or entirely server-less. Runs on Windows, Android, and anything
that can run Docker.

[![Latest release](https://img.shields.io/github/v/release/MGriot/smartchef)](https://github.com/MGriot/smartchef/releases/latest)
[![CI](https://github.com/MGriot/smartchef/actions/workflows/ci.yml/badge.svg)](https://github.com/MGriot/smartchef/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![The recipe gallery](docs/images/01-gallery.png)

---

## What makes it different

**Recipes nest.** A lasagne is pasta, ragù and béchamel — each a recipe in
its own right, with its own ingredients and steps. Change the portions on
the lasagne and every sub-recipe scales with it, down through as many
layers as you like. That is the [Matrioska
engine](docs/architecture.md#-matrioska-engine), and it is the feature the
rest of the app is built around.

**It works with no server at all.** [Standalone
mode](docs/standalone-sync.md) keeps the whole library in a local database
on the device. If you want it on a second device, it replicates through a
folder you already sync (Syncthing, Dropbox, a USB stick), a private git
remote, a WebDAV server like Nextcloud, or your Dropbox — merging field by field, so two
people editing two different things do not overwrite each other. The new
sync engine encrypts the synced copy, and **shared cookbooks** keep chosen
recipes in sync with other people's libraries, each keeping its own
ingredients and ratings.

**Importing does not mean retyping.** Paste a URL, a photo of a cookbook
page, a PDF, or a voice note of someone dictating, and the model turns it
into a structured recipe — matched against the ingredients your library
already knows, so you do not end up with four spellings of "tomato". A
local model through Ollama works offline; Anthropic, Gemini and OpenAI work
if you would rather. See [Getting recipes in](docs/importing.md).

**It reads the way you cook.** Type an amount as `1 1/2`, `½` or `1,5`
and it is shown back the way the unit is spoken — “1 ½ cups”, “250 g” —
even after you double the portions; give an ingredient its weight per
millilitre and every cup of it also shows grams. Descriptions and steps
take **Markdown**, and a pasted note, comment or second version of a
dish can be merged into the recipe by the AI, sources included, one
reviewed change at a time.

**Duplicates become one good recipe.** Three versions of the same cake
from three sites can be merged into the one you keep — side by side by
hand, or by the AI, which writes a unified recipe from every version and
the pages they cite, says where it is unsure, and lets you refine it in a
chat before anything is saved. *Tidy with AI* does the same for the
library itself: names in every language, synonyms, densities, seasonality
and pictures for the ingredients, tools and techniques that lack them —
each change shown for review, never applied blind.

**Your data stays yours.** No account required, no telemetry, no cloud.
Backups are plain JSON. API keys never leave the device they were typed on,
and never enter a backup or a sync history.

---

## Install

| | Windows | Android | Server (Docker) |
|---|---|---|---|
| Works offline, no server | ✅ | ✅ | — |
| Syncs between devices | ✅ | ✅ | shared database |
| Multi-user accounts | profiles | profiles | ✅ |
| Public share links | — | — | ✅ |
| AI import (Ollama, Anthropic, Gemini, OpenAI) | ✅ | ✅ | ✅ |

### Windows desktop

Download `SmartChef-Setup-<version>.exe` from
[Releases](https://github.com/MGriot/smartchef/releases) and run it. No
server, no Docker, no configuration — it opens on an empty library and you
start adding recipes.

### Android

Download `SmartChef-<version>.apk` from
[Releases](https://github.com/MGriot/smartchef/releases), or add the
[F-Droid repository](fdroid/README.md) to get updates automatically.

See [the Android guide](docs/android.md) for reaching a home server from
outside the house.

### Server (Docker)

```bash
git clone https://github.com/MGriot/smartchef.git
cd smartchef
cp docker/.env.example docker/.env
docker compose up -d
```

The app is then at <http://localhost:8888> (the API on `:3000`, the MCP
server on `:3002`). Full instructions, including
running it without Docker, are in [Running SmartChef as a
server](docs/server-setup.md).

---

## What it looks like

A recipe: times, difficulty, where it comes from, scalable portions, and
the ingredients and tools each step needs.

![A recipe](docs/images/02-recipe-detail.png)

Every place your recipes come from, on one map. Countries and regions are
drawn as areas; a town is a pin.

![The atlas](docs/images/04-atlas.png)

On a phone the gallery is one column, the search box gets its own row, and
the filters open as a sheet rather than a popover wider than the screen.

<img src="docs/images/03-gallery-phone.png" width="300" alt="The gallery on a phone" />
<img src="docs/images/05-gallery-filters-phone.png" width="300" alt="Filters on a phone" />

Discover lists the newest recipe titles from the sites you follow, like a feed reader. It opens on what it loaded last time and fills in one site at a time; **Import to gallery** sends a page through the normal import flow.

![Discover](docs/images/13-discover.png)

<img src="docs/images/14-discover-phone.png" width="300" alt="Discover on a phone" />

A recipe's own actions live in one button rather than a permanent bar over
the page, and fan out when you need them.

<img src="docs/images/09-recipe-actions-phone.png" width="300" alt="The recipe actions, fanned out on a phone" />

The step editor links ingredients, tools and techniques inline, so a step
knows what it needs rather than repeating it as prose. An ingredient can
carry substitutes, which scale and convert like the thing they replace.

<img src="docs/images/11-step-reference-android.png" width="300" alt="Referencing an ingredient inside a step" />
<img src="docs/images/10-editor-folding-android.png" width="300" alt="The step editor" />
<img src="docs/images/12-substitute-android.png" width="300" alt="An ingredient with a substitute" />

---

## Documentation

| Guide | What it covers |
|---|---|
| [Running as a server](docs/server-setup.md) | Docker and manual setup, health checks, admin access, common problems |
| [Standalone mode and sync](docs/standalone-sync.md) | No-server mode, Sync Folders, git remotes, WebDAV, Dropbox, the new sync engine and encryption, shared cookbooks, conflicts, profiles |
| [The Android app](docs/android.md) | Installing, Tailscale, building the APK |
| [Getting recipes in, and out](docs/importing.md) | Import from URL/photo/PDF/voice, Discover and site search, the pantry, sharing a single recipe or sending a copy to another library |
| [How it is put together](docs/architecture.md) | Project layout, API routes, the Matrioska engine, the MCP server |
| [What works today](docs/status.md) | Feature-by-feature status |
| [F-Droid submission](docs/fdroid-submission.md) | Getting the app into F-Droid and IzzyOnDroid |
| [Android TV](docs/android-tv-evaluation.md) | An assessment of what TV support would take |
| [Design decisions](docs/adr/) | Why sync works the way it does (ADRs 0001–0006) |
| [Vocabulary](CONTEXT.md) | The words this project uses for its own concepts, and what they mean |
| [Privacy](PRIVACY.md) · [Security](SECURITY.md) | What the app collects (nothing) and how to report a vulnerability |
| [Audits](docs/audit-2026-10.md) | Dependency and code-health audits, and what was done about them |

---

## Contributing

The domain vocabulary in [CONTEXT.md](CONTEXT.md) is worth five minutes
before changing anything in the sync engine — the words there are used
precisely, and the ADRs explain the trade-offs already made.

**Stack.** React 18 + TypeScript + Vite + Tailwind for the one frontend
every platform shares; Capacitor for Android and Electron for Windows,
each with a local SQLite database; an optional Node/Express + PostgreSQL
server; an MCP server exposing the library to AI assistants.

| Folder | What is in it |
|---|---|
| `frontend/` | The app: UI, the standalone datastore (`src/db`, `src/services/*.local.ts`), the sync engines (`src/lib/sync`) |
| `frontend/electron/` | The Windows desktop shell |
| `frontend/android/` | The Capacitor Android project |
| `backend/` | The optional server (Express + PostgreSQL) |
| `db/migrations/` | The server's schema history |
| `mcp/` | The Model Context Protocol server |
| `shared/types/` | Types shared by frontend, backend and MCP |
| `docker/` | Compose stack and environment template |
| `docs/` | Guides, ADRs and plans |

```bash
cd frontend && npm install
npm run dev     # the web app on http://localhost:5173
npm test        # the test suite
npm run electron:build   # Windows installer
```

Building the Android APK is covered in [the Android guide](docs/android.md).

---

## License

[MIT](LICENSE).
