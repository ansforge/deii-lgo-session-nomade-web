import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import session from 'express-session';
import { ClientsLourds, verifierPkce, libelleClient } from '../src/clientLourd.js';
import { jetonPosteMiddleware, retourDemandePoste, posteRouter } from '../src/routes/poste.js';
import { nomadeMiddleware, verrouGate, nomadeRouter } from '../src/routes/nomade.js';
import { horsPscMiddleware } from '../src/routes/horsPsc.js';
import { AccesHorsPsc } from '../src/horsPsc.js';
import { openDb } from '../src/db.js';
import { Comptes } from '../src/comptes.js';
import { SessionsNomades } from '../src/nomade.js';
import { contexteProfessionnel, listActivites } from '../src/psc/professionnel.js';
import { createRequire } from 'node:module';

import fs from 'node:fs';

// Module de protocole du client lourd (dépôt séparé deii-session-nomade-client-lourd) : CLIENT_LOURD_DIR,
// sinon dépôt voisin ; le test d'interopérabilité est sauté s'il est absent.
const DOSSIERS_CLIENT = [process.env.CLIENT_LOURD_DIR, '../../deii-session-nomade-client-lourd', '../client-lourd']
  .filter(Boolean)
  .map((d) => path.resolve(path.dirname(fileURLToPath(import.meta.url)), d, 'src/protocole.js'));
const MODULE_CLIENT = DOSSIERS_CLIENT.find((p) => fs.existsSync(p));
const { connecter } = MODULE_CLIENT ? createRequire(import.meta.url)(MODULE_CLIENT) : {};

const MIN = 60000;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};
const demandeValide = (p, extra = {}) => ({
  redirect_uri: 'http://127.0.0.1:53124/retour',
  state: 'etat-aleatoire-123',
  code_challenge: p.challenge,
  code_challenge_method: 'S256',
  libelle: 'Poste accueil',
  ...extra,
});

// ------------------------------------------------------------------ logique (codes, PKCE, jetons)

test('PKCE S256 : vérification du code_verifier', () => {
  const p = pkce();
  assert.ok(verifierPkce(p.verifier, p.challenge));
  assert.ok(!verifierPkce(p.verifier + 'x', p.challenge));
  assert.ok(!verifierPkce('court', p.challenge));
  assert.ok(!verifierPkce(undefined, p.challenge));
});

test('demande : redirect_uri limité au bouclage local, au chemin déclaré, PKCE S256 obligatoire', () => {
  const c = new ClientsLourds({});
  const p = pkce();
  assert.ok(c.validerDemande(demandeValide(p)).demande);
  assert.ok(c.validerDemande(demandeValide(p, { redirect_uri: 'http://[::1]:4000/retour' })).demande);
  for (const uri of [
    'https://127.0.0.1:4000/retour', // pas https sur le bouclage
    'http://localhost:4000/retour', // nom résolu : refusé (RFC 8252 §8.3)
    'http://127.0.0.1/retour', // port obligatoire
    'http://127.0.0.1:4000/autre',
    'http://evil.example:4000/retour',
    'http://user:pw@127.0.0.1:4000/retour',
    'pas une url',
  ]) {
    assert.match(c.validerDemande(demandeValide(p, { redirect_uri: uri })).erreur || '', /redirect_uri/, uri);
  }
  assert.match(c.validerDemande(demandeValide(p, { code_challenge_method: 'plain' })).erreur, /PKCE/);
  assert.match(c.validerDemande(demandeValide(p, { state: 'x' })).erreur, /state/);
  assert.match(c.validerDemande(demandeValide(p, { mode: 'admin' })).erreur, /mode/);
  assert.equal(libelleClient('<script>Poste 1</script>'), 'Client lourd · scriptPoste 1script');
});

