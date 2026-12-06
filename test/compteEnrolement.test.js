import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import express from 'express';
import session from 'express-session';
import { openDb } from '../src/db.js';
import { Comptes } from '../src/comptes.js';
import { Fido } from '../src/fido.js';
import { compteRouter, fidoRouter } from '../src/routes/compte.js';
import { ROOT } from '../src/config.js';

const MDP = 'motdepasse-long-1';
const cfg = { app: { publicUrl: 'http://localhost:3000' }, fido: { rpName: 'Test' }, psc: { portailEnrolementUrl: 'https://wallet.bas.psc.esante.gouv.fr/enroll/start' } };

async function demarrer() {
  const db = openDb(':memory:');
  const comptes = new Comptes(db);
  const fido = new Fido(db, cfg);
  const { compte } = await comptes.creer({ login: 'doc', motDePasse: MDP, confirmation: MDP, rpps: '99700506928' });
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(ROOT, 'views'));
  app.use(express.urlencoded({ extended: false }));
  app.use(express.json());
  app.use(session({ secret: 'test', resave: false, saveUninitialized: false }));
  app.post('/test/connexion', (req, res) => {
    req.session.compteId = compte.id;
    req.session.save(() => res.end());
  });
  app.use((req, res, next) => {
    Object.assign(res.locals, {
      connecte: false, pro: null, lieux: [], choixLieuRequis: false, choixActivite: {}, cheminActuel: '/',
      cfg: {}, compte: req.session.compteId ? comptes.parId(req.session.compteId) : null, alerteCompte: null,
      nomade: null, nomadeTermine: null, horsPsc: null, horsPscTermine: null, horsPscActif: false,
    });
    next();
  });
  app.use('/compte', compteRouter({ cfg, comptes, fido }));
  app.use('/fido', fidoRouter({ comptes, fido }));
  const serveur = await new Promise((ok) => {
    const s = app.listen(0, '127.0.0.1', () => ok(s));
  });
  const base = `http://127.0.0.1:${serveur.address().port}`;
  let cookie = '';
  const nav = async (chemin, opts = {}) => {
    const r = await fetch(base + chemin, { redirect: 'manual', ...opts, headers: { ...(opts.headers || {}), cookie } });
    const c = r.headers.get('set-cookie');
    if (c) cookie = c.split(';')[0];
    return r;
  };
  const fermer = () => {
    serveur.close();
    serveur.closeAllConnections();
  };
  return { db, compte, comptes, nav, fermer };
}

const postJson = { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: '{}' };

test('enrôlement : une seule clé de sécurité par compte, portail PSC, connexion avec la clé', async () => {
  const t = await demarrer();
  try {
    await t.nav('/test/connexion', { method: 'POST' });
    let page = await (await t.nav('/compte')).text();
    assert.match(page, /href="https:\/\/wallet\.bas\.psc\.esante\.gouv\.fr\/enroll\/start"/);
    assert.match(page, /data-fido-enroler/);
    assert.equal((await t.nav('/fido/enrolement/options', postJson)).status, 200);

    // Une clé enrôlée : plus d'enrôlement possible (écran et serveur) tant qu'elle n'est pas supprimée
    t.db.prepare("INSERT INTO fido_credentials (id, user_id, public_key, cree_le) VALUES ('cle1', ?, 'AA', 'x')").run(t.compte.id);
    page = await (await t.nav('/compte')).text();
    assert.doesNotMatch(page, /data-fido-enroler/);
    assert.match(page, /Une seule clé de sécurité par compte/);
    const r = await t.nav('/fido/enrolement/options', postJson);
    assert.equal(r.status, 409);
    assert.match((await r.json()).erreur, /supprimez d'abord/);
    assert.equal((await t.nav('/fido/enrolement/verification', postJson)).status, 409); // refusé même avec un défi émis avant

    // Enrôlement PSC confirmé : la dernière étape propose la connexion PSC avec la clé
    t.comptes.confirmerEnrolementPsc(t.compte.id);
    page = await (await t.nav('/compte')).text();
    assert.match(page, /<a class="bouton" href="\/auth\/login">Me connecter avec ma clé de sécurité<\/a>/);
    assert.doesNotMatch(page, /ProSanteConnect_COULEURS/);

    // Clé supprimée : l'enrôlement redevient possible
    await t.nav('/compte/cles/cle1/supprimer', { method: 'POST' });
    assert.equal((await t.nav('/fido/enrolement/options', postJson)).status, 200);
  } finally {
    t.fermer();
  }
});
