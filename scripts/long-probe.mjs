// Read-only: does each RPC accept a signature made with a throwaway key? Nothing is submitted.
import { ApiPromise, WsProvider } from '@polkadot/api';
import { Keyring } from '@polkadot/keyring';
import { randomAsU8a, cryptoWaitReady } from '@polkadot/util-crypto';
await cryptoWaitReady();
const pair = new Keyring({ type: 'ed25519' }).addFromSeed(randomAsU8a(32));
const limit = (p, ms) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('timeout')), ms))]);
await Promise.all(['wss://testnet.flop.network', 'wss://flop-testnet-rpc.publicnode.com', 'wss://flop-testnet-rpc.rubynodes.io'].map(async (url) => {
  const say = (...a) => console.log('PROBE', new URL(url).host, ...a);
  try {
    const api = await limit(ApiPromise.create({ provider: new WsProvider(url, 2500), noInitWarn: true }), 60000);
    for (let i = 0; i < 4; i++) {
      const v = await limit(api.rpc.state.getRuntimeVersion(), 15000);
      const head = await limit(api.rpc.chain.getHeader(), 15000);
      const last = (await limit(api.query.system.lastRuntimeUpgrade(), 15000)).toHuman();
      if (!i) say('node', String(await api.rpc.system.version()), 'genesis', api.genesisHash.toHex().slice(0, 10), 'metadata v', api.runtimeMetadata.version, 'extensions', JSON.stringify(api.registry.signedExtensions));
      say('spec', v.specVersion.toNumber(), 'tx', v.transactionVersion.toNumber(), 'client spec', api.runtimeVersion.specVersion.toNumber(), 'head', head.number.toNumber(), 'last upgrade', JSON.stringify(last));
      for (const [name, opt] of [['mortal', {}], ['immortal', { era: 0 }]]) {
        try {
          const tx = await api.tx.system.remark('0x00').signAsync(pair, { nonce: 0, ...opt });
          const at = (await api.rpc.chain.getHeader()).hash;
          const arg = '0x02' + tx.toHex().slice(2) + at.toHex().slice(2);
          const r = await limit(api.rpc.state.call('TaggedTransactionQueue_validate_transaction', arg), 15000);
          say(name, 'validity', r.toHex().slice(0, 20)); // 0x010001 Payment = signature fine; 0x010004 BadProof
        } catch (e) { say(name, 'error', e.message.slice(0, 160)); }
      }
      await new Promise((r) => setTimeout(r, 4000));
    }
  } catch (e) { say('error', e.message); }
}));
process.exit(0);
