import test from 'node:test';
import assert from 'node:assert/strict';
import { withOpenTip, withPatientFinality } from '../src/tip.mjs';

const fakeApi = () => {
  const make = (method) => (...args) => ({ method, args, signAsync(signer, options) { this.signed = { signer, options }; return this; } });
  const rpc = Object.assign(() => 0, { chain: 'chain' });
  return { n: 7, get rpc() { return rpc; }, at() { return this.n; }, tx: { computeChannel: { openChannel: make('openChannel'), timeout: make('timeout') }, balances: { transfer: make('transfer') } } };
};

test('withOpenTip tips channel opens only and keeps the other signing options', () => {
  const api = withOpenTip(fakeApi(), 120n);
  const sign = (tx) => tx.signAsync('me', { nonce: '3' }).signed.options;
  assert.deepEqual(sign(api.tx.computeChannel.openChannel(1, 2)), { nonce: '3', tip: '120' });
  assert.deepEqual(sign(api.tx.computeChannel.timeout(1)), { nonce: '3' });
  assert.deepEqual(sign(api.tx.balances.transfer(1)), { nonce: '3' });
  assert.equal(api.tx.computeChannel.nope, undefined);
  assert.equal(api.at(), 7);
  assert.equal(api.rpc.chain, 'chain');
});

test('withOpenTip leaves the api alone without a tip', () => {
  const api = fakeApi();
  assert.equal(withOpenTip(api, 0n), api);
});

test('withPatientFinality stretches only the 120 s wait and restores the timer', async () => {
  const original = globalThis.setTimeout;
  const seen = [];
  globalThis.setTimeout = (cb, delay) => { seen.push(delay); return 0; };
  const fake = globalThis.setTimeout;
  try {
    assert.equal(await withPatientFinality(async () => { setTimeout(() => {}, 120000); setTimeout(() => {}, 5000); return 'ok'; }, 7), 'ok');
    assert.deepEqual(seen, [7, 5000]);
    assert.equal(globalThis.setTimeout, fake);
  } finally { globalThis.setTimeout = original; }
});