test('code : usage unique, lié au redirect_uri et au code_verifier, expiré après 60 s', () => {
  const horloge = { t: 1_000_000 };
  const c = new ClientsLourds({}, { now: () => horloge.t });
  const p = pkce();
  const { demande } = c.validerDemande(demandeValide(p));
  const lien = { type: 'nomade', nomadId: 'n', posteId: 'p' };

  let code = c.emettreCode(demande, lien);
  assert.equal(c.echangerCode({ code, codeVerifier: pkce().verifier, redirectUri: demande.redirectUri }).erreur, 'invalid_grant');
  // consommé même après un échec
  assert.equal(c.echangerCode({ code, codeVerifier: p.verifier, redirectUri: demande.redirectUri }).erreur, 'invalid_grant');

  code = c.emettreCode(demande, lien);
  assert.match(c.echangerCode({ code, codeVerifier: p.verifier, redirectUri: 'http://127.0.0.1:1/retour' }).description, /redirect_uri/);

  code = c.emettreCode(demande, lien);
  horloge.t += 61000;
  assert.equal(c.echangerCode({ code, codeVerifier: p.verifier, redirectUri: demande.redirectUri }).erreur, 'invalid_grant');

  code = c.emettreCode(demande, lien);
  const r = c.echangerCode({ code, codeVerifier: p.verifier, redirectUri: demande.redirectUri });
  assert.ok(r.jeton);
  assert.deepEqual(c.jeton(r.jeton), lien);
  assert.equal(c.jeton('inconnu'), null);
  horloge.t += 240 * MIN;
  assert.equal(c.jeton(r.jeton), null, 'jeton expiré après la durée maximale');
});

// ------------------------------------------------------------------ parcours complet en HTTP

const cfg = {
  app: { publicUrl: 'http://localhost:3000', sessionSecret: 'secret-de-test' },
  proxy: { routes: { insi: '/send/desir', dmpPatients: '/send/dmp/patients' }, publicUrl: 'http://p', clientId: 'c' },
  sessionNomade: { dureeMaxMinutes: 240, inactiviteMinutes: 5, verrouillageMinutes: 3 },
  accesHorsPsc: { inactiviteMinutes: 5 },
  lps: { insi: {}, dmp: {} },
  professionnels: {},
  patientParDefaut: { nomNaissance: 'NESSI' },
};
const USERINFO = { SubjectNameID: '899700506928', given_name: 'Jean', family_name: 'TEST' };

