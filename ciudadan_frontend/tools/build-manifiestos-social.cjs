'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');

const root = path.resolve(__dirname, '..');
const build = path.join(root, 'build');
const out = path.join(build, 'social', 'manifiestos');
const base = 'https://manifiesto.ciudadan.org';
const route = '/manifiestos';
const catalog = require('../src/Pages/Info/Manifiestos/catalogo.json');
const width = 1200, height = 630;
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const meta = (key, val, kind = 'property') => `<meta ${kind}="${esc(key)}" content="${esc(val)}">`;

function htmlSocial(template, {title, description, url, image, lang}) {
  const tags = [
    `<title>${esc(title)} | Ciudadan</title>`,
    meta('description', description, 'name'),
    `<link rel="canonical" href="${esc(url)}">`,
    meta('og:type', 'website'), meta('og:site_name', 'Ciudadan.org'),
    meta('og:title', title), meta('og:description', description), meta('og:url', url),
    meta('og:image', image), meta('og:image:secure_url', image), meta('og:image:type', 'image/jpeg'),
    meta('og:image:width', width), meta('og:image:height', height), meta('og:image:alt', title),
    meta('twitter:card', 'summary_large_image', 'name'), meta('twitter:title', title, 'name'),
    meta('twitter:description', description, 'name'), meta('twitter:image', image, 'name'),
    meta('twitter:image:alt', title, 'name'),
  ].join('\n');
  if (!/<\/head>/i.test(template)) throw new Error('No se encontro </head> en build/index.html');
  return template
    .replace(/<html\b([^>]*?)\blang=["'][^"']*["']/i, (_, a) => `<html${a}lang="${esc(lang)}"`)
    .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, '')
    .replace(/<meta\b[^>]*\b(?:name|property)=["'](?:description|og:[^"']+|twitter:[^"']+)["'][^>]*>/gi, '')
    .replace(/<link\b[^>]*\brel=["']canonical["'][^>]*>/gi, '')
    .replace(/<\/head>/i, () => `\n${tags}\n</head>`);
}

async function card(cover, target) {
  const input = path.join(build, 'publicaciones', cover);
  const backdrop = await sharp(input).resize(width, height, {fit:'cover'}).blur(35)
    .modulate({brightness:0.40, saturation:0.75}).removeAlpha().toBuffer();
  const foreground = await sharp(input).resize(1080, 574, {fit:'inside', withoutEnlargement:false}).png().toBuffer();
  await sharp(backdrop).composite([{input:foreground, gravity:'centre'}])
    .jpeg({quality:88, mozjpeg:true}).toFile(target);
}

async function main() {
  await fs.mkdir(out, {recursive:true});
  const template = await fs.readFile(path.join(build, 'index.html'), 'utf8');
  let principal, independiente;
  for (const book of catalog) {
    for (const ed of book.editions) {
      const id = `${book.id}-${ed.lang}`;
      if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new Error(`ID inesperado: ${id}`);
      const image = `${base}/social/manifiestos/${id}.jpg`;
      const item = {title:ed.title || book.title, description:book.subtitle || book.description,
        url:`${base}${route}/${book.id}/${ed.lang}`, image, lang:ed.lang};
      await card(ed.cover || book.cover, path.join(out, `${id}.jpg`));
      await fs.writeFile(path.join(out, `${id}.html`), htmlSocial(template,item),'utf8');
      if (book.id === 'citocracia' && ed.lang === 'es') principal = item;
      if (book.id === 'mexico-independiente' && ed.lang === 'es') independiente = item;
    }
  }
  if (!principal) throw new Error('Falta la edicion principal de Citocracia');
  await fs.writeFile(path.join(out, 'biblioteca.html'), htmlSocial(template,{...principal,url:`${base}${route}`}), 'utf8');
  if (!independiente) throw new Error('Falta el manifiesto para Mexico');
  await fs.writeFile(path.join(out, 'independientes.html'), htmlSocial(template,{...independiente,url:`${base}${route}?obra=independientes`}), 'utf8');
  console.log('Open Graph: biblioteca, Independientes y todas las ediciones generadas.');
}
main().catch(err => { console.error(err); process.exitCode=1; });
