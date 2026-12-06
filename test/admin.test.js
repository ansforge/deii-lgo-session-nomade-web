import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import express from 'express';
import session from 'express-session';
import { openDb } from '../src/db.js';
import { Comptes } from '../src/comptes.js';
import { AccesHorsPsc } from '../src/horsPsc.js';
import { horsPscMiddleware } from '../src/routes/horsPsc.js';
import { adminRouter } from '../src/routes/admin.js';
import { ROOT } from '../src/config.js';

const MDP = 'motdepasse-long-1';

/** Appli minimale : connexion simulée d'un compte, page /admin. */
async function demarrer() {
  const db = openDb(':memory:');
  const comptes = new Comptes(db);
  const { compte: admin } = await comptes.creer({ login: 'admin', motDePasse: MDP, confirmation: MDP, rpps: '99700506928' });
  await comptes.creer({ login: 'doc', motDePasse: MDP, confirmation: MDP, rpps: '99700506929' });
  comptes.definirAdmin('admin');
  const cfg = { accesHorsPsc: {} };
  const acces = new AccesHorsPsc(cfg, { db });

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(ROOT, 'views'));
  app.use(express.urlencoded({ extended: false }));
  app.use(session({ secret: 'test', resave: false, saveUninitialized: false }));
  app.post('/test/connexion/:login', (req, res) => {
    req.session.compteId = comptes.parLogin(req.params.login).id;
    req.session.save(() => res.end());
  });
  app.post('/test/hors-psc', (req, res) => {
    req.session.compteId = comptes.parLogin('doc').id;
    req.session.horsPsc = acces.ouvrir('cle');
    req.session.save(() => res.end());
  });
  app.use(horsPscMiddleware(acces));
  app.get('/test/etat', (req, res) => res.json({ horsPsc: Boolean(req.session.horsPsc), motif: req.session.horsPscTermine || null }));
  app.use((req, res, next) => {
    Object.assign(res.locals, {
      connecte: false, pro: null, lieux: [], choixLieuRequis: false, choixActivite: {}, cheminActuel: '/',
      cfg: {}, compte: req.session.compteId ? comptes.parId(req.session.compteId) : null, alerteCompte: null,
      nomade: null, nomadeTermine: null, horsPsc: null, horsPscTermine: null, horsPscActif: acces.actif,
    });
    next();
  });
  app.use('/admin', adminRouter({ comptes, acces }));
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
  const form = (corps) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(corps) });
  const fermer = () => {
    serveur.close();
    serveur.closeAllConnections();
  };
  return { db, cfg, acces, nav, form, admin, fermer, oublier: () => (cookie = '') };
}

test('administration : page réservée aux administrateurs', async () => {
  const t = await demarrer();
  try {
    assert.equal((await t.nav('/admin')).headers.get('location'), '/compte/connexion');
    await t.nav('/test/connexion/doc', { method: 'POST' });
    assert.equal((await t.nav('/admin')).status, 403);
    assert.equal((await t.nav('/admin/hors-psc', t.form({ actif: 'oui' }))).status, 403);
    assert.equal(t.acces.actif, false);
  } finally {
    t.fermer();
  }
});

test('administration : activation de l\'accès hors PSC, persistante, puis désactivation qui termine les sessions hors PSC', async () => {
  const t = await demarrer();
  try {
    await t.nav('/test/connexion/admin', { method: 'POST' });
    let page = await (await t.nav('/admin')).text();
    assert.match(page, /Activer l'accès hors PSC/);
    assert.match(page, /href="\/admin">Administration/);

    let r = await t.nav('/admin/hors-psc', t.form({ actif: 'oui' }));
    assert.equal(r.status, 303);
    assert.equal(t.acces.actif, true);
    page = await (await t.nav('/admin')).text();
    assert.match(page, /Accès hors PSC activé/);
    assert.match(page, /par admin/);
    // Persistant : une nouvelle instance (redémarrage) lit l'état en base
    assert.equal(new AccesHorsPsc(t.cfg, { db: t.db }).actif, true);

    // Un professionnel ouvre une session hors PSC
    t.oublier();
    await t.nav('/test/hors-psc', { method: 'POST' });
    assert.equal((await (await t.nav('/test/etat')).json()).horsPsc, true);

    // Désactivation par l'administrateur : la session hors PSC se termine à sa prochaine requête
    t.acces.activer(false, 'admin');
    const e = await (await t.nav('/test/etat')).json();
    assert.equal(e.horsPsc, false);
    assert.match(e.motif, /désactivé par l'administrateur/);
  } finally {
    t.fermer();
  }
});

test('administration : fonctionnalité retirée par la configuration', async () => {
  const t = await demarrer();
  try {
    t.acces.autorise = false;
    await t.nav('/test/connexion/admin', { method: 'POST' });
    assert.match(await (await t.nav('/admin')).text(), /retirée par la configuration/);
    assert.equal((await t.nav('/admin/hors-psc', t.form({ actif: 'oui' }))).status, 409);
  } finally {
    t.fermer();
  }
});
