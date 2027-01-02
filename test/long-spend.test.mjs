import test from 'node:test';
import assert from 'node:assert/strict';
import { openingFailedLately, ownChannels, identityFromProof, placesLeft, planFor, rankPlans, turnMessages } from '../scripts/long-spend.mjs';

const H = 'ab'.repeat(32);

test('identityFromProof takes a complete proof identity and refuses a partial one', () => {
  const wire = { requested_slug: 'qwen/qwen3-14b', registry_model: 'Qwen/Qwen3-14B', registry_version: '1', model_hash: H, precision: 2, decode_policy_hash: H, measured_root: H, backend_model_name: 'Qwen/Qwen3-14B' };
  const id = identityFromProof(wire);
  assert.equal(id.requestedSlug, 'qwen/qwen3-14b');
  assert.equal(id.modelHash.length, 32);
  assert.equal(identityFromProof({ ...wire, measured_root: 'x' }), null);
  assert.equal(identityFromProof(undefined), null);
});

test('planFor pays rate x window x tariff and settles no more than the pace allows', () => {
  const p = planFor({ rate: 6500n, cap: null, tariff: 41335978835n, budget: 15n * 10n ** 17n, turnGn: 630000n, turnWallBlocks: 30n, maxBlocks: 2400n, tailBlocks: 440n });
  assert.equal(p.window, 2400n);
  assert.equal(p.escrow, 6500n * 2400n * 41335978835n);
  assert.ok(p.escrow <= 15n * 10n ** 17n);
  assert.ok(p.gn <= 6500n * (2400n - 440n));
  assert.ok(p.turns > 10);
  // A budget too small for the shortest window is no plan.
  assert.equal(planFor({ rate: 20000n, cap: null, tariff: 41335978835n, budget: 10n ** 17n, turnGn: 630000n, turnWallBlocks: 30n, maxBlocks: 2400n, tailBlocks: 440n }), null);
  // A live cap below the rate limits the pace.
  const capped = planFor({ rate: 6500n, cap: 1000n, tariff: 41335978835n, budget: 15n * 10n ** 17n, turnGn: 630000n, turnWallBlocks: 30n, maxBlocks: 2400n, tailBlocks: 440n });
  assert.equal(capped.allow, 1000n);
  assert.ok(capped.gn <= 1000n * (2400n - 440n));
});

test('turnMessages keeps the code and first answer, then the latest pairs that fit', () => {
  const pairs = [{ question: 'q1', answer: 'a'.repeat(50) }, { question: 'q2', answer: 'b'.repeat(50) }, { question: 'q3', answer: 'c' }];
  const m = turnMessages({ system: 'S', code: 'CODE', first: { question: 'Q0', answer: 'A0' }, pairs, question: 'next', historyBudget: 60 });
  assert.equal(m[0].content, 'S');
  assert.match(m[1].content, /^CODE\n\nQ0$/);
  assert.equal(m[2].content, 'A0');
  assert.deepEqual(m.slice(3).map((x) => x.content), ['q2', 'b'.repeat(50), 'q3', 'c', 'next']);
  assert.equal(turnMessages({ system: 'S', code: 'C', first: { question: 'Q0' }, pairs: [], question: null, historyBudget: 0 }).length, 2);
});

test('settleRecord counts settled against timed-out channels and the last paid job', async () => {
  const { settleRecord, settlesReliably } = await import('../scripts/long-spend.mjs');
  const now = Date.now();
  const miner = { lastJob: { kind: 'paid', at: now - 3600e3 }, work: { recentSessions: [...Array(9).fill({ status: 'settled' }), { status: 'timedout' }, { status: 'open' }] } };
  const r = settleRecord(miner, now);
  assert.equal(r.settled, 9); assert.equal(r.timedOut, 1); assert.equal(r.closed, 10);
  assert.ok(Math.abs(r.lastPaidHours - 1) < 0.01);
  assert.equal(settlesReliably(r), true);
  assert.equal(settlesReliably(settleRecord({ ...miner, lastJob: { kind: 'paid', at: now - 10 * 3600e3 } }, now)), false);
  assert.equal(settlesReliably(settleRecord({ work: { recentSessions: [{ status: 'settled' }, { status: 'timedout' }] } }, now)), false);
});

