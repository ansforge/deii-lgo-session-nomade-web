import express from 'express';
import { refuserHorsPsc } from './horsPsc.js';
import { erreurProxy } from './patient.js';
import { comptesPourPoste, presenterMie, titulaireSession, messageSansSession } from './nomade.js';
import { contexteProfessionnel } from '../psc/professionnel.js';
import { buildInsiRequest, parseInsiResponse, INSI_ACTION } from '../soap/insi.js';
import { buildDmpTestExistence, parseDmpTestExistence, DMP_TD02_ACTION } from '../soap/dmp.js';

/**
 * Client lourd (architecture mixte navigateur + client lourd + serveur), voir src/clientLourd.js.
 *
 * Navigateur :
 *   GET  /poste/connexion   ouverte par le client (redirect_uri loopback, state, PKCE, mode, libelle)
 *   GET  /poste/autoriser   authentification si besoin, puis consentement de l'utilisateur
 *   POST /poste/autoriser   crée le poste « client » et redirige vers 127.0.0.1 avec le code
 *   POST /poste/annuler     renvoie error=access_denied au client
 *   GET  /poste/deverrouiller?demande=…  poste client verrouillé : « Présenter ma clé de sécurité »
 *   POST /poste/deverrouiller/options | verification   (WebAuthn) : le titulaire déverrouille, un autre
 *        professionnel ayant une session nomade active fait passer le poste sur sa session (même jeton)
 * Client lourd (serveur à serveur, sans cookie) :
 *   POST /poste/jeton       code + code_verifier -> jeton poste (Bearer)
 *   /poste/api/*            session, activite, insi, dmp, deverrouillage, quitter (Authorization: Bearer)
 *   /poste/api/mss/*        messagerie MSSanté : etat, dossiers, messages, message, piece, envoyer, reglages
 */

const COOKIE = 'lps.poste';

function lireCookie(req, nom) {
  for (const morceau of (req.headers.cookie || '').split(';')) {
    const [k, ...v] = morceau.trim().split('=');
    if (k === nom) return decodeURIComponent(v.join('='));
  }
  return null;
}

/**
 * Middleware placé AVANT express-session : une requête /poste/api/* portant un jeton poste reçoit une
 * session de requête construite depuis le jeton (poste nomade ou accès hors PSC). express-session ne
 * crée alors ni session ni cookie, et les middlewares existants (session nomade, hors PSC, verrou)
 * s'appliquent au client lourd comme à un navigateur.
 */
export function jetonPosteMiddleware(clients) {
  return (req, res, next) => {
    if (!req.path.startsWith('/poste/api/')) return next();
    const m = /^Bearer\s+([A-Za-z0-9_-]+)$/.exec(req.get('Authorization') || '');
    if (!m) return next(); // refusé par l'API (401)
    const lien = clients.jeton(m[1]);
    if (!lien) return res.status(401).json({ statut: 'terminee', erreur: 'Jeton poste inconnu ou expiré : reconnectez le client.' });
    req.jetonPoste = lien;
    req.jetonValeur = m[1];
    // Consultation périodique de l'état : ne compte pas comme une activité de l'utilisateur
    req.sansActivite = req.method === 'GET' && req.path === '/poste/api/session';
    const donnees =
      lien.type === 'nomade' ? { nomadId: lien.nomadId, posteId: lien.posteId } : { compteId: lien.compteId, horsPsc: lien.horsPsc };
    const fin = (cb) => cb && cb();
    req.session = Object.assign(donnees, { save: fin, regenerate: fin, destroy: fin, reload: fin, touch() {} });
    next();
  };
}

/** Après une connexion lancée depuis /poste/autoriser, le retour à l'accueil ramène à la demande du client. */
export function retourDemandePoste(clients) {
  return (req, res, next) => {
    if (req.method !== 'GET' || req.path !== '/') return next();
    const demande = clients.demande(lireCookie(req, COOKIE));
    if (demande && (req.session.nomadId || req.session.horsPsc || req.session.proxySessionId)) return res.redirect('/poste/autoriser');
    next();
  };
}

/** Ce que le navigateur peut transmettre au client pour cette demande. */
function etatNavigateur(req, res, demande, nomade) {
  if (req.session.nomadId) {
    const poste = nomade.poste(req.session.posteId);
    const recent = Boolean(poste && poste.cree_le >= demande.creeLe);
    const lieuRequis = Boolean(req.session.choixLieuRequis);
    return { type: 'nomade', recent, lieuRequis, pret: !lieuRequis && (demande.mode !== 'nomade' || recent) };
  }
  if (req.session.horsPsc) {
    const recent = req.session.horsPsc.depuis >= demande.creeLe;
    return { type: 'horsPsc', recent, pret: demande.mode !== 'nomade' || recent };
  }
  if (req.session.proxySessionId) return { type: 'pscSansCompte', pret: false };
  return { type: 'aucun', pret: false };
}

