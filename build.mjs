import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';
import { minify } from 'html-minifier-terser';
import { transform } from 'lightningcss';

// This file builds the application (frontend, web app) part of MikroChat

const DIST_DIR = './dist';

rmSync(DIST_DIR, { recursive: true, force: true });
mkdirSync(DIST_DIR, { recursive: true });

////////
// JS //
////////

const getPackageVersion = () =>
  JSON.parse(readFileSync('./package.json', 'utf-8')).version;

async function bundle(isMinified = true) {
  const packageVersion = getPackageVersion();
  const fileName = isMinified ? 'mikrochat.min.js' : 'mikrochat.js';
  const message = isMinified
    ? `Bundling version ${packageVersion} (minified) of MikroChat (web app) to "${fileName}"...`
    : `Bundling version ${packageVersion} of MikroChat (web app) to "${fileName}"...`;
  console.log(message);

  await build({
    entryPoints: ['./app/scripts/main.mjs'],
    outfile: `dist/${fileName}`,
    target: ['chrome139', 'safari18', 'edge143'],
    format: 'iife',
    minify: isMinified,
    treeShaking: true,
    bundle: true,
    sourcemap: false,
    banner: {
      js: `/*\n * MikroChat version ${packageVersion}\n * Bundle generated on ${new Date().toISOString()}\n */`
    }
  }).catch(() => process.exit(1));

  console.log(`Successfully created ${fileName}`);
}

await bundle();

// Keep the source-tree bundle in sync so serving app/ directly never ships stale code
cpSync('./dist/mikrochat.min.js', './app/mikrochat.min.js');

/////////
// CSS //
/////////

const cssInput = readFileSync('./app/styles.css');

const { code } = transform({
  filename: './app/styles.css',
  code: cssInput,
  minify: true,
  sourceMap: false
});

writeFileSync('./dist/styles.css', code);

console.log('CSS processed and written to dist/styles.css');

//////////
// HTML //
//////////

const html = readFileSync('./app/index.html', 'utf8');
const minified = await minify(html, {
  collapseWhitespace: true,
  removeComments: true,
  minifyCSS: true,
  minifyJS: true
});

writeFileSync('./dist/index.html', minified);

////////////
// Assets //
////////////

const staticFiles = [
  'app-icon.svg',
  'app-icon-192.png',
  'app-icon-512.png',
  'apple-touch-icon.png',
  'config.js',
  'favicon.svg',
  'favicon-16.png',
  'favicon-32.png',
  'favicon.ico',
  'manifest.webmanifest'
];

cpSync('./icons', './dist/icons', { recursive: true });

for (const fileName of staticFiles) {
  cpSync(`./app/${fileName}`, `./dist/${fileName}`);
}

console.log('Static app assets copied to dist');
