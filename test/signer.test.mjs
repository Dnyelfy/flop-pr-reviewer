import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { loadSigner } from '../src/flop.mjs';

const SEED_HEX = '11'.repeat(32);

test('a DID identity file loads as an ed25519 signer', async () => {
  const pair = await loadSigner(JSON.stringify({ ed25519_seed_hex: SEED_HEX }), '');
  await cryptoWaitReady();
  const ref = new Keyring({ type: 'ed25519' }).addFromSeed(Buffer.from(SEED_HEX, 'hex'));
  assert.equal(pair.type, 'ed25519');
  assert.equal(pair.address, ref.address);
});

test('a bad seed is refused', async () => {
  await assert.rejects(loadSigner(JSON.stringify({ ed25519_seed_hex: 'abc' }), ''), /64 hex/);
});

test('an encrypted keystore loads and the converted keystore round-trips', async () => {
  const did = await loadSigner(JSON.stringify({ ed25519_seed_hex: SEED_HEX }), '');
  const back = await loadSigner(JSON.stringify(did.toJson('password1')), 'password1');
  assert.equal(back.address, did.address);
  assert.equal(back.type, 'ed25519');
  await assert.rejects(loadSigner(JSON.stringify(did.toJson('password1')), 'wrong'));
});

import { seedHexFrom } from '../src/flop.mjs';

test('the seed is found in every way people paste it', async () => {
  const forms = [
    JSON.stringify({ ed25519_seed_hex: SEED_HEX, did: 'did:key:z6Mk' }),
    `"ed25519_seed_hex": "${SEED_HEX}"`,
    `"ed25519_seed_hex": "${SEED_HEX}",`,
    `  "ed25519_seed_hex":"0x${SEED_HEX}"\n`,
    SEED_HEX,
  ];
  for (const f of forms) assert.equal(seedHexFrom(f), SEED_HEX, f);
  const a = await loadSigner(forms[1], '');
  const b = await loadSigner(forms[0], '');
  assert.equal(a.address, b.address);
  assert.equal(seedHexFrom('{"encoded":"x","encoding":{}}'), undefined);
  assert.throws(() => seedHexFrom('"ed25519_seed_hex": "abcd"'), /64 hex/);
});

test('hexId formats byte-array channel ids as 0x-hex', async () => {
  const { hexId } = await import('../src/flop.mjs');
  assert.equal(hexId(new Uint8Array([77, 130, 0, 255])), '0x4d8200ff');
  assert.equal(hexId('0xab'), '0xab');
});

test('recover nextStep picks expire, timeout or wait', async () => {
  const { nextStep } = await import('../src/recover.mjs');
  assert.equal(nextStep(null, 10n).action, 'gone');
  assert.equal(nextStep({ state: { closed: null } }, 10n).action, 'closed');
  assert.equal(nextStep({ state: { pendingAck: { ackDeadline: 100 } } }, 101n).action, 'expire');
  assert.deepEqual(nextStep({ state: { pendingAck: { ackDeadline: 100 } } }, 100n), { action: 'wait', until: 100n });
  const open = { state: { open: null }, openedAt: 1000, sla: { maxDuration: 1200 } };
  assert.equal(nextStep(open, 2201n).action, 'timeout');
  assert.deepEqual(nextStep(open, 2000n), { action: 'wait', until: 2200n });
  assert.equal(nextStep({ state: { settling: {} } }, 1n).action, 'leave');
});
