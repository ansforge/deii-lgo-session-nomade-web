import express from 'express';

/**
 * Administration de l'appli (comptes ayant le rôle administrateur, attribué par scripts/admin.js).
 *   GET  /admin            état de l'accès hors Pro Santé Connect
 *   POST /admin/hors-psc   actif=oui|non : active (PSC inaccessible) ou désactive l'accès hors PSC
 * L'administrateur se connecte par login et mot de passe (/compte/connexion), ce qui reste possible
 * quand PSC est inaccessible.
 */
export function adminRouter({ comptes, acces }) {
  const router = express.Router();

  router.use((req, res, next) => {
    const compte = req.session.compteId ? comptes.parId(req.session.compteId) : null;
    if (!compte) return res.redirect('/compte/connexion');
    if (!compte.admin) {
      return res.status(403).render('error', { titre: 'Accès réservé', message: "Cette page est réservée aux administrateurs de l'appli." });
    }
    req.admin = compte;
    next();
  });

  router.get('/', (req, res) => {
    res.render('admin', { autorise: acces.autorise, etat: acces.etat(), message: req.session.flash || null });
    delete req.session.flash;
  });

  router.post('/hors-psc', (req, res) => {
    if (!acces.autorise) {
      return res.status(409).render('error', { titre: 'Accès hors PSC', message: 'Fonctionnalité retirée par la configuration (accesHorsPsc.actif: false).' });
    }
    const actif = req.body.actif === 'oui';
    acces.activer(actif, req.admin.login);
    console.log(`[admin] accès hors PSC ${actif ? 'ACTIVÉ' : 'désactivé'} par ${req.admin.login}`);
    req.session.flash = actif
      ? { type: 'ok', texte: "Accès hors PSC activé : le bouton « Accès hors PSC avec ma clé de sécurité » est proposé sur l'accueil et à la connexion du client lourd." }
      : { type: 'info', texte: 'Accès hors PSC désactivé : le bouton est retiré et les sessions hors PSC en cours se terminent à leur prochaine requête.' };
    res.redirect(303, '/admin');
  });

  return router;
}
