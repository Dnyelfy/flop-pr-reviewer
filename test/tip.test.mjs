import test from 'node:test';
import assert from 'node:assert/strict';
import { passOn, queuedOfferNonces, sendChecked, waitFreshHead, withOpenTip, withPatientFinality } from '../src/tip.mjs';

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

test('waitFreshHead waits for finality to catch up and gives up after its time', async () => {
  let t = 1000000;
  const run = (lags) => {
    const api = { rpc: { chain: { getFinalizedHead: async () => 'h' } }, at: async () => ({ query: { timestamp: { now: async () => {
      const lag = lags.length > 1 ? lags.shift() : lags[0];
      if (lag === null) throw new Error('dropped');
      return t - lag;
    } } } }) };
    return waitFreshHead(api, { forMs: 20000, now: () => t, sleep: async (ms) => { t += ms; } });
  };
  assert.equal(await run([3000]), true);
  assert.equal(await run([50000, null, 20000, 4000]), true);
  assert.equal(await run([50000]), false);
});

test('sendChecked trusts the finalized blocks over a node that calls the open invalid', async () => {
  const h = (v) => ({ toHex: () => v });
  const shared = [];
  const run = async (landsAt, statuses) => {
    let t = 0;
    let fin = 100;
    let drops = 1;
    const api = {
      rpc: { chain: {
        getFinalizedHead: async () => 'fin', getHeader: async () => ({ number: { toNumber: () => fin } }), getBlockHash: async (n) => n,
        getBlock: async (n) => { if (n === 101 && drops-- > 0) throw new Error('dropped'); return { block: { extrinsics: [{ hash: h('0xother') }, { hash: h(n === landsAt ? '0xmine' : '0xno') }] } }; },
      } },
      at: async () => ({ query: { system: { events: async () => [0, 1].map((i) => ({ phase: { isApplyExtrinsic: true, asApplyExtrinsic: { toNumber: () => i } }, event: { section: 'x', method: i } })) } } }),
    };
    const seen = [];
    const send = async (cb) => { for (const s of statuses) cb({ status: { type: s, [`is${s}`]: true } }); return () => {}; };
    await sendChecked(api, { hash: h('0xmine'), toHex: () => '0xsigned' }, send, { share: async (hex) => shared.push(hex), now: () => t, sleep: async (ms) => { t += ms; fin += 3; } })((r) => seen.push(r));
    await new Promise((r) => setTimeout(r, 50));
    return seen;
  };
  const found = await run(107, ['Ready', 'Invalid', 'Dropped']);
  assert.deepEqual(found.map((r) => r.status.type), ['Ready', 'Finalized']);
  assert.equal(found[1].status.asFinalized, 107);
  assert.deepEqual(found[1].events.map((e) => e.event.method), [1]);
  assert.deepEqual((await run(null, ['Invalid'])).map((r) => r.status.type), ['Invalid']);
  assert.deepEqual((await run(null, ['Ready', 'Finalized'])).map((r) => r.status.type), ['Ready', 'Finalized']);
  assert.deepEqual((await run(104, ['Ready'])).map((r) => r.status.type), ['Ready', 'Finalized']);
  assert.deepEqual((await run(null, ['Ready'])).map((r) => r.status.type), ['Ready', 'Expired']);
  assert.ok(shared.length > 2 && shared.every((x) => x === '0xsigned'));
});

test('passOn hands the bytes to every node and survives one that fails', async () => {
  const sent = [];
  class Provider {
    constructor(url) { this.url = url; }
    on() {}
    async connect() { if (this.url === 'down') throw new Error('down'); }
    get isReady() { return Promise.resolve(); }
    async send(method, params) { sent.push([this.url, method, params[0]]); }
    async disconnect() {}
  }
  await passOn(['down', 'a', 'b'], '0x1', { Provider });
  assert.deepEqual(sent, [['a', 'author_submitExtrinsic', '0x1'], ['b', 'author_submitExtrinsic', '0x1']]);
});

test('queuedOfferNonces lists the offers that waiting openings use', async () => {
  const x = (section, method, nonce) => ({ method: { section, method, args: [{ nonce: { toString: () => nonce } }] } });
  const api = { rpc: { author: { pendingExtrinsics: async () => [x('computeChannel', 'openChannelWithProfiledOffer', '7'), x('computeChannel', 'timeout', '8'), x('utility', 'batchAll', '9')] } } };
  assert.deepEqual([...(await queuedOfferNonces(api))], ['7']);
});

test('openings waiting on the same miner are counted', async () => {
  const x = (method, miner, section = 'computeChannel') => ({ method: { section, method, args: [{ miner: { toString: () => miner }, nonce: 1n }] } });
  const api = { rpc: { author: { pendingExtrinsics: async () => [x('openChannelWithOffer', 'A'), x('openChannelWithProfiledOffer', 'A'), x('openChannelWithOffer', 'B'), x('timeout', 'A')] } } };
  const { queuedOpenings } = await import('../src/tip.mjs');
  assert.equal(await queuedOpenings(api, 'A'), 2);
});

test('an offer must outlive the opening that uses it', async () => {
  const { offerOutlivesOpening } = await import('../src/tip.mjs');
  const at = (n) => ({ rpc: { chain: { getFinalizedHead: async () => 'h', getHeader: async () => ({ number: { toBigInt: () => n } }) } } });
  // 30 Dec: opened in block 2194994 with an offer until 2195016; landed in 2200195 with one until 2200178.
  assert.equal(await offerOutlivesOpening(at(2194930n), 2195016n), true);
  assert.equal(await offerOutlivesOpening(at(2200120n), 2200178n), false);
});
