import express from 'express';
import { LimiteurConnexion } from '../comptes.js';
import { MOTIFS_HORS_PSC } from '../horsPsc.js';

const DEFI_MAX_AGE_MS = 3 * 60 * 1000;

/**
 * Middleware : contrôle la session hors PSC (inactivité, durée maximale) et note l'activité.
 * À la fin, le compte est déconnecté et le motif affiché une fois.
 */
export function horsPscMiddleware(acces) {
  return (req, res, next) => {
    const etat = req.session.horsPsc;
    if (!etat) return next();
    const motif = acces.actif ? acces.evaluer(etat) : 'desactive';
    if (motif) {
      delete req.session.horsPsc;
      delete req.session.compteId;
      req.session.horsPscTermine = MOTIFS_HORS_PSC[motif];
      console.log(`[hors PSC] session terminée : ${MOTIFS_HORS_PSC[motif]}`);
      return next();
    }
    if (!req.sansActivite) etat.derniereActivite = Date.now(); // consultation d'état du client lourd : pas une activité
    res.locals.horsPsc = { ...etat, inactiviteMinutes: acces.inactiviteMs / 60000 };
    next();
  };
}

/** Middleware : bloque les fonctions qui appellent les API PSC pendant un accès hors PSC. */
export function refuserHorsPsc(req, res, next) {
  if (!req.session.horsPsc) return next();
  if (req.accepts(['html', 'json']) === 'json') return res.status(503).json({ erreur: 'API PSC indisponibles hors Pro Santé Connect.' });
  res.status(503).render('error', {
    titre: 'Fonction indisponible hors Pro Santé Connect',
    message: "Les API INSi et DMP exigent une connexion Pro Santé Connect (session du proxy). Reconnectez-vous avec PSC dès qu'il est de nouveau disponible.",
  });
}

export function horsPscRouter({ comptes, fido, acces }) {
  const router = express.Router();
  router.use(express.json({ limit: '50kb' }));
  const limiteur = new LimiteurConnexion();
  const inconnu = 'Compte inconnu ou sans clé de sécurité enrôlée.';

  router.use((req, res, next) => {
    if (!acces.actif) return res.status(404).json({ erreur: "L'accès hors Pro Santé Connect est désactivé." });
    next();
  });

  // Options d'authentification : clé de sécurité du compte indiqué, ou clé découvrable si aucun login n'est saisi
  router.post('/options', async (req, res, next) => {
    try {
      const login = (req.body.login || '').trim();
      let compte = null;
      if (login) {
        if (limiteur.bloque(login)) return res.status(429).json({ erreur: "Trop d'essais : réessayez dans quelques minutes." });
        compte = comptes.parLogin(login);
        if (!compte) {
          limiteur.echec(login);
          return res.status(404).json({ erreur: inconnu });
        }
      }
      const options = compte
        ? await fido.optionsAuthentificationPour([compte.id], acces.userVerification)
        : await fido.optionsDecouvrables(acces.userVerification);
      if (!options) return res.status(404).json({ erreur: inconnu });
      req.session.fidoDefi = { usage: 'hors-psc', challenge: options.challenge, at: Date.now(), compteId: compte?.id ?? null, login };
      res.json(options);
    } catch (e) {
      next(e);
    }
  });

  router.post('/verification', async (req, res) => {
    const d = req.session.fidoDefi;
    delete req.session.fidoDefi; // usage unique
    if (!d || d.usage !== 'hors-psc' || Date.now() - d.at >= DEFI_MAX_AGE_MS) {
      return res.status(400).json({ erreur: 'Défi expiré ou absent : recommencez.' });
    }
    try {
      const r = await fido.verifierAuthentification(req.body.credential, d.challenge, d.compteId, {
        exigerUv: acces.userVerification === 'required',
      });
      if (!r) {
        if (d.login) limiteur.echec(d.login);
        return res.status(401).json({ erreur: 'Clé de sécurité non reconnue.' });
      }
      if (d.login) limiteur.succes(d.login);
      const compte = comptes.parId(r.userId);
      // Session de l'appli neuve (évite la fixation), sans session du proxy
      req.session.regenerate((err) => {
        if (err) return res.status(500).json({ erreur: err.message });
        req.session.compteId = compte.id;
        req.session.horsPsc = acces.ouvrir(r.credentialId);
        console.log(`[hors PSC] accès par la clé de sécurité pour le compte ${compte.login} (sans les API PSC)`);
        req.session.save(() => res.json({ ok: true }));
      });
    } catch (e) {
      res.status(400).json({ erreur: `Réponse FIDO invalide : ${e.message}` });
    }
  });

  router.post('/message/fermer', (req, res) => {
    delete req.session.horsPscTermine;
    res.redirect('/');
  });

  return router;
}
