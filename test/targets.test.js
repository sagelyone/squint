import assert from 'node:assert/strict';
import { test } from 'node:test';
import { convertName, nameFromFile, sanitizeName } from '../src/targets.js';

test('file names are sanitised for each target', () => {
  assert.equal(nameFromFile('My Cat (final)!.png', 'discord'), 'My_Cat_final');
  assert.equal(nameFromFile('My Cat (final)!.png', 'slack'), 'my_cat_final');
  assert.equal(nameFromFile('My Cat (final)!.png', 'twitch'), 'MyCatfinal');
});

test('short names fall back to "emoji"', () => {
  assert.equal(nameFromFile('a.png', 'discord'), 'emoji');
  assert.equal(nameFromFile('!!!.gif', 'slack'), 'emoji');
  assert.equal(sanitizeName('', 'twitch'), 'emoji');
});

test('names are truncated to 32 characters', () => {
  assert.equal(sanitizeName('x'.repeat(40), 'discord'), 'x'.repeat(32));
});

test('Slack keeps hyphens and lowercases', () => {
  assert.equal(sanitizeName('Party-Parrot', 'slack'), 'party-parrot');
  assert.equal(sanitizeName('Party-Parrot', 'discord'), 'Party_Parrot');
});

test('typing converts characters without trimming', () => {
  assert.equal(convertName('sad blob ', 'discord'), 'sad_blob_');
  assert.equal(convertName('Sad Blob', 'slack'), 'sad_blob');
  assert.equal(convertName('sad blob', 'twitch'), 'sadblob');
});

test('only the last extension is stripped', () => {
  assert.equal(nameFromFile('blob.final.png', 'discord'), 'blob_final');
});
