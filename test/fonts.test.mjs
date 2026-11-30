import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'src', 'public');
const FONTS_CSS = path.join(PUBLIC_DIR, 'css', 'fonts.css');

function readFontsCss() {
  return fs.readFileSync(FONTS_CSS, 'utf8');
}

function fontUrls(css) {
  return [...css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)].map((m) => m[1]);
}

function resolvePublicUrl(url) {
  // Absolute URLs are served from src/public; relative ones resolve against css/.
  return url.startsWith('/')
    ? path.join(PUBLIC_DIR, url.slice(1))
    : path.resolve(path.dirname(FONTS_CSS), url);
}

test('fonts.css: every url() points to a woff2 file that exists on disk', () => {
  const urls = fontUrls(readFontsCss());
  assert.ok(urls.length > 0, 'fonts.css declares no url()');
  for (const url of urls) {
    assert.match(url, /\.woff2$/, `${url} is not a woff2 file`);
    const file = resolvePublicUrl(url);
    assert.ok(fs.existsSync(file), `${url} -> ${file} does not exist`);
    assert.ok(fs.statSync(file).size > 1000, `${url} looks empty`);
  }
});

test('fonts.css: one @font-face per file, each with font-display swap and a unicode-range', () => {
  const css = readFontsCss();
  const blocks = css.match(/@font-face\s*\{[^}]*\}/g) || [];
  assert.equal(blocks.length, fontUrls(css).length, 'expected exactly one url() per @font-face');
  for (const block of blocks) {
    assert.match(block, /font-display:\s*swap/, `missing font-display: swap in ${block}`);
    assert.match(block, /unicode-range:/, `missing unicode-range in ${block}`);
  }
});

test('fonts.css: covers the weights the design uses, latin and latin-ext', () => {
  const css = readFontsCss();
  const want = [
    ['Inter', [400, 500, 600, 700]],
    ['Space Grotesk', [600, 700]],
    ['JetBrains Mono', [400]],
  ];
  const blocks = css.match(/@font-face\s*\{[^}]*\}/g) || [];
  for (const [family, weights] of want) {
    for (const w of weights) {
      for (const subset of ['latin', 'latin-ext']) {
        const slug = family.toLowerCase().replace(/\s+/g, '-');
        const hit = blocks.find(
          (b) =>
            b.includes(`'${family}'`) &&
            new RegExp(`font-weight:\\s*${w}\\b`).test(b) &&
            b.includes(`/${slug}-${subset}-${w}-normal.woff2`)
        );
        assert.ok(hit, `no @font-face for ${family} ${w} ${subset}`);
      }
    }
  }
});

test('index.html: no Google Fonts request', () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  assert.equal(html.includes('fonts.googleapis'), false);
  assert.equal(html.includes('fonts.gstatic'), false);
});

test('package.json: fontsource devDependencies and the fonts:copy script', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
  for (const dep of ['@fontsource/inter', '@fontsource/space-grotesk', '@fontsource/jetbrains-mono']) {
    assert.ok(pkg.devDependencies?.[dep], `${dep} missing from devDependencies`);
    assert.equal(pkg.dependencies?.[dep], undefined, `${dep} must not be a runtime dependency`);
  }
  assert.equal(pkg.scripts?.['fonts:copy'], 'node scripts/copy-fonts.mjs');
});
