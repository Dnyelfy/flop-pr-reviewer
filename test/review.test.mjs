import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMessages, cleanReply, commentBody, COMMENT_MARKER, flopToRaw, parseMiners, prepareDiff, rawToFlop, splitDiff } from '../src/review.mjs';

const fileDiff = (path, body = '+x') => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${body}`;

test('FLOP amounts convert exactly', () => {
  assert.equal(flopToRaw('0.5'), 500000000000000000n);
  assert.equal(flopToRaw('10'), 10n * 10n ** 18n);
  assert.equal(flopToRaw('0.000000000000000001'), 1n);
  assert.equal(rawToFlop(500000000000000000n), '0.5');
  assert.equal(rawToFlop(10n ** 18n), '1');
  assert.throws(() => flopToRaw('0'));
  assert.throws(() => flopToRaw('-1'));
  assert.throws(() => flopToRaw('1e3'));
});

test('splitDiff separates files', () => {
  const files = splitDiff([fileDiff('a.js'), fileDiff('src/b.ts')].join('\n'));
  assert.deepEqual(files.map((f) => f.path), ['a.js', 'src/b.ts']);
});

test('prepareDiff skips lock and binary files', () => {
  const diff = [fileDiff('package-lock.json'), fileDiff('app.js'), 'diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ', fileDiff('yarn.lock')].join('\n');
  const p = prepareDiff(diff, 10_000);
  assert.deepEqual(p.included, ['app.js']);
  assert.deepEqual(p.skipped.sort(), ['logo.png', 'package-lock.json', 'yarn.lock']);
  assert.equal(p.truncated, false);
});

test('prepareDiff respects the size limit', () => {
  const big = fileDiff('big.js', '+' + 'y'.repeat(5000));
  const p = prepareDiff([fileDiff('small.js'), big].join('\n'), 1000);
  assert.deepEqual(p.included, ['small.js']);
  assert.deepEqual(p.skipped, ['big.js']);
  assert.ok(p.truncated);
  assert.ok(p.text.length <= 1000);
  const only = prepareDiff(big, 1000);
  assert.deepEqual(only.included, ['big.js']);
  assert.ok(only.text.length <= 1000);
});

test('buildMessages carries title, description and diff', () => {
  const m = buildMessages({ title: 'Fix bug', body: 'details', diffText: '+a', language: 'tr' });
  assert.equal(m[0].role, 'system');
  assert.match(m[0].content, /Türkçe/);
  assert.match(m[1].content, /Fix bug[\s\S]*details[\s\S]*\+a/);
  assert.match(buildMessages({ title: 't', diffText: 'd', language: 'en' })[0].content, /English/);
});

test('cleanReply strips think blocks', () => {
  assert.equal(cleanReply('<think>hmm</think>\n\nLooks good.'), 'Looks good.');
});

test('commentBody starts with the marker and lists the session', () => {
  const body = commentBody({
    reply: 'ok', model: 'm', miner: '5Abc', channelId: '0x1', paidFlop: '0.5', settleTx: '0x2',
    prepared: { truncated: false, skipped: [] }, finishReason: 'length', language: 'en',
  });
  assert.ok(body.startsWith(COMMENT_MARKER));
  assert.match(body, /0\.5 FLOP/);
  assert.match(body, /token limit/);
});

test('parseMiners accepts lines and JSON', () => {
  assert.deepEqual(parseMiners('# comment\n5Abc https://m1.example\n5Def,https://m2.example'), [
    { miner: '5Abc', endpoint: 'https://m1.example' },
    { miner: '5Def', endpoint: 'https://m2.example' },
  ]);
  assert.deepEqual(parseMiners('[{"miner":"5X","endpoint":"https://x"}]'), [{ miner: '5X', endpoint: 'https://x' }]);
  assert.deepEqual(parseMiners(''), []);
  assert.throws(() => parseMiners('5Abc'));
});

import { candidatesFromRows, endpointOf } from '../src/discover.mjs';

test('discovery keeps the cheapest offer per miner and skips own address', () => {
  const row = (miner, minEscrow, extra) => ({ offer: { miner, minEscrow: String(minEscrow), modelHash: '0x' + '0'.repeat(64) }, ...extra });
  const rows = [
    row('5A', 9, { endpoint: 'https://a.example/' }),
    row('5A', 3, { endpoint: 'https://a.example' }),
    row('5B', 1, { venue: { endpoint: 'https://b.example' } }),
    row('5C', 1, {}),
    row('5ME', 0, { endpoint: 'https://me.example' }),
    row('5D', 2, { endpoint: 'http://insecure.example' }),
  ];
  const c = candidatesFromRows(rows, { exclude: ['5ME'] });
  assert.deepEqual(candidatesFromRows(rows, { exclude: ['5ME'], maxEscrow: 2n }).map((m) => m.miner), ['5B']);
  assert.deepEqual(candidatesFromRows([{ ...rows[0], model_slug: 'x', routable: true }], { model: 'y' }), []);
  assert.deepEqual(candidatesFromRows([{ ...rows[0], routable: false }]), []);
  assert.deepEqual(c.map((m) => [m.miner, m.endpoint, m.minEscrow]), [['5B', 'https://b.example', 1n], ['5A', 'https://a.example', 3n]]);
  assert.equal(endpointOf({ offer: { endpoint: 'https://signed.example' } }), undefined);
});

test('daily-spend chunks rotate by day and cover every line', async () => {
  const { chunks } = await import('../scripts/daily-spend.mjs');
  const files = ['src/review.mjs', 'src/github.mjs'];
  const a = chunks(files, 1500, 0), b = chunks(files, 1500, 1);
  assert.ok(a.length > 2);
  assert.equal(b[0].text, a[1].text);
  assert.ok(a.every((c) => c.text.length <= 1500 + 200));
  const firstFile = a.filter((c) => c.file === 'src/review.mjs');
  assert.equal(firstFile[0].from, 1);
});

test('daily loss ledger: today counts, other days and junk reset', async () => {
  const { readLedger, runLoss } = await import('../scripts/daily-spend.mjs');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const f = join(mkdtempSync(join(tmpdir(), 'ledger-')), 'l.json');
  assert.deepEqual(readLedger(f, '2026-12-15'), { day: '2026-12-15', loss: 0 });
  writeFileSync(f, JSON.stringify({ day: '2026-12-15', loss: 2.5 }));
  assert.equal(readLedger(f, '2026-12-15').loss, 2.5);
  assert.equal(readLedger(f, '2026-12-16').loss, 0);
  writeFileSync(f, 'not json');
  assert.equal(readLedger(f, '2026-12-15').loss, 0);
  assert.equal(runLoss(19.27, 16.83, 0).toFixed(2), '2.44');
  assert.equal(runLoss(10, 5, 4.17).toFixed(2), '0.83');
  assert.equal(runLoss(10, 12, 0), 0);
});

test('daily-spend packs chunks of several files into one turn', async () => {
  const { chunks, pack } = await import('../scripts/daily-spend.mjs');
  const parts = chunks(['src/review.mjs', 'src/github.mjs', 'src/discover.mjs'], 2000, 0);
  const batches = pack(parts, 9000);
  assert.ok(batches.length < parts.length);
  assert.ok(batches.every((b) => b.diffText.startsWith('+++ b/')));
  const all = batches.map((b) => b.diffText).join('\n');
  for (const p of parts) assert.ok(all.includes(`+++ b/${p.file}`));
  assert.ok(batches.some((b) => b.label.includes(', ')));
});
