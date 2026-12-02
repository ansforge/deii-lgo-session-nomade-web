import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { Comptes, LimiteurConnexion, hashPassword, verifyPassword, rppsDuNationalId, nationalIdDuRpps } from '../src/comptes.js';
import { Fido } from '../src/fido.js';

const cfg = { app: { publicUrl: 'http://localhost:3000' }, fido: { rpName: 'Test' } };
const nouveau = () => {
  const db = openDb(':memory:');
  return { db, comptes: new Comptes(db), fido: new Fido(db, cfg) };
};
const valide = { login: 'dr.doc', motDePasse: 'motdepasse-long-1', confirmation: 'motdepasse-long-1', rpps: '99700506928', nom: 'doc', prenom: 'Jean' };

test('mot de passe : empreinte scrypt salée, vérification', async () => {
  const h1 = await hashPassword('secret-tres-long');
  const h2 = await hashPassword('secret-tres-long');
  assert.notEqual(h1, h2); // sel aléatoire
  assert.ok(await verifyPassword('secret-tres-long', h1));
  assert.ok(!(await verifyPassword('autre', h1)));
});

test('changement de mot de passe : ancien refusé, nouveau accepté, MIE conservés', async () => {
  const { db, comptes } = nouveau();
  const { compte } = await comptes.creer(valide);
  db.prepare("INSERT INTO fido_credentials (id, user_id, public_key, cree_le) VALUES ('cred-1', ?, 'cle', '')").run(compte.id);
  assert.match((await comptes.changerMotDePasse('dr.doc', 'court')).erreur, /caractères/);
  assert.match((await comptes.changerMotDePasse('inconnu', 'nouveau-mot-de-passe')).erreur, /inconnu/);
  assert.ok((await comptes.changerMotDePasse('dr.doc', 'nouveau-mot-de-passe')).compte);
  assert.equal(await comptes.authentifier('dr.doc', valide.motDePasse), null);
  assert.equal((await comptes.authentifier('dr.doc', 'nouveau-mot-de-passe')).id, compte.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fido_credentials WHERE user_id = ?').get(compte.id).n, 1);
});

test('identifiant national <-> RPPS', () => {
  assert.equal(nationalIdDuRpps('99700506928'), '899700506928');
  assert.equal(rppsDuNationalId('899700506928'), '99700506928');
  assert.equal(rppsDuNationalId('099700506928'), null); // ADELI ou autre : pas de RPPS
});

test('création de compte : validations et unicité login / RPPS', async () => {
  const { comptes } = nouveau();
  const { compte } = await comptes.creer(valide);
  assert.equal(compte.login, 'dr.doc');
  assert.equal(compte.nom, 'DOC');
  assert.equal(compte.nationalId, '899700506928');
  assert.equal(compte.password_hash, undefined); // jamais exposé

  let r = await comptes.creer({ ...valide, login: 'DR.DOC', rpps: '10000000001' });
  assert.match(r.erreurs.login, /déjà utilisé/); // insensible à la casse
  r = await comptes.creer({ ...valide, login: 'autre' });
  assert.match(r.erreurs.rpps, /existe déjà/);
  r = await comptes.creer({ login: 'x', motDePasse: 'court', confirmation: 'court', rpps: '123' });
  assert.deepEqual(Object.keys(r.erreurs).sort(), ['login', 'motDePasse', 'rpps']);
  r = await comptes.creer({ ...valide, login: 'autre2', rpps: '10000000002', confirmation: 'different-mais-long' });
  assert.ok(r.erreurs.confirmation);
});

test('authentification login / mot de passe', async () => {
  const { comptes } = nouveau();
  await comptes.creer(valide);
  const c = await comptes.authentifier('DR.doc', valide.motDePasse);
  assert.equal(c?.rpps, '99700506928');
  assert.ok(c.derniere_connexion === null || typeof c.derniere_connexion === 'string');
  assert.equal(await comptes.authentifier('dr.doc', 'mauvais-mot-de-passe'), null);
  assert.equal(await comptes.authentifier('inconnu', valide.motDePasse), null);
});

test('confirmation déclarative de l\'enrôlement PSC', async () => {
  const { comptes } = nouveau();
  const { compte } = await comptes.creer(valide);
  comptes.confirmerEnrolementPsc(compte.id);
  assert.ok(comptes.parId(compte.id).psc_enrolement_confirme);
  comptes.confirmerEnrolementPsc(compte.id, false);
  assert.equal(comptes.parId(compte.id).psc_enrolement_confirme, null);
});

test('limiteur : blocage après 5 échecs, remis à zéro par un succès', () => {
  const l = new LimiteurConnexion({ max: 3, dureeMs: 60000 });
  ['a', 'a', 'A'].forEach((x) => l.echec(x));
  assert.ok(l.bloque('a'));
  assert.ok(!l.bloque('b'));
  l.succes('a');
  assert.ok(!l.bloque('a'));
});

test('FIDO : options d\'enrôlement (MIE externe, userHandle = identifiant national, exclusion des clés)', async () => {
  const { db, comptes, fido } = nouveau();
  const { compte } = await comptes.creer(valide);
  let o = await fido.optionsEnrolement(compte);
  assert.equal(o.rp.id, 'localhost');
  assert.equal(o.rp.name, 'Test');
  assert.equal(Buffer.from(o.user.id, 'base64url').toString(), '899700506928');
  assert.equal(o.authenticatorSelection.authenticatorAttachment, 'cross-platform');
  assert.equal(o.attestation, 'none');
  assert.equal(o.excludeCredentials.length, 0);

  db.prepare("INSERT INTO fido_credentials (id, user_id, public_key, counter, transports, cree_le) VALUES ('cle1', ?, 'AA', 0, '[\"usb\",\"nfc\"]', 'x')").run(compte.id);
  o = await fido.optionsEnrolement(compte);
  assert.deepEqual(o.excludeCredentials.map((c) => c.id), ['cle1']);
  const a = await fido.optionsAuthentification(compte);
  assert.deepEqual(a.allowCredentials.map((c) => c.id), ['cle1']);
  assert.equal((await fido.optionsAuthentification()).allowCredentials?.length ?? 0, 0); // reprise nomade : clé découvrable

  // Clé inconnue ou d'un autre compte : refus sans vérification cryptographique
  assert.equal(await fido.verifierAuthentification({ id: 'inconnue' }, 'defi'), null);
  assert.equal(await fido.verifierAuthentification({ id: 'cle1' }, 'defi', compte.id + 1), null);

  assert.ok(fido.supprimer(compte.id, 'cle1'));
  assert.equal(fido.cles(compte.id).length, 0);
});
