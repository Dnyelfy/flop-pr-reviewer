// Adds a tip to channel opens. On a busy Testnet every block fills with opens that tip 0.06-0.15 FLOP, and an
// untipped one waits until it is dropped.

const isGetter = (object, key) => {
  for (let o = object; o; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, key);
    if (d) return typeof d.get === 'function';
  }
  return false;
};

/** `api` with every computeChannel.open* extrinsic signed with `tip` (raw FLOP); everything else is unchanged. */
export function withOpenTip(api, tip) {
  if (!(tip > 0n)) return api;
  const pallet = () => new Proxy(api.tx.computeChannel, {
    get(target, method) {
      const make = target[method];
      if (typeof make !== 'function' || !String(method).startsWith('open')) return make;
      return (...args) => {
        const tx = make(...args);
        const sign = tx.signAsync.bind(tx);
        tx.signAsync = (signer, options) => sign(signer, { ...options, tip: tip.toString() });
        return tx;
      };
    },
  });
  const tx = new Proxy({}, { get: (_, name) => (name === 'computeChannel' ? pallet() : api.tx[name]) });
  return new Proxy({}, {
    get(_, key) {
      if (key === 'tx') return tx;
      const v = api[key];
      // Methods (at, disconnect) need their api; api.rpc and the like are getters whose value carries members.
      return typeof v === 'function' && !isGetter(api, key) ? v.bind(api) : v;
    },
  });
}
