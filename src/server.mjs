import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const env = loadEnv(path.join(root, '.env'));

const port = numberEnv('PORT', 55999);
const bitcoinDir = resolvePath(envString('BITCOIN_DATADIR', '../marketplace/.local-bitcoin'));
const rpcPort = envString('BITCOIN_RPC_PORT', '18443');
const ordBin = resolvePath(envString('ORD_BIN', '../ord-tap/target/debug/ord'));
const ordDataDir = resolvePath(envString('ORD_DATA_DIR', '../marketplace/.local-ord-index'));
const ordPort = envString('ORD_PORT', '55179');
const orderDbFile = resolvePath(envString('ORDER_DB', '.orders.json'));
const payloadDir = resolvePath(envString('PAYLOAD_DIR', '.payloads'));
const defaultOrderFeeSats = numberEnv('DEFAULT_ORDER_FEE_SATS', 1000);
const ordUrl = `http://127.0.0.1:${ordPort}`;

let scanQueue = Promise.resolve();
const txHeightCache = new Map();

const tapProxyPrefixes = [
  '/getDeployment/',
  '/getAccountTokensBalance/',
  '/getAccountTransferListLength/',
  '/getAccountTransferList/',
  '/getAccountMintListLength/',
  '/getAccountMintList/',
  '/getDmtMintWalletHistoricListLength/',
  '/getDmtMintWalletHistoricList/',
  '/getAccountAuthListLength/',
  '/getAccountAuthList/',
  '/getAuthCancelled/',
  '/getMintTokensLeft/',
];

const previewProxyPrefixes = ['/content/', '/inscription/', '/preview/'];

