#!/usr/bin/env node
// Spend the wallet on paid code reviews until the balance runs out.
// Each session reviews one chunk of this repository's own source through an independent
// miner, paid from a miner-signed offer only (no force-opens). Stops when the wallet can no
// longer fund the cheapest offer, after MAX_SESSIONS, or after repeated failures. A failure
// after a channel was opened stops the run and reports the channel for recovery.
//   FLOP_KEYSTORE=… node scripts/daily-spend.mjs
import '../src/ua.mjs';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { encodeAddress } from '@polkadot/util-crypto';
import { buildMessages, cleanReply, flopToRaw, rawToFlop } from '../src/review.mjs';
import { freeBalance, loadSigner, reviewOnFlop, sharedClient, stableEndpoint } from '../src/flop.mjs';
import { recoverChannel } from '../src/recover.mjs';
import { candidatesFromRows, fetchOfferRows, modelHashOf } from '../src/discover.mjs';

const env = (k, d) => (process.env[k] ?? '').trim() || d;
const log = (m) => console.log(`[daily-spend] ${m}`);
const summary = (s) => { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, s + '\n'); };

const model = env('FLOP_MODEL', 'qwen/qwen3-14b');
const language = env('REVIEW_LANGUAGE', 'tr');
const maxFlop = flopToRaw(env('MAX_FLOP', '5'));
const feeReserve = flopToRaw(env('FEE_RESERVE_FLOP', '1.5'));
// Testnet fees spike under load (the runtime caps the multiplier at 100x). On 14 Dec, at 100x, chained runs
// opened 7 channels that no miner served and burned about 18 FLOP in fees with no payment, and fees earn no
// vouchers. At or under 50x sessions went through, so the ceiling is 50x and the bot waits when fees are higher.
const maxFeeMultiplier = Number(env('MAX_FEE_MULTIPLIER', '100'));
// FLOP lost today (UTC) to fees and to escrow still locked, summed over every run through a ledger file that
// the workflow keeps in the Actions cache. Once it reaches this, no run spends again until the next UTC day.
const maxDailyLoss = Number(env('MAX_DAILY_LOSS_FLOP', '10'));
const ledgerFile = env('FLOP_LOSS_FILE', '.flop-loss/ledger.json');
const maxFailedChannels = Number(env('MAX_FAILED_CHANNELS', '2'));
// A refusal such as MinerCapacityFullyReserved comes from the chain, so the open was a paid transaction.
const maxChainRefusals = Number(env('MAX_CHAIN_REFUSALS', '3'));
const maxSessions = Number(env('MAX_SESSIONS', '20'));
const maxFailures = Number(env('MAX_FAILURES', '5'));
// Since Dec 2026 an Agent voucher is min(escrow, G_n x price): it counts the compute a miner did, not the FLOP
// paid. qwen3-14b is priced at 2e-8 FLOP per GFLOP on chain, so a session earns by the tokens it processes, and any
// escrow above that only pays the miner. Hence the cheapest offers, and as much text per turn as a turn allows:
// a long prompt (prefill is fast) and a long reply, within the SDK's 60 s turn timeout.
const chunkChars = Number(env('CHUNK_CHARS', '24000'));
const meshUrl = env('FLOP_DIRECTORY_URL', 'https://flopmesh.com');
// Flop's public RPC first, then community backups (they never see the key: signing is local).
const rpc = env('FLOP_RPC', 'wss://testnet.flop.network,wss://flop-testnet-rpc.publicnode.com,wss://flop-testnet-rpc.rubynodes.io');
// Endpoints come from the directory; the session checks offers against the official mailbox,
// which drops used offer nonces sooner than the directory's cache.
const mailboxUrl = env('FLOP_INDEXER_URL', 'https://mailbox.testnet.flop.network');

/** The repository's own reviewable files, cut into chunks; the start rotates by day. */
export function chunks(files, size, day) {
  const out = [];
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    const lines = text.split('\n');
    let part = [], len = 0, start = 1;
    lines.forEach((line, i) => {
      if (len + line.length + 1 > size && part.length) {
        out.push({ file: f, from: start, to: i, text: part.join('\n') });
        part = []; len = 0; start = i + 1;
      }
      part.push(line); len += line.length + 1;
    });
    if (part.join('').trim()) out.push({ file: f, from: start, to: lines.length, text: part.join('\n') });
  }
  if (!out.length) return out;
  const k = day % out.length;
  return [...out.slice(k), ...out.slice(0, k)];
}

