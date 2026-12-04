#!/usr/bin/env node
// Entry point for the GitHub Action (also runnable locally with the same env vars).
import { readFileSync, appendFileSync } from 'node:fs';
import { buildMessages, commentBody, flopToRaw, parseMiners, prepareDiff } from './review.mjs';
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
  const model = env('FLOP_MODEL', 'qwen/qwen3-30b-a3b-fp8');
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
  const indexerUrl = env('FLOP_INDEXER_URL', 'https://mailbox.testnet.flop.network');

  const { loadSigner, reviewOnFlop } = await import('./flop.mjs');
  const signer = await loadSigner(keystore, password);
  log(`agent wallet ${signer.address}`);

  let miners = parseMiners(env('FLOP_MINERS'));
  if (!miners.length) {
    const { candidatesFromRows, fetchOfferRows } = await import('./discover.mjs');
    const { encodeAddress } = await import('@polkadot/util-crypto');
    const own = [signer.address, encodeAddress(signer.publicKey, 42)];
    miners = candidatesFromRows(await fetchOfferRows(indexerUrl), { exclude: own }).slice(0, 5);
    log(`FLOP_MINERS not set: discovered ${miners.length} miner(s) on the offer mailbox`);
    if (!miners.length) throw new Error('no miner with a published endpoint was found; set the FLOP_MINERS variable');
  }
  const out = await reviewOnFlop({
    rpc: env('FLOP_RPC', 'wss://testnet.flop.network'),
    indexerUrl,
    signer, miners, model, messages,
    maxFlop: flopToRaw(env('MAX_FLOP', '0.5')),
    maxTokens: Number(env('MAX_TOKENS', '700')),
    log,
  });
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
