// The front page, in both languages. The sample recipe is the lasagne from the
// app's screenshots: [name, amount, unit], amounts for BASE portions.
export const BASE = 6;
// Opens F-Droid with our repository filled in, key fingerprint included.
const FDROID = 'https://fdroid.link/#https://mgriot.github.io/smartchef/fdroid-repo/repo?fingerprint=D589CBAAC32A0940AB54917019D3B7D4F2D9A8841B0E0F57AC2EA796EE14C634';
const en = {
  lang: 'en', title: 'SmartChef: a recipe library that works offline',
  desc: 'A free recipe manager for Windows and Android. Works offline, keeps your recipes on your device, and scales recipes made of other recipes.',
  skip: 'Skip to the content', guides: 'Guides', source: 'Source code', other: 'Italiano',
  h1: 'Some recipes are made of other recipes',
  lead: 'A lasagne is fresh pasta, ragù and béchamel. SmartChef keeps each one as its own recipe and scales them together. It works offline, and your library stays on your device.',
  get: 'Download SmartChef', read: 'Read the guides',
  free: 'Free and open source, for Windows and Android. No account.',
  dish: 'Lasagne', slider: 'Portions', portions: 'portions', portion: 'portion',
  parts: [
    ['Bolognese ragù', [['Beef', 500, 'g'], ['Pancetta', 150, 'g'], ['Tomatoes', 400, 'g'], ['Red wine', 120, 'ml'], ['Milk', 150, 'ml']]],
    ['Fresh egg pasta', [['Flour', 400, 'g'], ['Eggs', 4, '']]],
    ['Béchamel', [['Butter', 60, 'g'], ['Flour', 60, 'g'], ['Milk', 800, 'ml']]],
  ],
  own: [['Parmigiano Reggiano', 150, 'g'], ['Butter', 20, 'g']],
  rows: [
    ['Every step knows its amounts', 'The method says how much of each ingredient that step takes, and the number follows the portions. Times and temperatures stand out, so you can find your place with floury hands.', 'portions', 'A lasagne recipe set to 12 portions, with the ingredients of its pasta and ragù listed inside it'],
    ['Cook with the screen on', 'Kitchen mode fills the screen with the steps in large type, runs the timers and keeps the display on. It starts with the recipes inside the recipe.', 'kitchen-mode', 'Kitchen mode showing the first step of the fresh pasta'],
    ['Know what you can cook', 'Tell SmartChef what is in the kitchen, and it sorts your recipes by how little you are missing. The rest goes on a shopping list, grouped by aisle.', 'pantry', 'The pantry page with recipes sorted by missing ingredients'],
  ],
  phones: 'The same library on your phone', shots: 'en',
  caps: ['Recipe', 'Steps with their amounts', 'Weekly planner', 'Shopping list'],
  sync: ['Your devices, without a server', 'Sync through a folder you already share, a private git repository, WebDAV such as Nextcloud, or Dropbox. Edits made on two devices merge field by field, and the new sync engine encrypts the copy it leaves there.', 'Set up sync'],
  install: 'Get SmartChef',
  ways: [
    ['Windows', 'Download the installer and run it.', 'Download for Windows', 'release'],
    ['Android', 'Download the APK and open it on your phone. Needs Android 7 or later. F-Droid can install it and keep it up to date.', 'Download for Android', 'release', ['Add to F-Droid', FDROID]],
    ['Your own server', 'Run it with Docker for a shared library, accounts and public links to recipes.', 'Server guide', 'server-setup.html'],
  ],
  guidesH: 'Guides',
  guideText: {
    importing: 'Links, photos, PDFs and other recipe apps',
    'standalone-sync': 'Folder, git, WebDAV and Dropbox, encryption, shared cookbooks',
    android: 'Installing, reaching a home server, building the APK',
    'server-setup': 'Docker, manual setup, common problems',
    status: 'Every feature and its state',
    architecture: 'Project layout, API and the engine that scales recipes',
    fdroid: 'Where the submission stands',
    privacy: 'What leaves your device, and when',
  },
  foot: 'SmartChef is free software under the MIT licence.', issues: 'Report a problem', privacy: 'Privacy',
};
const it = {
  ...en,
  lang: 'it', title: 'SmartChef: il ricettario che funziona offline',
  desc: 'Un ricettario gratuito per Windows e Android. Funziona offline, tiene le ricette sul tuo dispositivo e scala anche le ricette fatte di altre ricette.',
  skip: 'Vai al contenuto', guides: 'Guide', source: 'Codice sorgente', other: 'English',
  h1: 'Certe ricette sono fatte di altre ricette',
  lead: 'Una lasagna è pasta fresca, ragù e besciamella. SmartChef le tiene come ricette separate e le scala insieme. Funziona offline e il ricettario resta sul tuo dispositivo.',
  get: 'Scarica SmartChef', read: 'Leggi le guide',
  free: 'Gratuito e open source, per Windows e Android. Senza account.',
  dish: 'Lasagne', slider: 'Porzioni', portions: 'porzioni', portion: 'porzione',
  parts: [
    ['Ragù alla bolognese', [['Manzo', 500, 'g'], ['Pancetta', 150, 'g'], ['Pomodori', 400, 'g'], ['Vino rosso', 120, 'ml'], ['Latte', 150, 'ml']]],
    ['Pasta fresca all’uovo', [['Farina', 400, 'g'], ['Uova', 4, '']]],
    ['Besciamella', [['Burro', 60, 'g'], ['Farina', 60, 'g'], ['Latte', 800, 'ml']]],
  ],
  own: [['Parmigiano Reggiano', 150, 'g'], ['Burro', 20, 'g']],
  rows: [
    ['Ogni passaggio sa le sue dosi', 'Il procedimento dice quanto ingrediente serve in quel passaggio, e il numero segue le porzioni. Tempi e temperature sono in evidenza, così ritrovi il segno anche con le mani infarinate.', 'portions', 'Le lasagne impostate a 12 porzioni, con gli ingredienti di pasta e ragù al loro interno'],
    ['Cucina con lo schermo acceso', 'La modalità cucina mostra i passaggi a tutto schermo e in grande, gestisce i timer e tiene acceso il display. Parte dalle ricette contenute nella ricetta.', 'kitchen-mode', 'La modalità cucina sul primo passaggio della pasta fresca'],
    ['Scopri cosa puoi cucinare', 'Di’ a SmartChef cosa hai in cucina e ordina le ricette in base a quanto poco ti manca. Il resto finisce nella lista della spesa, divisa per reparto.', 'pantry', 'La dispensa con le ricette ordinate per ingredienti mancanti'],
  ],
  phones: 'Lo stesso ricettario sul telefono', shots: 'it',
  caps: ['Ricetta', 'Passaggi con le dosi', 'Menu della settimana', 'Lista della spesa'],
  sync: ['I tuoi dispositivi, senza server', 'Sincronizza con una cartella che già condividi, un repository git privato, WebDAV (per esempio Nextcloud) o Dropbox. Le modifiche fatte su due dispositivi si uniscono campo per campo, e il nuovo motore di sincronizzazione cifra la copia che lascia lì.', 'Configura la sincronizzazione'],
  install: 'Installa SmartChef',
  ways: [
    ['Windows', 'Scarica il programma di installazione e avvialo.', 'Scarica per Windows', 'release'],
    ['Android', 'Scarica l’APK e aprilo sul telefono. Serve Android 7 o successivo. F-Droid può installarlo e tenerlo aggiornato.', 'Scarica per Android', 'release', ['Aggiungi a F-Droid', FDROID]],
    ['Il tuo server', 'Avvialo con Docker per avere un ricettario condiviso, account e link pubblici alle ricette.', 'Guida al server', 'server-setup.html'],
  ],
  guidesH: 'Guide (in inglese)',
  guideText: {
    importing: 'Link, foto, PDF e altre app di ricette',
    'standalone-sync': 'Cartella, git, WebDAV e Dropbox, cifratura, ricettari condivisi',
    android: 'Installazione, server di casa, compilazione dell’APK',
    'server-setup': 'Docker, installazione manuale, problemi comuni',
    status: 'Tutte le funzioni e il loro stato',
    architecture: 'Struttura del progetto, API e motore che scala le ricette',
    fdroid: 'A che punto è la richiesta',
    privacy: 'Cosa esce dal tuo dispositivo, e quando',
  },
  foot: 'SmartChef è software libero con licenza MIT.', issues: 'Segnala un problema', privacy: 'Privacy',
};
export const languages = [en, it];