/** Appli de test montée comme src/server.js (même ordre des middlewares). */
async function demarrer() {
  const db = openDb(':memory:');
  const comptes = new Comptes(db);
  const { compte } = await comptes.creer({ login: 'doc', motDePasse: 'motdepasse-long-1', confirmation: 'motdepasse-long-1', rpps: '99700506928' });
  const { compte: compteB } = await comptes.creer({ login: 'collegue', motDePasse: 'motdepasse-long-2', confirmation: 'motdepasse-long-2', rpps: '99700506929' });
  const { compte: compteC } = await comptes.creer({ login: 'absent', motDePasse: 'motdepasse-long-3', confirmation: 'motdepasse-long-3', rpps: '99700506930' });
  const horloge = { t: Date.now() };
  const appels = [];
  const proxy = {
    disconnect: async () => {},
    sendSoap: async (proxySessionId, route) => {
      appels.push({ proxySessionId, route });
      return { status: 401, body: '', contentType: 'text/plain', durationMs: 3 };
    },
  };
  const nomade = new SessionsNomades(db, cfg, { proxy, now: () => horloge.t });
  const acces = new AccesHorsPsc(cfg);
  acces.activer(true, 'admin'); // activé par un administrateur (page /admin)
  // FIDO simulé : une clé par compte (cle-doc, cle-b, cle-c), défi « defi »
  const appelsFido = [];
  const cles = { 'cle-doc': compte.id, 'cle-b': compteB.id, 'cle-c': compteC.id };
  const fido = {
    comptesEnroles: () => Object.values(cles),
    optionsAuthentificationPour: async (ids) => (appelsFido.push(ids), { challenge: 'defi' }),
    verifierAuthentification: async (cred, challenge, userIdAttendu = null) => {
      const userId = cles[cred?.id];
      if (!userId || challenge !== 'defi' || (userIdAttendu !== null && userId !== userIdAttendu)) return null;
      return { userId, credentialId: cred.id };
    },
  };
  const clients = new ClientsLourds(cfg, { now: () => horloge.t });

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(ROOT, 'views'));
  app.use(express.urlencoded({ extended: false }));
  app.use(jetonPosteMiddleware(clients));
  app.use(session({ name: 'lps.sid', secret: cfg.app.sessionSecret, resave: false, saveUninitialized: false }));
  app.use(nomadeMiddleware(nomade, cfg));
  app.use(horsPscMiddleware(acces));
  app.use((req, res, next) => {
    const ui = req.session.userinfo;
    res.locals.connecte = Boolean(req.session.proxySessionId && ui);
    res.locals.pro = res.locals.connecte ? contexteProfessionnel(ui, req.session.choixActivite, cfg) : null;
    res.locals.lieux = res.locals.connecte ? listActivites(ui) : [];
    res.locals.choixLieuRequis = false;
    res.locals.choixActivite = {};
    res.locals.cheminActuel = '/';
    res.locals.cfg = { proxyUrl: 'http://p', clientId: 'c' };
    res.locals.compte = req.session.compteId ? comptes.parId(req.session.compteId) : null;
    res.locals.alerteCompte = null;
    res.locals.nomade ||= null;
    res.locals.nomadeTermine = null;
    res.locals.horsPsc ||= null;
    res.locals.horsPscTermine = null;
    res.locals.horsPscActif = true;
    next();
  });
  app.use(verrouGate);
  // Connexion PSC simulée dans le navigateur : session nomade du compte
  app.post('/test/connexion-psc', (req, res) => {
    const { nomadId, posteId } = nomade.creer({ userId: compte.id, proxySessionId: 'proxy-1', nationalId: USERINFO.SubjectNameID, userinfo: USERINFO, choixActivite: null, libellePoste: 'Edge · Windows' });
    req.session.nomadId = nomadId;
    req.session.posteId = posteId;
    req.session.save(() => res.json({ nomadId }));
  });
  app.use('/nomade', nomadeRouter({ cfg, comptes, fido, nomade }));
  app.use(retourDemandePoste(clients));
  app.get('/', (req, res) => res.send('accueil'));
  app.use('/poste', posteRouter({ cfg, clients, nomade, proxy, acces, fido }));

  const serveur = await new Promise((ok) => {
    const s = app.listen(0, '127.0.0.1', () => ok(s));
  });
  const base = `http://127.0.0.1:${serveur.address().port}`;

  // Navigateur minimal : garde ses cookies, ne suit pas les redirections
  const cookies = new Map();
  const nav = async (chemin, opts = {}) => {
    const r = await fetch(base + chemin, {
      redirect: 'manual',
      ...opts,
      headers: { ...(opts.headers || {}), cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    for (const c of r.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const [k, v] = kv.split('=');
      if (/Expires=Thu, 01 Jan 1970/.test(c)) cookies.delete(k);
      else cookies.set(k, v);
    }
    return r;
  };
  const client = (jeton) => async (chemin, { methode = 'GET', corps } = {}) => {
    const r = await fetch(base + chemin, {
      method: methode,
      headers: { Authorization: `Bearer ${jeton}`, Accept: 'application/json', ...(corps ? { 'Content-Type': 'application/json' } : {}) },
      body: corps ? JSON.stringify(corps) : undefined,
    });
    return { status: r.status, corps: await r.json(), cookie: r.headers.get('set-cookie') };
  };
  const fermer = () => {
    serveur.close();
    serveur.closeAllConnections();
  };
  return { base, nav, client, cookies, nomade, horloge, appels, clients, compte, compteB, compteC, appelsFido, fermer };
}

test('parcours : navigateur PSC → consentement → code sur 127.0.0.1 → jeton → API du client lourd', async () => {
  const t = await demarrer();
  try {
    const p = pkce();
    const q = new URLSearchParams(demandeValide(p));

    // 1. Demande refusée si le retour n'est pas local (pas de redirection ouverte)
    const refus = await t.nav('/poste/connexion?' + new URLSearchParams(demandeValide(p, { redirect_uri: 'http://evil.example:80/retour' })));
    assert.equal(refus.status, 400);
    assert.equal(refus.headers.get('location'), null);

    // 2. Demande valide : cookie de demande, page d'autorisation qui propose les connexions
    let r = await t.nav('/poste/connexion?' + q);
    assert.equal(r.status, 303);
    assert.equal(r.headers.get('location'), '/poste/autoriser');
    assert.ok(t.cookies.has('lps.poste'));
    r = await t.nav('/poste/autoriser');
    let html = await r.text();
    assert.match(html, /Client lourd · Poste accueil/);
    assert.match(html, /data-connexion-cle/);
    assert.match(html, /Me connecter avec ma clé de sécurité/);
    assert.match(html, /data-cle-inconnue hidden/);
    assert.match(html, /Se connecter avec l'e-CPS/);
    assert.doesNotMatch(html, /Autoriser le client lourd/);

    // 3. Connexion PSC dans le navigateur, retour à l'accueil → ramené à la demande
    await t.nav('/test/connexion-psc', { method: 'POST' });
    r = await t.nav('/');
    assert.equal(r.headers.get('location'), '/poste/autoriser');
    html = await (await t.nav('/poste/autoriser')).text();
    assert.match(html, /Autoriser le client lourd/);

    // 4. Consentement : redirection vers le client avec code et state
    r = await t.nav('/poste/autoriser', { method: 'POST' });
    assert.equal(r.status, 303);
    const retour = new URL(r.headers.get('location'));
    assert.equal(retour.origin + retour.pathname, 'http://127.0.0.1:53124/retour');
    assert.equal(retour.searchParams.get('state'), 'etat-aleatoire-123');
    const code = retour.searchParams.get('code');
    assert.ok(code);
    assert.ok(!t.cookies.has('lps.poste'), 'demande close');

    // 5. Échange du code (sans cookie) : verifier faux puis rejoué → refus
    const jeton = async (verifier) =>
      fetch(t.base + '/poste/jeton', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: 'http://127.0.0.1:53124/retour' }),
      });
    r = await jeton(p.verifier);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const tok = await r.json();
    assert.equal(tok.token_type, 'Bearer');
    assert.equal(tok.mode, 'psc');
    assert.equal((await jeton(p.verifier)).status, 400, 'code à usage unique');

    // 6. API du client : poste « client » dans la session nomade, sans cookie de session
    const api = t.client(tok.access_token);
    let s = await api('/poste/api/session');
    assert.equal(s.status, 200);
    assert.equal(s.cookie, null, 'aucune session cookie créée pour le jeton');
    assert.equal(s.corps.mode, 'psc');
    assert.equal(s.corps.utilisateur.nom, 'TEST');
    assert.deepEqual(s.corps.postes.map((x) => x.libelle), ['Edge · Windows', 'Client lourd · Poste accueil']);
    assert.ok(s.corps.postes[1].ceposte);

    // 7. INSi : la session du proxy reste côté serveur, le client ne la voit jamais
    s = await api('/poste/api/insi', { methode: 'POST', corps: { nomNaissance: 'nessi', prenom: 'ruth', sexe: 'F', dateNaissance: '1977-07-14' } });
    assert.equal(s.status, 200);
    assert.deepEqual(t.appels.at(-1), { proxySessionId: 'proxy-1', route: '/send/desir' });
    assert.equal(s.corps.patient.nomNaissance, 'NESSI');
    assert.match(s.corps.erreur, /reconnectez-vous/);
    assert.doesNotMatch(JSON.stringify(s.corps), /proxy-1/);

    // 8. Verrouillage : le navigateur est utilisé, le client reste inactif 3 min → 440
    t.horloge.t += 2 * MIN;
    await t.nav('/poste/autoriser'); // activité du navigateur (page quelconque)
    t.horloge.t += 1.5 * MIN;
    s = await api('/poste/api/session');
    assert.equal(s.status, 440);
    assert.equal(s.corps.statut, 'verrouille');
    assert.equal((await api('/poste/api/insi', { methode: 'POST', corps: {} })).status, 440);

    // 9. Le client quitte (toujours permis), son jeton ne vaut plus rien
    assert.equal((await api('/poste/api/quitter', { methode: 'POST' })).status, 200);
    assert.equal((await api('/poste/api/session')).status, 401);
  } finally {
    t.fermer();
  }
});

