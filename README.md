# FLOP PR Reviewer

A GitHub Action that reviews pull requests with an open model running on
[FLOP Network](https://flop.network) testnet. Every review is one paid, verified
inference session: the action opens a channel with an independent miner,
checks the signed receipt, settles, and posts the review as a PR comment.

> Unofficial. Not affiliated with Flop Labs. Testnet only: test FLOP has no value.

## How it works

1. Reads the PR diff, skipping lock files, binaries and build output, and caps its size.
2. Finds a miner: pinned `FLOP_MINERS` first, then miner-signed offers that a community feed ([FLOPMesh](https://flopmesh.com)) lists with endpoints (FLOP's own mailbox signs offers but lists no endpoints). Only signed offers are taken (`via: "offer"`), verified again by the SDK (`@flop-labs/sdk@0.16.0`), and the escrow never exceeds `max-flop`.
3. Checks that the wallet holds the escrow plus `fee-reserve` (opening a channel can cost 2 FLOP or more since the 4 December runtime upgrade); otherwise it spends nothing and leaves a warning.
4. Sends one chat turn (`qwen/qwen3-14b` by default), verifies the receipt, and settles.
5. Writes or updates a single comment on the PR with the review and the session details (miner, channel, FLOP paid, settle tx).

If a session fails **after** its channel is open, the action stops and prints the
channel ID instead of trying another miner, so escrow is never locked twice.

## Setup

1. **Agent wallet.** Two options:
   - **Your Technocore DID (recommended if you have one).** The identity file from
     [technocore-did-kit](https://github.com/Dnyelfy/technocore-did-kit) (`{"ed25519_seed_hex": …}`)
     is already a FLOP account: the same Ed25519 seed is the `did:key` and the wallet. No new key needed.
     Note that this links your public DID to the address that pays for reviews.
   - **A new key** from the official CLI (Node 22+):
     ```bash
     npx --yes --package @flop-labs/cli@0.11.0 flop keys generate --out agent-key.json --password-env FLOP_KEY_PASSWORD
     ```
2. **Fund it from the testnet faucet** (first claim 1 FLOP; later claims 10 FLOP once the previous grant paid an independent miner; max 10 FLOP per rolling 24 h).
   The official CLI needs a keystore, so convert a DID file first (locally, nothing is sent):
   ```bash
   npm ci
   FLOP_KEY_PASSWORD='choose-a-password' node scripts/did-to-keystore.mjs technocore-identity-xxxx.json agent-key.json
   ```
   Then claim:
   ```bash
   npx --yes --package @flop-labs/cli@0.11.0 flop --network testnet --keystore agent-key.json --password-env FLOP_KEY_PASSWORD faucet request
   ```
   The wallet also needs a small balance for transaction fees on top of the escrow.
3. **Repository secrets:** `FLOP_KEYSTORE` = the full contents of the DID identity file **or** of `agent-key.json`; `FLOP_KEY_PASSWORD` = the keystore password (not needed for a DID file).
4. **Optional repository variable** `FLOP_MINERS`. Left unset, the action picks miners that publish signed offers on the testnet mailbox (never your own address). To pin miners, list one independent miner per line, `<address> <https endpoint>`. Find miners and verify their endpoints with [signed-offer discovery](https://docs.flop.network/docs/send-to-specific-miner). Do **not** list a miner you operate: self-paid work earns nothing.
5. Copy [`examples/flop-review.yml`](examples/flop-review.yml) to `.github/workflows/` and replace `OWNER`.

**Check everything first:** Actions → *FLOP setup* → *Run workflow*. It claims the faucet and shows your DID, address, balance and the miners it can pay. It also runs every two hours on its own, because the testnet faucet is often busy; a refused claim costs nothing.

Test without spending anything: set `dry-run: 'true'` and the action only prints the prompt.

## Inputs

| input | default | |
|---|---|---|
| `flop-keystore` / `flop-key-password` | | DID identity file or encrypted keystore, and its password (secrets) |
| `miners` | | `<address> <endpoint>` per line, or JSON |
| `model` | `qwen/qwen3-14b` | most miners serve it |
| `max-flop` | `5` | escrow ceiling per review; cooperative close pays all of it |
| `fee-reserve` | `2.5` | FLOP kept for the open fee |
| `max-tokens` | `700` | the 60 s turn deadline still applies |
| `max-diff-chars` | `14000` | diff text sent to the model |
| `language` | `tr` | `tr` or `en` |
| `review-drafts` | `false` | |
| `dry-run` | `false` | print the prompt, spend nothing |
| `rpc` / `indexer-url` | testnet | `wss://testnet.flop.network`, `https://mailbox.testnet.flop.network` |

## Local run

```bash
npm ci
GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo PR_NUMBER=1 DRY_RUN=true node src/index.mjs
npm test
```

## Türkçe

Bu Action, pull request'leri FLOP Network testnetindeki bağımsız bir miner'a
ödeme yaparak açık bir modelle inceler ve sonucu PR'a yorum olarak yazar. Her
inceleme tamamlanmış, doğrulanmış bir çıkarım oturumudur. Kurulum için yukarıdaki
adımları izleyin. technocore-did-kit ile oluşturduğunuz DID dosyası doğrudan cüzdan olarak kullanılabilir. Kendi miner'ınızı listeye eklemeyin, aksi hâlde yapılan iş sayılmaz.

## Security

- Use a dedicated agent wallet holding only test FLOP. Never your main key.
- Forked PRs get no secrets; the example workflow skips them.
- Pin the action to a commit SHA in other repositories.

MIT License.
