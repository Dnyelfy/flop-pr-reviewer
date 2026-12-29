// Spends nothing, needs no key: which signed opening offers miners give, listed and on request.
import '../src/ua.mjs';
import { computeChannel as cc } from '@flop-labs/sdk';
import { ApiPromise, WsProvider } from '@polkadot/api';
import { fetchOfferRows } from '../src/discover.mjs';
const H = '0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce';
const dir = 'https://flopmesh.com';
const rows = (await fetchOfferRows(dir, { modelHash: H, pages: 5 })).filter((r) => r.offer?.modelHash === H);
const api = await ApiPromise.create({ provider: new WsProvider(['wss://flop-testnet-rpc.publicnode.com', 'wss://flop-testnet-rpc.rubynodes.io'], 2500), noInitWarn: true });
const head = (await api.rpc.chain.getHeader()).number.toNumber();
const F = (x) => Number(BigInt(x)) / 1e18;
const tally = {};
for (const r of rows) { const o = r.offer; const k = `escrow ${F(o.minEscrow)} dur ${o.maxDuration ?? o.sla?.maxDuration} turns ${o.maxTurns ?? o.sla?.maxTurns} fee ${o.feeProfile} https ${/^https/.test(r.endpoint ?? '')} live ${Number(o.expiry) > head}`; tally[k] = (tally[k] ?? 0) + 1; }
console.log('[offer] listed', rows.length, 'head', head);
for (const [k, n] of Object.entries(tally).sort((a, b) => b[1] - a[1]).slice(0, 40)) console.log('[offer]', n, k);
if (rows[0]) console.log('[offer] sample', JSON.stringify(rows[0]).slice(0, 1500));
const miners = [...new Map(rows.filter((r) => /^https/.test(r.endpoint ?? '')).map((r) => [r.offer.miner, r.endpoint])).entries()].slice(0, 45);
await Promise.all(miners.map(async ([miner, endpoint]) => {
  try {
    const rt = await cc.createLongSessionRuntime({ api, endpoint, miner, turnTimeoutSeconds: 300 });
    const cap = await rt.capacity(miner).catch(() => null);
    const got = await rt.requestOffer();
    const raw = got.length ? null : await fetch(`${endpoint}/session/offer`, { method: 'POST', signal: AbortSignal.timeout(10000) }).then(async (r) => `${r.status} ${(await r.text()).slice(0, 160)}`).catch((e) => e.message);
    console.log('[offer] ask', miner.slice(0, 8), new URL(endpoint).host, 'fits', cap?.fits, 'rate', String(cap?.rate), got.length ? got.map(({ offer: o }) => `escrow ${F(o.minEscrow)} dur ${o.maxDuration} turns ${o.maxTurns} fee ${o.feeProfile} left ${Number(o.expiry) - head}`).join(' | ') : raw);
  } catch (e) { console.log('[offer] ask', miner.slice(0, 8), e.message.slice(0, 120)); }
}));
process.exit(0);
