#!/usr/bin/env node
// Entry point for the GitHub Action (also runnable locally with the same env vars).
import './ua.mjs';
import { readFileSync, appendFileSync } from 'node:fs';
import { buildMessages, commentBody, flopToRaw, parseMiners, prepareDiff, rawToFlop } from './review.mjs';
import { getDiff, getPull, upsertComment } from './github.mjs';

const env = (k, d) => (process.env[k] ?? '').trim() || d;
const log = (m) => console.log(`[flop-pr-reviewer] ${m}`);

function prNumber() {
  if (env('PR_NUMBER')) return Number(env('PR_NUMBER'));
  const path = env('GITHUB_EVENT_PATH');
  if (!path) return undefined;
  const ev = JSON.parse(readFileSync(path, 'utf8'));
  return ev.pull_request?.number ?? ev.issue?.number;
}

async function main() {
  const token = env('GITHUB_TOKEN');
  const repo = env('GITHUB_REPOSITORY');
  const number = prNumber();
  if (!token || !repo || !number) throw new Error('GITHUB_TOKEN, GITHUB_REPOSITORY and a pull request number are required');

  const language = env('REVIEW_LANGUAGE', 'tr');
  const model = env('FLOP_MODEL', 'qwen/qwen3-14b');
  const maxChars = Number(env('MAX_DIFF_CHARS', '14000'));
  const dryRun = env('DRY_RUN', 'false') === 'true';

  const pr = await getPull(token, repo, number);
  if (pr.draft && env('REVIEW_DRAFTS', 'false') !== 'true') return log('draft PR, skipped');
  const prepared = prepareDiff(await getDiff(token, repo, number), maxChars);
  if (!prepared.text) return log('nothing reviewable in this diff, skipped');
  log(`reviewing ${prepared.included.length} file(s), ${prepared.text.length} chars, skipped ${prepared.skipped.length}`);

  const messages = buildMessages({ title: pr.title, body: pr.body, diffText: prepared.text, language });
  if (dryRun) {
    log('DRY_RUN=true: no FLOP spent. Prompt follows.');
    console.log(JSON.stringify(messages, null, 2));
    return;
  }

  const keystore = env('FLOP_KEYSTORE');
  const password = process.env.FLOP_KEY_PASSWORD ?? '';
  if (!keystore) throw new Error('FLOP_KEYSTORE secret is missing (set DRY_RUN=true to test without it)');
  const mailbox = env('FLOP_INDEXER_URL', 'https://mailbox.testnet.flop.network');
  const meshUrl = env('FLOP_DIRECTORY_URL', 'https://flopmesh.com');
  const pickUrl = env('FLOP_PICK_URL', 'off');
  const maxFlop = flopToRaw(env('MAX_FLOP', '5'));
  const feeReserve = flopToRaw(env('FEE_RESERVE_FLOP', '2.5'));

  const { loadSigner, reviewOnFlop } = await import('./flop.mjs');
  const { candidatesFromRows, fetchOfferRows, flopFloatToRaw, modelHashOf, pickMiner } = await import('./discover.mjs');
  const { encodeAddress } = await import('@polkadot/util-crypto');
  const signer = await loadSigner(keystore, password);
  const own = [signer.address, encodeAddress(signer.publicKey, 42)];
  log(`agent wallet ${encodeAddress(signer.publicKey, 42)}`);

  // 1. Miners you pinned. 2. A pick directory. 3. Offers with endpoints on a community feed.
  // Pinned miners take only signed offers unless pinned-via says otherwise ("auto" may force-open,
  // which some miners use for a new wallet's first, starter session).
  const pinnedVia = env('PINNED_VIA', 'offer');
  if (!['offer', 'auto'].includes(pinnedVia)) throw new Error('pinned-via must be offer or auto');
  const candidates = parseMiners(env('FLOP_MINERS')).map((m) => ({ source: 'pinned', ...m, via: pinnedVia, maxFlop, indexerUrl: mailbox }));
  if (!candidates.length && pickUrl !== 'off') {
    try {
      const p = await pickMiner(pickUrl, model, rawToFlop(maxFlop));
      const raw = flopFloatToRaw(p.maxFlop);
      if (!own.includes(p.miner) && raw > 0n && raw <= maxFlop) candidates.push({ source: 'pick', miner: p.miner, endpoint: p.endpoint, via: 'auto', maxFlop: raw, indexerUrl: mailbox });
      else log(`pick offered ${p.maxFlop} FLOP, above MAX_FLOP; skipped`);
    } catch (err) { log(`pick directory: ${err.message}`); }
  }
  if (!candidates.length && meshUrl !== 'off') {
    try {
      const modelHash = await modelHashOf(env('FLOP_GATEWAY_URL', 'https://gateway.testnet.flop.network/v1'), model);
      const rows = await fetchOfferRows(meshUrl, { pages: 5 });
      for (const m of candidatesFromRows(rows, { exclude: own, model, modelHash, maxEscrow: maxFlop }).slice(0, 4)) {
        candidates.push({ source: 'directory', miner: m.miner, endpoint: m.endpoint, via: 'offer', maxFlop: m.minEscrow, indexerUrl: meshUrl });
      }
    } catch (err) { log(`offer directory: ${err.message}`); }
  }
  log(`${candidates.length} candidate miner(s) for ${model}`);
  if (!candidates.length) throw new Error(`no miner for ${model} within MAX_FLOP ${rawToFlop(maxFlop)}; raise max-flop, change the model or set FLOP_MINERS`);

  let out;
  try {
    out = await reviewOnFlop({
      rpc: env('FLOP_RPC', 'wss://testnet.flop.network'),
      signer, candidates, model, messages, feeReserve,
      maxTokens: Number(env('MAX_TOKENS', '700')),
      log,
    });
  } catch (err) {
    if (err.unfunded) {
      console.log(`::warning::FLOP wallet balance is too low for a review; nothing was spent. Claim the faucet (Actions -> FLOP setup). ${err.message}`);
      return;
    }
    throw err;
  }
  log(`settled on channel ${out.channelId}, paid ${out.paidFlop ?? '?'} FLOP, tx ${out.settleTx}`);
  await upsertComment(token, repo, number, commentBody({ ...out, model, prepared, language }));

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `### FLOP PR Review\n\n| | |\n|---|---|\n| miner | \`${out.miner}\` |\n| channel | \`${out.channelId}\` |\n| paid | ${out.paidFlop ?? '?'} FLOP |\n| settle tx | \`${out.settleTx}\` |\n`);
  }
}

main().catch((err) => {
  console.error(`[flop-pr-reviewer] ${err.message}`);
  if (err.channelId) console.error(`[flop-pr-reviewer] channel to recover: ${err.channelId}`);
  process.exit(1);
});
