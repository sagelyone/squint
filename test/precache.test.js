import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);
const sw = readFileSync(new URL('sw.js', root), 'utf8');
const listed = [...sw.matchAll(/^\s+'([^']+)',$/gm)].map((m) => m[1]);

test('the service worker precaches every file the page loads', () => {
  const src = readdirSync(new URL('src/', root), { recursive: true })
    .filter((f) => String(f).endsWith('.js'))
    .map((f) => `src/${String(f).replaceAll('\\', '/')}`);
  const expected = ['./', 'index.html', 'style.css', 'vendor/inter/inter.woff2', 'icon.svg', ...src];
  assert.deepEqual([...listed].sort(), expected.sort());
  for (const f of listed) if (f !== './') assert.ok(existsSync(new URL(f, root)), f);
});