test('rankPlans puts spare places first, but slow miners last', () => {
  const plan = (id, room, gn, ms = 300) => ({ id, room, gn, ms });
  const ids = rankPlans([plan('slow', 12, 15n), plan('tight', 5, 28n), plan('roomy', 12, 27n), plan('best', 11, 28n)]).map((p) => p.id);
  assert.deepEqual(ids, ['best', 'roomy', 'tight', 'slow']);
  assert.deepEqual(rankPlans([]), []);
});

test('a busy miner is judged by its channels of 3 to 12 hours ago', async () => {
  const { olderRecord, settlesMostly } = await import('../scripts/long-spend.mjs');
  const now = 1e12;
  const make = (n, status, hours, from = 0) => Array.from({ length: n }, (_, i) => ({ channelId: `${status}${hours}-${i + from}`, status, openedAt: now - hours * 3600e3 }));
  const good = [...make(60, 'open', 1), ...make(40, 'settled', 1), ...make(30, 'settled', 5), ...make(10, 'timedout', 5), ...make(9, 'timedout', 20)];
  const r = olderRecord([...good, ...good], 0.1, now);
  assert.deepEqual([r.settled, r.timedOut, r.closed], [30, 10, 40]);
  assert.equal(settlesMostly(r), true);
  assert.equal(settlesMostly({ ...r, lastPaidHours: 3 }), false);
  assert.equal(settlesMostly(olderRecord([...make(20, 'settled', 5), ...make(20, 'timedout', 5)], 0.1, now)), false);
  assert.equal(settlesMostly(olderRecord([], 0.1, now)), false);
});

test('eachOf handles every item without passing the limit', async () => {
  const { eachOf } = await import('../scripts/long-spend.mjs');
  let now = 0, most = 0; const seen = [];
  await eachOf([1, 2, 3, 4, 5, 6, 7], 3, async (n) => { most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, 5)); seen.push(n); now--; });
  assert.deepEqual(seen.sort(), [1, 2, 3, 4, 5, 6, 7]); assert.equal(most, 3);
});

test('unpaidMiners names miners whose recent channel of ours is not settled', async () => {
  const { unpaidMiners } = await import('../scripts/long-spend.mjs');
  const now = 100 * 3600e3; const at = (h) => now - h * 3600e3;
  const set = unpaidMiners([{ miner: 'a', status: 'open', openedAt: at(1) }, { miner: 'b', status: 'settled', openedAt: at(1) }, { miner: 'c', status: 'timedout', openedAt: at(30) }], now);
  assert.deepEqual([...set], ['a']);
});

test('our own channels are asked for again, and stay unknown when the explorer never answers', async () => {
  const wait = async () => {};
  let n = 0;
  const flaky = async () => (++n < 3 ? { ok: false } : { ok: true, json: async () => ({ data: [{ channelId: '0x1' }] }) });
  assert.equal((await ownChannels('u', { fetchImpl: flaky, wait })).length, 1);
  assert.equal(n, 3);
  assert.equal(await ownChannels('u', { fetchImpl: async () => { throw new Error('down'); }, wait }), null);
  assert.equal(await ownChannels('u', { fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }), wait }), null);
});

test('a good recent record does not hide older channels that timed out', async () => {
  const { minerSettles } = await import('../scripts/long-spend.mjs');
  const rec = (settled, timedOut) => ({ settled, timedOut, closed: settled + timedOut, ratio: settled / (settled + timedOut || 1), lastPaidHours: 0.1 });
  assert.equal(minerSettles(rec(8, 0), rec(31, 118)), false);
  assert.equal(minerSettles(rec(27, 1), rec(80, 20)), true);
  assert.equal(minerSettles(rec(8, 0), rec(2, 0)), true);
  assert.equal(minerSettles(rec(0, 0), rec(80, 20)), true);
  assert.equal(minerSettles(rec(4, 4), rec(80, 20)), false);
  assert.equal(minerSettles(rec(8, 0), undefined), false);
});

