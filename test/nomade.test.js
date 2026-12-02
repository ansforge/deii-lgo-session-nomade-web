import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { Comptes } from '../src/comptes.js';
import { SessionsNomades, libellePoste } from '../src/nomade.js';

const MIN = 60000;
const cfg = { sessionNomade: { dureeMaxMinutes: 240, inactiviteMinutes: 5, verrouillageMinutes: 3 } };

async function contexte() {
  const db = openDb(':memory:');
  const comptes = new Comptes(db);
  const { compte } = await comptes.creer({ login: 'doc', motDePasse: 'motdepasse-long-1', confirmation: 'motdepasse-long-1', rpps: '99700506928' });
  const horloge = { t: 1_000_000_000_000 };
  const deconnexions = [];
  const proxy = { disconnect: async (id) => deconnexions.push(id) };
  const nomade = new SessionsNomades(db, cfg, { proxy, now: () => horloge.t });
  const avancer = (ms) => (horloge.t += ms);
  const creer = (proxySessionId = 'proxy-1') =>
    nomade.creer({ userId: compte.id, proxySessionId, nationalId: '899700506928', userinfo: { SubjectNameID: '899700506928' }, choixActivite: { key: 'k' }, libellePoste: 'Edge · Windows' });
  return { db, comptes, compte, nomade, avancer, creer, deconnexions, horloge };
}

test('création : session active, un poste, échéances', async () => {
  const { nomade, creer, horloge, compte } = await contexte();
  const { nomadId, posteId } = creer();
  const e = nomade.etat(nomadId, posteId);
  assert.equal(e.statut, 'active');
  assert.equal(e.postes.length, 1);
  assert.equal(e.finInactivite, horloge.t + 5 * MIN);
  assert.equal(e.finMax, horloge.t + 240 * MIN);
  assert.equal(e.finVerrouillage, null); // un seul poste : pas de verrouillage
  assert.deepEqual(nomade.comptesActifs(), [compte.id]);
});

test('un poste seul inactif 4 min n\'est pas verrouillé ; 5 min sans activité terminent la session', async () => {
  const { nomade, creer, avancer, deconnexions } = await contexte();
  const { nomadId, posteId } = creer();
  avancer(4 * MIN);
  assert.equal(nomade.etat(nomadId, posteId).statut, 'active');
  avancer(1 * MIN);
  const e = nomade.etat(nomadId, posteId);
  assert.equal(e.statut, 'terminee');
  assert.equal(e.motif, 'inactivite');
  assert.deepEqual(deconnexions, ['proxy-1']); // session du proxy fermée
  assert.deepEqual(nomade.comptesActifs(), []);
});

test('deux postes : le poste resté inactif 3 min est verrouillé, puis déverrouillé par le MIE', async () => {
  const { nomade, creer, avancer } = await contexte();
  const { nomadId, posteId: posteA } = creer();
  avancer(1 * MIN);
  const posteB = nomade.ajouterPoste(nomadId, 'Chrome · Windows', 'fido'); // reprise par le MIE
  avancer(1 * MIN);
  nomade.activite(nomadId, posteB);
  assert.equal(nomade.etat(nomadId, posteA).finVerrouillage, nomade.poste(posteA).derniere_activite + 3 * MIN);
  avancer(1 * MIN); // A inactif depuis 3 min, B utilisé plus récemment
  assert.equal(nomade.etat(nomadId, posteA).statut, 'verrouille');
  assert.equal(nomade.etat(nomadId, posteB).statut, 'active');

  // Activité sur un poste verrouillé : ignorée
  assert.equal(nomade.activite(nomadId, posteA), false);
  assert.equal(nomade.etat(nomadId, posteA).statut, 'verrouille');

  nomade.deverrouiller(nomadId, posteA);
  assert.equal(nomade.etat(nomadId, posteA).statut, 'active');
  // Après déverrouillage, c'est B qui est le moins récent : il sera verrouillé à son tour
  avancer(2 * MIN);
  assert.equal(nomade.etat(nomadId, posteB).statut, 'verrouille');
});

