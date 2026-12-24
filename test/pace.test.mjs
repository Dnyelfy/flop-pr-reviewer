import test from 'node:test';
import assert from 'node:assert/strict';
import { FAUCET, lastGrantAt, refillEarned } from '../src/pace.mjs';

const F = 10n ** 18n;
const batch = (timestamp, dest, value, extra = {}) => ({ timestamp, success: true, sender: 'faucet', method: 'batchAll', params: [[{ args: { dest: { Id: 'other' }, value: '5' } }, { args: { dest: { Id: dest }, value } }]], ...extra });
const explorer = (txs, channels) => async (url) => ({ ok: true, json: async () => {
  if (url.includes('/transactions')) return txs;
  const id = url.split('compute-channels/')[1];
  return id ? channels.find((c) => c.channelId === id) : { data: channels.map(({ minerPaid, ...c }) => c) };
} });

test('lastGrantAt takes the newest faucet batch that pays the wallet', () => {
  assert.equal(lastGrantAt([
    batch(100, 'me', '10,000,000,000,000,000,000'), batch(200, 'you', '10,000,000,000,000,000,000'),
    batch(300, 'me', '10,000,000,000,000,000,000', { success: false }),
    { timestamp: 400, success: true, sender: 'friend', method: 'transferKeepAlive', params: [{ Id: 'me' }, '8,000,000,000,000,000,000'] },
  ], 'me'), 100);
});

test('lastGrantAt counts a single transfer from the faucet account', () => {
  const tx = { timestamp: 500, success: true, sender: FAUCET, method: 'transferKeepAlive', params: [{ Id: 'me' }, '10,000,000,000,000,000,000'] };
  assert.equal(lastGrantAt([batch(100, 'me', '10,000,000,000,000,000,000'), tx], 'me'), 500);
  assert.equal(lastGrantAt([tx], 'you'), 0);
});

test('refillEarned waits after a payment settled since the grant, and not before', async () => {
  const txs = [batch(100, 'me', '10,000,000,000,000,000,000')];
  const ch = (channelId, updatedAt, minerPaid, status = 'settled') => ({ channelId, updatedAt, minerPaid, status });
  const run = (channels) => refillEarned('http://x', 'me', F / 2n, explorer(txs, channels));
  assert.equal((await run([ch('a', 90, String(2n * F))])).earned, false);
  assert.equal((await run([ch('b', 120, String(F))])).earned, true);
  assert.equal((await run([ch('c', 120, String(F / 10n))])).earned, false);
  assert.equal((await run([ch('d', 120, '0', 'open')])).earned, false);
});

test('refillEarned refuses to guess when the explorer is down or empty', async () => {
  await assert.rejects(refillEarned('http://x', 'me', F, async () => ({ ok: false, status: 502 })));
  await assert.rejects(refillEarned('http://x', 'me', F, explorer([], [])));
});
