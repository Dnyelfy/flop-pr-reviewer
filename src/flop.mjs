// One paid chat turn on FLOP Network, through the official SDK.
import { Keyring } from '@polkadot/keyring';
import { cryptoWaitReady } from '@polkadot/util-crypto';
import { FlopClient, runDirectSession, DirectSessionError } from '@flop-labs/sdk';
import { rawToFlop } from './review.mjs';

/**
 * Accepts either
 *  - a Technocore DID identity file ({ "ed25519_seed_hex": "…" }, from technocore-did-kit):
 *    the same Ed25519 seed is the did:key and the FLOP account, or
 *  - an encrypted Polkadot JSON keystore (from `flop keys generate`) plus its password.
 */
export async function loadSigner(keystoreJson, password) {
  await cryptoWaitReady();
  const json = JSON.parse(keystoreJson);
  if (typeof json.ed25519_seed_hex === 'string') {
    const hex = json.ed25519_seed_hex.trim().replace(/^0x/i, '');
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('ed25519_seed_hex must be 64 hex characters');
    return new Keyring({ type: 'ed25519' }).addFromSeed(Uint8Array.from(Buffer.from(hex, 'hex')));
  }
  const keyring = new Keyring({ type: 'sr25519' });
  const pair = keyring.addFromJson(json);
  pair.decodePkcs8(password); // throws on a wrong password
  return pair;
}

/**
 * Try the configured miners in order. Only signed offers are taken (via "offer"),
 * so the price is the miner's published terms and never above maxFlop.
 * A failure after a channel exists is NOT retried on another miner: its escrow
 * must be recovered first, and the channel ID is reported for that.
 */
export async function reviewOnFlop({ rpc, indexerUrl, signer, miners, model, messages, maxFlop, maxTokens, log }) {
  const client = await FlopClient.createWithKeypair(rpc, signer);
  const errors = [];
  try {
    for (const { miner, endpoint } of miners) {
      log(`trying miner ${miner} at ${endpoint}`);
      try {
        const result = await runDirectSession({
          api: client.api, signer, miner, model, messages, maxFlop, maxTokens,
          via: 'offer', endpoint, indexerUrl,
        });
        const receipt = result.receipts?.[0];
        const paid = result.settlement && 'minerPaid' in result.settlement ? rawToFlop(result.settlement.minerPaid) : undefined;
        return {
          reply: result.reply,
          miner: result.miner,
          channelId: String(result.channelId),
          settleTx: result.settleTx,
          paidFlop: paid,
          finishReason: receipt?.finishReason,
        };
      } catch (err) {
        if (err instanceof DirectSessionError) {
          const e = new Error(`session failed after opening channel ${err.channelId}: ${err.message}. Recover this channel before retrying.`);
          e.channelId = err.channelId;
          e.diagnostics = err.diagnostics;
          throw e;
        }
        errors.push(`${miner}: ${err.message}`);
        log(`miner ${miner} unavailable: ${err.message}`);
      }
    }
  } finally {
    await client.disconnect().catch(() => {});
  }
  throw new Error(`no miner accepted the session:\n${errors.join('\n')}`);
}
