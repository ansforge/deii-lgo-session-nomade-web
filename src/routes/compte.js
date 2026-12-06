import express from 'express';
import { LimiteurConnexion, MOT_DE_PASSE_MIN } from '../comptes.js';

const DEFI_MAX_AGE_MS = 3 * 60 * 1000;

/** Middleware : compte connecté (login / mot de passe ou PSC rattaché par le RPPS). */
export function requireCompte(req, res, next) {
  if (req.session.compteId) return next();
  if (req.accepts(['html', 'json']) === 'json') return res.status(401).json({ erreur: 'Compte non connecté' });
  res.redirect('/compte/connexion');
}

/** Ouvre une session de compte en régénérant la session (évite la fixation), en gardant la session PSC. */
function ouvrirSessionCompte(req, compte, cb) {
  const garder = ['proxySessionId', 'nationalId', 'userinfo', 'choixActivite', 'choixLieuRequis', 'connecteA'];
  const conserve = Object.fromEntries(garder.map((k) => [k, req.session[k]]));
  req.session.regenerate((err) => {
    if (err) return cb(err);
    Object.assign(req.session, conserve, { compteId: compte.id });
    req.session.save(cb);
  });
}

export function compteRouter({ cfg, comptes, fido }) {
  const router = express.Router();
  const limiteur = new LimiteurConnexion();

  // --- Création de compte
  router.get('/inscription', (req, res) => res.render('compte/inscription', { valeurs: {}, erreurs: {}, min: MOT_DE_PASSE_MIN }));

  router.post('/inscription', async (req, res, next) => {
    try {
      const { compte, erreurs } = await comptes.creer(req.body);
      if (erreurs) {
        return res.status(400).render('compte/inscription', { valeurs: req.body, erreurs, min: MOT_DE_PASSE_MIN });
      }
      console.log(`[compte] création ${compte.login} (RPPS ${compte.rpps})`);
      ouvrirSessionCompte(req, compte, (err) => (err ? next(err) : res.redirect('/compte')));
    } catch (e) {
      next(e);
    }
  });

  // --- Connexion login / mot de passe
  router.get('/connexion', (req, res) => res.render('compte/connexion', { login: '', erreur: null }));

  router.post('/connexion', async (req, res, next) => {
    try {
      const login = (req.body.login || '').trim();
      if (limiteur.bloque(login)) {
        return res.status(429).render('compte/connexion', { login, erreur: 'Trop d\'essais : réessayez dans quelques minutes.' });
      }
      const compte = await comptes.authentifier(login, req.body.motDePasse);
      if (!compte) {
        limiteur.echec(login);
        return res.status(401).render('compte/connexion', { login, erreur: 'Login ou mot de passe incorrect.' });
      }
      limiteur.succes(login);
      console.log(`[compte] connexion ${compte.login}`);
      ouvrirSessionCompte(req, compte, (err) => (err ? next(err) : res.redirect('/compte')));
    } catch (e) {
      next(e);
    }
  });

  // --- Espace du compte : parcours d'enrôlement
  router.get('/', requireCompte, (req, res) => {
    const compte = comptes.parId(req.session.compteId);
    res.render('compte/espace', {
      compte,
      cles: fido.cles(compte.id),
      portailPsc: cfg.psc?.portailEnrolementUrl || '',
      message: req.session.flash || null,
    });
    delete req.session.flash;
  });

  // Étape 4 : retour du portail PSC, confirmation déclarative de l'enrôlement de la clé de sécurité sur PSC
  router.post('/psc-enrolement', requireCompte, (req, res) => {
    const confirme = req.body.confirme === 'oui';
    if (confirme && !fido.cles(req.session.compteId).length) {
      req.session.flash = { type: 'alerte', texte: "Enrôlez d'abord votre clé de sécurité dans l'appli." };
    } else {
      comptes.confirmerEnrolementPsc(req.session.compteId, confirme);
      req.session.flash = confirme
        ? { type: 'ok', texte: 'Enrôlement PSC confirmé : vous pouvez vous connecter avec Pro Santé Connect.' }
        : { type: 'info', texte: 'Confirmation de l\'enrôlement PSC retirée.' };
    }
    res.redirect('/compte');
  });

  // Suppression de l'enrôlement d'une clé de sécurité dans l'appli (l'enrôlement sur le portail PSC n'est pas touché)
  router.post('/cles/:id/supprimer', requireCompte, (req, res) => {
    const ok = fido.supprimer(req.session.compteId, req.params.id);
    if (!ok) {
      req.session.flash = { type: 'alerte', texte: 'Clé de sécurité introuvable.' };
    } else if (!fido.cles(req.session.compteId).length) {
      // Plus aucune clé de sécurité : l'enrôlement est à refaire, y compris sa confirmation côté PSC
      comptes.confirmerEnrolementPsc(req.session.compteId, false);
      req.session.flash = {
        type: 'info',
        texte: "Enrôlement de la clé de sécurité supprimé. Vous n'avez plus de clé de sécurité enrôlée : reprise et déverrouillage de session nomade impossibles. "
          + 'Pour retirer aussi la clé de sécurité de Pro Santé Connect, passez par le portail PSC.',
      };
    } else {
      req.session.flash = { type: 'info', texte: 'Enrôlement de la clé de sécurité supprimé. Le portail Pro Santé Connect n\'est pas modifié.' };
    }
    console.log(`[fido] enrôlement d'une clé de sécurité supprimé pour le compte ${req.session.compteId}`);
    res.redirect('/compte');
  });

  return router;
}