test('le dernier poste utilisé n\'est pas verrouillé, même si l\'autre poste est verrouillé', async () => {
  const { nomade, creer, avancer } = await contexte();
  const { nomadId, posteId: posteA } = creer();
  avancer(1 * MIN);
  const posteB = nomade.ajouterPoste(nomadId, 'B');
  avancer(2 * MIN); // A inactif 3 min, B plus récent => A verrouillé
  assert.equal(nomade.etat(nomadId, posteA).statut, 'verrouille');
  let eB = nomade.etat(nomadId, posteB);
  assert.equal(eB.finVerrouillage, null); // pas de compte à rebours trompeur sur B
  assert.equal(eB.autreUtilisePlusRecemment, false);
  avancer(1.5 * MIN); // B inactif 3,5 min, A verrouillé (ne compte pas comme utilisé)
  eB = nomade.etat(nomadId, posteB);
  assert.equal(eB.statut, 'active');
  avancer(1.5 * MIN); // 5 min sans activité nulle part depuis l'arrivée de B : fin
  assert.equal(nomade.etat(nomadId, posteB).motif, 'inactivite');
});

test('compte à rebours de verrouillage seulement si un autre poste est utilisé plus récemment', async () => {
  const { nomade, creer, avancer } = await contexte();
  const { nomadId, posteId: posteA } = creer();
  avancer(1 * MIN);
  const posteB = nomade.ajouterPoste(nomadId, 'B');
  assert.ok(nomade.etat(nomadId, posteA).finVerrouillage); // B plus récent : A peut être verrouillé
  assert.equal(nomade.etat(nomadId, posteB).finVerrouillage, null);
  avancer(1 * MIN);
  nomade.activite(nomadId, posteA); // A redevient le plus récent
  assert.equal(nomade.etat(nomadId, posteA).finVerrouillage, null);
  assert.ok(nomade.etat(nomadId, posteB).finVerrouillage);
});

test('trois postes : en travaillant sur le 3e, les deux premiers sont verrouillés', async () => {
  const { nomade, creer, avancer } = await contexte();
  const { nomadId, posteId: p1 } = creer();
  avancer(1 * MIN);
  const p2 = nomade.ajouterPoste(nomadId, 'Poste 2');
  avancer(1 * MIN);
  const p3 = nomade.ajouterPoste(nomadId, 'Poste 3');
  // Travail sur le poste 3 toutes les 30 s
  for (let i = 0; i < 8; i++) {
    avancer(0.5 * MIN);
    nomade.activite(nomadId, p3);
  }
  // t+6 min : poste 1 inactif depuis 6 min, poste 2 depuis 5 min (> 3 min)
  assert.equal(nomade.etat(nomadId, p1).statut, 'verrouille');
  assert.equal(nomade.etat(nomadId, p2).statut, 'verrouille');
  assert.equal(nomade.etat(nomadId, p3).statut, 'active');
  assert.equal(nomade.etat(nomadId, p3).finVerrouillage, null); // dernier poste utilisé

  // L'utilisateur passe au poste 2 (déverrouillage par le MIE) : le poste 3 sera verrouillé après 3 min
  nomade.deverrouiller(nomadId, p2);
  for (let i = 0; i < 6; i++) {
    avancer(0.5 * MIN);
    nomade.activite(nomadId, p2);
  }
  assert.equal(nomade.etat(nomadId, p3).statut, 'verrouille');
  assert.equal(nomade.etat(nomadId, p1).statut, 'verrouille');
  assert.equal(nomade.etat(nomadId, p2).statut, 'active');
});

test('l\'activité d\'un poste prolonge la session pour tous les postes', async () => {
  const { nomade, creer, avancer } = await contexte();
  const { nomadId, posteId: posteA } = creer();
  const posteB = nomade.ajouterPoste(nomadId, 'B');
  for (let i = 0; i < 6; i++) {
    avancer(2 * MIN);
    nomade.activite(nomadId, posteB);
  }
  assert.equal(nomade.etat(nomadId, posteB).statut, 'active'); // 12 min, actif toutes les 2 min
  assert.equal(nomade.etat(nomadId, posteA).statut, 'verrouille'); // A inactif mais session vivante
});

test('durée maximale : fin à 4 h même avec de l\'activité', async () => {
  const { nomade, creer, avancer } = await contexte();
  const { nomadId, posteId } = creer();
  for (let m = 0; m < 238; m += 2) {
    avancer(2 * MIN);
    nomade.activite(nomadId, posteId);
  }
  assert.equal(nomade.etat(nomadId, posteId).statut, 'active');
  avancer(2 * MIN);
  const e = nomade.etat(nomadId, posteId);
  assert.equal(e.statut, 'terminee');
  assert.equal(e.motif, 'duree_max');
});

