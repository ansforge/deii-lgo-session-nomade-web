import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import session from 'express-session';
import { ClientsLourds, verifierPkce, libelleClient } from '../src/clientLourd.js';
import { jetonPosteMiddleware, retourDemandePoste, posteRouter } from '../src/routes/poste.js';
import { nomadeMiddleware, verrouGate } from '../src/routes/nomade.js';
import { horsPscMiddleware } from '../src/routes/horsPsc.js';
import { AccesHorsPsc } from '../src/horsPsc.js';
import { openDb } from '../src/db.js';
import { Comptes } from '../src/comptes.js';
import { SessionsNomades } from '../src/nomade.js';
import { contexteProfessionnel, listActivites } from '../src/psc/professionnel.js';
import { createRequire } from 'node:module';

const { connecter } = createRequire(import.meta.url)('../client-lourd/src/protocole.js');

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
  app.use(retourDemandePoste(clients));
  app.get('/', (req, res) => res.send('accueil'));
  app.use('/poste', posteRouter({ cfg, clients, nomade, proxy, acces }));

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
  return { base, nav, client, cookies, nomade, horloge, appels, clients, fermer };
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
    assert.match(html, /data-nomade-reprise/);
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
    assert.doesNotMatch(html, /Autoriser le client lourd/);
    assert.match(html, /data-nomade-reprise/);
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

test('interopérabilité : module du client lourd (client-lourd/src/protocole.js) avec le serveur', async () => {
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
