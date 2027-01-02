// The SDK gives a whole channel up when anything fails inside a turn: it is then never closed with the miner, so the
// miner cannot post the settlement and the fee, the deposit's lock and the voucher are lost. Most of those failures are
// a chain read or an acknowledgement that hit a dropped socket or a gateway error for a moment. Both are safe to repeat.
const GATEWAY = /\/session\/(turn|ack|checkpoint) → 5\d\d/;
const NETWORK = /fetch failed|socket hang up|ECONNRESET|ETIMEDOUT|EAI_AGAIN|other side closed/i;

// Right after an opening the miner may not have seen the channel on chain yet and then turns its owner away. Nothing
// has been asked of it at that point, so connecting again is safe, and giving up would lose the fee and lock the deposit.
const NOT_SEEN_YET = /\/session\/(info|open) → (401|403|404|409|425|429|5\d\d)/;

/** Repeats an acknowledgement after a 5xx or a network error. It is the same signed statement, which the miner accepts twice. */
async function repeat(what, fn, { log, sleep, tries = 6, again = GATEWAY }) {
  for (let n = 1; ; n++) {
    try { return await fn(); } catch (err) {
      const m = String(err?.message ?? err);
      if (n >= tries || !(again.test(m) || NETWORK.test(m))) throw err;
      log(`${what} did not reach the miner (${m.slice(0, 90)}); sending it again`);
      await sleep(Math.min(3000 * 2 ** (n - 1), 20000));
    }
  }
}

/** The runtime with chain reads that outlast a dropped socket and acknowledgements that outlast a gateway error. */
export function patientRuntime(runtime, { throughDrops, log, sleep }) {
  return {
    ...runtime,
    channel: (id) => throughDrops('channel read', () => runtime.channel(id)),
    async connect(...args) {
      const transport = await repeat('the connection', () => runtime.connect(...args), { log, sleep, tries: 10, again: NOT_SEEN_YET });
      for (const name of ['recordAck', 'recordCheckpoint']) {
        const send = transport[name]?.bind(transport);
        if (send) transport[name] = (value) => repeat(name === 'recordAck' ? 'the acknowledgement' : 'the checkpoint', () => send(value), { log, sleep });
      }
      return transport;
    },
  };
}

/** True when a turn failed on the way (gateway, network, timeout), not because the miner's receipt or tariff was wrong. */
export function failedInTransit(err, isTransientRpc) {
  const m = String(err?.message ?? err);
  return err?.kind === 'TurnTimeout' || GATEWAY.test(m) || NETWORK.test(m) || isTransientRpc(err);
}
