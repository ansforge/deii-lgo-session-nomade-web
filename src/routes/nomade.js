import express from 'express';
import { libellePoste, MOTIFS } from '../nomade.js';
import { contexteProfessionnel } from '../psc/professionnel.js';

const DEFI_MAX_AGE_MS = 3 * 60 * 1000;
const CHAMPS_SESSION = ['nomadId', 'posteId', 'proxySessionId', 'nationalId', 'userinfo', 'choixActivite', 'choixLieuRequis', 'compteId'];

/**
 * Middleware : rattache la requête à la session nomade du poste.
 *  - session terminée : nettoie la session de l'appli et mémorise le motif (affiché une fois) ;
 *  - session active : recharge depuis la base les données partagées (session proxy, userinfo, lieu)
 *    et enregistre l'activité du poste (sauf pour la consultation d'état, appelée périodiquement) ;
 *  - poste verrouillé : seules les routes /nomade/* (MIE, quitter ce poste) restent accessibles.
 */

/** Nom du titulaire d'une session nomade (affiché sur l'écran de verrouillage). */
export function titulaireSession(n, cfg) {
  const p = contexteProfessionnel(JSON.parse(n.userinfo), JSON.parse(n.choix_activite || 'null'), cfg);
  return [p.prenom, p.nom].filter(Boolean).join(' ') || p.nationalId;
}

/**
 * Comptes dont le MIE est accepté sur un poste (verrouillé ou « Changer d'utilisateur ») : tous les comptes
 * enrôlés. Limiter la liste aux sessions actives ferait attendre le navigateur sans réponse quand le MIE
 * présenté n'en fait pas partie (la clé ne trouve aucun identifiant) : le serveur ne pourrait pas dire
 * « aucune session pour ce MIE ». C'est presenterMie qui décide ensuite.
 */
export function comptesPourPoste(nomade, n, fido) {
  return [...new Set([n.user_id, ...nomade.comptesActifs(), ...(fido?.comptesEnroles ? fido.comptesEnroles() : [])])];
}

/**
 * MIE présenté sur un poste verrouillé, le MIE décide (pas de choix pour l'utilisateur) :
 *  - titulaire de la session : le poste est déverrouillé ;
 *  - autre professionnel avec une session nomade active : le poste quitte la session du titulaire
 *    (qui continue sur ses autres postes) et rejoint celle du professionnel ;
 *  - sinon : aucune session pour ce MIE (connexion PSC nécessaire).
 */
export function presenterMie(nomade, { nomadId, posteId, userId, libelle, mode }) {
  const n = nomade.session(nomadId);
  if (n && n.statut === 'active' && n.user_id === userId) {
    nomade.deverrouiller(nomadId, posteId);
    return { action: 'deverrouille', nomadId, posteId };
  }
  const autre = nomade.activeDuCompte(userId);
  if (!autre || nomade.evaluer(autre.id)?.statut !== 'active') return { action: 'aucune' };
  nomade.quitterPoste(posteId);
  return { action: 'change', nomadId: autre.id, posteId: nomade.ajouterPoste(autre.id, libelle, mode) };
}

export const MESSAGE_SANS_SESSION = "Aucune session nomade active pour ce MIE : quittez ce poste, puis connectez-vous avec Pro Santé Connect.";
/** Message quand le MIE présenté appartient à un professionnel sans session nomade active. */
export const messageSansSession = (login) =>
  `Pas de session nomade active pour ${login || 'ce MIE'} : connectez-vous d'abord avec Pro Santé Connect.`;
export function nomadeMiddleware(nomade, cfg) {
  const s = cfg.sessionNomade || {};
  return (req, res, next) => {
    const { nomadId, posteId } = req.session;
    if (!nomadId) return next();

    const etat = nomade.etat(nomadId, posteId);
    if (etat.statut === 'terminee') {
      CHAMPS_SESSION.forEach((k) => delete req.session[k]);
      req.session.nomadeTermine = etat.libelleMotif;
      if (req.path === '/nomade/etat') return res.json(etat);
      return next();
    }

    const n = nomade.session(nomadId);
    Object.assign(req.session, {
      proxySessionId: n.proxy_session_id,
      nationalId: n.national_id,
      userinfo: JSON.parse(n.userinfo),
      choixActivite: JSON.parse(n.choix_activite || 'null'),
      choixLieuRequis: Boolean(n.choix_lieu_requis),
      compteId: n.user_id,
    });
    res.locals.nomade = {
      ...etat,
      heartbeatSecondes: s.heartbeatSecondes ?? 20,
      pollingSecondes: s.pollingSecondes ?? 10,
      inactiviteMinutes: s.inactiviteMinutes ?? 30,
      verrouillageMinutes: s.verrouillageMinutes ?? 10,
      titulaire: titulaireSession(n, cfg),
    };

    // Pas une activité de ce poste : consultation d'état, et page de déverrouillage du client lourd (le
    // navigateur y agit pour le client ; sinon il redeviendrait « dernier poste utilisé » au déverrouillage)
    const sansActivite = req.sansActivite || req.path === '/nomade/etat' || req.path.startsWith('/poste/deverrouiller');
    if (etat.statut !== 'verrouille' && !sansActivite) nomade.activite(nomadId, posteId);
    next();
  };
}