test('API : jeton absent ou inconnu → 401 ; fin de la session nomade → 401 et jeton révoqué', async () => {
  const t = await demarrer();
  try {
    assert.equal((await fetch(t.base + '/poste/api/session')).status, 401);
    assert.equal((await t.client('inconnu')('/poste/api/session')).status, 401);

    const { nomadId, posteId } = t.nomade.creer({ userId: 1, proxySessionId: 'proxy-2', nationalId: 'x', userinfo: USERINFO, libellePoste: 'Edge' });
    const p = pkce();
    const { demande } = t.clients.validerDemande(demandeValide(p));
    const posteClient = t.nomade.ajouterPoste(nomadId, demande.libelle, 'client');
    const code = t.clients.emettreCode(demande, { type: 'nomade', nomadId, posteId: posteClient });
    const { jeton } = t.clients.echangerCode({ code, codeVerifier: p.verifier, redirectUri: demande.redirectUri });
    const api = t.client(jeton);

    // La consultation d'état ne compte pas comme activité : la session finit après 5 min
    assert.equal((await api('/poste/api/session')).status, 200);
    t.horloge.t += 4 * MIN;
    assert.equal((await api('/poste/api/session')).status, 200);
    t.horloge.t += 1.1 * MIN;
    const fin = await api('/poste/api/session');
    assert.equal(fin.status, 401);
    assert.match(fin.corps.motif, /activité/);
    assert.equal(t.clients.jeton(jeton), null, 'jeton révoqué');
    assert.ok(posteId);
  } finally {
    t.fermer();
  }
});

