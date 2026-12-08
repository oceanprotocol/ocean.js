# Add a `SignatureFunction` auth variant so smart accounts can use ocean.js

## Summary

ocean.js authenticates node requests with one of three credential shapes
(`SignerOrAuthTokenOrSignature = string | Signer | CompleteSignature`). **None of them works
for a smart-contract account (ERC-1271)** — e.g. an Alchemy smart account:

- it is **not an ethers `Signer`** (no private key to expose), and even if wrapped as one, the
  `Signer` path keccak-pre-hashes the message, whereas the node verifies a contract signature over
  the **raw** message via `isValidSignature(hashMessage(message), sig)`;
- a **JWT string** is the *output* of auth, not a way to sign;
- a **`CompleteSignature`** is a one-shot precomputed signature — it can't drive a flow that needs
  to sign a freshly-built, nonce/peerId-bound message.

This is exactly why `nodes-dashboard` had to **re-implement** `createAuthToken` /
`signNodeCommand` / `revokeAuthToken` locally instead of calling ocean.js.

This PR adds a fourth variant, **`SignatureFunction`** — a `{ address, signMessage }` object — and
wires it through every authenticated Provider method, giving smart accounts (and any custom signer)
a first-class path. The callback owns its own hashing, so the same abstraction serves both an
ERC-1271 smart account (signs raw) and an EOA (keccak-pre-hashes), which is what lets upstream apps
collapse their two wallet paths behind one interface.

## What changed

### New types — `src/@types/Provider.ts`
```ts
export interface SignatureFunction {
  address: string                                    // the consumer / smart-account address
  signMessage: (message: string) => Promise<string>  // signs the RAW ocean.js request message
  getAddress?: never                                  // forbidden: keeps the type == the runtime guard
}

// used by every authenticated command / data method:
export type SignerOrAuthTokenOrSignatureOrSignatureFunction =
  | SignerOrAuthTokenOrSignature
  | SignatureFunction

// used ONLY by generateAuthToken / invalidateAuthToken (a JWT string / CompleteSignature make no
// sense when MINTING a token):
export type SignerOrSignatureFunction = Signer | SignatureFunction
```
The existing `SignerOrAuthTokenOrSignature` and `CompleteSignature` types are **kept and still
exported** (the new union is a superset).

`getAddress?: never` makes the static type match the runtime discriminator: the guard tells a
`SignatureFunction` from an ethers `Signer` by the **absence** of a `getAddress` method, and the
type forbids one too — so an object that carries `getAddress` is not assignable to
`SignatureFunction` and can't be silently misrouted to the wrong signing path.

`AuthTokenOptions` additionally gains an optional **`chainId`** (see the node-side section below).

### Resolution logic — `src/services/providers/BaseProvider.ts`
- `isSignatureFunction()` — structural type guard. An ethers v6 `Signer` (`Wallet` /
  `JsonRpcSigner`) also exposes a string `address` **and** a `signMessage` method, so the guard
  discriminates on the **absence of `getAddress()`** (every ethers signer has it; a plain
  `{ address, signMessage }` object does not). This keeps a real signer on the keccak-pre-hashing
  `Signer` path and is explicitly tested for both signer shapes.
- `getConsumerAddress()` / `getSignature()` / `getAuthorization()` / `assertAdminSigner()` now
  handle the new variant. For a `SignatureFunction`, `getSignature` passes the **raw**
  `address + nonce + command + issuerPeerId` message to the callback (no keccak) — an ERC-1271
  account signs raw; an EOA-backed callback does its own keccak.
- `signAuthTokenMessage()` — new helper used by the auth-token methods; mirrors the hashing
  contract (SignatureFunction → raw; Signer → `signRequest`).
- Hardening (from review): a `SignatureFunction.address` is validated with `ethers.isAddress` to
  fail fast with a clear client-side error; an empty signature from the callback is rejected rather
  than POSTed; message concatenation is centralized in one `buildRequestMessage()` helper so the
  Signer and SignatureFunction branches can't drift.

### Method signatures — `HttpProvider.ts` / `P2pProvider.ts`
- All authenticated methods widened `SignerOrAuthTokenOrSignature` →
  `SignerOrAuthTokenOrSignatureOrSignatureFunction` (mechanical).
- `generateAuthToken` / `invalidateAuthToken` widened `Signer` → `SignerOrSignatureFunction` and now
  resolve the address via `getConsumerAddress()` and sign via `signAuthTokenMessage()`. The OJ-03
  issuer-identity verification still runs **before** signing for both credential types — the new
  variant cannot skip it.

## Is this a breaking change? No — additive only

It is a **minor / non-breaking** release:

- Every change is a **type widening** (narrower → wider param) plus new additive exports. No symbol
  was renamed or removed; no return type or wire format changed; existing `Signer` / JWT /
  `CompleteSignature` inputs behave identically.
- **`ocean-cli`** passes an ethers `Signer` to `generateAuthToken` / `invalidateAuthToken` — still
  type-checks and behaves identically.
- **`on-mcp`** imports the type **by name** (`SignerOrAuthTokenOrSignature` in `nodeClient.ts`,
  `p2pSchemas.ts`) and threads it through its own wrappers; because that type is retained and the
  ocean.js params only widened, it compiles unchanged. (Renaming the type is what *would* have
  broken it — deliberately avoided.)
- **`nodes-dashboard`** doesn't call ocean.js for these signing flows today (it reimplemented them),
  so nothing breaks; this PR is what lets it migrate (below).
- The only theoretical break is a downstream subclass overriding these methods with a *narrower*
  param — none of the consumers do this.

## Node-side verification (ocean-node) — checked, and the `chainId` requirement