/** Middleware placé après le calcul des données de vue : bloque un poste verrouillé. */
export function verrouGate(req, res, next) {
  const etat = res.locals.nomade;
  if (etat?.statut !== 'verrouille') return next();
  // Restent permis : MIE et « quitter ce poste » (/nomade/*), et pour le client lourd quitter et demander le
  // déverrouillage ; la page de déverrouillage du client lourd reste accessible même si le navigateur est
  // lui-même un poste verrouillé. Pas de déconnexion de toute la session depuis un poste verrouillé : un
  // collègue ne doit pas pouvoir couper la session du titulaire sur tous ses postes.
  if (req.path.startsWith('/nomade/') || req.path.startsWith('/poste/deverrouiller')
      || req.path === '/poste/api/quitter' || req.path === '/poste/api/deverrouillage') return next();
  if (req.accepts(['html', 'json']) === 'json') return res.status(440).json(etat);
  res.status(423).render('nomade/verrouille');
}

export function nomadeRouter({ cfg, comptes, fido, nomade }) {
  const router = express.Router();
  router.use(express.json({ limit: '50kb' }));
  const uv = cfg.sessionNomade?.userVerification || 'discouraged';

  const defi = (req, usage, challenge) => (req.session.fidoDefi = { usage, challenge, at: Date.now() });
  const lireDefi = (req, usage) => {
    const d = req.session.fidoDefi;
    delete req.session.fidoDefi;
    return d && d.usage === usage && Date.now() - d.at < DEFI_MAX_AGE_MS ? d.challenge : null;
  };

  // État de la session vu de ce poste (appelé périodiquement : ne compte pas comme activité)
  router.get('/etat', (req, res) => {
    if (!req.session.nomadId) return res.json({ statut: 'aucune', motif: req.session.nomadeTermine || null });
    res.json(nomade.etat(req.session.nomadId, req.session.posteId));
  });

  // Signal d'activité de l'utilisateur (clics, saisie…), envoyé au plus toutes les heartbeatSecondes
  router.post('/activite', (req, res) => {
    if (!req.session.nomadId) return res.json({ statut: 'aucune' });
    res.json(nomade.etat(req.session.nomadId, req.session.posteId));
  });

  // --- Reprise de la session sur un autre poste avec le MIE (sans code PIN)
  router.post('/reprise/options', async (req, res, next) => {
    try {
      const options = await fido.optionsAuthentificationPour(nomade.comptesActifs(), uv);
      if (!options) return res.status(404).json({ erreur: 'Aucune session nomade active : connectez-vous avec Pro Santé Connect.' });
      defi(req, 'reprise', options.challenge);
      res.json(options);
    } catch (e) {
      next(e);
    }
  });

  router.post('/reprise/verification', async (req, res) => {
    const challenge = lireDefi(req, 'reprise');
    if (!challenge) return res.status(400).json({ erreur: 'Défi expiré ou absent : recommencez.' });
    try {
      const r = await fido.verifierAuthentification(req.body.credential, challenge);
      if (!r) return res.status(401).json({ erreur: 'MIE non reconnu.' });
      const session = nomade.activeDuCompte(r.userId);
      if (!session || nomade.evaluer(session.id)?.statut !== 'active') {
        return res.status(404).json({ erreur: 'Votre session nomade est terminée : reconnectez-vous avec Pro Santé Connect.' });
      }
      // Ce navigateur quitte une éventuelle session précédente
      if (req.session.posteId) nomade.quitterPoste(req.session.posteId);
      const posteId = nomade.ajouterPoste(session.id, libellePoste(req.get('User-Agent')), 'fido');
      const compte = comptes.parId(r.userId);
      console.log(`[nomade] reprise de la session de ${compte?.login} sur un nouveau poste (${libellePoste(req.get('User-Agent'))})`);
      req.session.regenerate((err) => {
        if (err) return res.status(500).json({ erreur: err.message });
        req.session.nomadId = session.id;
        req.session.posteId = posteId;
        req.session.save(() => res.json({ ok: true }));
      });
    } catch (e) {
      res.status(400).json({ erreur: `Réponse FIDO invalide : ${e.message}` });
    }
  });

  // --- Déverrouillage du poste avec le MIE (sans code PIN)
  router.post('/deverrouillage/options', async (req, res, next) => {
    try {
      if (!req.session.nomadId) return res.status(401).json({ erreur: 'Aucune session nomade sur ce poste.' });
      const options = await fido.optionsAuthentificationPour([req.session.compteId], uv);
      if (!options) return res.status(404).json({ erreur: 'Aucun MIE enrôlé pour ce compte.' });
      defi(req, 'deverrouillage', options.challenge);
      res.json(options);
    } catch (e) {
      next(e);
    }
  });

  router.post('/deverrouillage/verification', async (req, res) => {
    const challenge = lireDefi(req, 'deverrouillage');
    if (!challenge) return res.status(400).json({ erreur: 'Défi expiré ou absent : recommencez.' });
    if (!req.session.nomadId) return res.status(401).json({ erreur: 'Aucune session nomade sur ce poste.' });
    try {
      const r = await fido.verifierAuthentification(req.body.credential, challenge, req.session.compteId);
      if (!r) return res.status(401).json({ erreur: 'MIE non reconnu pour ce compte.' });
      nomade.deverrouiller(req.session.nomadId, req.session.posteId);
      console.log('[nomade] poste déverrouillé par le MIE');
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ erreur: `Réponse FIDO invalide : ${e.message}` });
    }
  });

  // --- Poste verrouillé : « Présenter mon MIE » (déverrouillage par le titulaire ou bascule vers la
  // session d'un autre professionnel), sans code PIN
  router.post('/poste/options', async (req, res, next) => {
    try {
      const n = req.session.nomadId ? nomade.session(req.session.nomadId) : null;
      if (!n) return res.status(401).json({ erreur: 'Aucune session nomade sur ce poste.' });
      const options = await fido.optionsAuthentificationPour(comptesPourPoste(nomade, n, fido), uv);
      if (!options) return res.status(404).json({ erreur: 'Aucun MIE enrôlé.' });
      defi(req, 'poste', options.challenge);
      res.json(options);
    } catch (e) {
      next(e);
    }
  });

  router.post('/poste/verification', async (req, res) => {
    const challenge = lireDefi(req, 'poste');
    if (!challenge) return res.status(400).json({ erreur: 'Défi expiré ou absent : recommencez.' });
    if (!req.session.nomadId) return res.status(401).json({ erreur: 'Aucune session nomade sur ce poste.' });
    try {
      const r = await fido.verifierAuthentification(req.body.credential, challenge);
      if (!r) return res.status(401).json({ erreur: 'MIE non reconnu.' });
      const resultat = presenterMie(nomade, {
        nomadId: req.session.nomadId,
        posteId: req.session.posteId,
        userId: r.userId,
        libelle: libellePoste(req.get('User-Agent')),
        mode: 'fido',
      });
      if (resultat.action === 'aucune') {
        console.log(`[nomade] MIE présenté sans session nomade active (${comptes.parId(r.userId)?.login})`);
        return res.status(404).json({ erreur: messageSansSession(comptes.parId(r.userId)?.login), sansSession: true });
      }
      if (resultat.action === 'deverrouille') {
        console.log('[nomade] poste déverrouillé par le MIE du titulaire');
        return res.json({ action: 'deverrouille' });
      }
      const titulaire = titulaireSession(nomade.session(resultat.nomadId), cfg);
      console.log(`[nomade] poste verrouillé repris par un autre professionnel (${comptes.parId(r.userId)?.login})`);
      req.session.regenerate((err) => {
        if (err) return res.status(500).json({ erreur: err.message });
        req.session.nomadId = resultat.nomadId;
        req.session.posteId = resultat.posteId;
        req.session.save(() => res.json({ action: 'change', titulaire }));
      });
    } catch (e) {
      res.status(400).json({ erreur: `Réponse FIDO invalide : ${e.message}` });
    }
  });

  // Changer d'utilisateur, nouvel utilisateur pas encore connecté : ce poste quitte la session (qui continue
  // sur les autres postes du titulaire) et le navigateur part sur la connexion Pro Santé Connect
  router.post('/changer', (req, res) => {
    if (req.session.posteId) nomade.quitterPoste(req.session.posteId);
    console.log("[nomade] changement d'utilisateur : connexion PSC d'un nouvel utilisateur sur ce poste");
    req.session.destroy(() => {
      res.clearCookie('lps.sid');
      res.redirect('/auth/login?nouvel=1');
    });
  });

  // Quitter la session sur ce poste seulement (les autres postes continuent)
  router.post('/quitter', (req, res) => {
    if (req.session.posteId) nomade.quitterPoste(req.session.posteId);
    req.session.destroy(() => {
      res.clearCookie('lps.sid');
      res.redirect('/');
    });
  });

  router.post('/message/fermer', (req, res) => {
    delete req.session.nomadeTermine;
    res.redirect('/');
  });

  return router;
}

export { MOTIFS };
