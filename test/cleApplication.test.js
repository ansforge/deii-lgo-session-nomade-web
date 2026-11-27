import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CleApplication } from '../src/cleApplication.js';

test('clé de l\'application : génération, JWT ES256 vérifiable avec la clé publique, claims RFC 7523', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cle-'));
  const cle = new CleApplication(path.join(dir, 'app-key.pem'));
  assert.ok(cle.creee);
  assert.ok(fs.existsSync(path.join(dir, 'app-key.pub.pem')));

  const jwt = cle.assertion('lps-poc-web', 'psc-edc-proxy');
  const [h, p, s] = jwt.split('.');
  const entete = JSON.parse(Buffer.from(h, 'base64url'));
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  assert.deepEqual(entete, { alg: 'ES256', typ: 'JWT' });
  assert.equal(claims.iss, 'lps-poc-web');
  assert.equal(claims.sub, 'lps-poc-web');
  assert.equal(claims.aud, 'psc-edc-proxy');
  assert.equal(claims.exp - claims.iat, 60);
  assert.match(claims.jti, /^[0-9a-f-]{36}$/);
  assert.notEqual(JSON.parse(Buffer.from(cle.assertion('a', 'b').split('.')[1], 'base64url')).jti, claims.jti);

  // Signature JOSE (R||S, 64 octets) vérifiable avec la clé publique PEM
  const pub = crypto.createPublicKey(fs.readFileSync(path.join(dir, 'app-key.pub.pem')));
  const sig = Buffer.from(s, 'base64url');
  assert.equal(sig.length, 64);
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: pub, dsaEncoding: 'ieee-p1363' }, sig));

  // Rechargement : même clé, pas de régénération
  const cle2 = new CleApplication(path.join(dir, 'app-key.pem'));
  assert.ok(!cle2.creee);
  fs.rmSync(dir, { recursive: true, force: true });
});
