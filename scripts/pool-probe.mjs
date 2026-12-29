import '../src/ua.mjs';
import { ApiPromise, WsProvider } from '@polkadot/api';
const urls = ['wss://flop-testnet-rpc.publicnode.com', 'wss://flop-testnet-rpc.rubynodes.io', 'wss://testnet.flop.network'];
const F = 1e18;
await Promise.all(urls.map(async (u) => {
  const out = [];
  try {
    const api = await Promise.race([ApiPromise.create({ provider: new WsProvider(u, 2500), noInitWarn: true }), new Promise((_, n) => setTimeout(() => n(new Error('no connection')), 45000))]);
    for (let round = 0; round < 3; round++) {
      const line = {};
      const t = async (k, f) => { try { line[k] = await Promise.race([f(), new Promise((_, n) => setTimeout(() => n(new Error('slow')), 20000))]); } catch (e) { line[k] = `ERR ${String(e.message).slice(0, 90)}`; } };
      await t('health', async () => (await api.rpc.system.health()).toJSON());
      await t('best', async () => (await api.rpc.chain.getHeader()).number.toNumber());
      await t('fin', async () => (await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toNumber());
      await t('lag', async () => Date.now() - Number((await api.query.timestamp.now()).toString()));
      await t('pending', async () => { const p = await api.rpc.author.pendingExtrinsics(); const o = p.filter((x) => x.method.section === 'computeChannel' && x.method.method.startsWith('open')); const tips = o.map((x) => Number(x.tip.toString()) / F).sort((a, b) => a - b); return { all: p.length, opens: o.length, tips: [0, 0.25, 0.5, 0.75, 0.9, 1].map((q) => tips[Math.min(tips.length - 1, Math.floor(q * tips.length))]) }; });
      await t('block', async () => { const h = await api.rpc.chain.getBlockHash(); const b = await api.rpc.chain.getBlock(h); const w = (await (await api.at(h)).query.system.blockWeight()).toJSON(); const o = b.block.extrinsics.filter((x) => x.method.section === 'computeChannel' && x.method.method.startsWith('open')); return { n: b.block.extrinsics.length, bytes: b.block.encodedLength, w, tips: o.map((x) => Number(x.tip.toString()) / F).sort((a, b) => a - b), eras: o.slice(0, 5).map((x) => x.era.toHuman()) }; });
      out.push(line);
      await new Promise((r) => setTimeout(r, 6000));
    }
    if (u.includes('publicnode')) console.log('LIMITS', JSON.stringify(api.consts.system.blockWeights.toJSON()), JSON.stringify(api.consts.system.blockLength.toJSON()));
  } catch (e) { out.push(e.message); }
  for (const l of out) console.log('PROBE', u, JSON.stringify(l));
}));
process.exit(0);