test('a slightly weaker recent record passes only with a long good older one', async () => {
  const { minerSettles } = await import('../scripts/long-spend.mjs');
  const rec = (settled, timedOut) => ({ settled, timedOut, closed: settled + timedOut, ratio: settled / (settled + timedOut || 1), lastPaidHours: 0.1 });
  assert.equal(minerSettles(rec(16, 2), rec(188, 12)), true);
  assert.equal(minerSettles(rec(16, 2), rec(9, 1)), false);
  assert.equal(minerSettles(rec(16, 2), rec(75, 25)), false);
});

test('placesLeft counts only reservations and releases that are still live', () => {
  const ledger = { pendingReleaseBlock: 105, pendingReleaseRate: 10, expiries: [{ lapsesAt: 200, rateGnPerSec: 20 }, { lapsesAt: 100, rateGnPerSec: 50 }] };
  assert.equal(placesLeft(ledger, 100n, 100n, 10n), 7);
  assert.equal(placesLeft(ledger, 105n, 100n, 10n), 8);
  assert.equal(placesLeft(null, 100n, 100n, 10n), 10);
  assert.equal(placesLeft(ledger, 100n, 25n, 10n), 0);
  assert.equal(placesLeft(null, 100n, 0n, 0n), 0);
  // The runtime in use keeps a plain list.
  assert.equal(placesLeft(ledger.expiries, 100n, 100n, 10n), 8);
  assert.equal(placesLeft([], 100n, 100n, 10n), 10);
});

test('openingFailedLately sees our failed openings of the last day and treats an unread list as a failure', () => {
  const now = 1e12;
  const tx = (o) => ({ sender: 'me', method: 'openChannelWithProfiledOffer', success: true, timestamp: now - 3600e3, ...o });
  assert.equal(openingFailedLately([tx({})], 'me', now), false);
  assert.equal(openingFailedLately([tx({ success: false })], 'me', now), true);
  assert.equal(openingFailedLately([tx({ success: false, timestamp: now - 25 * 3600e3 })], 'me', now), false);
  assert.equal(openingFailedLately([tx({ success: false, sender: 'other' }), tx({ success: false, method: 'timeout' })], 'me', now), false);
  assert.equal(openingFailedLately(null, 'me', now), true);
});

test('recentVerdicts keeps a paying miner for its time and forgets one that stopped paying', async () => {
  const { recentVerdicts } = await import('../scripts/long-spend.mjs');
  let t = 0;
  const v = recentVerdicts(1000, () => t);
  v.set('a', { record: 1 });
  v.set('b', { record: 2 });
  t = 999;
  assert.deepEqual(v.get('a'), { record: 1 });
  v.set('b', null);
  assert.equal(v.get('b'), null);
  t = 1000;
  assert.equal(v.get('a'), null);
});

test('saysNoRoom tells a full or paused miner from one that makes no offers', async () => {
  const { saysNoRoom } = await import('../scripts/long-spend.mjs');
  assert.equal(saysNoRoom('{"error":"no free capacity for another offer"}'), true);
  assert.equal(saysNoRoom('{"error":"offer headroom guard: 2 free slot(s), 2 outstanding offer(s) including this one, headroom=3"}'), true);
  assert.equal(saysNoRoom('{"error":"miner_temporarily_paused"}'), true);
  assert.equal(saysNoRoom('{"error":"not found"}'), false);
});

test('a miner whose inference slots are full has no room', async () => {
  const { saysNoRoom } = await import('../scripts/long-spend.mjs');
  assert.equal(saysNoRoom('{"error":"live GPU inference slots are full"}'), true);
  assert.equal(saysNoRoom('{"offer":{"slots":4}}'), false);
});