test('hors PSC : le client reçoit un accès sans INSi ni DMP (503)', async () => {
  const t = await demarrer();
  try {
    const p = pkce();
    const { demande } = t.clients.validerDemande(demandeValide(p));
    const code = t.clients.emettreCode(demande, { type: 'horsPsc', compteId: 1, horsPsc: { depuis: Date.now(), derniereActivite: Date.now(), credentialId: 'cle' } });
    const { jeton } = t.clients.echangerCode({ code, codeVerifier: p.verifier, redirectUri: demande.redirectUri });
    const api = t.client(jeton);
    const s = await api('/poste/api/session');
    assert.equal(s.status, 200);
    assert.equal(s.corps.mode, 'horsPsc');
    assert.equal(s.corps.utilisateur.login, 'doc');
    assert.equal((await api('/poste/api/insi', { methode: 'POST', corps: {} })).status, 503);
    assert.equal((await api('/poste/api/dmp', { methode: 'POST', corps: {} })).status, 503);
    assert.equal(t.appels.length, 0);
  } finally {
    t.fermer();
  }
});

test('mode nomade (changement d\'utilisateur) : la session déjà ouverte du navigateur ne suffit pas', async () => {
  const t = await demarrer();
  try {
    await t.nav('/test/connexion-psc', { method: 'POST' });
    t.horloge.t += 1000;
    const p = pkce();
    await t.nav('/poste/connexion?' + new URLSearchParams(demandeValide(p, { mode: 'nomade' })));
    let html = await (await t.nav('/poste/autoriser')).text();
    assert.doesNotMatch(html, /<button class="bouton">Autoriser le client lourd/);
    // Un seul bouton : clé de sécurité, toute clé enrôlée acceptée (/nomade/connexion), PSC en repli
    assert.match(html, /data-poste-cle data-psc="\/auth\/login\?nouvel=1"/);
    assert.match(html, /Présenter ma clé de sécurité et autoriser le client lourd/);
    // Dans la page (hors en-tête de session nomade) : bouton PSC seulement dans le bloc masqué « clé inconnue »
    const page = html.slice(html.indexOf('<section class="carte poste">'), html.indexOf('</section>'));
    assert.equal((page.match(/class="bouton-psc"/g) || []).length, 1);
    assert.ok(page.indexOf('class="bouton-psc"') > page.indexOf('data-cle-inconnue hidden'));
    assert.match(html, /class="cle-inconnue" data-cle-inconnue hidden/);
    assert.match(html, /id="form-autoriser"/);
    // POST direct refusé tant qu'aucune authentification n'a eu lieu après la demande
    const r = await t.nav('/poste/autoriser', { method: 'POST' });
    assert.equal(r.headers.get('location'), '/poste/autoriser');
    // Nouvelle authentification (ici PSC) après la demande → consentement proposé
    await t.nav('/test/connexion-psc', { method: 'POST' });
    html = await (await t.nav('/poste/autoriser')).text();
    assert.match(html, /Autoriser le client lourd/);
  } finally {
    t.fermer();
  }
});

test('interopérabilité : module du client lourd (src/protocole.js) avec le serveur', { skip: MODULE_CLIENT ? false : 'module du client lourd absent (CLIENT_LOURD_DIR)' }, async () => {
  const t = await demarrer();
  try {
    // Navigateur simulé : ouvre l'URL du client, se connecte (PSC simulé), autorise, suit le retour local
    const ouvrir = async (url) => {
      const u = new URL(url);
      assert.equal((await t.nav(u.pathname + u.search)).status, 303);
      await t.nav('/test/connexion-psc', { method: 'POST' });
      const r = await t.nav('/poste/autoriser', { method: 'POST' });
      await fetch(r.headers.get('location'));
    };
    const session = await connecter({ serveur: t.base, libelle: 'PC-ACCUEIL', ouvrir });
    assert.equal(session.mode, 'psc');
    const e = await session.etat();
    assert.equal(e.postes.at(-1).libelle, 'Client lourd · PC-ACCUEIL');
    const insi = await session.insi({ nomNaissance: 'NESSI', prenom: 'RUTH', sexe: 'F', dateNaissance: '1977-07-14' });
    assert.equal(insi.http, 401);
    await session.quitter();
    await assert.rejects(session.etat(), (err) => err.status === 401);
  } finally {
    t.fermer();
  }
});

