'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const { connecter, genererPkce } = require('../src/protocole');

/** Faux serveur POC : /poste/jeton vérifie PKCE et redirect_uri, /poste/api/session exige le jeton. */
async function fauxServeur() {
  const codes = new Map();
  const JETON = 'jeton-de-test';
  const s = http.createServer((req, res) => {
    let corps = '';
    req.on('data', (c) => (corps += c));
    req.on('end', () => {
      const json = (status, obj) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
      if (req.url === '/poste/jeton') {
        const p = Object.fromEntries(new URLSearchParams(corps));
        const c = codes.get(p.code);
        codes.delete(p.code);
        const challenge = crypto.createHash('sha256').update(p.code_verifier || '').digest('base64url');
        if (!c || c.challenge !== challenge || c.redirectUri !== p.redirect_uri) return json(400, { error: 'invalid_grant', error_description: 'refusé' });
        return json(200, { access_token: JETON, token_type: 'Bearer', expires_in: 14400, mode: 'psc' });
      }
      if (req.url === '/poste/api/session') {
        if (req.headers.authorization !== `Bearer ${JETON}`) return json(401, { statut: 'terminee', motif: 'inconnue' });
        return json(200, { mode: 'psc', statut: 'active', utilisateur: { nom: 'TEST' } });
      }
      json(404, {});
    });
  });
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${s.address().port}`, codes, fermer: () => s.close() };
}

test('PKCE : verifier de 43 caractères, challenge SHA-256', () => {
  const p = genererPkce();
  assert.equal(p.verifier.length, 43);
  assert.equal(p.challenge, crypto.createHash('sha256').update(p.verifier).digest('base64url'));
});

test('connexion : paramètres envoyés au navigateur, retour local, échange du code, appel avec le jeton', async () => {
  const srv = await fauxServeur();
  try {
    let urlOuverte;
    // « Navigateur » simulé : un intrus appelle le retour avec un mauvais state (ignoré), puis le vrai retour
    const ouvrir = async (url) => {
      urlOuverte = new URL(url);
      const q = urlOuverte.searchParams;
      const code = 'code-1';
      srv.codes.set(code, { challenge: q.get('code_challenge'), redirectUri: q.get('redirect_uri') });
      const intrus = await fetch(`${q.get('redirect_uri')}?code=volé&state=faux`);
      assert.equal(intrus.status, 400);
      const r = await fetch(`${q.get('redirect_uri')}?code=${code}&state=${q.get('state')}`);
      assert.match(await r.text(), /Client lourd connecté/);
    };
    const session = await connecter({ serveur: srv.url, mode: 'nomade', libelle: 'POSTE-1', ouvrir });
    const q = urlOuverte.searchParams;
    assert.equal(urlOuverte.pathname, '/poste/connexion');
    assert.match(q.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+\/retour$/);
    assert.equal(q.get('code_challenge_method'), 'S256');
    assert.equal(q.get('mode'), 'nomade');
    assert.equal(q.get('libelle'), 'POSTE-1');
    assert.equal(session.mode, 'psc');
    assert.equal((await session.etat()).utilisateur.nom, 'TEST');
    assert.ok(!JSON.stringify(session).includes('jeton-de-test'), 'jeton non exposé');
    // Le port local est fermé après la connexion
    await assert.rejects(fetch(q.get('redirect_uri')));
  } finally {
    srv.fermer();
  }
});

test('connexion refusée dans le navigateur : erreur explicite', async () => {
  const srv = await fauxServeur();
  try {
    const ouvrir = async (url) => {
      const q = new URL(url).searchParams;
      await fetch(`${q.get('redirect_uri')}?error=access_denied&state=${q.get('state')}`);
    };
    await assert.rejects(connecter({ serveur: srv.url, ouvrir }), /refusée dans le navigateur/);
  } finally {
    srv.fermer();
  }
});

test('session terminée côté serveur : ErreurPoste 401', async () => {
  const srv = await fauxServeur();
  try {
    const { SessionPoste } = require('../src/protocole');
    const s = new SessionPoste(srv.url, 'mauvais', 'psc');
    await assert.rejects(s.etat(), (e) => e.status === 401 && e.terminee && /terminée/.test(e.message));
  } finally {
    srv.fermer();
  }
});