const amount = (n, unit) => `${+n.toFixed(n < 10 ? 1 : 0)}${unit ? ` ${unit}` : ''}`;
const list = items => `<ul>${items.map(([n, q, u]) => `<li><span>${n}</span><b data-q="${q}" data-u="${u}">${amount(q, u)}</b></li>`).join('')}</ul>`;

/** `up` is the path from this page to the site root: '' or '../'. */
export function home(t, up, guides, repo) {
  const release = `${repo}/releases/latest`;
  const shot = (n, alt) => `<img class="shot" src="${up}images/${n}.webp" width="1600" height="1000" loading="lazy" alt="${alt}">`;
  return `<main id="main">
<section class="wrap hero">
  <div>
    <h1>${t.h1}</h1>
    <p class="lead">${t.lead}</p>
    <div class="actions"><a class="btn main" href="${release}">${t.get}</a><a class="btn" href="#guides">${t.read}</a></div>
    <p class="small">${t.free}</p>
  </div>
  <div class="dish" id="dish">
    <header><h2>${t.dish}</h2><output for="portions">${BASE} ${t.portions}</output></header>
    <input id="portions" type="range" min="1" max="12" value="${BASE}" aria-label="${t.slider}" autocomplete="off">
    <div class="parts">${t.parts.map(([n, items], i) => `<div class="part${i ? '' : ' tall'}"><h3>${n}</h3>${list(items)}</div>`).join('')}</div>
    ${list(t.own)}
  </div>
</section>
<div class="wrap">${t.rows.map(([h, p, img, alt]) => `<section class="row"><div><h2>${h}</h2><p>${p}</p></div>${shot(img, alt)}</section>`).join('\n')}</div>
<section class="wrap sec"><h2>${t.phones}</h2>
  <div class="phones" tabindex="0" role="group" aria-label="${t.phones}">${['recipe', 'method', 'planner', 'shopping'].map((n, i) => `<figure><img src="${up}images/${t.shots}/phone-${n}.webp" width="540" height="1170" loading="lazy" alt="${t.caps[i]}"><figcaption>${t.caps[i]}</figcaption></figure>`).join('')}</div>
</section>
<section class="wrap row"><div><h2>${t.sync[0]}</h2></div><div><p style="margin-top:0">${t.sync[1]}</p><p><a href="${up}standalone-sync.html">${t.sync[2]}</a></p></div></section>
<section class="get"><div class="wrap sec"><h2>${t.install}</h2>
  <div class="ways">${t.ways.map(([h, p, a, to, more]) => `<div><h3>${h}</h3><p>${p}</p><a href="${to === 'release' ? release : up + to}">${a}</a>${more ? `<br><a href="${more[1]}">${more[0]}</a>` : ''}</div>`).join('')}</div>
</div></section>
<section class="wrap sec" id="guides"><h2>${t.guidesH}</h2>
  <ul class="guides">${guides.map(g => `<li><a href="${up}${g.out}" hreflang="en">${g.nav}</a><span>${t.guideText[g.id]}</span></li>`).join('')}</ul>
</section>
</main>
<script>
(() => {
  const box = document.getElementById('dish'), input = box.querySelector('input'), out = box.querySelector('output');
  const show = (n, u) => (+n.toFixed(n < 10 ? 1 : 0)).toLocaleString('${t.lang}') + (u ? ' ' + u : '');
  input.addEventListener('input', () => {
    const p = +input.value, label = p + ' ' + (p === 1 ? '${t.portion}' : '${t.portions}');
    out.textContent = label; input.setAttribute('aria-valuetext', label);
    box.querySelectorAll('[data-q]').forEach(b => { b.textContent = show(b.dataset.q * p / ${BASE}, b.dataset.u); });
  });
})();
</script>`;
}