test('déverrouillage sur place : MIE du titulaire, même poste et même jeton', async () => {
  const t = await demarrer();
  try {
    const json = (corps) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(corps) });
    const { nomadId, posteId: posteNav } = t.nomade.creer({ userId: t.compte.id, proxySessionId: 'proxy-3', nationalId: '899700506928', userinfo: USERINFO, libellePoste: 'Edge' });
    const p = pkce();
    const { demande } = t.clients.validerDemande(demandeValide(p));
    const posteClient = t.nomade.ajouterPoste(nomadId, demande.libelle, 'client');
    const code = t.clients.emettreCode(demande, { type: 'nomade', nomadId, posteId: posteClient });
    const { jeton } = t.clients.echangerCode({ code, codeVerifier: p.verifier, redirectUri: demande.redirectUri });
    const api = t.client(jeton);

    // Client inactif 3,5 min pendant que le navigateur est utilisé : verrouillé
    t.horloge.t += 3.5 * MIN;
    t.nomade.activite(nomadId, posteNav);
    assert.equal((await api('/poste/api/session')).status, 440);

    // Demande de déverrouillage permise malgré le verrou
    const d = await api('/poste/api/deverrouillage', { methode: 'POST' });
    assert.equal(d.status, 200);
    const url = new URL(d.corps.url);
    assert.equal(url.pathname, '/poste/deverrouiller');
    const id = url.searchParams.get('demande');

    // Page du navigateur (sans session) : un seul bouton
    const page = await fetch(t.base + url.pathname + url.search);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /data-poste-deverrouiller/);
    assert.equal((await fetch(t.base + '/poste/deverrouiller?demande=inconnue')).status, 400);

    // Défi : clés de tous les comptes enrôlés (comptesPourPoste) ; clé inconnue refusée, défi consommé
    assert.equal((await fetch(t.base + '/poste/deverrouiller/options', json({ demande: id }))).status, 200);
    assert.deepEqual(new Set(t.appelsFido.at(-1)), new Set([t.compte.id, t.compteB.id, t.compteC.id]));
    assert.equal((await fetch(t.base + '/poste/deverrouiller/verification', json({ demande: id, credential: { id: 'cle-inconnue' } }))).status, 401);
    assert.equal((await fetch(t.base + '/poste/deverrouiller/verification', json({ demande: id, credential: { id: 'cle-doc' } }))).status, 400);
    assert.equal((await api('/poste/api/session')).status, 440, 'toujours verrouillé');

    // MIE du titulaire : poste déverrouillé, même jeton, pas de nouveau poste
    await fetch(t.base + '/poste/deverrouiller/options', json({ demande: id }));
    assert.equal((await fetch(t.base + '/poste/deverrouiller/verification', json({ demande: id, credential: { id: 'cle-doc' } }))).status, 200);
    const s = await api('/poste/api/session');
    assert.equal(s.status, 200);
    assert.equal(s.corps.statut, 'active');
    assert.equal(s.corps.postes.length, 2);
    assert.ok(s.corps.postes.find((x) => x.ceposte && !x.verrouille));

    // Demande à usage unique
    assert.equal((await fetch(t.base + '/poste/deverrouiller/options', json({ demande: id }))).status, 400);
  } finally {
    t.fermer();
  }
});

/** Session nomade de doc avec un poste navigateur et un poste client verrouillé (jeton du client). */
async function clientVerrouille(t) {
  const { nomadId, posteId: posteNav } = t.nomade.creer({ userId: t.compte.id, proxySessionId: 'proxy-a', nationalId: '899700506928', userinfo: USERINFO, libellePoste: 'Edge' });
  const p = pkce();
  const { demande } = t.clients.validerDemande(demandeValide(p));
  const posteClient = t.nomade.ajouterPoste(nomadId, demande.libelle, 'client');
  const code = t.clients.emettreCode(demande, { type: 'nomade', nomadId, posteId: posteClient });
  const { jeton } = t.clients.echangerCode({ code, codeVerifier: p.verifier, redirectUri: demande.redirectUri });
  t.horloge.t += 3.5 * MIN;
  t.nomade.activite(nomadId, posteNav);
  return { nomadId, posteNav, posteClient, api: t.client(jeton) };
}
const jsonPost = (corps) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(corps) });