test('nouvelle connexion PSC : la session précédente est terminée et son proxy fermé', async () => {
  const { nomade, creer, deconnexions } = await contexte();
  const a = creer('proxy-1');
  const b = creer('proxy-2');
  assert.equal(nomade.etat(a.nomadId, a.posteId).motif, 'nouvelle_connexion');
  assert.equal(nomade.etat(b.nomadId, b.posteId).statut, 'active');
  assert.deepEqual(deconnexions, ['proxy-1']);
});

test('quitter un poste : les autres postes gardent la session ; déconnexion : fin partout', async () => {
  const { nomade, creer, deconnexions } = await contexte();
  const { nomadId, posteId: posteA } = creer();
  const posteB = nomade.ajouterPoste(nomadId, 'B');
  nomade.quitterPoste(posteA);
  assert.equal(nomade.etat(nomadId, posteA).motif, 'poste_quitte');
  assert.equal(nomade.etat(nomadId, posteB).statut, 'active');
  assert.equal(deconnexions.length, 0);
  nomade.terminer(nomadId, 'deconnexion');
  assert.equal(nomade.etat(nomadId, posteB).motif, 'deconnexion');
  assert.deepEqual(deconnexions, ['proxy-1']);
  assert.equal(nomade.etat('inconnue', 'x').motif, 'inconnue');
});

test('balayage périodique : fin pour inactivité sans requête des postes', async () => {
  const { nomade, creer, avancer, deconnexions } = await contexte();
  const { nomadId } = creer();
  avancer(6 * MIN);
  nomade.balayer();
  assert.equal(nomade.session(nomadId).statut, 'terminee');
  assert.deepEqual(deconnexions, ['proxy-1']);
});

test('libellé du poste depuis le User-Agent', () => {
  assert.equal(libellePoste('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 Edg/130.0'), 'Edge · Windows');
  assert.equal(libellePoste('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'), 'Chrome · Windows');
  assert.equal(libellePoste(''), 'Navigateur');
});

test('changer d\'utilisateur sur un poste actif : le MIE décide', async () => {
  const { comptes, compte, nomade, creer } = await contexte();
  const { presenterMie } = await import('../src/routes/nomade.js');
  const { compte: b } = await comptes.creer({ login: 'pharma', motDePasse: 'motdepasse-long-2', confirmation: 'motdepasse-long-2', rpps: '99700914536' });
  const { compte: c } = await comptes.creer({ login: 'autre', motDePasse: 'motdepasse-long-3', confirmation: 'motdepasse-long-3', rpps: '99700000001' });
  // A : poste 1 (actif) et poste 2 ; B : connecté sur son propre poste
  const { nomadId: sessionA, posteId: poste1 } = creer('proxy-a');
  const poste2 = nomade.ajouterPoste(sessionA, 'Firefox · Linux', 'fido');
  const { nomadId: sessionB } = nomade.creer({ userId: b.id, proxySessionId: 'proxy-b', nationalId: '899700914536', userinfo: { SubjectNameID: '899700914536' }, choixActivite: { key: 'k' }, libellePoste: 'Chrome · Windows' });
  const base = { nomadId: sessionA, posteId: poste1, libelle: 'Edge · Windows', mode: 'fido' };

  assert.equal(presenterMie(nomade, { ...base, userId: compte.id }).action, 'deverrouille', 'MIE du titulaire : la session reste la sienne');
  assert.equal(presenterMie(nomade, { ...base, userId: c.id }).action, 'aucune', 'MIE sans session : connexion PSC nécessaire');

  const r = presenterMie(nomade, { ...base, userId: b.id });
  assert.equal(r.action, 'change');
  assert.equal(r.nomadId, sessionB, 'le poste passe sur la session de B');
  assert.equal(nomade.etat(sessionA, poste2).statut, 'active', 'la session de A continue sur son autre poste');
  assert.ok(!nomade.etat(sessionA, poste2).postes.some((p) => p.id === poste1), 'le poste a quitté la session de A');
});

