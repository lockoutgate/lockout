# One buy with OffRouter

An owner lists up to three stocks in a sealed lockout account. Gemma can pick one index or skip. Try the same decision yourself on an Anvil fork. Both SDKs check the order. The default is a preview.

## Check a public receipt

Use Node 26, Python 3.11, Anvil 1.7.1, Bash and jq on Linux. Run these commands in this directory.

```sh
npm ci --ignore-scripts
python3.11 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
npm run check
npm test
```

This [public Gemma receipt](https://offrouter.org/v1/private/receipts/rcpt-49d0488163a7becea52fe73f) was served on December 30, 2026 at 00:02:40 UTC. You can check its signature without a model call or a fork.

```sh
node src/cli.ts receipt rcpt-49d0488163a7becea52fe73f
```

`SIGNED_HISTORY` gives the signed service time, the verification time in Unix seconds and the SHA-256 of the receipt document. The receipt must still be available and its signing key must match a fresh attestation. Rotation, expiry or a change to the measured service can stop this check. A receipt alone gives you no authenticated answer or permission to trade.

## Try a choice locally

Start a fresh fork in another terminal. Set `RHC_ARCHIVE` to a read-only IPv4 archive endpoint for Robinhood Chain that can serve block 148185670 and factory logs since block 138319420. The fork needs historical contract state. Stop if your provider cannot supply it.

```sh
anvil --host 127.0.0.1 --port 18545 --accounts 0 --chain-id 4663 \
  --fork-url "${RHC_ARCHIVE:?}" --fork-block-number 148185670 \
  --hardfork cancun --no-storage-caching --quiet
```

The fixture creates a v2 account for a synthetic owner on this fork. It credits test balances, deposits 20 USDG, sets one AAPL candidate and seals the account with the 766,000 LOCKOUT bond. The grant spends 2 USDG, has a minimum of 5476152507637044 share units and expires before the bell. All amounts below use integers. USDG has 6 decimals and shares have 18.

```sh
set -euo pipefail
PORT=18545
ACCOUNT=$(node test/prepare.ts "$PORT" | jq -er .account)
node src/cli.ts inspect "$PORT" "$ACCOUNT"
PLAN=$(node src/cli.ts inspect "$PORT" "$ACCOUNT" | jq -er .plan)
node src/cli.ts local "$PORT" "$ACCOUNT" "$PLAN" 0
node src/cli.ts local "$PORT" "$ACCOUNT" "$PLAN" skip
```

Expect `BUY` with an estimated quantity for index 0 and `SKIP` with no preview for the second command. The sample has only one candidate. A different sealed v2 grant can list indexes 0, 1 and 2 in the owner's order. Check that you recognize the list, size, minimums and times before using its plan.

## Ask Gemma once

Only `live` sends a model request. The following command spends one free demo request if the checks pass. It stays read-only on the fork.

```sh
node src/cli.ts live "$PORT" "$ACCOUNT" "$PLAN"
```

The inference process gets the public stock symbols, pool types and their indexes. It adds a fresh request identifier. It receives no account, amount, signer file, wallet, payment credentials or user prompt. It checks free quota and the sealed `gemma-4-31b` mapping to `google/gemma-4-31b-it`. It sends at most one encrypted POST to `https://offrouter.org/v1/demo/chat`. There is no retry, model switch, payment or plaintext fallback.

The entire reply must be one compact JSON object. Use `{"choice":1}` for index 1 if listed, or `{"choice":"skip"}` to pass. Only listed integer indexes from 0 to 2 are valid. Extra fields, spaces, tool calls, repeated keys and trailing text stop the run. A skipped or rejected response never reaches a scoped preview.

## What the proof covers

A fresh 32-byte challenge binds the workload keys to an up-to-date Intel TDX quote. The verifier checks the report data, keyset digest, expiry, RTMR3 event log and measured compose file before sending a message. The client uses E2EE v2 with X25519 and AES-256-GCM. It opens each answer field with that request's ephemeral key.

The client checks the receipt host, ID, Ed25519 signature, service time, route, model and the stream's completion ID against the signed chat ID. It reconstructs the compact request after decryption with the fixed forwarding options and checks `request.received`. The signed `upstream.verified` event records the gateway's statement about its model server. This client has no independent GPU proof.

**responseReturnedWireBound=false** applies to every result. In an observed 1,265-byte outer SSE response, the bytes differed from the signed `response.returned` hash. The proxy uses a model alias and adds `offrouter.forwarded` and `offrouter.stored` events. Authenticated chunks cannot rule out every omission or truncation. The parser requires a complete choice, a stop frame, both metadata events, one final `[DONE]` and no tail.

The contract takes no inference hash. It cannot certify which model made a decision. One buy restricts the executor to the owner's grant. The account enforces its 21 buy gates independently.

## Execute once on a disposable fork

Restart Anvil with the same command for a new fixture. Use a fresh test key on this fork only. Keep the key and both local records private. The following shell creates the file outside the example and captures just its public address.

```sh
set -euo pipefail
umask 077
PORT=18545
LAB=$(mktemp -d)
export LOCKOUT_EXECUTOR_KEY_FILE="$LAB/executor"
EXECUTOR=$(node --input-type=module <<'JS'
import { writeFileSync } from "node:fs"
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts"
const key = generatePrivateKey()
writeFileSync(process.env.LOCKOUT_EXECUTOR_KEY_FILE, key, { flag: "wx", mode: 0o600 })
console.log(privateKeyToAddress(key))
JS
)
ACCOUNT=$(node test/prepare.ts "$PORT" --executor "$EXECUTOR" | jq -er .account)
node src/cli.ts inspect "$PORT" "$ACCOUNT"
PLAN=$(node src/cli.ts inspect "$PORT" "$ACCOUNT" | jq -er .plan)
LANGUAGE=ts
node src/cli.ts local "$PORT" "$ACCOUNT" "$PLAN" 0 --execute "$LANGUAGE"
```

Choose `ts` for `lockout-sdk@0.1.0` or `python` for `lockout-guard==0.1.0` before the attempt. The same optional `--execute` flag on `live` authorizes one new inference and its selected buy in one run. You cannot import or replay an old answer.

Only a numeric loopback port is accepted. Both clients check the official v2 account, owner, creation event and grant on chain 4663. The coordinator pins the code, session, agent, grant ID, revision, executor, stock order, pools, amount, minimums, expiry and bell. A plan is a local fingerprint of those terms. The two scoped previews must agree. Only the chosen executor gets a fresh executable preview. A change of one share unit stops signing.

During execution a temporary listener on 127.0.0.1 checks the SDK calls for this order. Before the signer accepts its final simulation, the listener checks the latest code and grant again. Only one signed buy matching the executor, delegate and chosen calldata can pass. Use a trusted local machine and a private fork. The account can still change after the final check.

`canBuy` describes the preview. `EXECUTED` reports a confirmed fill. A predicted `HALT_LATCHED` at Gate 05 sends nothing. If the gate trips at inclusion, the account halts and the grant is consumed for zero shares. A reverted transaction rolls back consumption. A preview marked `REVERTED` has no transaction hash.

If you see `UNCONFIRMED`, keep the same executor file and records. Set `TX_HASH` to the returned transaction hash and check only that hash.

```sh
node src/cli.ts confirm "$PORT" "$ACCOUNT" "${TX_HASH:?}" "$LANGUAGE"
```

A stopped check can leave the attempt reserved. Both languages share the reservation under `~/.lockout-one-buy` and the SDK records in `.lockout-guard` beside the key. Never delete records to resend. Once the result is settled, stop the fork, unset `LOCKOUT_EXECUTOR_KEY_FILE` and discard the disposable key directory.