/** Consecutive chunks packed into batches of up to `size` characters, so one turn reviews several files. */
export function pack(parts, size) {
  const out = [];
  let cur = null;
  for (const c of parts) {
    if (cur && cur.chars + c.text.length > size) { out.push(cur); cur = null; }
    if (!cur) cur = { parts: [], chars: 0 };
    cur.parts.push(c); cur.chars += c.text.length;
  }
  if (cur) out.push(cur);
  return out.map((b) => ({
    label: b.parts.map((c) => `${c.file}:${c.from}-${c.to}`).join(', '),
    diffText: b.parts.map((c) => `+++ b/${c.file}\n` + c.text.split('\n').map((l) => '+' + l).join('\n')).join('\n'),
  }));
}

/** True once a channel is gone or closed on chain, i.e. its escrow is no longer held. */
async function channelReleased(id) {
  const { ApiPromise, WsProvider } = await import('@polkadot/api');
  const api = await ApiPromise.create({ provider: new WsProvider(rpc), noInitWarn: true });
  try {
    const v = await api.query.computeChannel.channels(id);
    if (v.isEmpty || v.isNone) return true;
    const state = (v.unwrap ? v.unwrap() : v).toJSON().state ?? {};
    return 'closed' in state || 'Closed' in state;
  } finally {
    await api.disconnect().catch(() => {});
  }
}

// Miners seen to stall sessions; more can be added with SKIP_MINERS (space or comma separated).
const skip = new Set(['5HEW99y1m95amEterVyTEDrjNYcBoujek8zAy4j42aHjAuPr',
  ...env('SKIP_MINERS', '').split(/[\s,]+/).filter(Boolean)]);
const stuck = [];
/** The miner-side reason inside a session error, on one line. */
const causeOf = (err) => { const m = []; for (let c = err.cause, n = 0; c && n < 3; c = c.cause, n++) m.push(String(c.message ?? c).slice(0, 160)); return m.length ? ` [cause: ${m.join(' <- ')}]` : ''; };
const why = (err) => String(err.message).replace(/^session failed after opening channel \S+: /, '').replace(/\. Recover this channel before retrying\.$/, '').split('\n').slice(0, 2).join(' | ').slice(0, 300) + causeOf(err);

/**
 * The official mailbox, or undefined when it does not answer. Offers that only the directory lists can
 * be stale (nonce already used, capacity reserved): the chain then rejects the open and still charges
 * its fee, which cost 2.3 FLOP on 22 Dec at 100x. Set ALLOW_MESH_OFFERS=1 to use the directory anyway.
 */
async function offerSource() {
  try {
    const res = await fetch(`${mailboxUrl.replace(/\/$/, '')}/api/session-offers?limit=1`, { signal: AbortSignal.timeout(10_000) });
    if (res.ok) return mailboxUrl;
    log(`mailbox HTTP ${res.status}`);
  } catch (err) { log(`mailbox unreachable (${err.message})`); }
  if (env('ALLOW_MESH_OFFERS', '') === '1') { log(`using ${meshUrl} for offers`); return meshUrl; }
  log('official mailbox is down; not opening channels on unverified offers');
  return undefined;
}

async function candidatesFor(own, modelHash, budget) {
  const rows = await fetchOfferRows(meshUrl, { pages: 5 });
  const indexerUrl = await offerSource();
  if (!indexerUrl) return [];
  // Cheapest offers first: vouchers count the compute done, not the escrow (see chunkChars above).
  // Only offers the wallet can pay now (escrow + fee reserve).
  const cap = budget !== undefined && budget < maxFlop ? budget : maxFlop;
  return candidatesFromRows(rows, { exclude: [...own, ...skip], model, modelHash, maxEscrow: cap })
    .slice(0, 8)
    .map((m) => ({ source: 'directory', miner: m.miner, endpoint: m.endpoint, via: 'offer', maxFlop: m.minEscrow, indexerUrl }));
}

/** The model hash from the gateway catalog, or else from the directory's own offers. */
export async function resolveModelHash(gatewayUrl, directoryRows) {
  try { return await modelHashOf(gatewayUrl, model); } catch (err) {
    const hashes = new Set(directoryRows.filter((r) => r.model_slug === model && r.offer?.modelHash).map((r) => r.offer.modelHash));
    if (hashes.size === 1) { log(`catalog: ${err.message}; using the hash from directory offers`); return [...hashes][0]; }
    throw err;
  }
}

/** Today's ledger: { day, loss } in FLOP; a ledger from an earlier day starts over at zero. */
export function readLedger(file, day) {
  try {
    const l = JSON.parse(readFileSync(file, 'utf8'));
    if (l.day === day && Number.isFinite(l.loss)) return { day, loss: Math.max(0, l.loss) };
  } catch {}
  return { day, loss: 0 };
}

