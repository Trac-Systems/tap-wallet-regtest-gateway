# TAP Wallet Regtest Gateway

Local adapter used by the TAP Wallet `REGTEST` network. It presents the wallet's
existing electrs, mempool, tap-reader, ord-preview, and inscriber endpoint shapes
while forwarding to the local regtest `bitcoind` and `ord-tap` instance.

Default endpoint:

```sh
npm start
```

The wallet regtest gateway URL should be:

```txt
http://127.0.0.1:55999
```

Debug-only helpers:

```sh
curl -X POST http://127.0.0.1:55999/debug/fund-btc \
  -H 'content-type: application/json' \
  -d '{"address":"bcrt1...","amountBtc":"1"}'

curl -X POST http://127.0.0.1:55999/debug/fund-tap \
  -H 'content-type: application/json' \
  -d '{"address":"bcrt1...","ticker":"tap","amount":"1000"}'
```
