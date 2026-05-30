# TAP Wallet Regtest Gateway

`tap-wallet-regtest-gateway` is a local-only adapter for the TAP Wallet
`REGTEST` network setting. It gives the wallet one gateway URL instead of
separate local electrs, mempool, ord preview, inscriber, and TAP REST URLs.

Default wallet gateway URL:

```txt
http://127.0.0.1:55999
```

The gateway is for local regtest development only. It exposes debug funding and
inscription helpers and must not be bound to a public interface.

## What It Proxies

- Bitcoin UTXOs and transaction broadcast through local `bitcoin-cli`.
- Fee estimates with fixed regtest fee values.
- TAP reader-style REST calls through the local `ord-tap` REST surface.
- Ord preview routes such as `/content/...` and `/inscription/...`.
- Tap Wallet inscription order routes used by the wallet UI.
- Debug helpers to mine blocks, fund BTC, mint TAP tokens, and inscribe TAP
  payloads for local tests.

## Requirements

- Node.js 20+
- Bitcoin Core with regtest enabled
- `bitcoin-cli` available on `PATH`
- A local `ord-tap` binary
- A local `ord-tap` HTTP server reachable on the configured port
- A funded local regtest miner wallet, or permission for the gateway to create
  and load local wallets

## Install

```sh
npm install
```

There are no runtime npm dependencies at the moment. The gateway uses Node
built-ins and the local Bitcoin/ord binaries.

## Configure

Copy the example env file and edit paths for your local workspace:

```sh
cp .env.example .env
```

Available settings:

```sh
PORT=55999
BITCOIN_DATADIR=../marketplace/.local-bitcoin
BITCOIN_RPC_PORT=18443
ORD_BIN=../ord-tap/target/debug/ord
ORD_DATA_DIR=../marketplace/.local-ord-index
ORD_PORT=55179
ORDER_DB=.orders.json
PAYLOAD_DIR=.payloads
DEFAULT_ORDER_FEE_SATS=1000
```

Relative paths are resolved from this repository root. Keep `.env`, order DBs,
payload files, logs, and local chain data out of git.

## Run

Start local regtest `bitcoind` and `ord-tap` first, then run:

```sh
npm start
```

Health check:

```sh
curl http://127.0.0.1:55999/health
```

Smoke check:

```sh
npm run smoke
```

Smoke check for a wallet address:

```sh
GATEWAY_URL=http://127.0.0.1:55999 npm run smoke -- bcrt1...
```

## Tap Wallet Setup

In Tap Wallet, select the `REGTEST` network and set the gateway/API URL to:

```txt
http://127.0.0.1:55999
```

The wallet should then use this gateway as its single entry point for regtest
wallet balance reads, UTXO reads, transaction broadcast, inscription order
flows, TAP balance reads, and inscription preview routes.

## Debug Helpers

Mine regtest blocks:

```sh
curl -X POST http://127.0.0.1:55999/debug/mine \
  -H 'content-type: application/json' \
  -d '{"blocks":1}'
```

Fund BTC:

```sh
curl -X POST http://127.0.0.1:55999/debug/fund-btc \
  -H 'content-type: application/json' \
  -d '{"address":"bcrt1...","amountBtc":"1"}'
```

Mint TAP tokens:

```sh
curl -X POST http://127.0.0.1:55999/debug/fund-tap \
  -H 'content-type: application/json' \
  -d '{"address":"bcrt1...","ticker":"tap","amount":"1000"}'
```

Inscribe a raw TAP payload:

```sh
curl -X POST http://127.0.0.1:55999/debug/inscribe \
  -H 'content-type: application/json' \
  -d '{"address":"bcrt1...","name":"tap-payload","content":{"p":"tap","op":"token-mint","tick":"tap","amt":"1"}}'
```

## Useful Routes

- `GET /health`
- `GET /api/v1/fees/recommended`
- `GET /address/:address/utxo`
- `GET /tx/:txid/hex`
- `POST /tx`
- `GET /v1/indexer/address/:address/inscription-utxo-data`
- `POST /v1/inscribe/order/texts`
- `POST /v1/inscribe/order/tapTransfer`
- `POST /v1/inscribe/order/paid/:orderId`
- `POST /v1/inscribe/order/tapping/:orderId`
- `POST /v1/inscribe/order/cancel/:orderId`
- `GET /v1/inscribe/order/readyToTap/:address`
- `GET /v1/inscribe/order/authority/:address`

Selected TAP REST routes are proxied to `ord-tap` under the same route shape
used by the wallet, for example:

```txt
/getDeployment/:ticker
/getAccountTokensBalance/:address
/getAccountTransferList/:address/:offset/:max
/getAccountAuthList/:address/:offset/:max
```

Selected ord preview routes are proxied as well:

```txt
/content/:inscriptionId
/inscription/:inscriptionId
/preview/:inscriptionId
```

## Safety Notes

- The server listens on `127.0.0.1` only.
- Debug routes can mine blocks, create wallets, send BTC, and mint TAP tokens on
  regtest.
- Do not expose this gateway outside a local development machine.
- Do not commit `.env`, local order DBs, payload JSON files, logs, wallet data,
  Bitcoin data directories, or ord data directories.
- Error responses intentionally return a short reference id; details are written
  to local logs/stdout.

## Checks

Syntax check:

```sh
npm run check
```

Smoke check against a running gateway:

```sh
npm run smoke
```
