import test from 'node:test';
import assert from 'node:assert/strict';
import { ProxyClient } from '../src/proxyClient.js';

const cfg = { proxy: { url: 'http://proxy.test', publicUrl: 'http://proxy.test', clientId: 'c' }, app: { publicUrl: 'http://app.test' } };

/** Remplace fetch : réponses successives par chemin, et journal des appels. */
function fauxFetch(reponses) {
  const appels = [];
  const origine = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const chemin = new URL(url).pathname;
    appels.push(`${opts.method} ${chemin}`);
    const status = (reponses[chemin] || []).shift() ?? 200;
    return new Response('<ok/>', { status, headers: { 'content-type': 'text/xml' } });
  };
  return { appels, restaurer: () => { globalThis.fetch = origine; } };
}

test('sendSoap : 401, /refresh puis un seul nouvel essai', async () => {
  const f = fauxFetch({ '/send/desir': [401, 200], '/refresh': [200] });
  try {
    const r = await new ProxyClient(cfg).sendSoap('s1', '/send/desir', '<x/>', 'a');
    assert.equal(r.status, 200);
    assert.equal(r.rafraichi, true);
    assert.deepEqual(f.appels, ['POST /send/desir', 'POST /refresh', 'POST /send/desir']);
  } finally { f.restaurer(); }
});

test('sendSoap : /refresh refusé, la réponse 401 d’origine est rendue (pas de nouvel essai)', async () => {
  const f = fauxFetch({ '/send/dmp/patients': [401], '/refresh': [401] });
  try {
    const r = await new ProxyClient(cfg).sendSoap('s1', '/send/dmp/patients', '<x/>', 'a');
    assert.equal(r.status, 401);
    assert.deepEqual(f.appels, ['POST /send/dmp/patients', 'POST /refresh']);
  } finally { f.restaurer(); }
});

test('sendSoap : réponse 200 ou autre erreur, pas de /refresh', async () => {
  const f = fauxFetch({ '/send/desir': [500] });
  try {
    assert.equal((await new ProxyClient(cfg).sendSoap('s1', '/send/desir', '<x/>', 'a')).status, 500);
    assert.deepEqual(f.appels, ['POST /send/desir']);
  } finally { f.restaurer(); }
});
