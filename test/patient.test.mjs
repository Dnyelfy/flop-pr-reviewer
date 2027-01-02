import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failedInTransit, patientRuntime } from '../src/patient.mjs';

const wrap = (rt) => patientRuntime(rt, { log() {}, sleep: async () => {},
  throughDrops: async (_, fn) => { for (;;) try { return await fn(); } catch (e) { if (!/not connected/.test(e.message)) throw e; } } });
const failing = (n, message) => { const seen = []; return [seen, async (v) => { seen.push(v); if (seen.length <= n) throw new Error(message); }]; };

test('a dropped socket during a channel read is waited out', async () => {
  let n = 0;
  const rt = wrap({ basePerTurn: 7n, channel: async (id) => { if (n++ < 2) throw new Error('WebSocket is not connected'); return id; } });
  assert.equal(await rt.channel('c'), 'c'); assert.equal(rt.basePerTurn, 7n);
});
test('an acknowledgement is repeated unchanged after a gateway error', async () => {
  const [acks, recordAck] = failing(2, 'https://m/session/ack → 502 ');
  const t = await wrap({ connect: async () => ({ recordAck }) }).connect();
  const ack = { turnIndex: 3 }; await t.recordAck(ack);
  assert.deepEqual(acks.map((a) => a === ack), [true, true, true]); assert.equal(t.recordCheckpoint, undefined);
});
test('a refusal is not repeated, and a lasting outage ends', async () => {
  const [a, recordAck] = failing(99, 'https://m/session/ack → 409 conflicting ack for turn');
  const [b, recordCheckpoint] = failing(99, 'https://m/session/checkpoint → 502 ');
  const t = await wrap({ connect: async () => ({ recordAck, recordCheckpoint }) }).connect();
  await assert.rejects(t.recordAck(1)); assert.equal(a.length, 1);
  await assert.rejects(t.recordCheckpoint(1)); assert.equal(b.length, 6);
});
test('a miner that does not know the new channel yet is asked again, but not about another refusal', async () => {
  let n = 0;
  assert.ok(await wrap({ connect: async () => { if (n++ < 3) throw new Error('miner /session/info → 401'); return {}; } }).connect());
  assert.equal(n, 4);
  for (const [m, calls] of [['miner /session/info → 401', 10], ['session info enclave key mismatch', 1]]) {
    let k = 0;
    await assert.rejects(wrap({ connect: async () => { k++; throw new Error(m); } }).connect()); assert.equal(k, calls, m);
  }
});
test('only failures on the way allow the cooperative close', () => {
  const rpc = (e) => /not connected/.test(e.message);
  for (const m of ['https://m/session/turn → 502 ', 'fetch failed', 'WebSocket is not connected']) assert.ok(failedInTransit(new Error(m), rpc), m);
  assert.ok(failedInTransit(Object.assign(new Error('x'), { kind: 'TurnTimeout' }), rpc));
  for (const m of ['receipt signature did not verify', 'https://m/session/turn → 402 pay', 'tariff exceeds escrow']) assert.ok(!failedInTransit(new Error(m), rpc), m);
});