const server = http.createServer(async (req, res) => {
  setCors(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = decodeURIComponent(url.pathname);

    if (req.method === 'GET' && pathname === '/health') {
      await handleHealth(res);
      return;
    }

    if (req.method === 'GET' && (pathname === '/api/v1/fees/recommended' || pathname === '/v1/fees/recommended')) {
      sendJson(res, 200, {
        fastestFee: 1,
        halfHourFee: 1,
        hourFee: 1,
        economyFee: 1,
        minimumFee: 1,
      });
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/address/') && pathname.endsWith('/utxo')) {
      const address = pathname.slice('/address/'.length, -'/utxo'.length);
      await handleAddressUtxos(address, res);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/tx/') && pathname.endsWith('/hex')) {
      const txid = pathname.slice('/tx/'.length, -'/hex'.length);
      await handleRawTx(txid, res);
      return;
    }

    if (req.method === 'POST' && pathname === '/tx') {
      await handleBroadcast(req, res);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/api/address/') && pathname.endsWith('/txs')) {
      sendJson(res, 200, []);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/v1/indexer/address/') && pathname.endsWith('/inscription-utxo-data')) {
      const address = pathname.slice('/v1/indexer/address/'.length, -'/inscription-utxo-data'.length);
      await handleInscriptionUtxos(address, url, res);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/inscription/')) {
      const inscriptionId = pathname.slice('/inscription/'.length);
      if (await handleInscriptionInfo(inscriptionId, res)) return;
    }

    if (req.method === 'POST' && pathname === '/v1/inscribe/order/texts') {
      await handleCreateTextOrder(req, res);
      return;
    }

    if (req.method === 'POST' && pathname === '/v1/inscribe/order/tapTransfer') {
      await handleCreateTapTransferOrder(req, res);
      return;
    }

    if (req.method === 'POST' && pathname.startsWith('/v1/inscribe/order/paid/')) {
      await handlePaidOrder(pathname.split('/').pop(), res);
      return;
    }

    if (req.method === 'POST' && pathname.startsWith('/v1/inscribe/order/tapping/')) {
      await mineBlocks(1);
      await updateOrd();
      const orderId = pathname.split('/').pop();
      const order = await reconcileOrderTappingStatus(orderId);
      sendJson(res, 200, { ok: true, data: order });
      return;
    }

    if (req.method === 'POST' && pathname.startsWith('/v1/inscribe/order/cancel/')) {
      await mutateOrder(pathname.split('/').pop(), { status: -1 });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/v1/inscribe/order/readyToTap/')) {
      const address = pathname.slice('/v1/inscribe/order/readyToTap/'.length);
      await handleReadyToTap(address, url.searchParams.get('orderType'), res);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/v1/inscribe/order/authority/')) {
      const address = pathname.slice('/v1/inscribe/order/authority/'.length);
      await handleAuthorityOrders(address, res);
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/v1/inscribe/order/cancelAuthority/')) {
      sendJson(res, 200, { ok: true, data: null });
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/v1/inscribe/order/unats/')) {
      sendJson(res, 200, { ok: true, data: { scriptInscription: null } });
      return;
    }

    if (req.method === 'GET' && pathname.startsWith('/v1/inscribe/order/')) {
      const order = await getOrder(pathname.split('/').pop());
      if (!order) {
        sendJson(res, 404, { ok: false, error: 'Order not found.' });
        return;
      }
      sendJson(res, 200, { ok: true, data: order });
      return;
    }

    if (req.method === 'POST' && pathname === '/debug/fund-btc') {
      await handleFundBtc(req, res);
      return;
    }

    if (req.method === 'POST' && pathname === '/debug/fund-tap') {
      await handleFundTap(req, res);
      return;
    }

    if (req.method === 'POST' && pathname === '/debug/inscribe') {
      await handleDebugInscribe(req, res);
      return;
    }

    if (req.method === 'POST' && pathname === '/debug/mine') {
      await handleDebugMine(req, res);
      return;
    }

    if (req.method === 'GET' && tapProxyPrefixes.some((prefix) => pathname.startsWith(prefix))) {
      await proxyOrdTap(`${pathname}${url.search}`, res);
      return;
    }

    if (req.method === 'GET' && previewProxyPrefixes.some((prefix) => pathname.startsWith(prefix))) {
      await proxyOrd(`${pathname}${url.search}`, res);
      return;
    }

    sendJson(res, 404, { ok: false, error: `No regtest gateway route for ${req.method} ${pathname}` });
  } catch (err) {
    sendError(res, 500, err);
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[tap-wallet-regtest-gateway] listening on http://127.0.0.1:${port}`);
  console.log(`[tap-wallet-regtest-gateway] bitcoind datadir: ${bitcoinDir}`);
  console.log(`[tap-wallet-regtest-gateway] ord: ${ordUrl}`);
});

async function handleHealth(res) {
  const [heightRaw, walletsRaw, ordHeight] = await Promise.all([
    bitcoinCli(['getblockcount']).catch((err) => `error:${formatError(err)}`),
    bitcoinCli(['listwallets']).catch((err) => `error:${formatError(err)}`),
    fetch(`${ordUrl}/blockheight`).then((r) => r.text()).catch((err) => `error:${formatError(err)}`),
  ]);
  sendJson(res, 200, {
    ok: true,
    bitcoin: {
      height: parseMaybeNumber(heightRaw),
      wallets: parseJson(walletsRaw) ?? walletsRaw,
    },
    ord: {
      url: ordUrl,
      height: parseMaybeNumber(ordHeight),
    },
  });
}

async function handleAddressUtxos(address, res) {
  assertRegtestAddress(address);
  const scan = await scanAddress(address);
  const mempoolSpentOutpoints = await getMempoolSpentOutpoints();
  const unspents = Array.isArray(scan?.unspents) ? scan.unspents : [];
  const spendableUnspents = unspents.filter((utxo) => (
    !mempoolSpentOutpoints.has(`${String(utxo.txid)}:${Number(utxo.vout)}`)
  ));
  for (const utxo of spendableUnspents) {
    if (utxo?.txid && Number.isFinite(Number(utxo?.height))) {
      txHeightCache.set(String(utxo.txid), Number(utxo.height));
    }
  }
  sendJson(res, 200, spendableUnspents.map((utxo) => ({
    txid: String(utxo.txid),
    vout: Number(utxo.vout),
    value: btcToSats(utxo.amount),
    status: {
      confirmed: true,
      block_height: Number(utxo.height || scan.height || 0),
    },
  })));
}

async function getMempoolSpentOutpoints() {
  const txids = parseJson(await bitcoinCli(['getrawmempool']).catch(() => '[]'));
  const spent = new Set();
  if (!Array.isArray(txids) || txids.length === 0) return spent;

  await Promise.all(txids.map(async (txid) => {
    const tx = parseJson(await bitcoinCli(['getrawtransaction', String(txid), 'true']).catch(() => 'null'));
    if (!tx || !Array.isArray(tx.vin)) return;
    for (const input of tx.vin) {
      if (input?.txid == null || input?.vout == null) continue;
      spent.add(`${String(input.txid)}:${Number(input.vout)}`);
    }
  }));
  return spent;
}

async function handleRawTx(txid, res) {
  if (!/^[0-9a-f]{64}$/i.test(txid)) throw new Error('Invalid txid.');
  let raw;
  try {
    raw = await bitcoinCli(['getrawtransaction', txid]);
  } catch (err) {
    const height = txHeightCache.get(txid);
    if (!height) throw err;
    const blockHash = (await bitcoinCli(['getblockhash', String(height)])).trim();
    raw = await bitcoinCli(['getrawtransaction', txid, 'false', blockHash]);
  }
  sendText(res, 200, raw.trim());
}

async function handleInscriptionUtxos(address, url, res) {
  assertRegtestAddress(address);
  const cursor = Math.max(0, Number(url.searchParams.get('cursor') || '0') || 0);
  const size = Math.max(1, Math.min(200, Number(url.searchParams.get('size') || '200') || 200));
  const orders = await readOrders();
  const rows = [];
  for (const order of orders) {
    for (const file of order.files || []) {
      if (file.receiver !== address || !file.inscriptionId) continue;
      const location = order.location || inscriptionIdToFallbackLocation(file.inscriptionId);
      if (!location) continue;
      const [txid, voutRaw] = String(location).split(':');
      const vout = Number(voutRaw);
      if (!/^[0-9a-f]{64}$/i.test(txid) || !Number.isInteger(vout)) continue;
      const txout = parseJson(await bitcoinCli(['gettxout', txid, String(vout), 'true']).catch(() => 'null'));
      if (!txout?.value) continue;
      rows.push({
        txid,
        vout,
        satoshi: btcToSats(txout.value),
        scriptType: '',
        scriptPk: String(txout.scriptPubKey?.hex || ''),
        codeType: 0,
        address,
        height: Number(txout.confirmations || 0) > 0 ? 1 : 0,
        idx: rows.length,
        isOpInRBF: false,
        isSpent: false,
        inscriptions: [{
          inscriptionNumber: 0,
          inscriptionId: file.inscriptionId,
          offset: 0,
          moved: false,
          sequence: 0,
          isCursed: false,
          isVindicate: false,
          isBRC20: false,
        }],
      });
    }
  }
  sendJson(res, 200, {
    code: 0,
    msg: 'ok',
    data: {
      total: rows.length,
      cursor,
      utxo: rows.slice(cursor, cursor + size),
    },
  });
}

async function handleInscriptionInfo(inscriptionId, res) {
  if (!/^[0-9a-f]{64}i\d+$/i.test(inscriptionId)) return false;
  const orders = await readOrders();
  for (const order of orders) {
    for (const file of order.files || []) {
      if (file.inscriptionId !== inscriptionId) continue;
      const location = order.location || inscriptionIdToFallbackLocation(inscriptionId);
      if (!location) return false;
      const [txid, voutRaw, offsetRaw = '0'] = String(location).split(':');
      const vout = Number(voutRaw);
      const offset = Number(offsetRaw);
      const txout = parseJson(await bitcoinCli(['gettxout', txid, String(vout), 'true']).catch(() => 'null'));
      const value = txout?.value ? btcToSats(txout.value) : Number(order.postage || 0);
      sendJson(res, 200, {
        address: file.receiver,
        charms: [],
        child_count: 0,
        children: [],
        content_length: Buffer.byteLength(String(file.filename || ''), 'utf8'),
        content_type: 'application/json',
        effective_content_type: 'application/json',
        fee: Number(order.raw?.total_fees || 0),
        height: Number(txout?.confirmations || 0) > 0 ? 1 : 0,
        id: inscriptionId,
        next: '',
        number: 0,
        parents: [],
        previous: '',
        rune: '',
        sat: '',
        satpoint: location,
        timestamp: Date.parse(order.updatedAt || order.createdAt || new Date().toISOString()),
        value,
        metaprotocol: 'tap',
      });
      return true;
    }
  }
  return false;
}

async function handleBroadcast(req, res) {
  const rawTx = (await readTextBody(req)).trim();
  if (!/^[0-9a-f]+$/i.test(rawTx) || rawTx.length % 2 !== 0) {
    throw new Error('Broadcast body must be raw transaction hex.');
  }
  const txid = rawTransactionTxid(rawTx);
  try {
    const sent = (await bitcoinCli(['sendrawtransaction', rawTx])).trim();
    sendText(res, 200, sent || txid);
    return;
  } catch (err) {
    if (isAlreadyAcceptedTransactionError(err)) {
      sendText(res, 200, txid);
      return;
    }
    throw err;
  }
}

function rawTransactionTxid(rawTx) {
  const first = crypto.createHash('sha256').update(Buffer.from(rawTx, 'hex')).digest();
  return crypto.createHash('sha256').update(first).digest().reverse().toString('hex');
}

function isAlreadyAcceptedTransactionError(err) {
  const message = formatError(err);
  return message.includes('Transaction outputs already in utxo set') ||
    message.includes('txn-already-known') ||
    message.includes('already in block chain');
}

async function handleCreateTextOrder(req, res) {
  const body = await readJsonBody(req);
  const data = Array.isArray(body.data) ? body.data[0] : null;
  const contentText = String(data?.text ?? '');
  const receiver = String(data?.receiver ?? body.connectedAddress ?? '');
  if (!contentText) throw new Error('Missing text inscription content.');
  assertRegtestAddress(receiver);
  const order = await createOrder({
    type: String(body.orderType ?? 'TEXT'),
    connectedAddress: String(body.connectedAddress ?? receiver),
    receiver,
    contentText,
    feeRate: positiveInteger(body.feeRate, 1),
    postage: positiveInteger(body.postage, 546),
    inscriptionAuthority: body.inscriptionAuthority ? String(body.inscriptionAuthority) : undefined,
  });
  sendJson(res, 200, { ok: true, data: order });
}

async function handleCreateTapTransferOrder(req, res) {
  const body = await readJsonBody(req);
  const receiver = String(body.receiver ?? body.connectedAddress ?? '');
  assertRegtestAddress(receiver);
  const content = {
    p: 'tap',
    op: 'token-transfer',
    tick: String(body.ticker ?? '').trim().toLowerCase(),
    amt: String(body.amount ?? ''),
    ...(body.data ? { dta: parseJson(String(body.data)) ?? String(body.data) } : {}),
  };
  const order = await createOrder({
    type: 'TAP_TRANSFER',
    connectedAddress: String(body.connectedAddress ?? receiver),
    receiver,
    contentText: JSON.stringify(content),
    feeRate: positiveInteger(body.feeRate, 1),
    postage: positiveInteger(body.postage, 546),
  });
  sendJson(res, 200, { ok: true, data: order });
}

async function handlePaidOrder(orderId, res) {
  const order = await getOrder(orderId);
  if (!order) {
    sendJson(res, 404, { ok: false, error: 'Order not found.' });
    return;
  }
  if (!order.files?.[0]?.inscriptionId) {
    const content = parseJson(order.files[0].filename);
    if (!content || typeof content !== 'object') throw new Error('Order content is not a JSON TAP payload.');
    const result = await inscribeLocalPayload(order.files[0].receiver, content, `${order.type.toLowerCase()}-${order.id}`);
    order.files[0].inscriptionId = result.inscriptionId || '';
    order.files[0].txId = result.inscriptionId ? result.inscriptionId.split('i')[0] : '';
    order.location = result.location;
    order.raw = result.raw;
  }
  order.status = 1;
  order.tappingStatus = 2;
  order.tapStatus = 2;
  order.updatedAt = new Date().toISOString();
  await upsertOrder(order);
  sendJson(res, 200, { ok: true, data: order });
}

async function handleReadyToTap(address, orderType, res) {
  assertRegtestAddress(address);
  const orders = await reconcileAuthorityOrders(address);
  const list = orders.filter((order) => {
    if (order.status < 1 || order.tappingStatus >= 4) return false;
    if (orderType && order.type !== orderType) return false;
    return order.connectedAddress === address || order.files?.some((file) => file.receiver === address);
  }).sort(newestOrderFirst);
  sendJson(res, 200, { ok: true, data: list });
}

async function handleAuthorityOrders(address, res) {
  assertRegtestAddress(address);
  const orders = await reconcileAuthorityOrders(address);
  const list = orders.filter((order) => {
    if (order.status < 1 || !order.files?.[0]?.inscriptionId) return false;
    if (order.type !== 'AUTHORITY') return false;
    return order.connectedAddress === address || order.files?.some((file) => file.receiver === address);
  }).sort(newestOrderFirst);
  sendJson(res, 200, { ok: true, data: list });
}

function newestOrderFirst(a, b) {
  const bTime = Date.parse(b.updatedAt || b.createdAt || '');
  const aTime = Date.parse(a.updatedAt || a.createdAt || '');
  return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0);
}

