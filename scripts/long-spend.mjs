#!/usr/bin/env node
// Multi-turn paid code review: one channel per run, many turns on it.
//
// A channel open costs a network fee once, and since 17 Dec 2026 an Agent voucher counts the compute a miner
// verifiably did (min(settled spend, 2e-8 FLOP x G_n)). One turn per channel, as daily-spend.mjs does, pays the open
// fee for a single reply; here the same channel carries a whole review: a large slice of this repository's source,
// then follow-up questions on it, each turn sent with the code again.
//
// How a bare channel works (FLOP SDK computeChannel.LongSession, no offer): the escrow is the miner's reservation
// floor, rate x window x UnconsentedReservationTariff, paid whatever is used. The pallet settles at most
// min(rate, cap) G_n per block since the open, so turns are spaced to that pace and the close waits for it.
//
//   FLOP_KEYSTORE=... node scripts/long-spend.mjs            (LONG_DRY=1: verify and quote, buy nothing)
import '../src/ua.mjs';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { computeChannel as cc } from '@flop-labs/sdk';
import { ApiPromise, WsProvider } from '@polkadot/api';
import { encodeAddress } from '@polkadot/util-crypto';
import { cleanReply, flopToRaw, rawToFlop } from '../src/review.mjs';
import { TESTNET_GENESIS, freeBalance, loadSigner, rpcList, stableEndpoint } from '../src/flop.mjs';
import { fetchOfferRows } from '../src/discover.mjs';
import { refillEarned } from '../src/pace.mjs';
import { failedInTransit, patientRuntime } from '../src/patient.mjs';
import { offerOutlivesOpening, passOn, queuedOfferNonces, queuedOpenings, waitFreshHead, withOpenTip, withPatientFinality } from '../src/tip.mjs';
import { readLedger, runLoss } from './daily-spend.mjs';

const env = (k, d) => (process.env[k] ?? '').trim() || d;
const log = (m) => console.log(`[long-spend] ${new Date().toISOString().slice(11, 19)} ${m}`);
const summary = (s) => { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, s + '\n'); };
const output = (s) => { if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, s + '\n'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Runs `work` on every item, at most `limit` at a time: free places last seconds, so checks cannot go one by one. */
export async function eachOf(items, limit, work) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => { while (queue.length) await work(queue.shift()); }));
}
const minBig = (...v) => v.reduce((a, b) => (b < a ? b : a));
// A dropped RPC socket (the testnet's public RPC closes connections under load): wait for the reconnect and repeat.
const TRANSIENT_RPC = /WebSocket is not connected|disconnected from|No response received from RPC|Abnormal Closure|\b1006\b|socket hang up|ECONNRESET|ETIMEDOUT/i;
export const isTransientRpc = (err) => TRANSIENT_RPC.test(String(err?.message ?? err));
async function throughDrops(api, what, fn, maxMs = 10 * 60000) {
  const stopAt = Date.now() + maxMs;
  for (;;) {
    try { return await fn(); } catch (err) {
      if (!isTransientRpc(err) || Date.now() > stopAt) throw err;
      log(`${what}: RPC connection dropped (${String(err.message).slice(0, 80)}); waiting for it to come back`);
      while (!api.isConnected && Date.now() < stopAt) await sleep(5000);
      await sleep(5000);
    }
  }
}
const ceilDiv = (a, b) => (a + b - 1n) / b;
const hexBytes = (h) => Uint8Array.from(Buffer.from(String(h).replace(/^0x/, ''), 'hex'));

const dry = env('LONG_DRY', '') === '1';
const model = env('FLOP_MODEL', 'qwen/qwen3-14b');
// Registry hash and context of models whose catalog entry may be missing for a moment, G_n per token, attention G_n per
// million context steps (4 d_attn n_layer), and what a session deposits at most and at least.
const KNOWN_MODELS = {
  'qwen/qwen3-14b': { hash: '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce', context: 40960, gn: 30, attention: 819n, deposit: '6', least: '4.5', bare: false },
  // Less crowded (1 Jan 2027): its miners serve hundreds of agents whose channels were opened without an offer, for
  // about 0.6 FLOP, and settle most of them. So a bare open will do, on a miner whose own record shows it settles.
  'qwen/qwen3-4b': { hash: '0xf2a08aee12ffc0695999ece482a09fc85dd3d6abed479ea7445533f42cc4da21', context: 40960, gn: 9, attention: 590n, deposit: '2', least: '0.6', bare: true },
};
const traits = KNOWN_MODELS[model] ?? KNOWN_MODELS['qwen/qwen3-14b'];
const language = env('REVIEW_LANGUAGE', 'tr');
const rpc = env('FLOP_RPC', 'wss://flop-testnet-rpc.publicnode.com,wss://flop-testnet-rpc.rubynodes.io,wss://testnet.flop.network');
const gateway = env('FLOP_GATEWAY_URL', 'https://gateway.testnet.flop.network');
const directory = env('FLOP_DIRECTORY_URL', 'https://flopmesh.com');
const explorer = env('FLOPSCAN_URL', 'https://testnet.flopscan.io');
// The most one channel may lock (its whole escrow); the first live test keeps it small.
const maxEscrow = flopToRaw(env('LONG_MAX_ESCROW_FLOP', '1.5'));
// What one session deposits, and the least worth an open fee. The miner is paid the whole deposit (less the 15% split),
// and the faucet pays back 2x the gross spend settled since its last grant: at least 10 FLOP, at most 100 in 24 hours.
// Miners now serve channels opened with their signed offer, which names the deposit: 4.5 or 6 FLOP on most of them.
// This is the most to accept; the cheapest offer of the chosen miner is taken.
const depositTarget = flopToRaw(env('SESSION_DEPOSIT_FLOP', traits.deposit));
const depositMin = flopToRaw(env('MIN_DEPOSIT_FLOP', traits.least));
// Gross spend per faucet grant after which to wait for the faucet; 0 never waits: work until the floor below.
const perGrant = env('SPEND_PER_GRANT_FLOP', '0');
const spendPerGrant = Number(perGrant) > 0 ? flopToRaw(perGrant) : 0n;
const feeReserve = flopToRaw(env('FEE_RESERVE_FLOP', '1.5'));
// FLOP the wallet always keeps, enough for fees: no session is opened that could take the balance below it.
const keepFloor = flopToRaw(env('MIN_KEEP_FLOP', '10'));
// Paid to the block author with the open, so it is not dropped while the network is busy.
// On 29 December most opens that landed tipped 0.06-0.15.
const openTip = flopToRaw(env('OPEN_TIP_FLOP', '0.5'));
const maxFeeMultiplier = BigInt(env('MAX_FEE_MULTIPLIER', '100'));
const maxDailyLoss = Number(env('MAX_DAILY_LOSS_FLOP', '40'));
const ledgerFile = env('FLOP_LOSS_FILE', '.flop-loss/ledger.json');
const stateDir = env('FLOP_LONG_STATE', '.flop-long');
// Window in blocks (the runtime counts 1 s blocks; real blocks take about 1.75 s, so 2400 is about 70 minutes).
const maxWindowBlocks = BigInt(env('LONG_WINDOW_BLOCKS', '2400'));
const minWindowBlocks = 900n;
const maxOpenTries = Number(env('MAX_OPEN_TRIES', '8'));
// The longest offer to accept: 7,200 one-second runtime blocks are the longest seen. An unpaid deposit stays locked as long.
const maxOfferSeconds = Number(env('MAX_OFFER_SECONDS', '7300'));
// Such an offer outlasts the job (150 minutes): stop asking in time to close with the miner and see it settle.
const maxTurnMinutes = Number(env('MAX_TURN_MINUTES', '80'));
const turnTimeoutSeconds = 300;
// Places a miner must have beyond ours. Openings now land within seconds, so the last place will do as long as none of
// ours failed in the last day; after a failure, whose fee is lost, this many are asked for again.
const cautiousSpare = Number(env('SPARE_PLACES', '1'));
// Places free up for moments only, so a run without a miner keeps looking this long before it ends.
const scanMinutes = Number(env('SCAN_MINUTES', '12'));
const safetyBlocks = 40n;
const closeBlocks = 100n;
const maxTurnsWanted = Number(env('LONG_MAX_TURNS', '64'));
const replyTokens = Number(env('LONG_REPLY_TOKENS', '512'));
// An offer allows about 20 turns, so each one carries much code: about 28k of the model's 40k tokens.
const codeChars = Number(env('LONG_CODE_CHARS', '84000'));
const historyChars = Number(env('LONG_HISTORY_CHARS', '9000'));
const probeMiners = Number(env('LONG_PROBE_MINERS', '40'));
const voucherPerGn = 20000000000n; // 2e-8 FLOP per G_n (testnet voucher price)

