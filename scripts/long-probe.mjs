// Read-only: prints the faucet's published limits and rules.
const F = 'https://faucet.flop.network';
for (const p of ['/limits', '/chain', '/', '/v1/testnet/agent-claims', '/rules', '/llms.txt']) {
  try { const r = await fetch(F + p, { signal: AbortSignal.timeout(20000) }); const t = await r.text(); console.log(`== ${p} ${r.status}\n${t.slice(0, p === '/' ? 6000 : 5000)}`); } catch (e) { console.log(`== ${p} ${e.message}`); }
}
