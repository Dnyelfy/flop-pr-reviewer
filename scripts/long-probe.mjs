// Spends nothing: reads which miners serving a model answer with a signed info proof, and their capacity.
// First step of multi-turn sessions (one channel, many turns), to learn the live miners and proof format.
import '../src/ua.mjs';
import { computeChannel as cc } from '@flop-labs/sdk';
import { ApiPromise, WsProvider } from '@polkadot/api';
import { fetchOfferRows } from '../src/discover.mjs';
import { TESTNET_GENESIS, rpcList } from '../src/flop.mjs';

const env = (k, d) => (process.env[k] ?? '').trim() || d;
const model = env('FLOP_MODEL', 'qwen/qwen3-14b');
const rpc = env('FLOP_RPC', 'wss://testnet.flop.network,wss://flop-testnet-rpc.publicnode.com,wss://flop-testnet-rpc.rubynodes.io');
const log = (m) => console.log(`[long-probe] ${m}`);
const show = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x instanceof Uint8Array ? `0x${Buffer.from(x).toString('hex')}` : x));

await cc.ready?.();
const catalog = await cc.fetchCatalog('https://gateway.testnet.flop.network', fetch);
const entry = catalog.find((m) => m.id === model);
if (!entry) throw new Error(`${model} not in catalog`);
const hash = entry['x-flop'].model_hash;
log(`model ${model} hash ${hash} context ${entry.context_length}`);
log(`catalog x-flop keys: ${Object.keys(entry['x-flop']).join(',')}`);
log(`price_sources sample: ${show(entry['x-flop'].price_sources).slice(0, 600)}`);

const rows = (await fetchOfferRows('https://flopmesh.com', { pages: 5 })).filter((r) => r.offer?.modelHash === hash && /^https:\/\//.test(r.endpoint ?? ''));
const miners = [...new Map(rows.map((r) => [r.offer.miner, r])).values()];
log(`${miners.length} miners with offers and endpoints`);

const api = await ApiPromise.create({ provider: new WsProvider(rpcList(rpc)), noInitWarn: true });
log(`consts: basePerTurn ${api.consts.computeChannel?.basePerTurn} maxUnconsentedSessionBlocks ${api.consts.computeChannel?.maxUnconsentedSessionBlocks} tariff ${api.consts.computeChannel?.unconsentedReservationTariff} blockMs ${api.consts.babe?.expectedBlockTime}`);
const rt = await cc.createLongSessionRuntime({ api, endpoint: miners[0]?.endpoint ?? 'https://example.invalid', miner: miners[0]?.offer.miner ?? '', turnTimeoutSeconds: 300 });
let shown = false;
for (const r of miners.slice(0, Number(env('PROBE_MINERS', '15')))) {
  const m = r.offer.miner;
  const t0 = Date.now();
  try {
    const proof = await cc.requestSessionInfoProof(r.endpoint, fetch, AbortSignal.timeout(10000), 2);
    if (!shown) { log(`proof shape: ${show(proof).slice(0, 1500)}`); shown = true; }
    let capacity = null;
    try { capacity = await rt.capacity(m); } catch (e) { capacity = `err ${e.message.slice(0, 80)}`; }
    log(`ok ${m.slice(0, 8)} ${new URL(r.endpoint).host} ${Date.now() - t0}ms escrow ${Number(BigInt(r.offer.minEscrow)) / 1e18} maxTurns ${r.offer.maxTurns} capacity ${show(capacity)}`);
  } catch (e) {
    log(`no ${m.slice(0, 8)} ${new URL(r.endpoint).host}: ${String(e.message).slice(0, 120)}`);
  }
}
log(`genesis ${(await api.rpc.chain.getBlockHash(0)).toHex() === TESTNET_GENESIS ? 'ok' : 'MISMATCH'}`);
await api.disconnect();
process.exit(0);