async function reconcileOrderTappingStatus(orderId) {
  const order = await getOrder(orderId);
  if (!order) return null;
  if (order.type !== 'AUTHORITY') {
    await mutateOrder(orderId, { tappingStatus: 4, tapStatus: 4 });
    return await getOrder(orderId);
  }
  const activeAuthorityIds = await getActiveAuthorityIds(order.connectedAddress);
  const inscriptionId = order.files?.[0]?.inscriptionId;
  const nextStatus = inscriptionId && activeAuthorityIds.has(inscriptionId) ? 4 : 2;
  await mutateOrder(orderId, { tappingStatus: nextStatus, tapStatus: nextStatus });
  return await getOrder(orderId);
}

async function reconcileAuthorityOrders(address) {
  const activeAuthorityIds = await getActiveAuthorityIds(address);
  const orders = await readOrders();
  let changed = false;
  for (const order of orders) {
    if (order.type !== 'AUTHORITY' || order.status < 1) continue;
    if (order.connectedAddress !== address && !order.files?.some((file) => file.receiver === address)) continue;
    const inscriptionId = order.files?.[0]?.inscriptionId;
    if (!inscriptionId) continue;
    const isActive = activeAuthorityIds.has(inscriptionId);
    if (isActive && order.tappingStatus !== 4) {
      order.tappingStatus = 4;
      order.tapStatus = 4;
      changed = true;
    }
    if (!isActive && order.tappingStatus >= 4) {
      order.tappingStatus = 2;
      order.tapStatus = 2;
      changed = true;
    }
  }
  if (changed) await writeOrders(orders);
  return orders;
}