const QUESTIONS = {
  tr: [
    'Bu kodu bir kıdemli yazılımcı gibi incele: en önemli 5 hatayı veya riski dosya ve satır aralığıyla yaz.',
    'Güvenlik açısından incele: anahtarlar, gizli bilgiler, dış girdiler ve ağ istekleri nerede risk taşıyor?',
    'Hata yönetimini incele: hangi hatalar yutuluyor, hangi durumda program yanlış sonuçla devam edebilir?',
    'Eşzamanlılık ve zamanlama sorunlarını bul: yarış durumları, zaman aşımları, tekrar denemeler doğru mu?',
    'Bu koda eklenmesi gereken en önemli 5 birim testini yaz; her biri için neyi doğruladığını açıkla.',
    'Performans: gereksiz ağ çağrıları, tekrarlanan işler ve bellek kullanımı açısından neler iyileştirilebilir?',
    'Okunabilirlik: hangi fonksiyonlar bölünmeli, hangi isimler yanıltıcı, hangi yorumlar eksik?',
    'Yapılandırma ve ortam değişkenlerini incele: varsayılanlar güvenli mi, eksik doğrulama var mı?',
    'Bir yeni katkıcı için bu kodun nasıl çalıştığını adım adım anlatan kısa bir rehber yaz.',
    'Önceki yanıtlarındaki önerilerden en değerli üçünü seç ve her biri için somut bir kod değişikliği öner.',
    'Bu kodda ileride bakımı zorlaştıracak teknik borçları listele ve önceliklendir.',
    'Kenar durumları bul: boş girdi, çok büyük girdi, ağ kesintisi ve beklenmeyen yanıtlar nasıl ele alınıyor?',
  ],
  en: [
    'Review this code as a senior engineer: list the 5 most important bugs or risks with file and line range.',
    'Review it for security: where do keys, secrets, external input and network requests carry risk?',
    'Review error handling: which errors are swallowed, and where could the program continue with a wrong result?',
    'Find concurrency and timing issues: races, timeouts, and whether the retries are right.',
    'Write the 5 most important unit tests this code needs; explain what each one checks.',
    'Performance: what can improve in redundant network calls, repeated work and memory use?',
    'Readability: which functions should be split, which names mislead, which comments are missing?',
    'Review configuration and environment variables: are the defaults safe, is validation missing?',
    'Write a short step-by-step guide to how this code works for a new contributor.',
    'Pick the three most valuable suggestions from your earlier answers and propose a concrete code change for each.',
    'List and prioritise the technical debt that will make this code hard to maintain.',
    'Find edge cases: how are empty input, very large input, network loss and unexpected replies handled?',
  ],
};
const SYSTEM = {
  tr: 'Sen deneyimli bir yazılım mühendisisin. Türkçe, kısa ve somut yanıt ver; dosya adı ve satır numarası belirt.',
  en: 'You are an experienced software engineer. Answer briefly and concretely; cite file names and line numbers.',
};

const EXTRA_EXT = /\.(m?js|cjs|jsx|ts|tsx|py|go|rs|sol|java|kt|swift|rb|php|c|cc|cpp|h|cs|sh)$/;
const EXTRA_SKIP = /(^|\/)(node_modules|dist|build|vendor|\.git|\.next|out|coverage)(\/|$)|\.min\.js$/;

/** Source files fetched from other public repositories (the workflow clones them into `dir`); at most 400, each under 60 KB. */
export function extraFiles(dir) {
  const found = [];
  const walk = (d) => {
    let names;
    try { names = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const n of names) {
      const p = `${d}/${n.name}`;
      if (EXTRA_SKIP.test(p) || found.length >= 400) continue;
      if (n.isDirectory()) walk(p);
      else if (n.isFile() && EXTRA_EXT.test(n.name) && statSync(p).size < 60000) found.push(p);
    }
  };
  walk(dir);
  return found;
}

/** This repository's reviewable source, numbered, as slices of about `size` characters; the slice rotates by day. */
export function codeSlices(files, size) {
  const slices = [];
  let cur = '';
  for (const f of files) {
    const lines = readFileSync(f, 'utf8').split('\n');
    let block = `### ${f}\n`;
    lines.forEach((line, i) => { block += `${String(i + 1).padStart(4)} ${line}\n`; });
    if (cur.length + block.length > size && cur) { slices.push(cur); cur = ''; }
    cur += block.slice(0, size);
  }
  if (cur) slices.push(cur);
  return slices;
}

/** The messages of a turn: the code with the first question and its answer, then the latest pairs that fit, then the question. */
export function turnMessages({ system, code, first, pairs, question, historyBudget }) {
  const head = [{ role: 'system', content: system }, { role: 'user', content: `${code}\n\n${first.question}` }];
  if (first.answer) head.push({ role: 'assistant', content: first.answer });
  const kept = [];
  let used = 0;
  for (let i = pairs.length - 1; i >= 0; i--) {
    const cost = pairs[i].question.length + pairs[i].answer.length;
    if (used + cost > historyBudget) break;
    used += cost;
    kept.unshift(pairs[i]);
  }
  const middle = kept.flatMap((p) => [{ role: 'user', content: p.question }, { role: 'assistant', content: p.answer }]);
  return question === null ? head : [...head, ...middle, { role: 'user', content: question }];
}

/** The model identity a miner's signed info proof names, as the SDK takes it; null when incomplete. */
export function identityFromProof(wire) {
  const hash = (v) => (typeof v === 'string' && /^(0x)?[0-9a-fA-F]{64}$/.test(v) ? hexBytes(v) : null);
  if (!wire || typeof wire !== 'object') return null;
  const id = {
    requestedSlug: wire.requested_slug, registryModel: wire.registry_model, registryVersion: wire.registry_version,
    modelHash: hash(wire.model_hash), precision: wire.precision, decodePolicyHash: hash(wire.decode_policy_hash),
    measuredRoot: hash(wire.measured_root), backendModelName: wire.backend_model_name,
  };
  const ok = id.modelHash && id.decodePolicyHash && id.measuredRoot && Number.isInteger(id.precision)
    && [id.requestedSlug, id.registryModel, id.registryVersion].every((s) => typeof s === 'string' && s !== '')
    && typeof id.backendModelName === 'string';
  return ok ? id : null;
}

/**
 * A miner's settling record from FLOPScan's recent sessions: settled versus timed out, and how long since its last
 * paid job. On 23 Dec a miner took a 54-turn close and never posted it, so only miners that settle are chosen.
 */
