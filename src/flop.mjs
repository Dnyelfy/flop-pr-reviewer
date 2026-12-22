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
 *
 * seedHexFrom: the Ed25519 seed hex in a DID identity, or undefined for anything else.
 * Tolerates what people paste: the whole file, only its "ed25519_seed_hex": "…" line, or the bare hex.
 */
export function seedHexFrom(text) {
  const s = String(text).trim();
  let json;
  try { json = JSON.parse(s); } catch { /* not JSON on its own */ }
  if (typeof json === 'string') return seedHexFrom(json);
  if (json && typeof json === 'object') {
    return typeof json.ed25519_seed_hex === 'string' ? checkSeed(json.ed25519_seed_hex) : undefined;
  }
  const m = s.match(/"?ed25519_seed_hex"?\s*:\s*"?((?:0x)?[0-9a-fA-F]+)"?/);
  if (m) return checkSeed(m[1]);
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(s)) return checkSeed(s);
  return undefined;
}

function checkSeed(value) {
  const hex = value.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('ed25519_seed_hex must be 64 hex characters');
  return hex.toLowerCase();
}

/** Channel ids come back as Uint8Array; show them as 0x-hex. */
export function hexId(id) {
  if (id instanceof Uint8Array) return '0x' + Buffer.from(id).toString('hex');
  return String(id);
}

/** One FLOP client, kept open; reconnected with backoff when the RPC drops or refuses. */
export function sharedClient(rpc, signer, log = () => {}) {
  let client;
  return {
    async get() {
      if (client?.api?.isConnected) return client;
      if (client) await client.disconnect().catch(() => {});
      client = undefined;
      for (let i = 0; ; i++) {
        try { client = await FlopClient.createWithKeypair(rpc, signer); return client; } catch (err) {
          if (i >= 5) throw err;
          const wait = Math.min(240000, 15000 * 2 ** i);
          log(`RPC unreachable (${err.message.slice(0, 80)}); retrying in ${wait / 1000}s`);
          await new Promise((r) => setTimeout(r, wait));
        }
      }
    },
    /** Drop the current connection, so the next get() starts a fresh one. */
    async reset() { if (client) await client.disconnect().catch(() => {}); client = undefined; },
    async close() { if (client) await client.disconnect().catch(() => {}); },
  };
}

/**
 * Whether the RPC WebSocket stays up for `ms`: a separate connection that must not drop and must see
 * new blocks. A session needs the socket for minutes; when it drops mid-session the open fee is lost.
 */
export async function rpcStable(rpc, ms = 45000) {
  const { WsProvider } = await import('@polkadot/api');
  const p = new WsProvider(rpc, false);
  let dropped = false;
  p.on('disconnected', () => { dropped = true; });
  p.on('error', () => { dropped = true; });
  try {
    const up = new Promise((res) => p.on('connected', res));
    await p.connect();
    await Promise.race([up, new Promise((_, rej) => setTimeout(() => rej(new Error('connect timeout')), 15000))]);
    dropped = false;
    const first = parseInt((await p.send('chain_getHeader', [])).number, 16);
    const end = Date.now() + ms;
    while (Date.now() < end && !dropped) await new Promise((r) => setTimeout(r, 5000));
    if (dropped) return { ok: false, why: 'socket dropped' };
    const last = parseInt((await p.send('chain_getHeader', [])).number, 16);
    return last > first ? { ok: true, blocks: last - first } : { ok: false, why: 'no new blocks' };
  } catch (err) {
    return { ok: false, why: err.message };
  } finally { await p.disconnect().catch(() => {}); }
}

export async function loadSigner(keystoreJson, password) {
  await cryptoWaitReady();
  const seedHex = seedHexFrom(keystoreJson);
  if (seedHex) return new Keyring({ type: 'ed25519' }).addFromSeed(Uint8Array.from(Buffer.from(seedHex, 'hex')));
  let json;
  try { json = JSON.parse(keystoreJson); } catch {
    throw new Error('FLOP_KEYSTORE is neither a DID identity (ed25519_seed_hex) nor a JSON keystore');
  }
  const keyring = new Keyring({ type: 'sr25519' });
  const pair = keyring.addFromJson(json);
  pair.decodePkcs8(password); // throws on a wrong password
  return pair;
}

/** Free balance in raw units at the finalized head. */
export async function freeBalance(api, address) {
  const head = await api.rpc.chain.getFinalizedHead();
  const acct = await (await api.at(head)).query.system.account(address);
  return BigInt(acct.data.free.toString());
}

/**
 * Try candidates in order: [{ source, miner, endpoint, via, maxFlop (raw), indexerUrl }].
 * "offer" candidates take only miner-signed terms; "auto" (pick directories whose miners open
 * by force) may fall back to a force-open within maxFlop.
 * Before each try the wallet must hold maxFlop + feeReserve, so no fee is paid for an open that
 * cannot be funded. A failure after a channel exists is NOT retried on another miner: its
 * escrow must be recovered first, and the channel ID is reported for that.
 */
export async function reviewOnFlop({ maxFeeMultiplier, rpc, signer, candidates, model, messages, maxTokens, feeReserve, log, client: shared }) {
  const client = shared ?? await FlopClient.createWithKeypair(rpc, signer);
  const errors = [];
  try {
    const balance = await freeBalance(client.api, signer.address);
    log(`wallet balance ${rawToFlop(balance)} FLOP`);
    for (const c of candidates) {
      if (balance < c.maxFlop + feeReserve) {
        errors.push(`${c.source} ${c.miner}: needs ${rawToFlop(c.maxFlop)} + ${rawToFlop(feeReserve)} FLOP for fees, wallet has ${rawToFlop(balance)}`);
        continue;
      }
      log(`trying ${c.source} miner ${c.miner} at ${c.endpoint} (${c.via}, escrow ${rawToFlop(c.maxFlop)} FLOP)`);
      try {
        const result = await runDirectSession({
          api: client.api, signer, miner: c.miner, model, messages, maxFlop: c.maxFlop, maxTokens,
          ...(maxFeeMultiplier ? { maxFeeMultiplierRaw: BigInt(Math.round(maxFeeMultiplier * 1000)) * 10n ** 15n } : {}),
          via: c.via, endpoint: c.endpoint, indexerUrl: c.indexerUrl,
        });
        const receipt = result.receipts?.[0];
        const paid = result.settlement && 'minerPaid' in result.settlement ? rawToFlop(result.settlement.minerPaid) : undefined;
        return {
          reply: result.reply,
          miner: result.miner,
          channelId: hexId(result.channelId),
          settleTx: result.settleTx,
          paidFlop: paid,
          finishReason: receipt?.finishReason,
        };
      } catch (err) {
        if (err instanceof DirectSessionError) {
          const e = new Error(`session failed after opening channel ${hexId(err.channelId)}: ${err.message}. Recover this channel before retrying.`);
          e.channelId = hexId(err.channelId);
          e.miner = c.miner;
          e.diagnostics = err.diagnostics;
          e.cause = err.cause;
          throw e;
        }
        errors.push(`${c.source} ${c.miner}: ${err.message}`);
        log(`miner ${c.miner} unavailable: ${err.message}`);
      }
    }
  } finally {
    if (!shared) await client.disconnect().catch(() => {});
  }
  const e = new Error(`no miner accepted the session:\n${errors.join('\n')}`);
  e.unfunded = errors.length > 0 && errors.every((x) => x.includes('for fees, wallet has'));
  throw e;
}
