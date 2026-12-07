// Where a session can be bought. FLOP's official mailbox signs offers but lists no endpoints;
// community directories add the miner's https endpoint. Every offer is verified again by the
// SDK before any payment, so a directory can only point at a miner, never change its terms.

const URL_KEYS = ['endpoint', 'minerEndpoint', 'miner_endpoint', 'sessionEndpoint', 'session_endpoint', 'url'];
const RAW_PER_FLOP = 10n ** 18n;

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

/**
 * Rows -> unique [{ miner, endpoint, modelHash, minEscrow }], cheapest first.
 * Skips own addresses, rows marked not routable, other models and offers above maxEscrow.
 */
export function candidatesFromRows(rows, { exclude = [], model, modelHash, maxEscrow } = {}) {
  const byMiner = new Map();
  for (const row of rows) {
    const miner = row?.offer?.miner;
    const endpoint = endpointOf(row);
    if (typeof miner !== 'string' || !endpoint || exclude.includes(miner) || row.routable === false) continue;
    if (model && row.model_slug && row.model_slug !== model) continue;
    if (modelHash && String(row.offer.modelHash).toLowerCase() !== modelHash.toLowerCase()) continue;
    let minEscrow;
    try { minEscrow = BigInt(row.offer.minEscrow); } catch { continue; }
    if (maxEscrow !== undefined && minEscrow > maxEscrow) continue;
    const prev = byMiner.get(miner);
    if (!prev || minEscrow < prev.minEscrow) byMiner.set(miner, { miner, endpoint, modelHash: row.offer.modelHash, minEscrow });
  }
  return [...byMiner.values()].sort((a, b) => (a.minEscrow < b.minEscrow ? -1 : a.minEscrow > b.minEscrow ? 1 : 0));
}

export async function fetchOfferRows(indexerUrl, { modelHash, minExpiry, pages = 1 } = {}) {
  const rows = [];
  for (let page = 0; page < pages; page++) {
    const params = new URLSearchParams({ limit: '100', offset: String(page * 100) });
    if (modelHash) params.set('model', modelHash);
    if (minExpiry) params.set('minExpiry', String(minExpiry));
    const res = await fetch(`${indexerUrl.replace(/\/$/, '')}/api/session-offers?${params}`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`offer feed ${indexerUrl} HTTP ${res.status}`);
    const body = await res.json();
    if (!Array.isArray(body?.data)) throw new Error(`offer feed ${indexerUrl} has no data array`);
    rows.push(...body.data);
    if (body.data.length < 100) break;
  }
  return rows;
}

/** The model's registered hash from the gateway catalog. */
export async function modelHashOf(gatewayUrl, model) {
  const res = await fetch(`${gatewayUrl.replace(/\/$/, '')}/models`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`model catalog HTTP ${res.status}`);
  const entry = (await res.json()).data?.find((m) => m.id === model);
  if (!entry) throw new Error(`model ${model} is not in the testnet catalog`);
  return entry['x-flop'].model_hash;
}

/**
 * Ask a "pick" directory (one miner chosen for the current load) for a session of `flop` FLOP.
 * Expected answer: { miner, endpoint, max_flop, network_open_fee_flop_now? }.
 */
export async function pickMiner(pickUrl, model, flop) {
  const url = `${pickUrl}?${new URLSearchParams({ model, flop: String(flop) })}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || typeof body.miner !== 'string' || typeof body.endpoint !== 'string' || !/^https:\/\//.test(body.endpoint)) {
    throw new Error(`pick ${res.status}: ${body.message || body.note || 'no miner offered'}`);
  }
  return {
    miner: body.miner,
    endpoint: body.endpoint.replace(/\/$/, ''),
    maxFlop: Number(body.max_flop),
    openFeeFlop: body.network_open_fee_flop_now === undefined ? undefined : Number(body.network_open_fee_flop_now),
  };
}

export const flopFloatToRaw = (f) => (BigInt(Math.round(Number(f) * 1e6)) * RAW_PER_FLOP) / 1_000_000n;