The raw-vs-keccak distinction is **not carried on the wire** — the request body is
`{ address, nonce, signature, … }` with no "EOA vs ERC-1271" flag. I verified against ocean-node's
verifier (`src/components/core/utils/nonceHandler.ts`, `checkSignature`):

- **EOA** ⇒ ECDSA-recover over the keccak-pre-hashed message (`ethers.verifyMessage` on the
  `solidityPackedKeccak256` digest) — matches ocean.js's `Signer` / EOA-callback path. ✅
- **Smart account** ⇒ it **does** accept an ERC-1271 signature, trying both the custom keccak digest
  and **`isValidSignature(hashMessage(message), sig)`** — exactly what a smart account signing the
  raw message produces. ✅ The consumer signature is validated at **mint time** (`authHandler.ts`
  `checkNonce`).

**Required for smart accounts: `chainId`.** On the auth-token path the node **skips the ERC-1271
check entirely unless the request pins a `chainId`** (it can't know which chain the account lives on;
`nonceHandler.ts` "a smart-account token must carry a chainId", plan §18.4). The handler reads
`task.chainId` from the body. ocean.js previously had no way to send it, so this PR adds `chainId` to
`AuthTokenOptions` and to `invalidateAuthToken`, forwarding it (unsigned — it is **not** part of the
signed message, so golden vectors are unaffected) in the create/invalidate request bodies. EOA
tokens are unaffected (no RPC, no chainId needed), and `chainId` is omitted from the body when not
supplied, so existing EOA request bytes are unchanged.

Generic chain-scoped commands (`download`, `initialize`, `compute*`) already carry `chainId` in their
own request bodies, so a smart-account caller is covered there without any change.

Smart accounts must also make a first UserOp to **deploy** before signing (ERC-1271 needs code at the
address) — the same requirement nodes-dashboard already handles. A node-side golden test vector for
an ERC-1271 submission is still worth adding on the ocean-node side.

## Testing

- New `test/unit/SignatureFunction.test.ts` — **30 cases, all passing**, covering: guard
  discrimination (incl. `Wallet` **and** `JsonRpcSigner` rejected; `CompleteSignature`/string/null/
  bare function rejected); the hashing contract (callback gets the raw message, no pre-hash; an
  EOA-style callback reproduces the `Signer` signature byte-for-byte; the `Signer` branch differs
  from a raw `personal_sign`); address validation (invalid/empty rejected before the callback runs);
  callback-rejection propagation; empty-signature rejection; and an **end-to-end**
  `HttpProvider.generateAuthToken` with a `SignatureFunction` (stubbed node round-trips) asserting
  the posted `address`/`nonce`/`signature`, that the callback received the raw scoped message, and
  that `chainId` is forwarded when set and omitted otherwise; plus consistency guards — the signed
  message is built from the caller-captured address (not a mutated `SignatureFunction.address`), and
  `chainId` is snapshotted before signing so mutating the options object mid-sign can't retarget it.
- `npm run type-check` ✅ and `eslint` ✅ clean.
- Reviewed by code-quality, QA, and security passes: no Critical/High/Medium issues; the client-side
  trust model is unchanged (ocean.js asserts nothing — the node is sole authority on signature
  validity), and replay/peerId binding + OJ-03 verification are preserved for the new variant.

> Note: this repo requires Node ≥ 22 (`.nvmrc` = 24) to run the test runner.

## How `nodes-dashboard` will use it

`useOceanAccount()` already exposes everything needed: `account.address` and
`signMessage: SignMessageFn` (`(message: string) => Promise<string>`), where the SCA path signs raw
(ERC-1271) and the EOA path keccak-pre-hashes (its `sign-message.ts`). That is **exactly** the
`SignatureFunction` contract — so building one is a one-liner, and it works unchanged for **both**
account types:

```ts
import { ProviderInstance, type SignatureFunction } from '@oceanprotocol/lib'
import { useOceanAccount } from '@/lib/use-ocean-account'

const { account, signMessage } = useOceanAccount()

// Works for SCA (signMessage signs raw, ERC-1271) and EOA (signMessage keccak-pre-hashes) alike.
const credential: SignatureFunction = { address: account.address!, signMessage }

// Mint / revoke a scoped auth token — no local reimplementation needed.
// Pass chainId for the SCA path so the node runs ERC-1271 validation (harmless for EOAs):
const token = await ProviderInstance.generateAuthToken(credential, nodeUri, {
  validUntil: Date.now() + 60 * 60 * 1000,
  chainId: CHAIN_ID // nodes-dashboard already has this (Base / Sepolia)
})
await ProviderInstance.invalidateAuthToken(credential, token, nodeUri, undefined, CHAIN_ID)

// Methods that AUTHENTICATE a request take the credential itself, e.g. encrypt:
await ProviderInstance.encrypt(data, CHAIN_ID, nodeUri, credential)

// Note: initialize() takes the consumer ADDRESS (a string), not a credential — pass .address:
await ProviderInstance.initialize(did, serviceId, fileIndex, credential.address, nodeUri)
```

This lets `nodes-dashboard` **delete** its local `createAuthToken` / `signNodeCommand` /
`revokeAuthToken` reimplementations in `src/services/nodeService.ts` and call `ProviderInstance`
directly — the EOA path keeps using ethers exactly as before (the EOA-style callback reproduces the
`Signer` branch byte-for-byte; proven in tests), while the smart-account path finally has a
supported route.

Contract reminders for the callback:
- **EOA**: reproduce ocean.js's `signRequest` (keccak256 pre-hash, then `personal_sign`) — which
  `nodes-dashboard`'s `sign-message.ts` already does.
- **Smart account (ERC-1271)**: sign the **raw** message; ensure the account is deployed before
  signing (first UserOp), per the node-side note above.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