async function getActiveAuthorityIds(address) {
  const activeIds = new Set();
  try {
    const lengthResponse = await fetch(`${ordUrl}/r/tap/getAccountAuthListLength/${encodeURIComponent(address)}`);
    const lengthData = await lengthResponse.json();
    const total = Number(lengthData?.result ?? 0);
    for (let offset = 0; offset < total; offset += 25) {
      const listResponse = await fetch(`${ordUrl}/r/tap/getAccountAuthList/${encodeURIComponent(address)}/${offset}/25`);
      const listData = await listResponse.json();
      const rows = Array.isArray(listData?.result) ? listData.result : [];
      for (const row of rows) {
        const inscriptionId = String(row?.ins ?? '').trim();
        if (inscriptionId) activeIds.add(inscriptionId);
      }
    }
  } catch (err) {
    console.warn('[tap-wallet-regtest-gateway] authority status reconciliation failed:', formatError(err));
  }
  return activeIds;
}

async function handleFundBtc(req, res) {
  const body = await readJsonBody(req);
  const address = String(body.address ?? '');
  assertRegtestAddress(address);
  const amountBtc = String(body.amountBtc ?? '1');
  await ensureBitcoinWalletLoaded('miner');
  const txid = (await bitcoinCli(['sendtoaddress', address, amountBtc], 'miner')).trim();
  await mineBlocks(1);
  await updateOrd();
  sendJson(res, 200, { ok: true, txid, address, amountBtc });
}

