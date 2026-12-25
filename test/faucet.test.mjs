import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claim, redact } from '../src/faucet.mjs';

const R = '0x' + 'ab'.repeat(16);
const busy = [503, { success: false, reason: 'faucet_busy', queue: 'busy', retryAfterSeconds: 20 }];
const pending = [202, { success: false, status: 'pending', receipt: R }];
const paid = [200, { success: true, status: 'included', amount: 24, txHash: '0x1' }];

async function run(answers, minutes = 50) {
  let t = 1_000_000; const calls = [];
  const r = await claim({
    url: 'https://f/claims', address: 'A', sign: (n) => 'sig' + n, deadline: t + minutes * 60_000, graceMs: 300_000,
    now: () => t, sleep: async (ms) => { t += ms; },
    fetch: async (url, init) => {
      calls.push({ url, nonce: init.body && JSON.parse(init.body).nonce, auth: init.headers.Authorization });
      const [status, body] = answers.length > 1 ? answers.shift() : answers[0];
      if (!status) throw new Error('lost');
      return new Response(JSON.stringify(body), { status });
    },
  });
  return { r, calls };
}

test('a 202 is followed with its receipt until paid', async () => {
  const { r, calls } = await run([busy, pending, pending, busy, [0], paid]);
  assert.equal(r.outcome, 'granted'); assert.equal(r.body.amount, 24);
  assert.equal(calls.filter((c) => c.nonce).length, 2);
  assert.ok(calls.slice(2).every((c) => c.url.endsWith('/status') && c.auth === `Bearer ${R}`));
});
test('busy signs a new nonce; an unknown outcome repeats the original, also through busy', async () => {
  const gp = [503, { reason: 'grant_pending', retryAfterSeconds: 60 }];
  const { calls } = await run([busy, gp, busy, [0], paid]);
  const n = calls.map((c) => c.nonce);
  assert.notEqual(n[0], n[1]); assert.ok(n.slice(1).every((x) => x === n[1]));
});
test('an empty gateway error does not end the reading, even past the deadline', async () => {
  const { r, calls } = await run([pending, pending, [502, {}], [503, {}], pending, paid], 0.1);
  assert.equal(r.outcome, 'granted'); assert.equal(calls.filter((c) => c.nonce).length, 1);
});
test('a lost status read falls back to the original request', async () => {
  const { r, calls } = await run([pending, [404, { error: 'unknown receipt' }], paid]);
  assert.equal(r.outcome, 'granted'); assert.equal(calls[2].nonce, calls[0].nonce);
});
test('a status route stuck on gateway errors falls back to the original request', async () => {
  const bad = [502, {}];
  const { r, calls } = await run([pending, bad, bad, bad, bad, pending, paid]);
  assert.equal(r.outcome, 'granted');
  const posts = calls.filter((c) => c.nonce);
  assert.equal(posts.length, 2); assert.equal(posts[0].nonce, posts[1].nonce);
});

test('a failed transfer allows a new claim', async () => {
  const { calls } = await run([pending, [502, { reason: 'transfer_failed' }], paid]);
  assert.notEqual(calls[2].nonce, calls[0].nonce);
});
test('refusal, busy timeout and pending timeout are told apart', async () => {
  assert.equal((await run([[403, { reason: 'spend_first' }]])).r.outcome, 'refused');
  assert.equal((await run([busy], 6)).r.outcome, 'busy');
  assert.equal((await run([pending], 6)).r.outcome, 'pending');
});
test('the receipt never reaches the public log', () => assert.ok(!redact(pending[1]).includes(R)));
