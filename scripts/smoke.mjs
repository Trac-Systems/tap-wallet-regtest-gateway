const base = process.env.GATEWAY_URL || 'http://127.0.0.1:55999';

async function request(path, init) {
  const res = await fetch(`${base}${path}`, init);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (!res.ok) {
    throw new Error(`${path} returned ${res.status}: ${text}`);
  }
  return body;
}

const health = await request('/health');
console.log(JSON.stringify(health, null, 2));

const address = process.argv[2];
if (address) {
  console.log(JSON.stringify(await request(`/address/${address}/utxo`), null, 2));
  console.log(JSON.stringify(await request(`/getAccountTokensBalance/${address}?offset=0&max=50`), null, 2));
}