test('client lourd verrouillé : le MIE d\'un collègue connecté ailleurs fait passer le poste sur sa session (même jeton)', async () => {
  const t = await demarrer();
  try {
    const { nomadId, posteClient, api } = await clientVerrouille(t);
    const sessionB = t.nomade.creer({ userId: t.compteB.id, proxySessionId: 'proxy-b', nationalId: '899700506929', userinfo: { ...USERINFO, given_name: 'Anne', family_name: 'COLLEGUE' }, libellePoste: 'Chrome' });
    const v = await api('/poste/api/session');
    assert.equal(v.status, 440);
    assert.equal(v.corps.titulaire, 'Jean TEST', 'nom du titulaire affiché sur le verrou');

    const id = new URL((await api('/poste/api/deverrouillage', { methode: 'POST' })).corps.url).searchParams.get('demande');
    const page = await (await fetch(`${t.base}/poste/deverrouiller?demande=${id}`)).text();
    assert.match(page, /session de <strong>Jean TEST<\/strong>/);
    assert.match(page, />Présenter ma clé de sécurité</);

    // Le défi accepte les clés de tous les comptes enrôlés (la clé décide ensuite)
    await fetch(t.base + '/poste/deverrouiller/options', jsonPost({ demande: id }));
    assert.deepEqual(new Set(t.appelsFido.at(-1)), new Set([t.compte.id, t.compteB.id, t.compteC.id]));
    const r = await fetch(t.base + '/poste/deverrouiller/verification', jsonPost({ demande: id, credential: { id: 'cle-b' } }));
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { action: 'change', titulaire: 'Anne COLLEGUE' });

    // Même jeton, désormais dans la session de la collègue ; la session de doc continue sans ce poste
    const s = await api('/poste/api/session');
    assert.equal(s.status, 200);
    assert.equal(s.corps.utilisateur.nom, 'COLLEGUE');
    assert.deepEqual(s.corps.postes.map((x) => x.libelle), ['Chrome', 'Client lourd · Poste accueil']);
    assert.equal(t.nomade.session(nomadId).statut, 'active');
    assert.equal(t.nomade.poste(posteClient).statut, 'terminee');
    assert.ok(sessionB);
  } finally {
    t.fermer();
  }
});

