# F-Droid merge request text

Text to paste into the merge request to
[fdroid/fdroiddata](https://gitlab.com/fdroid/fdroiddata). The steps around it,
and what still has to be true before sending it, are in
[Publishing on F-Droid](../fdroid/README.md). It follows fdroiddata's own
template, and the checklist at the end of that template stays as GitLab shows it.

Title: **New app: SmartChef**

---

## Abstract for new app inclusion

### Please introduce the functions and usage of your app in summary, and also attach some screenshots.

SmartChef is a recipe manager that works fully offline. Recipes, ingredients,
shopping lists, meal plans and the pantry live in a database on the device, with
no account and no telemetry. It imports recipes from web pages, PDFs, photos
(on-device OCR) and other recipe apps, scales portions, plans the week, builds the
shopping list and guides you through cooking step by step.

Devices can sync directly through a folder, a git repository, WebDAV or Dropbox.
The synced copy is encrypted by default in the new sync engine.

Screenshots: `fastlane/metadata/android/en-US/images/phoneScreenshots/` in the
source repository.

### Please elaborate why you wrote this app. Please highlight the unique functions it provides over other similar apps in F-Droid.

- **Recipes can contain recipes.** A lasagne uses the ragù, béchamel and pasta
  recipes as ingredients. Changing its portions scales all of them, and the
  shopping list, nutrition and pantry search follow the whole tree.
- **Steps know their ingredients.** The text shows the amount each step uses, and
  the amount changes with the portions.
- **Sync without a server**, merged field by field, so edits made on two devices do
  not overwrite each other. Chosen recipes can be shared with other people's
  libraries.

## Notes for reviewers

- Build: Capacitor app. The web part is built with npm in `prebuild`, and
  `node_modules` is cleaned with `scandelete`. We run the same build in the
  `buildserver-trixie` image on every change to the Android project.
- Reproducible build: enabled, with `Binaries` and `AllowedAPKSigningKeys`.
- Anti-feature `NonFreeNet`: recipe maps load Esri tiles. Optional, off until the
  user sets them up: Anthropic, Google Gemini and OpenAI for AI import (a local
  Ollama also works), and Dropbox as a sync target.
- The app downloads no executable code. OCR fetches a Tesseract language data file
  the first time it is used.
- Parts of the code were written with an AI assistant, and the commits say so.

Closes rfp#4541
