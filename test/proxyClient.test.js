import test from 'node:test';
import assert from 'node:assert/strict';
import { ProxyClient } from '../src/proxyClient.js';

const cfg = { proxy: { publicUrl: 'http://localhost:8080', clientId: 'client-test' }, app: { publicUrl: 'http://localhost:3000' } };

test('authorizeUrl : prompt=login seulement pour un nouvel utilisateur (changement d’utilisateur)', () => {
  const p = new ProxyClient(cfg);
  const normale = new URL(p.authorizeUrl({ state: 's', nonce: 'n' }));
  assert.equal(normale.searchParams.get('prompt'), null, 'connexion normale : SSO PSC conservé');
  const nouvel = new URL(p.authorizeUrl({ state: 's', nonce: 'n', nouvelUtilisateur: true }));
  assert.equal(nouvel.searchParams.get('prompt'), 'login');
  assert.equal(nouvel.pathname, '/authorize');
});