/** FLOP that left the wallet without reaching a miner: start - now - paid, never below zero. */
export const runLoss = (startFlop, nowFlop, paidFlop) => Math.max(0, startFlop - nowFlop - paidFlop);

async function main() {
  const signer = await loadSigner(env('FLOP_KEYSTORE', ''), process.env.FLOP_KEY_PASSWORD ?? '');
  const own = [signer.address, encodeAddress(signer.publicKey, 42)];
  const files = execFileSync('git', ['ls-files', 'src', 'scripts', 'test', 'action.yml', '.github/workflows'], { encoding: 'utf8' })
    .split('\n').filter((f) => /\.(mjs|js|yml)$/.test(f));
  const queue = pack(chunks(files, 6000, Math.floor(Date.now() / 86400000)), chunkChars);
  // The offer feed and the gateway catalog are sometimes slow; retry them before giving up the run.
  let modelHash;
  for (let i = 1; ; i++) {
    try { modelHash = await resolveModelHash(env('FLOP_GATEWAY_URL', 'https://gateway.testnet.flop.network/v1'), await fetchOfferRows(meshUrl, { pages: 5 })); break; }
    catch (err) { if (i >= 4) throw err; log(`model lookup failed (${err.message}); retrying in ${30 * i}s`); await new Promise((r) => setTimeout(r, 30000 * i)); }
  }

  summary(`## Daily FLOP spend (${model})\n\n| # | code | miner | paid FLOP |\n|---|---|---|---|`);
  let done = 0, failures = 0, paid = 0, failedChannels = 0, chainRefusals = 0;
  const rpcClient = sharedClient(rpc, signer, log);
  const day = new Date().toISOString().slice(0, 10);
  const ledger = readLedger(ledgerFile, day);
  const balanceFlop = async () => Number(rawToFlop(await freeBalance((await rpcClient.get()).api, signer.address)));
  let startFlop;
  try { startFlop = await balanceFlop(); } catch { startFlop = undefined; }
  const lossNow = async () => {
    if (startFlop === undefined) return ledger.loss;
    try { return ledger.loss + runLoss(startFlop, await balanceFlop(), paid); } catch { return ledger.loss; }
  };
  const saveLedger = async () => {
    const loss = await lossNow();
    mkdirSync(dirname(ledgerFile), { recursive: true });
    writeFileSync(ledgerFile, JSON.stringify({ day, loss }));
    return loss;
  };
  let halted = false;
  log(`today's fee loss so far ${ledger.loss.toFixed(4)} FLOP (limit ${maxDailyLoss})`);
  // Stop starting sessions well before the step timeout, so the outputs below are written and the chain goes on.
  const stopAt = Date.now() + Number(env('SPEND_BUDGET_MINUTES', '95')) * 60000;
  for (let i = 0; i < maxSessions && failures < maxFailures && failedChannels < maxFailedChannels && chainRefusals < maxChainRefusals; i++) {
    if (Date.now() > stopAt) { log('time budget used; leaving the rest to the next run'); break; }
    const lost = await lossNow();
    if (lost >= maxDailyLoss) {
      halted = true;
      log(`today's fee loss ${lost.toFixed(4)} FLOP reached the ${maxDailyLoss} FLOP limit; no more spending until tomorrow (UTC)`);
      summary(`\n**Stopped: ${lost.toFixed(4)} FLOP lost to fees today (limit ${maxDailyLoss}).**`);
      break;
    }
    const c = queue[i % queue.length];
    const messages = buildMessages({
      title: `Code audit: ${c.label}`,
      body: 'Review this existing code as if it were newly added.',
      diffText: c.diffText,
      language,
    });
    let candidates;
    let budget;
    try { budget = (await freeBalance((await rpcClient.get()).api, signer.address)) - feeReserve; } catch { budget = undefined; }
    if (budget !== undefined && budget <= 0n) { log('wallet balance is below the fee reserve; done for now'); break; }
    try { candidates = await candidatesFor(own, modelHash, budget); } catch (err) { failures++; log(`offer directory: ${err.message}`); continue; }
    if (!candidates.length) { failures++; log(`no signed ${model} offer within ${rawToFlop(budget !== undefined && budget < maxFlop ? budget : maxFlop)} FLOP`); continue; }
    // Open only while the RPC socket holds; a drop mid-session lost every open fee on 22 Dec.
    const health = await stableEndpoint(rpc, Number(env('RPC_CHECK_SECONDS', '45')) * 1000);
    if (!health.ok) { failures++; log(`no RPC socket stable (${health.why}); not opening, waiting 2 minutes`); await new Promise((r) => setTimeout(r, 120000)); continue; }
    log(`RPC socket stable at ${new URL(health.endpoint).host} (${health.blocks} new blocks); opening with a fresh connection`);
    rpcClient.prefer(health.endpoint);
    await rpcClient.reset();
    try {
      const out = await reviewOnFlop({ maxFeeMultiplier, rpc, client: await rpcClient.get(), signer, candidates, model, messages, feeReserve, maxTokens: Number(env('MAX_TOKENS', '2048')), log });
      done++; failures = 0; paid += Number(out.paidFlop ?? 0);
      log(`session ${done}: ${c.label.slice(0, 120)} paid ${out.paidFlop ?? '?'} FLOP to ${out.miner}, channel ${out.channelId}`);
      summary(`| ${done} | \`${c.label.slice(0, 80)}\` | \`${String(out.miner).slice(0, 10)}…\` | ${out.paidFlop ?? '?'} |`);
      const first = cleanReply(out.reply).split('\n').find((l) => l.trim()) ?? '';
      if (first) log(`  ${first.slice(0, 200)}`);
    } catch (err) {
      for (const m of String(err.message).matchAll(/(5[1-9A-HJ-NP-Za-km-z]{46,47}): computeChannel\.(\w+)/g)) {
        skip.add(m[1]); chainRefusals++;
      }
      if (chainRefusals >= maxChainRefusals) log(`${chainRefusals} paid channel opens refused by the chain this run; stopping to save fees`);
      if (err.channelId && ++failedChannels >= maxFailedChannels) log(`${failedChannels} opened channels failed this run; stopping to save fees`);
      if (err.unfunded) { log('wallet balance is below the cheapest offer plus fees; done for today'); break; }
      if (err.channelId && await channelReleased(err.channelId).catch(() => false)) {
        // The SDK already refunded it (e.g. the miner timed out): skip this miner and go on.
        failures++;
        if (err.miner) skip.add(err.miner);
        log(`session failed but channel ${err.channelId} is closed and refunded; skipping miner ${err.miner ?? '?'}: ${why(err)}`);
        continue;
      }
      if (err.channelId) {
        // Escrow is still held; the balance check keeps later sessions within what is left.
        failures++;
        if (err.miner) skip.add(err.miner);
        stuck.push(err.channelId);
        log(`session failed and channel ${err.channelId} still holds escrow; will refund it at the end; skipping miner ${err.miner ?? '?'}: ${why(err)}`);
        continue;
      }
      failures++;
      log(`no session: ${err.message.split('\n').slice(0, 3).join(' | ')}`);
      // Network hiccups (RPC, directory) usually pass: back off before the next try.
      await new Promise((r) => setTimeout(r, Math.min(300000, 30000 * 2 ** failures)));
    }
  }
  if (process.env.GITHUB_OUTPUT) {
    try {
      const left = rawToFlop(await freeBalance((await rpcClient.get()).api, signer.address));
      appendFileSync(process.env.GITHUB_OUTPUT, `remaining=${left}\nsessions=${done}\n`);
      log(`remaining balance ${left} FLOP`);
    } catch (err) { log(`could not read the balance: ${err.message}`); }
  }
  // Escrow still locked counts as lost here; a later refund does not lower today's total (errs on the safe side).
  try {
    const loss = await saveLedger();
    log(`today's fee loss ${loss.toFixed(4)} FLOP`);
    if (loss >= maxDailyLoss) halted = true;
  } catch (err) { log(`could not write the loss ledger: ${err.message}`); }
  await rpcClient.close();
  summary(`\n**${done} session(s), ${paid.toFixed(4)} FLOP paid to miners.**`);
  log(`${done} session(s), ${paid.toFixed(4)} FLOP paid`);
  const left = [];
  for (const channelId of stuck) {
    const msg = await recoverChannel({ rpc, signer, channelId, maxWaitMs: Number(env('RECOVER_WAIT_MINUTES', '20')) * 60000, log })
      .catch((err) => `channel ${channelId}: recovery failed: ${err.message}`);
    log(msg);
    summary(`- ${msg}`);
    if (/can be refunded after|recovery failed/.test(msg)) left.push(channelId);
  }
  // The next run of the chain refunds what is still locked.
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `stuck=${left.join(' ')}\n`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `halted=${halted ? 1 : 0}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(() => process.exit(0)).catch((err) => {
    console.error(`[daily-spend] ${err.message}`);
    if (err.channelId) console.error(`[daily-spend] channel to recover: ${err.channelId}`);
    process.exit(1);
  });
}
