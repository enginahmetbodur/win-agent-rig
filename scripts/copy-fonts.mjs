#!/usr/bin/env node
// Copies the self-hosted woff2 files the UI uses from the @fontsource devDependencies
// into src/public/fonts/. The copied files are committed, so the server, Tauri and
// offline mode never need node_modules at runtime. Run with `npm run fonts:copy`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'src', 'public', 'fonts');

// Weights the design actually uses (see css/fonts.css).
export const FONT_FILES = [
  { pkg: '@fontsource/inter', slug: 'inter', weights: [400, 500, 600, 700] },
  { pkg: '@fontsource/space-grotesk', slug: 'space-grotesk', weights: [600, 700] },
  { pkg: '@fontsource/jetbrains-mono', slug: 'jetbrains-mono', weights: [400] },
];
export const SUBSETS = ['latin', 'latin-ext'];

export function listFontFiles() {
  const out = [];
  for (const { pkg, slug, weights } of FONT_FILES) {
    for (const w of weights) {
      for (const subset of SUBSETS) {
        const name = `${slug}-${subset}-${w}-normal.woff2`;
        out.push({ name, src: path.join(ROOT, 'node_modules', ...pkg.split('/'), 'files', name) });
      }
    }
  }
  return out;
}

function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const missing = [];
  for (const { name, src } of listFontFiles()) {
    if (!fs.existsSync(src)) {
      missing.push(src);
      continue;
    }
    const dest = path.join(OUT_DIR, name);
    fs.copyFileSync(src, dest);
    console.log(`copied ${name} (${fs.statSync(dest).size} bytes)`);
  }
  if (missing.length) {
    console.error(`Missing source files (run npm install first):\n  ${missing.join('\n  ')}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