export function posteRouter({ cfg, clients, nomade, proxy, acces, fido, comptes, mss }) {
  const router = express.Router();
  // Messagerie : corps plus gros (pièces jointes), lu par son propre analyseur
  const json = express.json({ limit: '50kb' });
  router.use((req, res, next) => (req.path.startsWith('/api/mss/') ? next() : json(req, res, next)));
  const https = cfg.app.publicUrl.startsWith('https://');
  const uvNomade = cfg.sessionNomade?.userVerification || 'discouraged';

  router.use((req, res, next) => {
    if (clients.actif) return next();
    res.status(404).json({ erreur: 'Client lourd désactivé (clientLourd.actif).' });
  });

  const demandeCourante = (req) => {
    const id = lireCookie(req, COOKIE);
    return { id, demande: clients.demande(id) };
  };
  const demandeExpiree = (res) =>
    res.status(400).render('error', {
      titre: 'Demande du client lourd expirée',
      message: 'Aucune demande de connexion en cours dans ce navigateur (ou elle a expiré). Relancez la connexion depuis le client lourd.',
    });
  const terminerDemande = (res, id) => {
    clients.fermerDemande(id);
    res.clearCookie(COOKIE, { path: '/' });
  };

  // --- Navigateur
  router.get('/connexion', (req, res) => {
    const { erreur, demande } = clients.validerDemande(req.query);
    if (erreur) return res.status(400).render('error', { titre: 'Demande du client lourd refusée', message: erreur });
    const ancienne = lireCookie(req, COOKIE);
    if (ancienne) clients.fermerDemande(ancienne);
    const id = clients.ouvrirDemande(demande);
    res.cookie(COOKIE, id, { httpOnly: true, sameSite: 'lax', secure: https, path: '/', maxAge: clients.demandeMs });
    console.log(`[client lourd] demande de connexion (${demande.libelle}${demande.mode ? ', mode ' + demande.mode : ''})`);
    res.redirect(303, '/poste/autoriser');
  });

  router.get('/autoriser', (req, res) => {
    const { demande } = demandeCourante(req);
    if (!demande) return demandeExpiree(res);
    res.render('poste/autoriser', {
      demande,
      port: new URL(demande.redirectUri).port,
      navigateur: etatNavigateur(req, res, demande, nomade),
    });
  });

  router.post('/autoriser', (req, res) => {
    const { id, demande } = demandeCourante(req);
    if (!demande) return demandeExpiree(res);
    const nav = etatNavigateur(req, res, demande, nomade);
    if (!nav.pret) return res.redirect(303, '/poste/autoriser');
    let lien;
    if (nav.type === 'nomade') {
      // Le client lourd devient un poste de la session nomade (mode « client »)
      const posteId = nomade.ajouterPoste(req.session.nomadId, demande.libelle, 'client');
      lien = { type: 'nomade', nomadId: req.session.nomadId, posteId };
    } else {
      // Accès hors PSC : même début (durée maximale) que dans le navigateur, inactivité propre au client
      const h = req.session.horsPsc;
      lien = { type: 'horsPsc', compteId: req.session.compteId, horsPsc: { depuis: h.depuis, derniereActivite: Date.now(), credentialId: h.credentialId } };
    }
    const code = clients.emettreCode(demande, lien);
    terminerDemande(res, id);
    console.log(`[client lourd] accès autorisé (${demande.libelle}, ${nav.type === 'nomade' ? 'session nomade' : 'hors PSC'}) : code envoyé au poste`);
    res.redirect(303, clients.urlRetour(demande, { code }));
  });

  router.post('/annuler', (req, res) => {
    const { id, demande } = demandeCourante(req);
    if (!demande) return demandeExpiree(res);
    terminerDemande(res, id);
    res.redirect(303, clients.urlRetour(demande, { error: 'access_denied' }));
  });

  // --- Navigateur : déverrouillage du poste client avec la clé de sécurité du titulaire (même poste, même jeton)
  const lireDeverrouillage = (id) => {
    const d = clients.deverrouillage(id);
    if (!d) return null;
    const n = nomade.session(d.nomadId);
    const p = nomade.poste(d.posteId);
    if (!n || n.statut !== 'active' || !p || p.statut !== 'active') return null;
    return { d, n, p };
  };
  const deverrouillageExpire = 'Demande de déverrouillage expirée ou inconnue : relancez-la depuis le client lourd.';

  router.get('/deverrouiller', (req, res) => {
    const x = lireDeverrouillage(req.query.demande);
    if (!x) return res.status(400).render('error', { titre: 'Déverrouillage du client lourd', message: deverrouillageExpire });
    res.render('poste/deverrouiller', {
      demandeId: String(req.query.demande),
      libellePoste: x.p.libelle,
      titulaire: titulaireSession(x.n, cfg),
      dejaDeverrouille: !x.p.verrouille,
    });
  });

  router.post('/deverrouiller/options', async (req, res, next) => {
    try {
      const x = lireDeverrouillage(req.body?.demande);
      if (!x) return res.status(400).json({ erreur: deverrouillageExpire });
      // clé de sécurité du titulaire (déverrouillage) ou d'un professionnel ayant une session nomade active (bascule)
      const options = await fido.optionsAuthentificationPour(comptesPourPoste(nomade, x.n, fido), uvNomade);
      if (!options) return res.status(404).json({ erreur: 'Aucune clé de sécurité enrôlée.' });
      x.d.challenge = options.challenge;
      res.json(options);
    } catch (e) {
      next(e);
    }
  });

  router.post('/deverrouiller/verification', async (req, res) => {
    const x = lireDeverrouillage(req.body?.demande);
    if (!x || !x.d.challenge) return res.status(400).json({ erreur: deverrouillageExpire });
    const challenge = x.d.challenge;
    x.d.challenge = null; // défi à usage unique
    try {
      const r = await fido.verifierAuthentification(req.body.credential, challenge);
      if (!r) return res.status(401).json({ erreur: 'Clé de sécurité non reconnue.' });
      const resultat = presenterMie(nomade, { nomadId: x.d.nomadId, posteId: x.d.posteId, userId: r.userId, libelle: x.p.libelle, mode: 'client' });
      if (resultat.action === 'aucune') {
        return res.status(404).json({
          erreur: `${messageSansSession(comptes?.parId(r.userId)?.login)} Dans le client lourd, sur l'écran du poste verrouillé : « Changer d'utilisateur », puis connexion Pro Santé Connect.`,
        });
      }
      clients.fermerDeverrouillage(req.body.demande);
      if (resultat.action === 'deverrouille') {
        console.log(`[client lourd] poste « ${x.p.libelle} » déverrouillé par la clé de sécurité du titulaire`);
        return res.json({ action: 'deverrouille' });
      }
      // Bascule : le jeton du client suit le poste dans la session du professionnel qui a présenté sa clé de sécurité
      clients.relierPoste(x.d.posteId, { type: 'nomade', nomadId: resultat.nomadId, posteId: resultat.posteId });
      const titulaire = titulaireSession(nomade.session(resultat.nomadId), cfg);
      console.log(`[client lourd] poste « ${x.p.libelle} » repris par un autre professionnel (session de ${titulaire})`);
      res.json({ action: 'change', titulaire });
    } catch (e) {
      res.status(400).json({ erreur: `Réponse FIDO invalide : ${e.message}` });
    }
  });

  // --- Client lourd : échange du code (sans cookie ; réponse jamais mise en cache)
  router.post('/jeton', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const b = req.body || {};
    if (b.grant_type !== 'authorization_code') return res.status(400).json({ error: 'unsupported_grant_type' });
    const r = clients.echangerCode({ code: b.code, codeVerifier: b.code_verifier, redirectUri: b.redirect_uri });
    if (r.erreur) {
      console.log(`[client lourd] échange du code refusé : ${r.description}`);
      return res.status(400).json({ error: r.erreur, error_description: r.description });
    }
    res.json({
      access_token: r.jeton,
      token_type: 'Bearer',
      expires_in: r.expiresIn,
      mode: r.lien.type === 'nomade' ? 'psc' : 'horsPsc',
    });
  });

  // --- Client lourd : API (jeton poste)
  const api = express.Router();
  const pro = (req) => contexteProfessionnel(req.session.userinfo, req.session.choixActivite, cfg);

  api.use((req, res, next) => {
    if (!req.jetonPoste) return res.status(401).json({ erreur: 'Jeton poste requis (Authorization: Bearer).' });
    if (req.session.nomadId || req.session.horsPsc) return next();
    // Session nomade ou accès hors PSC terminé : le jeton ne sert plus
    clients.revoquer(req.jetonValeur);
    res.status(401).json({ statut: 'terminee', motif: req.session.nomadeTermine || req.session.horsPscTermine || 'session terminée' });
  });

  const etatClient = (req, res) => {
    const compte = res.locals.compte;
    const commun = { patientParDefaut: cfg.patientParDefaut };
    if (req.session.nomadId) {
      const p = res.locals.pro;
      const n = res.locals.nomade;
      return {
        ...commun,
        mode: 'psc',
        statut: n.statut,
        utilisateur: { prenom: p.prenom, nom: p.nom, nationalId: p.nationalId, login: compte?.login || null },
        lieu: p.structureLibelle || p.identifiantStructure || null,
        lieuRequis: Boolean(req.session.choixLieuRequis),
        maintenant: n.maintenant,
        finInactivite: n.finInactivite,
        finMax: n.finMax,
        finVerrouillage: n.finVerrouillage,
        postes: n.postes,
      };
    }
    const h = req.session.horsPsc;
    return {
      ...commun,
      mode: 'horsPsc',
      statut: 'active',
      utilisateur: { prenom: compte?.prenom || '', nom: compte?.nom || '', login: compte?.login || null },
      maintenant: Date.now(),
      finInactivite: h.derniereActivite + acces.inactiviteMs,
      finMax: h.depuis + acces.dureeMaxMs,
    };
  };

  api.get('/session', (req, res) => res.json(etatClient(req, res)));
  api.post('/activite', (req, res) => res.json(etatClient(req, res)));

  const exigerLieu = (req, res, next) => {
    if (!req.session.choixLieuRequis) return next();
    res.status(409).json({ erreur: "Choisissez votre lieu d'exercice dans le navigateur (menu « Lieu d'exercice »)." });
  };
  const enJson = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (e) {
      console.error('[client lourd]', e.message);
      res.status(502).json({ erreur: e.name === 'TimeoutError' ? 'Pas de réponse du proxy dans le délai imparti.' : e.message });
    }
  };

  api.post('/insi', refuserHorsPsc, exigerLieu, enJson(async (req, res) => {
    const b = req.body || {};
    const patient = {
      nomNaissance: String(b.nomNaissance || '').trim().toUpperCase(),
      prenom: String(b.prenom || '').trim().toUpperCase(),
      sexe: b.sexe,
      dateNaissance: b.dateNaissance,
      lieuNaissance: String(b.lieuNaissance || '').trim(),
    };
    const xml = buildInsiRequest({ pro: pro(req), patient, lps: cfg.lps.insi });
    const r = await proxy.sendSoap(req.session.proxySessionId, cfg.proxy.routes.insi, xml, INSI_ACTION);
    const resultat = r.body.includes('Envelope') ? parseInsiResponse(r.body) : null;
    res.json({ patient, resultat, http: r.status, dureeMs: r.durationMs, erreur: resultat ? null : erreurProxy(r.status) });
  }));

  api.post('/dmp', refuserHorsPsc, exigerLieu, enJson(async (req, res) => {
    const b = req.body || {};
    const oidSaisi = String(b.oid || '').trim();
    const oid = cfg.lps.dmp.correspondanceOid?.[oidSaisi] || oidSaisi;
    const patient = { ins: String(b.ins || '').trim(), oid };
    const xml = buildDmpTestExistence({ pro: pro(req), patient, dmp: cfg.lps.dmp });
    const r = await proxy.sendSoap(req.session.proxySessionId, cfg.proxy.routes.dmpPatients, xml, DMP_TD02_ACTION);
    const resultat = r.body.includes('Envelope') ? parseDmpTestExistence(r.body) : null;
    res.json({ patient, resultat, http: r.status, dureeMs: r.durationMs, erreur: resultat ? null : erreurProxy(r.status) });
  }));

  // Poste verrouillé : demande de déverrouillage, ouverte par le client dans le navigateur
  api.post('/deverrouillage', (req, res) => {
    if (req.jetonPoste.type !== 'nomade') return res.status(409).json({ erreur: 'Pas de session nomade sur ce poste.' });
    const id = clients.ouvrirDeverrouillage(req.jetonPoste);
    res.json({
      url: `${cfg.app.publicUrl}/poste/deverrouiller?demande=${encodeURIComponent(id)}`,
      expires_in: Math.floor(clients.deverrouillageMs / 1000),
    });
  });

  // Le client quitte la session sur ce poste ; les autres postes continuent
  api.post('/quitter', (req, res) => {
    if (req.jetonPoste.type === 'nomade') nomade.quitterPoste(req.jetonPoste.posteId);
    clients.revoquer(req.jetonValeur);
    console.log('[client lourd] poste quitté');
    res.json({ ok: true });
  });

  // Messagerie MSSanté : le serveur de l'appli fait l'IMAP/SMTP ; le client lourd ne voit pas le jeton PSC
  if (mss) api.use('/mss', mss);

  router.use('/api', api);
  return router;
}
