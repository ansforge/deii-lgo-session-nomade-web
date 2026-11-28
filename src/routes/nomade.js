import express from 'express';
import { libellePoste, MOTIFS } from '../nomade.js';

const DEFI_MAX_AGE_MS = 3 * 60 * 1000;
const CHAMPS_SESSION = ['nomadId', 'posteId', 'proxySessionId', 'nationalId', 'userinfo', 'choixActivite', 'choixLieuRequis', 'compteId'];

/**
 * Middleware : rattache la requête à la session nomade du poste.
 *  - session terminée : nettoie la session de l'appli et mémorise le motif (affiché une fois) ;
 *  - session active : recharge depuis la base les données partagées (session proxy, userinfo, lieu)
 *    et enregistre l'activité du poste (sauf pour la consultation d'état, appelée périodiquement) ;
 *  - poste verrouillé : seules les routes /nomade/* et la déconnexion restent accessibles.
 */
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
    };

    if (etat.statut !== 'verrouille' && req.path !== '/nomade/etat' && !req.sansActivite) nomade.activite(nomadId, posteId);
    next();
  };
}

/** Middleware placé après le calcul des données de vue : bloque un poste verrouillé. */
export function verrouGate(req, res, next) {
  const etat = res.locals.nomade;
  if (etat?.statut !== 'verrouille') return next();
  // Client lourd : il peut toujours quitter la session (le déverrouillage passe par le navigateur)
  if (req.path.startsWith('/nomade/') || req.path === '/auth/logout' || req.path === '/poste/api/quitter') return next();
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
