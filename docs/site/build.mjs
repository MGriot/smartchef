// Builds the website into dist/: the front page from home.mjs, and one page per
// guide from the same Markdown files people read on GitHub.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked } from 'marked';
import { home, languages } from './home.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const dist = join(here, 'dist');
const REPO = 'https://github.com/MGriot/smartchef';
const SITE = 'https://mgriot.github.io/smartchef/';

const guides = [
  { id: 'importing', src: 'docs/importing.md', nav: 'Getting recipes in and out' },
  { id: 'standalone-sync', src: 'docs/standalone-sync.md', nav: 'Sync without a server' },
  { id: 'android', src: 'docs/android.md', nav: 'The Android app' },
  { id: 'server-setup', src: 'docs/server-setup.md', nav: 'Running a server' },
  { id: 'status', src: 'docs/status.md', nav: 'What works today' },
  { id: 'architecture', src: 'docs/architecture.md', nav: 'How it is built' },
  { id: 'fdroid', src: 'fdroid/README.md', nav: 'Publishing on F-Droid' },
  { id: 'privacy', src: 'PRIVACY.md', nav: 'Privacy' },
].map(g => ({ ...g, out: `${g.id}.html` }));
const pageOf = new Map(guides.map(g => [g.src, g.out]));

const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const plain = html => html.replace(/<[^>]+>/g, '');
// GitHub's rule, so one #anchor works in both places.
const slug = html => plain(html).replace(/&\w+;|&#\d+;/g, '').trim().toLowerCase().replace(/[^\p{L}\p{N}\-_ ]/gu, '').replace(/ /g, '-');

/** A link written for GitHub, pointed at the matching page here or back at GitHub. */
function resolve(href, src) {
  if (/^([a-z]+:|#)/i.test(href)) return href;
  const [path, hash] = href.split('#');
  const file = posix.normalize(posix.join(posix.dirname(src), path));
  if (file === 'README.md') return './';
  if (file.startsWith('docs/images/')) return file.slice(5);
  const anchor = hash ? `#${hash}` : '';
  if (pageOf.has(file)) return pageOf.get(file) + anchor;
  if (!existsSync(join(root, file))) throw new Error(`${src}: broken link ${href}`);
  return `${REPO}/blob/master/${file}${anchor}`;
}

function render({ src }) {
  const seen = new Map();
  const md = new Marked({
    renderer: {
      heading({ tokens, depth }) {
        const html = this.parser.parseInline(tokens);
        let id = slug(html);
        const n = seen.get(id) ?? 0;
        seen.set(id, n + 1);
        if (n) id += `-${n}`;
        return `<h${depth} id="${id}">${depth === 1 ? html : `<a class="anchor" href="#${id}">${html}</a>`}</h${depth}>\n`;
      },
      link({ href, tokens }) { return `<a href="${esc(resolve(href, src))}">${this.parser.parseInline(tokens)}</a>`; },
      image({ href, text }) { return `<img src="${esc(resolve(href, src))}" alt="${esc(text)}" loading="lazy">`; },
    },
  });
  // The line pointing back to the README is for readers on GitHub.
  const text = readFileSync(join(root, src), 'utf8').replace(/^> Part of the \[SmartChef documentation\].*$/m, '');
  return md.parse(text)
    .replace(/<table>/g, '<div class="table" tabindex="0" role="group"><table>').replace(/<\/table>/g, '</table></div>');
}

function page({ lang, title, desc, body, up = '', path, alternates = '', nav, foot }) {
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${SITE}${path}">
${alternates}<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${SITE}images/portions.webp">
<link rel="icon" href="${up}chef.svg" type="image/svg+xml">
<link rel="stylesheet" href="${up}style.css">
</head>
<body>
${nav}
${body}
${foot}
</body>
</html>
`;
}

const navOf = (t, up, other) => `<a class="skip" href="#main">${t.skip}</a>
<div class="wrap"><nav class="top"><a class="brand" href="./"><img src="${up}chef.svg" width="32" height="32" alt="">SmartChef</a><a href="${other ? '' : './'}#guides">${t.guides}</a><a href="${REPO}">${t.source}</a>${other ? `<a href="${other}" hreflang="${t.lang === 'en' ? 'it' : 'en'}" lang="${t.lang === 'en' ? 'it' : 'en'}">${t.other}</a>` : ''}</nav></div>`;
const footOf = (t, up) => `<footer class="wrap foot"><span>${t.foot}</span><a href="${up}privacy.html">${t.privacy}</a><a href="${REPO}/issues">${t.issues}</a></footer>`;

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, 'fonts'), { recursive: true });
mkdirSync(join(dist, 'it'));
cpSync(join(root, 'docs/images'), join(dist, 'images'), { recursive: true });
for (const n of ['recipe', 'method', 'planner', 'shopping']) {
  cpSync(join(root, `docs/images/phone-${n}.webp`), join(dist, `images/en/phone-${n}.webp`));
}
cpSync(join(root, 'frontend/public/chef.svg'), join(dist, 'chef.svg'));
cpSync(join(here, 'style.css'), join(dist, 'style.css'));
for (const [family, weight] of [['manrope', 600], ['manrope', 800], ['inter', 400], ['inter', 600]]) {
  cpSync(join(here, `node_modules/@fontsource/${family}/files/${family}-latin-${weight}-normal.woff2`), join(dist, `fonts/${family}-${weight}.woff2`));
}
writeFileSync(join(dist, '.nojekyll'), '');

const alternates = `<link rel="alternate" hreflang="en" href="${SITE}">\n<link rel="alternate" hreflang="it" href="${SITE}it/">\n`;
for (const t of languages) {
  const up = t.lang === 'en' ? '' : '../';
  const path = t.lang === 'en' ? '' : 'it/';
  writeFileSync(join(dist, path, 'index.html'), page({
    lang: t.lang, title: t.title, desc: t.desc, up, path, alternates,
    nav: navOf(t, up, t.lang === 'en' ? 'it/' : '../'), body: home(t, up, guides, REPO), foot: footOf(t, up),
  }));
}
const [en] = languages;
for (const g of guides) {
  const side = guides.map(o => `<li><a href="${o.out}"${o === g ? ' aria-current="page"' : ''}>${o.nav}</a></li>`).join('');
  const body = `<div class="wrap docs"><nav class="side" aria-label="Guides"><details open><summary>All guides</summary><ul>${side}</ul></details></nav>
<main id="main" class="prose">${render(g)}
<p><a href="${REPO}/blob/master/${g.src}">View this page on GitHub</a></p></main></div>
<script>if (matchMedia('(max-width:860px)').matches) document.querySelector('.side details').open = false;</script>`;
  writeFileSync(join(dist, g.out), page({ lang: 'en', title: `${g.nav} · SmartChef`, desc: en.guideText[g.id], path: g.out, nav: navOf(en, ''), body, foot: footOf(en, '') }));
}

// Every anchor between guides has to exist, or a heading was renamed under a link.
const ids = new Map(guides.map(g => [g.out, new Set([...readFileSync(join(dist, g.out), 'utf8').matchAll(/ id="([^"]+)"/g)].map(m => m[1]))]));
const bad = [];
for (const g of guides) {
  for (const [, file, hash] of readFileSync(join(dist, g.out), 'utf8').matchAll(/href="([\w-]+\.html)?#([^"]+)"/g)) {
    if (!ids.get(file ?? g.out)?.has(hash)) bad.push(`${g.src}: ${file ?? ''}#${hash}`);
  }
}
if (bad.length) { console.error(`Broken anchors:\n${bad.join('\n')}`); process.exit(1); }
console.log(`${guides.length + languages.length} pages in ${dist}`);
