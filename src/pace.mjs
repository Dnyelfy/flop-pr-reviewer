// How much of the faucet's refill is already earned. It pays back 2x the gross spend settled since its last grant,
// up to 100 FLOP per account in 24 hours. Vouchers follow the work done, not the deposit, so once the refill fills
// that cap a session needs no more than its reservation.

const raw = (v) => BigInt(String(v ?? 0).replace(/,/g, '') || 0);

// The testnet faucet's payout account. It pays most grants in batches and some as a single transfer.
export const FAUCET = '5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtw';

/** Time (ms) of the newest faucet grant to the wallet: any payment from the faucet account, or, in case that
 *  account changes, a batch by someone else that pays the wallet at least 5 FLOP. */
export function lastGrantAt(txs, wallet) {
  let at = 0;
  for (const tx of txs) {
    if (!tx.success || tx.sender === wallet) continue;
    if (/^transfer/.test(tx.method ?? '')) {
      if (tx.sender === FAUCET && tx.params?.[0]?.Id === wallet) at = Math.max(at, tx.timestamp);
      continue;
    }
    const calls = /^batch/.test(tx.method ?? '') && Array.isArray(tx.params?.[0]) ? tx.params[0] : [];
    if (calls.some((c) => c.args?.dest?.Id === wallet && raw(c.args.value) >= 5n * 10n ** 18n)) at = Math.max(at, tx.timestamp);
  }
  return at;
}

/** Raw FLOP the faucet account paid the wallet after `since`. */
export function grantedSince(txs, wallet, since) {
  let sum = 0n;
  for (const tx of txs) {
    if (!tx.success || tx.sender !== FAUCET || tx.timestamp <= since) continue;
    if (/^transfer/.test(tx.method ?? '')) { if (tx.params?.[0]?.Id === wallet) sum += raw(tx.params[1]); continue; }
    const calls = /^batch/.test(tx.method ?? '') && Array.isArray(tx.params?.[0]) ? tx.params[0] : [];
    for (const c of calls) if (c.args?.dest?.Id === wallet) sum += raw(c.args.value);
  }
  return sum;
}

/** The deposit for the next session: the large one while its 2x refill still fits the faucet's 24-hour cap. */
export function nextDeposit({ paid, granted, large, small, cap = 100n * 10n ** 18n }) {
  const refill = paid * 100n / 85n * 2n; // miners get 85% of the gross spend
  return granted + refill + small * 2n < cap ? large : small;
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
  const txs = await get(`accounts/${wallet}/transactions?limit=100`);
  const listed = (await get(`compute-channels?agent=${wallet}&limit=20`))?.data;
  if (!Array.isArray(txs) || !txs.length || !Array.isArray(listed)) throw new Error('explorer answered without data');
  const since = lastGrantAt(txs, wallet);
  const details = [];
  for (const c of listed) if (c.status === 'settled' && c.updatedAt > since) details.push(await get(`compute-channels/${c.channelId}`));
  const paid = paidSince(details, since);
  return { since, paid, granted: grantedSince(txs, wallet, Date.now() - 86_400_000), earned: needed > 0n && paid >= needed };
}
