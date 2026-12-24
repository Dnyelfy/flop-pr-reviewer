// One paid session per faucet grant: the faucet refills after a small finalized miner payment, so sessions
// beyond the first since the last grant cost more than they bring back.

const raw = (v) => BigInt(String(v ?? 0).replace(/,/g, '') || 0);

/** Time (ms) of the newest faucet grant to the wallet: a batch by someone else that pays it at least 5 FLOP. */
export function lastGrantAt(txs, wallet) {
  let at = 0;
  for (const tx of txs) {
    if (!tx.success || tx.sender === wallet || !/^batch/.test(tx.method ?? '')) continue;
    const calls = Array.isArray(tx.params?.[0]) ? tx.params[0] : [];
    if (calls.some((c) => c.args?.dest?.Id === wallet && raw(c.args.value) >= 5n * 10n ** 18n)) at = Math.max(at, tx.timestamp);
  }
  return at;
}

/** Raw FLOP paid to miners by channels that settled after `since`. */
export function paidSince(channels, since) {
  return channels.filter((c) => c.status === 'settled' && c.updatedAt > since).reduce((sum, c) => sum + raw(c.minerPaid), 0n);
}

/** Reads the explorer and says whether the wallet already paid enough since its last grant. Throws when unreadable. */
export async function refillEarned(explorer, wallet, needed, fetchImpl = fetch) {
  const get = async (path) => {
    const res = await fetchImpl(`${explorer}/api/${path}`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`explorer answered ${res.status}`);
    return res.json();
  };
  const txs = await get(`accounts/${wallet}/transactions?limit=50`);
  const listed = (await get(`compute-channels?agent=${wallet}&limit=20`))?.data;
  if (!Array.isArray(txs) || !txs.length || !Array.isArray(listed)) throw new Error('explorer answered without data');
  const since = lastGrantAt(txs, wallet);
  const details = [];
  for (const c of listed) if (c.status === 'settled' && c.updatedAt > since) details.push(await get(`compute-channels/${c.channelId}`));
  const paid = paidSince(details, since);
  return { since, paid, earned: paid >= needed };
}