async function handleFundTap(req, res) {
  const body = await readJsonBody(req);
  const address = String(body.address ?? '');
  const ticker = String(body.ticker ?? 'tap').trim().toLowerCase();
  const amount = String(body.amount ?? '1000');
  assertRegtestAddress(address);
  if (!/^[a-z0-9._-]{1,32}$/i.test(ticker)) throw new Error('Invalid ticker.');
  if (!isPositiveDecimal(amount)) throw new Error('Invalid token amount.');

  let deployInscriptionId;
  try {
    await getTapTokenInfo(ticker);
  } catch {
    const deploy = await inscribeLocalPayload(address, {
      p: 'tap',
      op: 'token-deploy',
      tick: ticker,
      max: '21000000',
      lim: '1000',
      dec: '18',
    }, `${ticker}-deploy`);
    deployInscriptionId = deploy.inscriptionId;
  }

  const mint = await inscribeLocalPayload(address, {
    p: 'tap',
    op: 'token-mint',
    tick: ticker,
    amt: amount,
  }, `${ticker}-mint-${amount}`);
  sendJson(res, 200, {
    ok: true,
    ticker,
    amount,
    deployInscriptionId,
    mintInscriptionId: mint.inscriptionId,
  });
}

async function handleDebugInscribe(req, res) {
  const body = await readJsonBody(req);
  const address = String(body.address ?? '');
  assertRegtestAddress(address);
  if (!body.content || typeof body.content !== 'object') throw new Error('Missing content object.');
  const name = sanitizeName(String(body.name ?? 'debug-inscription'));
  const result = await inscribeLocalPayload(address, body.content, name);
  sendJson(res, 200, { ok: true, ...result });
}