export function settleRecord(miner, nowMs = Date.now()) {
  const recent = miner?.work?.recentSessions ?? [];
  const settled = recent.filter((r) => r.status === 'settled').length;
  const timedOut = recent.filter((r) => r.status === 'timedout' || r.status === 'refunded').length;
  const closedCount = settled + timedOut;
  const lastPaidHours = miner?.lastJob?.kind === 'paid' && miner.lastJob.at ? (nowMs - miner.lastJob.at) / 3600e3 : Infinity;
  return { settled, timedOut, ratio: closedCount ? settled / closedCount : 0, closed: closedCount, lastPaidHours };
}
export const settlesReliably = (r) => r.closed >= 5 && r.ratio >= 0.9 && r.lastPaidHours <= 6;

/**
 * The record of a busy miner, whose newest channels are all still open: its channels opened 3 to 12 hours ago, old
 * enough to have been paid or to have timed out. A channel also times out when its agent leaves, so busy miners sit
 * near 75%; `settlesMostly` asks for 70% of at least 30.
 */
export function olderRecord(channels, lastPaidHours, nowMs = Date.now()) {
  const old = channels.filter((c) => nowMs - c.openedAt >= 3 * 3600e3 && nowMs - c.openedAt <= 12 * 3600e3);
  const seen = new Map(old.map((c) => [c.channelId, c.status]));
  const count = (...states) => [...seen.values()].filter((x) => states.includes(x)).length;
  const settled = count('settled');
  const timedOut = count('timedout', 'refunded');
  const closed = settled + timedOut;
  return { settled, timedOut, closed, ratio: closed ? settled / closed : 0, lastPaidHours };
}
/** Whether a miner's answer to an offer request says that it is full or paused, rather than that it makes no offers. */
export const saysNoRoom = (text) => /no free capacity|headroom|temporarily_paused|(capacity|slots?) (is |are )?(full|exhausted)/i.test(String(text));
/** Remembers for `ttlMs` which miners were found to pay, with their record; a miner found not to pay is forgotten. */
export function recentVerdicts(ttlMs = 15 * 60000, now = Date.now) {
  const kept = new Map();
  return {
    set: (miner, verdict) => { if (verdict) kept.set(miner, { at: now(), verdict }); else kept.delete(miner); },
    get: (miner) => { const k = kept.get(miner); return k && now() - k.at < ttlMs ? k.verdict : null; },
  };
}
/** Whether one of our openings failed on chain in the last day; true as well when the list cannot be read. */
export function openingFailedLately(transactions, address, nowMs = Date.now()) {
  if (!Array.isArray(transactions)) return true;
  return transactions.some((t) => t.sender === address && /^openChannel/.test(t.method) && t.success !== true && nowMs - t.timestamp < 24 * 3600e3);
}
/** Miners that took a channel of ours in the last day and have not settled it: they do not get another one. */
export function unpaidMiners(channels, nowMs = Date.now()) {
  return new Set(channels.filter((c) => c.status !== 'settled' && nowMs - c.openedAt < 24 * 3600e3).map((c) => c.miner));
}
/** Our channels from the explorer, asking up to six times; null when it never gives a list. */
export async function ownChannels(url, { fetchImpl = fetch, wait = sleep, tries = 6 } = {}) {
  for (let i = 0; i < tries; i++) {
    if (i) await wait(20000);
    const body = await fetchImpl(url, { signal: AbortSignal.timeout(15000) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (Array.isArray(body?.data) && body.data.length) return body.data;
  }
  return null;
}
export const settlesMostly = (r) => r.closed >= 30 && r.ratio >= 0.7 && r.lastPaidHours <= 1;
/**
 * Whether a miner may get a channel. On 31 Dec one showed 8 of 8 recent channels settled while most of its older ones
 * had timed out, and it took 6 FLOP for nothing: a good recent record counts only if the older one does not refute it.
 */
export function minerSettles(recent, older) {
  if (!older) return false;
  if (settlesReliably(recent)) return older.closed < 5 || older.ratio >= 0.7;
  // Slightly weaker lately, but a long and good older record.
  if (recent.closed >= 5 && recent.ratio >= 0.8 && recent.lastPaidHours <= 6) return older.closed >= 30 && older.ratio >= 0.8;
  return recent.closed < 5 && settlesMostly(older);
}

/**
 * Free places of a miner at `block`, from its raw reservations and the cap and rate read before. The chain keeps them
 * as a list, newer runtimes as a ledger.
 */
export function placesLeft(ledger, block, cap, rate) {
  if (!(cap > 0n) || !(rate > 0n)) return 0;
  const big = (v) => BigInt(String(v));
  let reserved = 0n;
  if (ledger?.pendingReleaseBlock === undefined) ledger = ledger && { pendingReleaseBlock: 0, pendingReleaseRate: 0, expiries: ledger };
  if (ledger) {
    if (big(ledger.pendingReleaseBlock) > block) reserved += big(ledger.pendingReleaseRate);
    for (const e of ledger.expiries) if (big(e.lapsesAt) > block) reserved += big(e.rateGnPerSec);
  }
  return cap > reserved ? Number((cap - reserved) / rate) : 0;
}

/**
 * Most spare places first (ten are plenty), since a nearly full miner can fill up before the open lands. Only miners
 * that do at least 80% of the best one's work count first: the voucher follows the work, and it costs the same fee.
 */
export function rankPlans(plans) {
  const best = plans.reduce((m, p) => (p.gn > m ? p.gn : m), 0n);
  const slow = (p) => (p.gn * 10n < best * 8n ? 1 : 0);
  const spare = (p) => Math.min(p.room, 10);
  return [...plans].sort((a, b) => slow(a) - slow(b) || spare(b) - spare(a) || (b.gn > a.gn ? 1 : b.gn < a.gn ? -1 : a.ms - b.ms));
}

/**
 * How much compute a channel on this miner can be expected to settle: min(rate, cap) G_n per block over the window
 * less its tail, but no faster than one turn per `turnWallBlocks`. The window is as long as `budget` pays.
 */
export function planFor({ rate, cap, tariff, budget, turnGn, turnWallBlocks, maxBlocks, tailBlocks }) {
  const allow = cap !== null && cap !== undefined && cap < rate ? cap : rate;
  if (rate <= 0n || allow <= 0n || tariff <= 0n) return null;
  const window = minBig(maxBlocks, budget / (rate * tariff));
  if (window < minWindowBlocks) return null;
  const usable = window - tailBlocks;
  const perTurn = turnGn / allow > turnWallBlocks ? ceilDiv(turnGn, allow) : turnWallBlocks;
  const turns = Number(usable / perTurn);
  const gn = minBig(allow * usable, BigInt(turns) * turnGn);
  return { window, escrow: rate * window * tariff, allow, turns, gn };
}

async function main() {
  await cc.ready?.();
  const signer = await loadSigner(env('FLOP_KEYSTORE', ''), process.env.FLOP_KEY_PASSWORD ?? '');
  const own = execFileSync('git', ['ls-files', 'src', 'scripts', 'action.yml'], { encoding: 'utf8' })
    .split('\n').filter((f) => /\.(mjs|js|yml)$/.test(f));
  const extra = extraFiles(env('EXTRA_SRC_DIR', 'extra-src'));
  if (extra.length) log(`${extra.length} more files to review from other public repositories`);
  const files = [...own, ...extra];
  const day = new Date().toISOString().slice(0, 10);
  const ledger = readLedger(ledgerFile, day);
  log(`today's fee loss so far ${ledger.loss.toFixed(4)} FLOP (limit ${maxDailyLoss})${dry ? ' - dry run, nothing is bought' : ''}`);
  if (!dry && ledger.loss >= maxDailyLoss - 1) { log('daily loss limit reached; not opening'); output('halted=1\nsessions=0'); return; }
  // Wait for a refill if SPEND_PER_GRANT_FLOP says so.
  const wanted = depositTarget;
  if (!dry) {
    let pace;
    let err;
    for (let i = 0; i < 5 && !pace; i++) {
      if (i) await sleep(20000);
      try { pace = await refillEarned(explorer, signer.address, spendPerGrant * 85n / 100n); } catch (e) { err = e; }
    }
    if (!pace && spendPerGrant > 0n) { log(`cannot tell whether a refill is already earned (${String(err.message).slice(0, 80)}); not opening`); output('sessions=0'); return; }
    if (!pace) {
      log(`the faucet pace could not be read (${String(err.message).slice(0, 80)}); going on`);
    } else {
      log(`paid miners ${rawToFlop(pace.paid)} FLOP since the last faucet grant (${new Date(pace.since).toISOString()})`);
      log(`faucet paid ${rawToFlop(pace.granted)} FLOP in the last 24 h`);
      if (pace.earned) { log('refill already earned; waiting for the faucet instead of opening another session'); output('sessions=0\nwaiting=1'); return; }
    }
  }

  // Model identity and this miner set's price from the gateway catalog; miners and endpoints from the directory.
  // The live catalog sometimes answers slowly or without a model for a moment: ask up to four times.
  let entry;
  for (let i = 0; i < 4 && !entry; i++) {
    if (i) { log(`${model} not in the gateway catalog yet; asking again in 20 s`); await sleep(20000); }
    entry = (await cc.fetchCatalog(gateway, fetch).catch(() => [])).find((m) => m.id === model);
  }
  // Without the catalog the model's registry hash is enough: the miner's signed proof names its full identity and
  // the SDK checks that against the chain's model registry before anything is bought.
  if (!entry) log(`the gateway catalog lists no ${model} now; using its registry hash and the miner's signed identity`);
  const modelHash = entry?.['x-flop']?.model_hash ?? env('FLOP_MODEL_HASH', KNOWN_MODELS[model]?.hash ?? '');
  if (!modelHash) throw new Error(`no registry hash known for ${model}`);
  const context = entry?.context_length ?? KNOWN_MODELS[model]?.context ?? 32768;
  const findMiners = async () => {
  const rows = (await fetchOfferRows(directory, { modelHash, pages: 5 })).filter((r) => r.offer?.modelHash === modelHash && /^https:\/\//.test(r.endpoint ?? '')
    && BigInt(r.offer.minEscrow) <= wanted && r.routable !== false && r.capacity_fits !== false && !avoid.has(r.offer.miner));
  return [...new Map(rows.map((r) => [r.offer.miner, r.endpoint])).entries()].slice(0, probeMiners);
  };
  const ours = await ownChannels(`${explorer}/api/compute-channels?agent=${signer.address}&limit=30`);
  // Unknown is not "none": without this list a miner that just took a deposit for nothing could get another one.
  if (!ours) { log('our own channels could not be read, so unpaid miners are unknown; not opening'); output('sessions=0'); return; }
  const avoid = unpaidMiners(ours);
  let sent = null;
  for (let i = 0; i < 15 && !sent; i++) {
    if (i) await sleep(6000);
    const page = await fetch(`${explorer}/api/accounts/${signer.address}/transactions?limit=60`, { signal: AbortSignal.timeout(15000) })
      .then((x) => (x.ok ? x.json() : null)).catch(() => null);
    const rows = Array.isArray(page) ? page : page?.data;
    // An empty list is the explorer failing: this wallet has sent plenty.
    if (Array.isArray(rows) && rows.length) sent = rows;
  }
  const sparePlaces = openingFailedLately(sent, signer.address) ? cautiousSpare : 0;
  log(sparePlaces ? 'an opening failed lately or the list could not be read: only miners with a place to spare' : 'no opening failed in the last day: a miner\'s last free place will do');
  if (avoid.size) log(`leaving out miners that have not settled our last channel: ${[...avoid].map((m) => m.slice(0, 8)).join(', ')}`);
  let miners = await findMiners().catch((err) => { log(`the miner list could not be read (${String(err.message).slice(0, 80)})`); return []; });
  log(`${miners.length} miners offer ${model} for at most ${rawToFlop(wanted)} FLOP`);

  const health = await stableEndpoint(rpc, 30000);
  if (!health.ok) { log(`no RPC endpoint is stable (${health.why}); not opening`); output('sessions=0'); return; }
  // The healthy endpoint first, then the others: the provider reconnects by itself, moving down the list.
  const endpoints = [health.endpoint, ...rpcList(rpc).filter((u) => u !== health.endpoint)];
  const api = await ApiPromise.create({ provider: new WsProvider(endpoints, 2500), noInitWarn: true });
  if ((await api.rpc.chain.getBlockHash(0)).toHex() !== TESTNET_GENESIS) throw new Error('RPC serves another chain');
  const consts = api.consts.computeChannel;
  const tariff = BigInt(consts.unconsentedReservationTariff.toString());
  const maxBare = BigInt(consts.maxUnconsentedSessionBlocks.toString());
  const turnBlocks = BigInt(turnTimeoutSeconds); // 1 s runtime blocks
  const tailBlocks = turnBlocks + safetyBlocks + closeBlocks;
  const balanceRaw = async () => BigInt(await freeBalance(api, signer.address));
  const startRaw = await balanceRaw();
  const multiplier = BigInt((await api.query.transactionPayment.nextFeeMultiplier()).toString());
  log(`RPC ${new URL(health.endpoint).host}; balance ${rawToFlop(startRaw)} FLOP; fee multiplier ${Number(multiplier / 10n ** 16n) / 100}x (limit ${maxFeeMultiplier}x)`);
  if (multiplier > maxFeeMultiplier * 10n ** 18n) { log('fees are above the limit; not opening'); output('sessions=0'); await api.disconnect(); return; }
  // The deposit may exceed the miner's reservation for the window; maxEscrow only bounds that reservation.
  const deposit = minBig(wanted, startRaw - feeReserve - keepFloor);
  if (deposit < depositMin) { log(`balance ${rawToFlop(startRaw)} FLOP leaves less than ${rawToFlop(depositMin)} FLOP to spend above the ${rawToFlop(keepFloor)} FLOP floor; waiting for the faucet`); output('sessions=0\nwaiting=1'); await api.disconnect(); return; }
  const budget = minBig(maxEscrow, deposit);

  // The work one turn carries: the code slice (bytes / 3.3 tokens) plus history, and a full reply.
  const slices = codeSlices(files, codeChars);
  // A different slice each session, so the miner reviews varied code.
  const code = slices[Math.floor(Math.random() * slices.length)];
  const promptTokens = BigInt(Math.ceil((code.length + historyChars + 800) / 3.3));
  const gnPerToken = BigInt(entry?.['x-flop']?.price_sources?.[0]?.gn_per_prompt_token ?? traits.gn);
  const { attention } = traits;
  const c = BigInt(replyTokens);
  const turnGn = gnPerToken * (promptTokens + c) + ceilDiv(attention * (promptTokens * promptTokens / 2n + c * promptTokens + c * c / 2n), 1000000n);
  log(`code slice ${code.length} chars (${slices.length} slices); about ${promptTokens} prompt tokens, ${turnGn} G_n per turn`);

  // Probe miners: a fresh signed proof (fast, ready, complete identity) and free capacity; plan each one.
  let reader;
  const olderPages = new Map();
  const seen = new Map(JSON.parse(readFileSync(new URL('../src/known-miners.json', import.meta.url), 'utf8')).map((u) => [u, null]));
  const plans = [];
  const scanUntil = Date.now() + scanMinutes * 60000;
  /**
   * Reads a miner's settle record into `p` and judges it; null when the explorer did not answer. A miner found to pay
   * minutes ago is not asked about again: its free place is gone within seconds and the explorer is often down.
   */
  const verdicts = recentVerdicts();
  const checkRecord = async (p, quiet = false) => {
    const before = quiet ? null : verdicts.get(p.miner);
    if (before) { Object.assign(p, before); return { p, pays: true }; }
    const checked = await readRecord(p, quiet);
    if (checked) verdicts.set(p.miner, checked.pays ? { record: p.record, older: p.older, busy: p.busy } : null);
    return checked;
  };
  const readRecord = async (p, quiet) => {
      try {
        const res = await fetch(`${explorer}/api/miners/${p.miner}`, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) return null;
        p.record = settleRecord(await res.json());
        const recent = p.record;
        const maybeBusy = recent.closed < 5 && recent.lastPaidHours <= 1;
        if ((recent.closed >= 5 && recent.ratio >= 0.8 && recent.lastPaidHours <= 6) || maybeBusy) {
          // The newest channels alone mislead: paid ones close within the hour, unpaid ones only when they time out.
          const known = olderPages.get(p.miner);
          const pages = known && Date.now() - known.at < 10 * 60000 ? known.pages : await Promise.all([0, 100, 200, 300, 400].map(async (offset) => {
            for (let i = 0; i < 3; i++) {
              if (i) await sleep(3000);
              const page = await fetch(`${explorer}/api/compute-channels?miner=${p.miner}&limit=100&offset=${offset}`, { signal: AbortSignal.timeout(20000) })
                .then((x) => (x.ok ? x.json() : null)).catch(() => null);
              if (Array.isArray(page?.data)) return page.data;
            }
            return null;
          }));
          if (pages.includes(null)) { log(`not choosing ${p.miner.slice(0, 8)}: its older channels could not be read`); return null; }
          olderPages.set(p.miner, { at: known?.pages === pages ? known.at : Date.now(), pages });
          p.older = olderRecord(pages.flat(), recent.lastPaidHours);
          p.busy = maybeBusy;
          if (maybeBusy || p.older.closed >= 5) p.record = p.older;
        }
        const pays = minerSettles(recent, p.older);
        if (!pays && !quiet) log(`not choosing ${p.miner.slice(0, 8)}: ${p.record.settled} settled, ${p.record.timedOut} timed out of its recent channels, last paid ${p.record.lastPaidHours.toFixed(1)} h ago`);
        return { p, pays };
      } catch { return null; /* explorer slow: skip this one */ }
  };
  // A full look takes ten seconds or more on top of its pause, and free places go within seconds. So the miners that pay
  // are learned every few minutes, and between looks only their room is read, at the newest block, every few seconds.
  const known = new Map();
  const paying = new Map();
  let learning = null;
  let learnedAt = 0;
  const learnPaying = async () => {
    await eachOf([...known], 4, async ([miner, size]) => {
      const checked = await checkRecord({ miner }, true);
      if (checked?.pays) paying.set(miner, size); else if (checked) paying.delete(miner);
    });
    log(`watching the room of ${paying.size} miners that pay, of ${known.size} known`);
  };
  const restUntil = new Map();
  const watched = { asked: 0, failed: 0, most: 0, why: '' };
  /** The paying miners that have places to spare now, waiting up to `ms` for one; empty when none gets any. */
  const waitForRoom = async (ms) => {
    const stopAt = Date.now() + ms;
    for (;;) {
      const hot = [];
      const list = [...paying].filter(([miner]) => (restUntil.get(miner) ?? 0) <= Date.now());
      try {
        // One request for all of them: asking for each in turn made the public RPC stop answering.
        const pallet = api.query.computeChannel;
        const ledgers = list.length ? await (pallet.minerCapacityLedger ?? pallet.minerCapacityReservations).multi(list.map(([miner]) => miner)) : [];
        const block = list.length ? BigInt((await api.rpc.chain.getHeader()).number.toString()) : 0n;
        ledgers.forEach((raw, k) => {
          const [miner, { endpoint, cap, rate }] = list[k];
          const places = placesLeft(raw.isNone ? null : raw.isSome ? raw.unwrap() : raw, block, cap, rate);
          watched.most = Math.max(watched.most, places);
          if (places >= 1 + sparePlaces) hot.push([miner, endpoint]);
        });
        if (list.length) watched.asked++;
      } catch (err) { watched.failed++; watched.why = String(err?.message ?? err).slice(0, 80); /* the next round asks again */ }
      // One that has room but gives no offer must not hold up the others.
      for (const [miner] of hot) restUntil.set(miner, Date.now() + 45000);
      if (hot.length || Date.now() >= stopAt) return hot;
      await sleep(3000);
    }
  };
  let scan = 0;
  let hot = [];
  /** Looks for miners to open with until some are found or the time is up; fills `plans`. Buys nothing. */
  const look = async () => {
  plans.length = 0;
  for (;;) {
  scan++;
  const quick = hot.length > 0;
  if (scan > 1 && !quick) miners = await findMiners().catch((err) => { log(`the miner list could not be read (${String(err.message).slice(0, 80)})`); return []; });
  // The list names only miners with an open offer right now and is often empty. The offer is asked for from the miner
  // itself, so miners seen before are asked too; their signed proof says who they are.
  if (!quick) for (const [miner, endpoint] of miners) seen.set(endpoint.replace(/\/$/, ''), miner);
  miners = quick ? hot : [...seen].map(([endpoint, miner]) => [miner, endpoint]);
  if (quick) log(`room at ${hot.map(([m]) => m.slice(0, 8)).join(', ')}; asking right away`);
  hot = [];
  const why = { unready: 0, full: 0, unfit: 0, silent: 0 };
  await eachOf(miners, 20, async ([named, endpoint]) => {
    let miner = named;
    const t0 = Date.now();
    try {
      const { proof } = await cc.requestSessionInfoProof(endpoint, fetch, AbortSignal.timeout(8000), 2);
      const ms = Date.now() - t0;
      const identity = identityFromProof(proof?.model_identity);
      if (proof?.ready !== true || !identity || Buffer.from(identity.modelHash).toString('hex') !== modelHash.replace(/^0x/, '')) { why.unready++; return; }
      const account = encodeAddress(hexBytes(proof.account_id), 42);
      if (miner && account !== encodeAddress(miner, 42)) { why.unready++; return; }
      miner = account;
      if (avoid.has(miner) || plans.some((p) => p.miner === miner)) return;
      reader ??= Promise.resolve(cc.createLongSessionRuntime({ api, endpoint, miner, turnTimeoutSeconds })).catch((err) => { reader = undefined; throw err; });
      // Room seen at the newest block is not in the finalized one yet.
      const cap = quick ? await cc.readMinerCapacity(api, miner, await api.rpc.chain.getBlockHash()) : await (await reader).capacity(miner);
      // A miner that is full now still tells its size, which the watch between looks needs.
      if (cap?.cap > 0n && cap.rate > 0n) known.set(miner, { endpoint, cap: cap.cap, rate: cap.rate });
      if (!cap?.fits || !(cap.rate > 0n)) { why.full++; return; }
      // assertRoom refuses these before signing, which would end the run; looking on finds a roomier miner sooner.
      if (cap.free / cap.rate < BigInt(1 + sparePlaces)) { why.full++; return; }
      const plan = planFor({ rate: cap.rate, cap: cap.cap ?? null, tariff, budget, turnGn, turnWallBlocks: 30n, maxBlocks: minBig(maxWindowBlocks, maxBare), tailBlocks });
      if (plan && !plans.some((p) => p.miner === miner)) plans.push({ miner, endpoint, ms, room: Number(cap.free / cap.rate), identity, enclaveKey: proof.enclave_key, ...plan });
      else why.unfit++;
    } catch { why.silent++; /* silent or unready miner: skip */ }
  });
  // An opening takes a minute or two to be included. A miner with one place left is often full by then, and the
  // failed opening still costs its fee, so those with places to spare come first.
  plans.splice(0, plans.length, ...rankPlans(plans));
  // Keep only the miners whose recent channels settled. An unread record is no record: when the explorer stays
  // unreadable, buy nothing, since a miner picked blind can refuse the channel and strand its escrow.
  for (let round = 1; ; round++) {
    let read = 0;
    const kept = [];
    const ranked = plans.slice(0, 15);
    await eachOf(ranked, 5, async (p) => {
      const checked = await checkRecord(p);
      if (checked) read++;
      if (checked?.pays) kept.push(p);
    });
    kept.sort((a, b) => ranked.indexOf(a) - ranked.indexOf(b));
    if (read === 0 && plans.length && round < 4 && !paying.size) { log('FLOPScan could not be read; asking again in 20 s'); await new Promise((r) => setTimeout(r, 20000)); continue; }
    if (read === 0 && plans.length) log('FLOPScan could not be read; no miner is chosen without its settle record');
    // The miners with the better record first; the sort keeps the order within each group.
    plans.splice(0, plans.length, ...kept.sort((a, b) => (a.busy ? 1 : 0) - (b.busy ? 1 : 0)));
    break;
  }
  if (plans.length || Date.now() >= scanUntil) break;
  log(`look ${scan}: ${miners.length} miners, ${why.full} full, ${why.unready} not ready, ${why.silent} silent, ${why.unfit} do not fit; watch: ${watched.asked} readings, ${watched.failed} failed${watched.why ? ` (${watched.why})` : ''}, at most ${watched.most} places; looking again`);
  watched.most = 0;
  // Learning once left a run without anyone to watch when the first look met few miners or the explorer was down.
  if (!learning && Date.now() - learnedAt > (paying.size ? 10 : 4) * 60000) {
    learnedAt = Date.now();
    learning = learnPaying().catch((err) => log(`learning who pays failed (${String(err.message).slice(0, 80)})`)).finally(() => { learning = null; });
  }
  hot = await waitForRoom(20000);
  }
  };
  await look();
  for (const p of plans.slice(0, 5)) log(`candidate ${p.miner.slice(0, 8)} ${new URL(p.endpoint).host} ${p.ms}ms room ${p.room} settled ${p.record ? `${p.record.settled}/${p.record.closed}` : '?'} rate ${p.allow} window ${p.window} escrow ${rawToFlop(p.escrow)} FLOP, about ${p.turns} turns, ${p.gn} G_n, ~${rawToFlop(p.gn * voucherPerGn)} voucher`);
  if (!plans.length) { log(`no miner fits a channel of at most ${rawToFlop(budget)} FLOP`); output('sessions=0'); await api.disconnect(); return; }
  // One channel, journaled to disk so a later run can reconcile it.
  // The SDK journal refuses directories that group or others can read.
  for (const d of [stateDir, `${stateDir}/sessions`, `${stateDir}/payers`]) { mkdirSync(d, { recursive: true, mode: 0o700 }); chmodSync(d, 0o700); }
  const submitter = new cc.FlopChainSubmitter(withOpenTip(api, openTip, { log, share: (hex) => passOn(endpoints, hex, { log }) }), signer, true);
  const journal = new cc.FileSpendJournal(`${stateDir}/sessions`, TESTNET_GENESIS, submitter.payer, { payersRoot: `${stateDir}/payers` });
  const debited = async () => {
    await journal.acquire();
    try { await journal.clearTerminal(); return BigInt(journal.budgetDebit()); } finally { await journal.release(); }
  };
  let prior = 0n;
  let opens = 0;
  // The SDK's worst case counts tokens only; the miner's meter adds attention over the context, so add it too
  // (taking the request's bytes as its prompt tokens, an over-count).
  const worstGn = (p, envelope) => {
    const tokens = BigInt(Math.min(context, cc.encodeChatTurnEnvelope(envelope).length));
    const out = BigInt(envelope.max_tokens ?? 0);
    return cc.worstCaseTurnGn(p, context, envelope) + ceilDiv(attention * (tokens * tokens / 2n + out * tokens + out * out / 2n), 1000000n);
  };
  // Verifying a miner buys nothing; one that turned unready since the probe is skipped for the next.
  let chosen, price, runtime, session, quote;
  // The plans read finalized state, minutes before the opening; a miner filled up since then fails the opening
  // on chain and still costs its fee. So the newest block is asked again, last of all right before signing.
  const assertRoom = async (miner) => {
    const now = await cc.readMinerCapacity(api, miner, await api.rpc.chain.getBlockHash());
    if (!now?.fits) throw new Error('the miner filled up since it was planned');
    // An opening waits minutes in the queue, and one that comes too late for the last place still pays its fee: only
    // take a miner that has a place to spare after everyone already waiting.
    const waiting = await queuedOpenings(api, miner).catch(() => (sparePlaces ? 0 : 1));
    const places = now.rate > 0n && now.free !== undefined ? Number(now.free / now.rate) : 1;
    if (places - waiting < 1 + sparePlaces) throw new Error(`the miner has too few free places (${places}, ${waiting} waiting)`);
  };
  let version = cc.CHAT_TURN_VERSION;
  const envelope = (messages, max) => ({ version, model, messages, max_tokens: max });
  const warm = envelope([{ role: 'user', content: language === 'tr' ? 'Merhaba, hazır mısın? Tek kelimeyle yanıt ver.' : 'Hello, are you ready? Answer in one word.' }], 16);
  /** Verifies the next planned miner that has a signed offer to take; false when none is left. Buys nothing. */
  // The SDK turns every refusal to give an offer into "none"; write down what the miner answered.
  const refusedRoom = new Set();
  const offerFetch = (miner) => async (input, init) => {
    const res = await fetch(input, init);
    if (String(input).endsWith('/session/offer')) refusedRoom.delete(miner);
    if (String(input).endsWith('/session/offer') && res.status !== 200) {
      const text = await res.clone().text().catch(() => '');
      if (saysNoRoom(text)) refusedRoom.add(miner);
      log(`${miner.slice(0, 8)} answered the offer request with HTTP ${res.status}: ${text.replace(/\s+/g, ' ').slice(0, 200)}`);
    }
    return res;
  };
  const queue = plans.slice(0, 15);
  const pickNext = async () => {
  chosen = undefined;
  opens = 0;
  prior = await debited();
  // Before verifying: a miner's signed proof expires within about a minute. The SDK signs on heads up to 16 s old, and
  // waiting for a much fresher one took 15 to 70 s, in which the free places went to others.
  if (!(await waitFreshHead(api, { log, maxLagMs: 11000 }))) log('the finalized head is still behind; trying anyway');
  while (queue.length) {
    const plan = queue.shift();
    try {
      session = undefined;
      await assertRoom(plan.miner);
      price = (() => { try { if (!entry) throw new Error('no catalog'); return cc.directModelFromCatalog(entry, plan.miner).price; } catch { return { prompt: { num: gnPerToken, scale: 1n }, completion: { num: gnPerToken, scale: 1n } }; } })();
      runtime = await cc.createLongSessionRuntime({ api, endpoint: plan.endpoint, miner: plan.miner, turnTimeoutSeconds, indexerUrl: directory, fetchImpl: offerFetch(plan.miner) });
      // Without an offer the SDK would open anyway, and the miner may then refuse to serve the paid channel: with no
      // price for such an opening it refuses to buy one, also when the offer is gone by the time of signing.
      // Offers are listed for everyone, and the second to use one pays the fee for nothing: leave out those already
      // in the transaction queue, and take the rest in random order.
      const { offers, requestOffer } = runtime;
      const unclaimed = async (list) => {
        const taken = await queuedOfferNonces(api).catch(() => new Set());
        return list.filter(({ offer }) => !taken.has(String(offer.nonce))).map((o) => [Math.random(), o]).sort((a, b) => a[0] - b[0]).map(([, o]) => o);
      };
      // The public listing is not used at all: its offers can be stale, so that the miner refuses the paid channel, and
      // others take them first. The miner itself is asked for an offer, on its current terms.
      // The SDK asks once to plan and once more to open. A miner often has no second offer, which loses the opening, so
      // the first is used again while it is fresh; the SDK checks its expiry and that its nonce is unused each time.
      let held = null;
      let given = [];
      runtime = { ...runtime, unconsented: traits.bare ? runtime.unconsented : null, offers: async () => [], requestOffer: async () => {
        const lasting = async (list) => {
          const keep = [];
          for (const o of list) if (await offerOutlivesOpening(api, o.offer.expiry)) keep.push(o);
          return keep;
        };
        if (held && Date.now() - held.at < 60000) {
          const still = await unclaimed(await lasting(held.asked));
          if (still.length) return (given = still);
        }
        given = [];
        const asked = await requestOffer();
        held = asked.length ? { asked, at: Date.now() } : null;
        const listed = new Set((await offers(plan.identity).catch(() => [])).map(({ offer }) => String(offer.nonce)));
        for (const { offer } of asked) log(`${plan.miner.slice(0, 8)} offers ${rawToFlop(offer.minEscrow)} FLOP, ${offer.maxTurns} turns, ${offer.maxDuration} blocks, nonce ${offer.nonce}${listed.has(String(offer.nonce)) ? ', also listed for everyone' : ', not listed'}`);
        const long = await lasting(asked);
        if (asked.length && !long.length) log(`${plan.miner.slice(0, 8)}: its offer runs out too soon to open safely`);
        const free = await unclaimed(long);
        if (!asked.length) log(`${plan.miner.slice(0, 8)} gave no offer`);
        else if (long.length && !free.length) log(`${plan.miner.slice(0, 8)}: its offer is already used by a waiting transaction`);
        else if (asked.every(({ offer }) => offer.maxDuration > BigInt(maxOfferSeconds))) log(`${plan.miner.slice(0, 8)}: its offer lasts longer than ${maxOfferSeconds} blocks`);
        return (given = free);
      } };
      runtime = patientRuntime(runtime, { throughDrops: (what, fn) => throughDrops(api, what, fn, 4 * 60000), log, sleep });
      session = await cc.LongSession.open({
        api, submitter, journal, miner: plan.miner, endpoint: plan.endpoint, modelIdentity: plan.identity,
        windowSeconds: Number(plan.window), maxLockSeconds: maxOfferSeconds, minOfferWindowSeconds: Number(minWindowBlocks),
        maxTurns: Math.min(maxTurnsWanted, runtime.maxSettlementTurns), turnTimeoutSeconds,
        maxChannelPlanck: deposit, ...(traits.bare ? { minChannelPlanck: depositMin } : {}), topUpPlanck: 'required',
        budgetPlanck: prior + deposit, maxFeeMultiplierRaw: maxFeeMultiplier * 10n ** 18n,
        worstCaseTurnGn: (envelope) => worstGn(price, envelope),
        enclaveKey: hexBytes(plan.enclaveKey), runtime,
        beforeSpend: async (kind) => {
          if (dry) throw new Error('dry run: nothing is bought');
          if (refusedRoom.has(plan.miner)) throw new Error('the miner says it has no room');
          if (kind !== 'open' || opens > 0) throw new Error(`refusing ${kind}: one channel per run, no top-ups`);
          const m = BigInt((await api.query.transactionPayment.nextFeeMultiplier()).toString());
          if (m > maxFeeMultiplier * 10n ** 18n) throw new Error(`fees rose to ${Number(m / 10n ** 16n) / 100}x`);
          await assertRoom(plan.miner);
          for (const { offer } of given) if (!(await offerOutlivesOpening(api, offer.expiry))) throw new Error('the offer runs out too soon to open safely');
          opens++;
        },
      });
      quote = await session.previewTurn(warm);
      if (!traits.bare && !/WithOffer|WithProfiledOffer/.test(quote?.method ?? '')) throw new Error('no signed offer from it right now');
      // Small channels can open without an offer, but not on a miner that just said its places are taken: on 2 Jan that
      // opening failed on chain and cost its fee.
      if (refusedRoom.has(plan.miner)) throw new Error('the miner says it has no room');
      chosen = plan;
      return true;
    } catch (err) {
      log(`skipping ${plan.miner.slice(0, 8)} (${new URL(plan.endpoint).host}): ${String(err.message).slice(0, 120)}`);
      await session?.close().catch(() => {});
    }
  }
  return false;
  };
  let picked = await pickNext();
  // Free places go within seconds. When all found miners filled up, look again here: a new run needs minutes to start.
  while (!picked && Date.now() < scanUntil) {
    log('every miner found was lost before signing; looking again');
    hot = await waitForRoom(5000);
    await look();
    queue.push(...plans.slice(0, 15));
    picked = await pickNext();
  }
  if (!picked) { log('no candidate miner verified; nothing was bought'); output('sessions=0'); await api.disconnect(); return; }
  log(`verified ${chosen.miner} (${new URL(chosen.endpoint).host})`);
  const structured = await (async () => {
    try {
      const at = await api.at(await api.rpc.chain.getFinalizedHead());
      const arch = await at.query.modelRegistry.modelArchHashes(chosen.identity.modelHash);
      return arch?.isSome === true && (await at.query.meteringVerifier.hybridProfiles(arch.unwrap()))?.isSome === true;
    } catch { return false; }
  })();
  version = structured ? cc.STRUCTURED_CHAT_TURN_VERSION : cc.CHAT_TURN_VERSION;
  warm.version = version;
  const system = SYSTEM[language] ?? SYSTEM.en;
  const questions = QUESTIONS[language] ?? QUESTIONS.en;

  if (dry) {
    log(`dry run: opening would call ${quote?.method} with ${quote ? rawToFlop(quote.amount) : '?'} FLOP escrow on ${chosen.miner}`);
    const first = envelope(turnMessages({ system, code, first: { question: questions[0] }, pairs: [], question: null, historyBudget: historyChars }), replyTokens);
    log(`dry run: a full turn is ${cc.encodeChatTurnEnvelope(first).length} bytes, worst case ${worstGn(price, first)} G_n`);
    await session.close().catch((e) => log(`close: ${e.message}`));
    output('sessions=0');
    await api.disconnect();
    return;
  }

  // Turns: the warm-up opens the channel; then the code with question 1, then follow-ups on the same code.
  let channelId = null;
  let agg = 0n;
  let turns = 0;
  let lastGn = turnGn;
  const pairs = [];
  let first = { question: questions[0] };
  const report = [];
  const view = async () => (await runtime.channel(hexBytes(channelId)));
  const allowOf = (ch) => (ch.snapshotCap === null || ch.currentCap === null ? 0n : minBig(ch.snapshotCap, ch.currentCap));
  /** Waits until the channel could settle `gn` G_n; false when the window has no room for it. */
  const waitFor = async (gn, forClose = false) => {
    for (;;) {
      const { block, channel: ch } = await view();
      if (!ch || ch.state !== 'Open') return false;
      const allow = allowOf(ch);
      if (allow <= 0n) { log('the miner shows no live capacity; waiting'); await sleep(30000); continue; }
      const end = ch.openedAt + ch.maxDuration;
      const readyAt = ch.authoredOpenedAt + ceilDiv(gn, allow);
      if (readyAt > end - (forClose ? 20n : closeBlocks)) return false;
      if (!forClose && block > end - turnBlocks - safetyBlocks) return false;
      if (block >= readyAt) return true;
      await sleep(Math.min(60000, Number(readyAt - block) * 1200));
    }
  };
  let runId = `${chosen.miner.slice(0, 8)}-${Date.now()}`;
  const send = async (k, env) => {
    for (let tries = 1; ; tries++) {
      try {
        // The same id on a repeat: a turn the miner already answered replays from the journal instead of paying twice.
        const r = await throughDrops(api, `turn ${k}`, async () => {
          try { return await session.turn(env, { requestId: `${runId}-${k}` }); } catch (err) {
            // The SDK has given the channel up: another turn would only try to buy a second one. After a failure on the
            // way, the turns verified so far can still be closed with the miner, who then posts their settlement.
            const live = session.live;
            if (!live?.retire) throw err;
            if (failedInTransit(err, isTransientRpc)) live.noCooperative = false;
            throw Object.assign(new Error('turn failed; closing with the turns done so far'), { cause: err });
          }
        });
        channelId ??= r.channelId;
        const gn = BigInt(r.receipt.gN);
        agg += gn; turns++; lastGn = gn > lastGn ? gn : lastGn;
        return cleanReply(new TextDecoder().decode(cc.decodeTextTurnOutput(r.receipt.output)));
      } catch (err) {
        if (!(err instanceof cc.MinerTurnRejectedError) || tries >= 5) throw err;
        log(`miner did not take turn ${k} (${String(err.reason).slice(0, 100)}); retrying in 60 s`);
        await sleep(60000);
      }
    }
  };
  let ended = 'turns done';
  let refused = false;
  let escrow = quote.amount;
  try {
    // About every second opening waits in the full queue until its 64 blocks are over. That costs nothing, so the
    // next miner is tried at once, but only when the wallet and the journal both show that nothing was opened.
    let hello;
    for (let attempt = 1, burnt = 0; ; attempt++) {
      const before = await throughDrops(api, 'balance', balanceRaw);
      log(`opening on ${chosen.miner} (${new URL(chosen.endpoint).host}): ${quote.method}, deposit ${rawToFlop(quote.amount)} FLOP`);
      try { hello = await withPatientFinality(() => send(0, warm)); break; } catch (err) {
        const message = String(err.message);
        if (/OfferNonceUsed/.test(message)) burnt++;
        if (channelId || attempt >= maxOpenTries || burnt >= 1 || !/outcome unconfirmed|Refusing to sign a spend|OfferNonceUsed|no unconsented open constants|filled up since|too few free places|runs out too soon/.test(message)) throw err;
        log(`not opened (${message.slice(0, 110)})`);
        const done = await session.close();
        const gone = before - await throughDrops(api, 'balance', balanceRaw);
        if (done.unresolved.length || gone >= quote.amount) throw err;
        if (!(await pickNext())) throw new Error('no other miner has an offer to take now');
        runId = `${chosen.miner.slice(0, 8)}-${Date.now()}`;
      }
    }
    escrow = quote.amount;
    log(`channel ${channelId} open; warm-up reply: ${hello.slice(0, 60) || '-'}`);
    output(`stuck=${channelId}`);
    escrow = session.live?.escrow ?? escrow;
    const channelTurns = Math.min(maxTurnsWanted, runtime.maxSettlementTurns, session.live?.maxTurns ?? 20);
    log(`the channel holds ${rawToFlop(escrow)} FLOP and takes ${channelTurns} turns`);
    const turnsUntil = Date.now() + maxTurnMinutes * 60000;
    for (let k = 1; k < channelTurns; k++) {
      if (Date.now() > turnsUntil) { ended = 'time for turns used up'; break; }
      if (!(await throughDrops(api, 'pace', () => waitFor(agg + lastGn)))) { ended = 'window full'; break; }
      const question = k === 1 ? null : questions[(k - 1) % questions.length];
      const msgs = turnMessages({ system, code, first, pairs, question, historyBudget: historyChars });
      const t0 = Date.now();
      const answer = await send(k, envelope(msgs, replyTokens));
      if (k === 1) first = { question: questions[0], answer }; else pairs.push({ question, answer });
      report.push(`**${k === 1 ? questions[0] : question}**\n\n${answer}\n`);
      log(`turn ${k}: ${lastGn} G_n max, total ${agg} G_n (~${rawToFlop(minBig(agg * voucherPerGn, escrow))} voucher), ${Math.round((Date.now() - t0) / 1000)} s`);
    }
  } catch (err) {
    ended = `stopped: ${String(err.message).slice(0, 900)}${err.cause ? ` (${String(err.cause.message).slice(0, 200)})` : ''}`;
    log(ended);
    // The miner's rule, not bad luck: every further opening would lose its fee and lock its deposit too.
    refused = /without an offer from this miner/.test(`${err.message} ${err.cause?.message ?? ''}`);
  }
  // The close settles only what the channel's pace allows by now, so wait for it first.
  if (channelId) {
    log(`waiting until the channel can settle ${agg} G_n`);
    await throughDrops(api, 'close wait', () => waitFor(agg, true)).catch((e) => log(`close wait: ${e.message}`));
  }
  let closed;
  if (session) try { closed = await throughDrops(api, 'close', () => session.close()); log(`closed: debited ${rawToFlop(closed.debited)} FLOP; unresolved ${closed.unresolved.length}`); }
  catch (err) {
    log(`cooperative close failed (${String(err.message).slice(0, 160)}); reconciling`);
    try { closed = await session.recover(); } catch (e) { log(`recover: ${e.message}`); }
  }
  // A cooperative close hands the claim to the miner, who posts it. Watch the chain: only a channel that left the
  // Open state paid the miner (and earns the voucher); one still open is left for the timeout refund.
  let settled = false;
  if (channelId) {
    const stopAt = Date.now() + Number(env('SETTLE_WAIT_MINUTES', '20')) * 60000;
    while (Date.now() < stopAt) {
      const ch = await throughDrops(api, 'settle check', () => view()).then((v) => v.channel).catch(() => undefined);
      if (ch === null || (ch && ch.state !== 'Open')) { settled = true; break; }
      await sleep(30000);
    }
    log(settled ? `the miner settled channel ${channelId} on chain` : `the miner has not settled channel ${channelId} yet; it stays for the timeout refund`);
    if (settled) output('stuck=');
  }
  await sleep(20000);
  const endRaw = await balanceRaw().catch(() => startRaw);
  // Settled: the escrow (the reservation floor) went to the miner. Not settled: it counts as lost until refunded.
  const paidFlop = settled ? Number(rawToFlop(escrow)) : 0;
  const loss = runLoss(Number(rawToFlop(startRaw)), Number(rawToFlop(endRaw)), paidFlop);
  try { mkdirSync(dirname(ledgerFile), { recursive: true }); writeFileSync(ledgerFile, JSON.stringify({ day, loss: ledger.loss + loss })); } catch {}
  const voucher = settled ? rawToFlop(minBig(agg * voucherPerGn, escrow)) : '0 (not settled yet)';
  log(`done (${ended}): ${turns} turns, ${agg} G_n, about ${voucher} voucher; balance ${rawToFlop(startRaw)} -> ${rawToFlop(endRaw)} FLOP, fee loss ${loss.toFixed(4)} FLOP`);
  output(`sessions=${settled ? 1 : 0}\nremaining=${rawToFlop(endRaw)}${refused ? '\nhalted=1' : ''}`);
  summary(`## Multi-turn review on FLOP\n\n- miner \`${chosen?.miner ?? '-'}\`\n- channel \`${channelId ?? '-'}\`\n- ${turns} turns, ${agg} G_n, about ${voucher} voucher\n- ${ended}\n\n${report.join('\n')}`);
  await api.disconnect();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(() => process.exit(0)).catch((err) => {
    console.error(`[long-spend] ${err.stack ?? err.message}`);
    process.exit(1);
  });
}
