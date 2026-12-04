// Find miners that currently publish signed session offers on the testnet mailbox.
// Offers are verified again by the SDK before any payment; this only builds a candidate list.

const URL_KEYS = ['endpoint', 'minerEndpoint', 'miner_endpoint', 'sessionEndpoint', 'session_endpoint', 'url'];

/** Look for an https endpoint in a row's unsigned annotations (never inside the signed offer). */
export function endpointOf(row) {
  const seen = [row, row?.venue, row?.annotations, row?.meta, row?.miner_info, row?.minerInfo];
  for (const obj of seen) {
    if (!obj || typeof obj !== 'object') continue;
    for (const k of URL_KEYS) {
      const v = obj[k];
      if (typeof v === 'string' && /^https:\/\/[^\s]+$/.test(v)) return v.replace(/\/$/, '');
    }
  }
  return undefined;
}

/** Rows -> unique [{ miner, endpoint, modelHash, minEscrow }], cheapest first, own address excluded. */
export function candidatesFromRows(rows, { exclude = [] } = {}) {
  const byMiner = new Map();
  for (const row of rows) {
    const miner = row?.offer?.miner;
    const endpoint = endpointOf(row);
    if (typeof miner !== 'string' || !endpoint || exclude.includes(miner)) continue;
    let minEscrow;
    try { minEscrow = BigInt(row.offer.minEscrow); } catch { continue; }
    const prev = byMiner.get(miner);
    if (!prev || minEscrow < prev.minEscrow) byMiner.set(miner, { miner, endpoint, modelHash: row.offer.modelHash, minEscrow });
  }
  return [...byMiner.values()].sort((a, b) => (a.minEscrow < b.minEscrow ? -1 : a.minEscrow > b.minEscrow ? 1 : 0));
}

export async function fetchOfferRows(indexerUrl, { modelHash, minExpiry } = {}) {
  const params = new URLSearchParams({ limit: '100' });
  if (modelHash) params.set('model', modelHash);
  if (minExpiry) params.set('minExpiry', String(minExpiry));
  const res = await fetch(`${indexerUrl.replace(/\/$/, '')}/api/session-offers?${params}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`offer mailbox HTTP ${res.status}`);
  const body = await res.json();
  if (!Array.isArray(body?.data)) throw new Error('offer mailbox answer has no data array');
  return body.data;
}