async function handleDebugMine(req, res) {
  const body = await readJsonBody(req).catch(() => ({}));
  const blocks = Math.max(1, Math.min(100, positiveInteger(body.blocks, 1)));
  await mineBlocks(blocks);
  await updateOrd();
  sendJson(res, 200, { ok: true, blocks });
}

async function createOrder({ type, connectedAddress, receiver, contentText, feeRate, postage, inscriptionAuthority }) {
  assertRegtestAddress(receiver);
  await ensureBitcoinWalletLoaded('miner');
  const payAddress = (await bitcoinCli(['getnewaddress', 'tap-wallet-gateway-order', 'bech32m'], 'miner')).trim();
  const now = new Date().toISOString();
  const order = {
    payAddress,
    files: [{
      filename: contentText,
      receiver,
      inscriptionId: '',
      txId: '',
    }],
    type,
    postage,
    feeRate,
    totalFee: defaultOrderFeeSats,
    networkFee: 0,
    serviceFee: 0,
    discountServiceFee: 0,
    sizeToFee: 0,
    connectedAddress,
    rebar: false,
    firstRevealTxSize: 0,
    remainingRevealTxsSize: 0,
    tappingStatus: 0,
    paidAmount: 0,
    requestFrom: 'local-regtest-gateway',
    repeat: '',
    updatedAt: now,
    createdAt: now,
    id: `gw-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
    status: 0,
    tapStatus: 0,
    inscriptionAuthority,
  };
  await upsertOrder(order);
  return order;
}

async function proxyOrdTap(targetPath, res) {
  await proxyHttp(`${ordUrl}/r/tap${targetPath}`, res);
}

async function proxyOrd(targetPath, res) {
  await proxyHttp(`${ordUrl}${targetPath}`, res);
}

async function proxyHttp(target, res) {
  const upstream = await fetch(target);
  const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
  res.statusCode = upstream.status;
  res.setHeader('content-type', contentType);
  res.end(Buffer.from(await upstream.arrayBuffer()));
}

async function getTapTokenInfo(ticker) {
  const response = await fetch(`${ordUrl}/r/tap/getDeployment/${encodeURIComponent(ticker)}`);
  if (!response.ok) throw new Error(`ord-tap deployment returned ${response.status}`);
  const data = await response.json();
  if (!data?.result) throw new Error(`Token ${ticker} is not deployed.`);
  return data.result;
}

async function scanAddress(address) {
  assertRegtestAddress(address);
  const run = () => bitcoinCli(['scantxoutset', 'start', JSON.stringify([`addr(${address})`])]);
  const queued = scanQueue.then(run, run);
  scanQueue = queued.catch(() => undefined).then(() => undefined);
  return parseJson(await queued) || {};
}

async function inscribeLocalPayload(address, content, name) {
  await ensureOrdWalletReady();
  await mkdir(payloadDir, { recursive: true });
  const file = path.join(payloadDir, `${Date.now()}-${sanitizeName(name)}.json`);
  await writeFile(file, `${JSON.stringify(content, null, 2)}\n`);
  const raw = await ord([
    'wallet',
    '--server-url',
    ordUrl,
    'inscribe',
    '--no-backup',
    '--fee-rate',
    '1',
    '--destination',
    address,
    '--file',
    file,
  ]);
  await mineBlocks(1);
  await updateOrd();
  const parsed = parseJson(raw);
  return {
    raw: parsed ?? raw,
    inscriptionId: findInscriptionId(parsed),
    location: findInscriptionLocation(parsed),
  };
}

async function ensureOrdWalletReady() {
  await ensureBitcoinWalletLoaded('miner');
  await ensureOrdWalletExists();
  await ensureBitcoinWalletLoaded('ord');
  if (await hasOrdCardinalOutput()) return;
  const fundingAddress = (await bitcoinCli(['getnewaddress', 'ord-cardinal-funding', 'bech32m'], 'ord')).trim();
  await bitcoinCli(['sendtoaddress', fundingAddress, '5'], 'miner');
  await mineBlocks(1);
  await updateOrd();
  if (!(await hasOrdCardinalOutput())) throw new Error('Local ord wallet still has no cardinal UTXO after funding.');
}

async function ensureOrdWalletExists() {
  const walletDir = parseJson(await bitcoinCli(['listwalletdir']));
  if (walletDir?.wallets?.some((wallet) => wallet.name === 'ord')) return;
  await ord(['wallet', 'create']).catch((err) => {
    const msg = formatError(err).toLowerCase();
    if (!msg.includes('already exists') && !msg.includes('database already exists')) throw err;
  });
}

async function ensureBitcoinWalletLoaded(wallet) {
  const loaded = parseJson(await bitcoinCli(['listwallets']));
  if (Array.isArray(loaded) && loaded.includes(wallet)) return;
  await bitcoinCli(['loadwallet', wallet]).catch(async (err) => {
    const msg = formatError(err).toLowerCase();
    if (msg.includes('already loaded')) return;
    if (msg.includes('wallet file not found') || msg.includes('path does not exist')) {
      await bitcoinCli(['createwallet', wallet, 'false', 'false', '', 'false', 'true', 'false']);
      return;
    }
    throw err;
  });
}

async function hasOrdCardinalOutput() {
  const raw = await ord([
    'wallet',
    '--server-url',
    ordUrl,
    'outputs',
  ]).catch(() => '[]');
  const outputs = parseJson(raw);
  return Array.isArray(outputs) && outputs.length > 0;
}

async function mineBlocks(blocks) {
  await ensureBitcoinWalletLoaded('miner');
  const address = (await bitcoinCli(['getnewaddress', 'miner', 'bech32m'], 'miner')).trim();
  await bitcoinCli(['generatetoaddress', String(blocks), address], 'miner');
}

async function updateOrd() {
  await fetch(`${ordUrl}/update`).catch(() => undefined);
}

async function ord(args) {
  return exec(ordBin, [
    '--integration-test',
    '--regtest',
    '--bitcoin-rpc-url',
    `http://127.0.0.1:${rpcPort}`,
    '--cookie-file',
    path.join(bitcoinDir, 'regtest', '.cookie'),
    '--data-dir',
    ordDataDir,
    ...args,
  ]);
}