/** Contexte avec un faux proxy qui répond à /refresh avec les statuts donnés, dans l'ordre. */
async function contexteRefresh(statuts, s = {}) {
  const db = openDb(':memory:');
  const comptes = new Comptes(db);
  const { compte } = await comptes.creer({ login: 'doc', motDePasse: 'motdepasse-long-1', confirmation: 'motdepasse-long-1', rpps: '99700506928' });
  const horloge = { t: 1_000_000_000_000 };
  const appels = { refresh: [], disconnect: [] };
  const proxy = {
    disconnect: async (id) => appels.disconnect.push(id),
    refresh: async (id) => { appels.refresh.push(id); return { status: statuts.shift() ?? 200 }; },
  };
  const nomade = new SessionsNomades(db, { sessionNomade: { ...cfg.sessionNomade, inactiviteMinutes: 30, rafraichissementMinutes: 20, ...s } }, { proxy, now: () => horloge.t });
  const { nomadId, posteId } = nomade.creer({ userId: compte.id, proxySessionId: 'proxy-1', nationalId: '899700506928', userinfo: {}, choixActivite: { key: 'k' }, libellePoste: 'Edge · Windows' });
  return { db, nomade, nomadId, posteId, appels, avancer: (ms) => (horloge.t += ms) };
}

test('rafraîchissement : pas avant 20 min ; après 20 min avec activité, /refresh et horodatage mis à jour', async () => {
  const { nomade, nomadId, posteId, appels, avancer } = await contexteRefresh([200]);
  avancer(10 * MIN); nomade.activite(nomadId, posteId);
  assert.deepEqual(await nomade.rafraichir(), { rafraichies: 0, terminees: 0, echecs: 0 }, 'moins de 20 min');
  avancer(10 * MIN);
  assert.deepEqual(await nomade.rafraichir(), { rafraichies: 1, terminees: 0, echecs: 0 });
  assert.deepEqual(appels.refresh, ['proxy-1']);
  assert.equal(nomade.session(nomadId).dernier_rafraichissement, 1_000_000_000_000 + 20 * MIN);
  assert.equal((await nomade.rafraichir()).rafraichies, 0, 'rien de plus tant que 20 min ne sont pas écoulées');
});

test('rafraîchissement : sans activité depuis le dernier, rien (PSC expire avec la session nomade)', async () => {
  const { nomade, appels, avancer } = await contexteRefresh([200]);
  avancer(25 * MIN);
  assert.equal((await nomade.rafraichir()).rafraichies, 0);
  assert.equal(appels.refresh.length, 0);
});

test('rafraîchissement refusé (4xx) : fin de la session nomade, motif psc_expiree, proxy fermé', async () => {
  const { nomade, nomadId, posteId, appels, avancer } = await contexteRefresh([401]);
  avancer(21 * MIN); nomade.activite(nomadId, posteId);
  assert.equal((await nomade.rafraichir()).terminees, 1);
  const n = nomade.session(nomadId);
  assert.equal(n.statut, 'terminee');
  assert.equal(n.motif_fin, 'psc_expiree');
  assert.deepEqual(appels.disconnect, ['proxy-1']);
});

test('rafraîchissement en échec (5xx, réseau) : session conservée, nouvel essai au balayage suivant', async () => {
  const { nomade, nomadId, posteId, appels, avancer } = await contexteRefresh([503, 200]);
  avancer(21 * MIN); nomade.activite(nomadId, posteId);
  assert.equal((await nomade.rafraichir()).echecs, 1);
  assert.equal(nomade.session(nomadId).statut, 'active');
  assert.equal((await nomade.rafraichir()).rafraichies, 1, 'nouvel essai');
  assert.equal(appels.refresh.length, 2);
});

test('rafraîchissement : base créée avant la colonne dernier_rafraichissement (migration)', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const os = await import('node:os');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const fichier = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lps-')), 'ancienne.db');
  const ancienne = new DatabaseSync(fichier);
  ancienne.exec(`CREATE TABLE nomad_sessions (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, proxy_session_id TEXT NOT NULL,
    national_id TEXT, userinfo TEXT NOT NULL, choix_activite TEXT, choix_lieu_requis INTEGER NOT NULL DEFAULT 0,
    cree_le INTEGER NOT NULL, expire_le INTEGER NOT NULL, derniere_activite INTEGER NOT NULL,
    statut TEXT NOT NULL DEFAULT 'active', motif_fin TEXT, termine_le INTEGER)`);
  ancienne.close();
  const db = openDb(fichier);
  assert.ok(db.prepare('PRAGMA table_info(nomad_sessions)').all().some((c) => c.name === 'dernier_rafraichissement'));
  db.close();
});
