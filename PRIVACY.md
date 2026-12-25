# Privacy

SmartChef has no accounts with us, no analytics and no telemetry. Your library lives on your device (or on a server you run yourself). Nothing is sent to the author.

## What leaves your device, and only when you use the feature

| Feature | Sent to | What |
|---|---|---|
| AI import, recipe check, translation (Anthropic, Google Gemini, OpenAI) | The provider you chose and entered a key for | Recipe text, photos or media you submit, and the names of the ingredients, tools and techniques in your library (used for matching). Subject to that provider's own terms. |
| AI with Ollama | Your own Ollama host | Recipe content only; your library's ingredient names are not sent. If the host is another device on your local network and you use an `http://` address, this travels unencrypted across that network. |
| AI menu assistant and step-time estimates | The provider you chose, or your own Ollama host | The menu, your request, and a short line per recipe in the library (title, tags, main ingredients, times); for estimates, the text of the steps without a time. |
| Speaking to the menu assistant | Gemini, OpenAI or your own Ollama host; or the phone's dictation service | The recording, only when you make one. With dictation, the phone's own service handles the audio. |
| Recipe origin maps | Esri (map tiles), OpenStreetMap Nominatim (place search) | Map tile requests and the place names you search for; your IP address is visible to them. |
| Git Remote, WebDAV or Dropbox sync | The service you configure | Your library. The new sync engine encrypts it by default; the classic one (git and folders) does not. |
| Shared cookbooks | The storage the cookbook lives on, and its members | The recipes you put in the cookbook, encrypted by default. |
| Photo/PDF text recognition | One-time download of the Tesseract language model (~12 MB) | Nothing about you. Recognition runs on the device. |
| Discover, Search the sites, import from a link | The recipe sites involved | A normal page request, with your search words when you search. |

## API keys
Keys for cloud AI providers stay on the device (standalone mode) or are stored encrypted on your own server (server mode). They are excluded from backups and sync.

## Your data
Export or delete everything at any time through backup/restore and by removing the app's data. Because there is no central service, the author cannot access, recover or delete it for you.

## Server mode
If you run the server, you are the data controller for the accounts and recipes on it. Choose real values for `SESSION_SECRET` and `LLM_KEY_ENCRYPTION_SECRET`, and put the API behind HTTPS when it is reachable from the internet.