async function bitcoinCli(args, wallet = '') {
  return exec('bitcoin-cli', [
    '-regtest',
    `-datadir=${bitcoinDir}`,
    `-rpcport=${rpcPort}`,
    ...(wallet ? [`-rpcwallet=${wallet}`] : []),
    ...args,
  ]);
}

async function exec(command, args) {
  const { stdout } = await execFileAsync(command, args, { maxBuffer: 1024 * 1024 * 20 });
  return stdout;
}

async function readOrders() {
  try {
    const data = JSON.parse(await readFile(orderDbFile, 'utf8'));
    return Array.isArray(data.orders) ? data.orders : [];
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
}

async function writeOrders(orders) {
  await mkdir(path.dirname(orderDbFile), { recursive: true });
  await writeFile(orderDbFile, `${JSON.stringify({ orders }, null, 2)}\n`, { mode: 0o600 });
}

async function getOrder(id) {
  if (!id) return null;
  return (await readOrders()).find((order) => order.id === id) || null;
}

async function upsertOrder(order) {
  const orders = await readOrders();
  const index = orders.findIndex((item) => item.id === order.id);
  if (index === -1) orders.push(order);
  else orders[index] = order;
  await writeOrders(orders);
}

async function mutateOrder(id, patch) {
  const order = await getOrder(id);
  if (!order) throw new Error('Order not found.');
  await upsertOrder({ ...order, ...patch, updatedAt: new Date().toISOString() });
}

function loadEnv(file) {
  if (!existsSync(file)) return {};
  const out = {};
  const text = readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    out[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
  return out;
}

function envString(name, fallback) {
  return process.env[name] ?? env[name] ?? fallback;
}

function numberEnv(name, fallback) {
  const raw = Number(envString(name, String(fallback)));
  return Number.isFinite(raw) ? raw : fallback;
}

function resolvePath(value) {
  return path.isAbsolute(value) ? value : path.resolve(root, value);
}

function setCors(req, res) {
  res.setHeader('access-control-allow-origin', req.headers.origin || '*');
  res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type,authorization,x-tap-wallet,x-tap-address,x-tap-signature,x-tap-timestamp');
}

function readTextBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 10_000_000) {
        reject(new Error('Request body too large.'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readTextBody(req);
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error('Invalid JSON body.');
  }
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

function sendText(res, status, body) {
  res.statusCode = status;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.end(body);
}

function sendError(res, status, err) {
  const id = crypto.randomUUID().slice(0, 8);
  console.error(`[tap-wallet-regtest-gateway:${id}]`, err);
  sendJson(res, status, {
    ok: false,
    error: `Regtest gateway request failed. Check gateway logs. Reference ${id}.`,
  });
}

function assertRegtestAddress(address) {
  if (!/^bcrt1[ac-hj-np-z02-9]{8,120}$/i.test(String(address))) {
    throw new Error('Expected a regtest bcrt1 address.');
  }
}

function positiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function isPositiveDecimal(value) {
  return /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(String(value)) && Number(value) > 0;
}

function btcToSats(amount) {
  const [whole, frac = ''] = String(amount).split('.');
  return Number(BigInt(whole || '0') * 100_000_000n + BigInt(frac.padEnd(8, '0').slice(0, 8) || '0'));
}

function sanitizeName(name) {
  return String(name).replace(/[^a-z0-9._-]/gi, '-').slice(0, 80) || 'tap-payload';
}

function parseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseMaybeNumber(raw) {
  const n = Number(String(raw).trim());
  return Number.isFinite(n) ? n : String(raw).trim();
}

function findInscriptionId(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const inscriptions = raw.inscriptions;
  if (!Array.isArray(inscriptions) || inscriptions.length === 0) return undefined;
  const first = inscriptions[0];
  if (typeof first === 'string') return first;
  if (first && typeof first === 'object' && 'id' in first) return String(first.id);
  return undefined;
}

function findInscriptionLocation(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const inscriptions = raw.inscriptions;
  if (!Array.isArray(inscriptions) || inscriptions.length === 0) return undefined;
  const first = inscriptions[0];
  if (first && typeof first === 'object' && 'location' in first) return String(first.location);
  return undefined;
}

function inscriptionIdToFallbackLocation(inscriptionId) {
  const match = String(inscriptionId).match(/^([0-9a-f]{64})i(\d+)$/i);
  if (!match) return undefined;
  return `${match[1]}:${match[2]}`;
}

function formatError(err) {
  if (err instanceof Error) return err.message;
  return String(err);
}
