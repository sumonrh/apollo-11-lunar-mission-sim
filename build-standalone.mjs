// Build a fully self-contained index.html that runs from file:// by
// double-clicking. All JS, CSS and planet textures are inlined.
//
// Dev usage: npm run build:standalone
// The modular development page remains at index-modular.html (needs HTTP).
import { build } from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve('.');
const read = (p) => fs.readFile(path.join(root, p));

const textureFiles = {
  day: ['assets/earth_day_8k.webp', 'image/webp'],
  night: ['assets/earth_night_4k.webp', 'image/webp'],
  clouds: ['assets/earth_clouds_4k.webp', 'image/webp'],
  spec: ['assets/earth_spec_4k.webp', 'image/webp'],
  normal: ['assets/earth_normal_4k.webp', 'image/webp'],
  moon: ['assets/moon_albedo_8k.webp', 'image/webp'],
  moonNormal: ['assets/moon_normal_4k.webp', 'image/webp'],
  moonHeight: ['assets/moon_height_4k.webp', 'image/webp'],
};

const textures = {};
for (const [key, [file, mime]] of Object.entries(textureFiles)) {
  const bytes = await read(file);
  textures[key] = `data:${mime};base64,${bytes.toString('base64')}`;
}

console.log('Bundling application and Three.js...');
const result = await build({
  entryPoints: [path.join(root, 'main.js')],
  bundle: true,
  format: 'iife',
  globalName: 'ApolloApp',
  platform: 'browser',
  target: ['es2020'],
  minify: true,
  legalComments: 'none',
  write: false,
  absWorkingDir: root,
  logLevel: 'warning',
  define: { global: 'globalThis' },
});

const bundle = result.outputFiles[0].text
  // An inline classic script must not contain a literal closing script tag.
  .replace(/<\/script/gi, () => '<\\/script');

const css = (await read('styles.css')).toString('utf8');
let html = (await read('index-modular.html')).toString('utf8');

const cssLinkRe = /<link rel="stylesheet" href="\.\/styles\.css(?:\?[^"]*)?">/;
const mainScriptRe = /<script type="module" src="\.\/main\.js(?:\?[^"]*)?"><\/script>/;
if (!cssLinkRe.test(html)) {
  throw new Error('Stylesheet link not found in index-modular.html');
}
if (!mainScriptRe.test(html)) {
  throw new Error('Module entry not found in index-modular.html');
}

// Functional replacers: the bundled JS contains "$&" and other replacement
// tokens that String.replace would otherwise expand into the matched HTML.
html = html.replace(
  cssLinkRe,
  () => `<style>\n${css}\n</style>`,
);

html = html.replace(
  /<script type="importmap">[\s\S]*?<\/script>\s*/,
  '',
);

const textureJson = JSON.stringify(textures).replace(/</g, () => '\\u003c');
const loader = `<script>window.__APOLLO_STANDALONE_TEXTURES__=${textureJson};</script>`;
const app = `<script>${bundle}</script>`;

html = html.replace(
  mainScriptRe,
  () => `${loader}\n  ${app}`,
);

await fs.writeFile(path.join(root, 'index.html'), html, 'utf8');
const kb = (Buffer.byteLength(html) / 1024).toFixed(0);
console.log(`Wrote index.html (${kb} KB) — open it directly, no server required.`);
