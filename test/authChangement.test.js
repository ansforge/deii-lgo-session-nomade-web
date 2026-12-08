// Retour de Pro Santé Connect (/auth/psc-retour) : rattachement au compte de l'appli lors d'un changement
// d'utilisateur (étanchéité entre le compte précédent du navigateur, la clé présentée et l'identité PSC).
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import session from 'express-session';
import { authRouter } from '../src/routes/auth.js';

const COMPTES = [
  { id: 1, login: 'docteur.a', rpps: '10000000001' },
  { id: 2, login: 'docteur.b', rpps: '10000000002' },
];
const userinfo = (nationalId) => ({ SubjectNameID: nationalId, SubjectRefPro: { exercices: [] } });

async function demarrer() {
  const crees = [];
  const comptes = {
    parId: (id) => COMPTES.find((c) => c.id === id) || null,
    parRpps: (rpps) => COMPTES.find((c) => c.rpps === rpps) || null,
  };
  const nomade = {
    creer: (o) => (crees.push(o), { nomadId: 'n' + crees.length, posteId: 'p' + crees.length }),
    quitterPoste: () => {},
  };
  let identite = '810000000001';
  const proxy = {
    modeCode: false,
    authorizeUrl: ({ state }) => `http://proxy/authorize?state=${state}`,
    userinfo: async () => userinfo(identite),
    disconnect: async () => {},
  };
  const app = express();
  app.use(session({ secret: 'test', resave: false, saveUninitialized: false }));
  // État du navigateur avant la connexion PSC
  app.get('/test/etat', (req, res) => {
    if (req.query.compte) req.session.compteId = Number(req.query.compte);
    if (req.query.cle) req.session.compteCle = { id: Number(req.query.cle), at: Date.now() };
    req.session.save(() => res.send('ok'));
  });
  app.get('/test/session', (req, res) => res.json({ compteId: req.session.compteId, alerte: req.session.alerteCompte, nomadId: req.session.nomadId || null }));
  app.use('/auth', authRouter({ proxy, comptes, nomade }));
  const serveur = await new Promise((ok) => {
    const s = app.listen(0, '127.0.0.1', () => ok(s));
  });
  const base = `http://127.0.0.1:${serveur.address().port}`;
  let cookie = '';
  const nav = async (chemin) => {
    const r = await fetch(base + chemin, { redirect: 'manual', headers: { cookie } });
    const c = r.headers.get('set-cookie');
    if (c) cookie = c.split(';')[0];
    return r;
  };
  // Connexion PSC complète : /auth/login puis retour du proxy avec l'identité donnée
  const connexionPsc = async (nationalId, { nouvel = false } = {}) => {
    identite = nationalId;
    await nav('/auth/login' + (nouvel ? '?nouvel=1' : ''));
    await nav('/auth/psc-retour?proxy_session_id=proxy-' + nationalId);
    return (await nav('/test/session')).json();
  };
  return { nav, connexionPsc, crees, fermer: () => serveur.close() };
}

test('changement d\'utilisateur : le compte précédent du navigateur ne bloque pas le rattachement du nouveau', async () => {
  const t = await demarrer();
  try {
    await t.nav('/test/etat?compte=1'); // navigateur encore sur le compte de A
    const s = await t.connexionPsc('810000000002', { nouvel: true });
    assert.equal(s.compteId, 2);
    assert.equal(s.alerte, null);
    assert.ok(s.nomadId, 'session nomade créée pour B');
    assert.equal(t.crees.at(-1).userId, 2);
  } finally {
    t.fermer();
  }
});

test('sans changement d\'utilisateur : compte ouvert pour un autre RPPS toujours refusé', async () => {
  const t = await demarrer();
  try {
    await t.nav('/test/etat?compte=1');
    const s = await t.connexionPsc('810000000002');
    assert.equal(s.compteId, null);
    assert.match(s.alerte, /différent du RPPS du compte « docteur\.a »/);
    assert.equal(t.crees.length, 0);
  } finally {
    t.fermer();
  }
});

test('clé de sécurité de B puis connexion PSC de B : rattaché à B', async () => {
  const t = await demarrer();
  try {
    await t.nav('/test/etat?compte=1&cle=2');
    const s = await t.connexionPsc('810000000002', { nouvel: true });
    assert.equal(s.compteId, 2);
    assert.equal(s.alerte, null);
  } finally {
    t.fermer();
  }
});

test('clé de sécurité de B puis connexion PSC de A : aucun compte rattaché', async () => {
  const t = await demarrer();
  try {
    await t.nav('/test/etat?cle=2');
    const s = await t.connexionPsc('810000000001', { nouvel: true });
    assert.equal(s.compteId, null);
    assert.match(s.alerte, /titulaire de la clé de sécurité présentée \(compte « docteur\.b »\)/);
    assert.equal(t.crees.length, 0);
  } finally {
    t.fermer();
  }
});