/** API JSON appelée par public/js/webauthn.js. */
export function fidoRouter({ comptes, fido }) {
  const router = express.Router();
  router.use(express.json({ limit: '50kb' }));

  const defi = (req, usage, challenge) => (req.session.fidoDefi = { usage, challenge, at: Date.now() });
  const lireDefi = (req, usage) => {
    const d = req.session.fidoDefi;
    delete req.session.fidoDefi; // usage unique
    return d && d.usage === usage && Date.now() - d.at < DEFI_MAX_AGE_MS ? d.challenge : null;
  };

  // Enrôlement d'une clé de sécurité pour le compte connecté
  // Une seule clé de sécurité par compte : pour en enrôler une autre, supprimer d'abord celle enrôlée
  const UNE_SEULE_CLE = "Une seule clé de sécurité par compte : supprimez d'abord la clé enrôlée pour en enrôler une autre.";

  router.post('/enrolement/options', requireCompte, async (req, res, next) => {
    try {
      if (fido.cles(req.session.compteId).length) return res.status(409).json({ erreur: UNE_SEULE_CLE });
      const options = await fido.optionsEnrolement(comptes.parId(req.session.compteId));
      defi(req, 'enrolement', options.challenge);
      res.json(options);
    } catch (e) {
      next(e);
    }
  });

  router.post('/enrolement/verification', requireCompte, async (req, res) => {
    const challenge = lireDefi(req, 'enrolement');
    if (!challenge) return res.status(400).json({ erreur: 'Défi expiré ou absent : recommencez.' });
    try {
      const compte = comptes.parId(req.session.compteId);
      if (fido.cles(compte.id).length) return res.status(409).json({ erreur: UNE_SEULE_CLE });
      const id = await fido.verifierEnrolement(compte, req.body.credential, challenge, req.body.libelle);
      if (!id) return res.status(400).json({ erreur: 'Enrôlement refusé.' });
      console.log(`[fido] clé enrôlée pour ${compte.login}`);
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ erreur: `Réponse FIDO invalide : ${e.message}` });
    }
  });

  // Test d'une clé enrôlée (authentification FIDO limitée aux clés du compte)
  router.post('/test/options', requireCompte, async (req, res, next) => {
    try {
      const options = await fido.optionsAuthentification(comptes.parId(req.session.compteId));
      defi(req, 'test', options.challenge);
      res.json(options);
    } catch (e) {
      next(e);
    }
  });

  router.post('/test/verification', requireCompte, async (req, res) => {
    const challenge = lireDefi(req, 'test');
    if (!challenge) return res.status(400).json({ erreur: 'Défi expiré ou absent : recommencez.' });
    try {
      const r = await fido.verifierAuthentification(req.body.credential, challenge, req.session.compteId);
      if (!r) return res.status(401).json({ erreur: 'Clé de sécurité non reconnue pour ce compte.' });
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ erreur: `Réponse FIDO invalide : ${e.message}` });
    }
  });

  return router;
}