test('client lourd verrouillé : MIE sans session nomade active → 404, le poste reste verrouillé', async () => {
  const t = await demarrer();
  try {
    const { api } = await clientVerrouille(t);
    const id = new URL((await api('/poste/api/deverrouillage', { methode: 'POST' })).corps.url).searchParams.get('demande');
    await fetch(t.base + '/poste/deverrouiller/options', jsonPost({ demande: id }));
    const r = await fetch(t.base + '/poste/deverrouiller/verification', jsonPost({ demande: id, credential: { id: 'cle-c' } }));
    assert.equal(r.status, 404);
    assert.match((await r.json()).erreur, /Pas de session nomade active.*poste verrouillé : « Changer d'utilisateur »/);
    assert.equal((await api('/poste/api/session')).status, 440);
  } finally {
    t.fermer();
  }
});

test('appli web, poste verrouillé : « Présenter mon MIE » déverrouille (titulaire) ou bascule (collègue) ; pas de déconnexion partout', async () => {
  const t = await demarrer();
  try {
    // Navigateur connecté (session de doc), puis verrouillé : un autre poste de doc est utilisé
    const { nomadId } = await (await t.nav('/test/connexion-psc', { method: 'POST' })).json();
    const autre = t.nomade.ajouterPoste(nomadId, 'Poste 2', 'fido');
    t.horloge.t += 3.5 * MIN;
    t.nomade.activite(nomadId, autre);
    const verrou = await t.nav('/nomade/etat', { headers: { Accept: 'application/json' } });
    assert.equal((await verrou.json()).statut, 'verrouille');
    // La déconnexion de toute la session n'est plus permise depuis un poste verrouillé
    const logout = await t.nav('/auth/logout', { method: 'POST', headers: { Accept: 'application/json' } });
    assert.equal(logout.status, 440);
    assert.equal(t.nomade.session(nomadId).statut, 'active');

    // Titulaire : déverrouillage
    await t.nav('/nomade/poste/options', jsonPost({}));
    let r = await t.nav('/nomade/poste/verification', jsonPost({ credential: { id: 'cle-doc' } }));
    assert.deepEqual(await r.json(), { action: 'deverrouille' });
    assert.equal((await (await t.nav('/nomade/etat')).json()).statut, 'active');

    // Reverrouillé, puis MIE d'une collègue connectée ailleurs : bascule de ce poste sur sa session
    t.nomade.creer({ userId: t.compteB.id, proxySessionId: 'proxy-b', nationalId: '899700506929', userinfo: { ...USERINFO, given_name: 'Anne', family_name: 'COLLEGUE' }, libellePoste: 'Chrome' });
    t.horloge.t += 3.5 * MIN;
    t.nomade.activite(nomadId, autre);
    assert.equal((await (await t.nav('/nomade/etat')).json()).statut, 'verrouille');
    await t.nav('/nomade/poste/options', jsonPost({}));
    r = await t.nav('/nomade/poste/verification', jsonPost({ credential: { id: 'cle-b' } }));
    assert.deepEqual(await r.json(), { action: 'change', titulaire: 'Anne COLLEGUE' });
    const e = await (await t.nav('/nomade/etat')).json();
    assert.equal(e.statut, 'active');
    assert.deepEqual(e.postes.map((x) => x.libelle).sort(), ['Chrome', 'Navigateur']);
    assert.equal(t.nomade.session(nomadId).statut, 'active', 'la session de doc continue');

  } finally {
    t.fermer();
  }
});

test('déverrouillage du client depuis le navigateur d’un autre poste : le client devient le dernier poste utilisé', async () => {
  const t = await demarrer();
  try {
    // Navigateur (poste web, cookie) et client lourd dans la même session nomade
    const { nomadId } = await (await t.nav('/test/connexion-psc', { method: 'POST' })).json();
    const posteNav = t.nomade.postesActifs(nomadId)[0].id;
    const p = pkce();
    const { demande } = t.clients.validerDemande(demandeValide(p));
    const posteClient = t.nomade.ajouterPoste(nomadId, demande.libelle, 'client');
    const code = t.clients.emettreCode(demande, { type: 'nomade', nomadId, posteId: posteClient });
    const { jeton } = t.clients.echangerCode({ code, codeVerifier: p.verifier, redirectUri: demande.redirectUri });
    const api = t.client(jeton);
    // Le navigateur est utilisé, le client se verrouille
    t.horloge.t += 3.5 * MIN;
    t.nomade.activite(nomadId, posteNav);
    assert.equal((await api('/poste/api/session')).status, 440);
    t.horloge.t += 1 * MIN;
    // Déverrouillage dans ce même navigateur (avec son cookie de session)
    const id = new URL((await api('/poste/api/deverrouillage', { methode: 'POST' })).corps.url).searchParams.get('demande');
    await t.nav(`/poste/deverrouiller?demande=${id}`);
    await t.nav('/poste/deverrouiller/options', jsonPost({ demande: id }));
    assert.equal((await t.nav('/poste/deverrouiller/verification', jsonPost({ demande: id, credential: { id: 'cle-doc' } }))).status, 200);
    // Le client est le dernier utilisé : compte à rebours de verrouillage pour le navigateur
    const e = await (await t.nav('/nomade/etat')).json();
    assert.equal(e.statut, 'active');
    assert.equal(e.autreUtilisePlusRecemment, true);
    assert.ok(e.finVerrouillage, 'le navigateur peut se verrouiller');
    const c = await api('/poste/api/session');
    assert.equal(c.status, 200);
    assert.equal(c.corps.finVerrouillage, null, 'le client, dernier utilisé, ne se verrouille pas');
  } finally {
    t.fermer();
  }
});

test('bouton unique « Me connecter avec ma clé de sécurité » : reprise si session en cours, sinon PSC, clé inconnue signalée', async () => {
  const t = await demarrer();
  try {
    const sessionB = t.nomade.creer({ userId: t.compteB.id, proxySessionId: 'proxy-b', nationalId: '899700506929', userinfo: USERINFO, libellePoste: 'Chrome' });
    const essai = async (cle) => {
      await t.nav('/nomade/connexion/options', jsonPost({}));
      return t.nav('/nomade/connexion/verification', jsonPost({ credential: { id: cle } }));
    };
    // Le défi accepte toutes les clés enrôlées, pas seulement celles des sessions actives
    await t.nav('/nomade/connexion/options', jsonPost({}));
    assert.deepEqual(new Set(t.appelsFido.at(-1)), new Set([t.compte.id, t.compteB.id, t.compteC.id]));

    // Clé inconnue de l'appli : refus signalé (la page propose PSC sans reprise possible)
    let r = await essai('cle-x');
    assert.equal(r.status, 401);
    assert.equal((await r.json()).inconnue, true);

    // Pas de session nomade en cours : connexion PSC, aucun poste créé
    r = await essai('cle-c');
    assert.deepEqual(await r.json(), { action: 'psc' });
    assert.equal(t.nomade.activeDuCompte(t.compteC.id), null);

    // Session nomade en cours : ce navigateur la rejoint
    r = await essai('cle-b');
    assert.deepEqual(await r.json(), { action: 'reprise' });
    assert.equal(t.nomade.etat(sessionB.nomadId, sessionB.posteId).postes.length, 2);
  } finally {
    t.fermer();
  }
});
