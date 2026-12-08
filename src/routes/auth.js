import express from 'express';
import { randomToken } from '../proxyClient.js';
import { choixLieuRequis, listActivites } from '../psc/professionnel.js';
import { rppsDuNationalId } from '../comptes.js';
import { libellePoste } from '../nomade.js';

const LOGIN_MAX_AGE_MS = 10 * 60 * 1000;

export function authRouter({ proxy, comptes, nomade }) {
  const router = express.Router();

  // 1. Redirection du navigateur vers le proxy, qui enchaîne avec PSC
  router.get('/login', (req, res) => {
    const state = randomToken();
    const nonce = randomToken();
    // ?nouvel=1 (« Changer d'utilisateur ») : PSC ne doit pas reconnecter l'utilisateur précédent par SSO, et
    // au retour le compte précédent de ce navigateur ne compte plus (rattachement par le seul RPPS de PSC)
    const nouvelUtilisateur = req.query.nouvel === '1';
    // Clé de sécurité présentée juste avant (bouton unique, pas de session nomade) : compte attendu au retour
    const cle = req.session.compteCle;
    delete req.session.compteCle;
    const compteAttendu = cle && Date.now() - cle.at < LOGIN_MAX_AGE_MS ? cle.id : null;
    req.session.pscLogin = { state, nonce, at: Date.now(), nouvelUtilisateur, compteAttendu };
    req.session.save(() => res.redirect(proxy.authorizeUrl({ state, nonce, nouvelUtilisateur })));
  });

  // 2. Retour du proxy après PSC et les token exchanges : ?proxy_session_id=…&national_id=…
  router.get('/psc-retour', async (req, res, next) => {
    try {
      const login = req.session.pscLogin;
      // Le proxy ne renvoie pas le state : on vérifie au moins que ce navigateur a initié la connexion
      if (!login || Date.now() - login.at > LOGIN_MAX_AGE_MS) {
        return res.status(400).render('error', {
          titre: 'Connexion non initiée',
          message: "Ce retour du proxy ne correspond à aucune connexion lancée depuis ce navigateur (ou elle a plus de 10 minutes). Relancez la connexion.",
        });
      }
      let proxySessionId;
      if (proxy.modeCode) {
        // Mode sécurisé : code à usage unique + state, échangés de serveur à serveur (JWT signé)
        if (!req.query.code) {
          return res.status(400).render('error', {
            titre: 'Retour du proxy incomplet',
            message: req.query.proxy_session_id
              ? "Le proxy a renvoyé l'identifiant de session dans l'URL : déclarez l'application dans sa configuration (proxy-auth.applications)."
              : 'code absent.',
          });
        }
        if (req.query.state !== login.state) {
          return res.status(400).render('error', { titre: 'Connexion refusée', message: 'Le state renvoyé par le proxy ne correspond pas à celui de la connexion lancée.' });
        }
        try {
          proxySessionId = (await proxy.echangerCode(req.query.code)).proxy_session_id;
        } catch (e) {
          return res.status(502).render('error', { titre: 'Échange du code refusé', message: e.message });
        }
      } else {
        // Ancien mode : identifiant de session du proxy dans l'URL
        proxySessionId = req.query.proxy_session_id;
      }
      delete req.session.pscLogin; // usage unique du state
      if (!proxySessionId) {
        return res.status(400).render('error', { titre: 'Retour du proxy incomplet', message: 'Identifiant de session du proxy absent.' });
      }

      const userinfo = await proxy.userinfo(proxySessionId);
      // L'identifiant national fait foi depuis la userinfo (obtenue par le proxy), pas depuis l'URL
      const nationalId = userinfo.SubjectNameID || req.query.national_id;

      // Rattachement au compte de l'appli par le RPPS (identifiant national = 8 + RPPS)
      const rpps = rppsDuNationalId(nationalId);
      const compteRpps = rpps ? comptes.parRpps(rpps) : null;
      // Changement d'utilisateur : le compte précédent du navigateur est quitté, il n'est pas comparé
      const compteSession = req.session.compteId && !login.nouvelUtilisateur ? comptes.parId(req.session.compteId) : null;
      let compteId = compteRpps?.id ?? null;
      let alerteCompte = null;
      const compteCle = login.compteAttendu ? comptes.parId(login.compteAttendu) : null;
      if (compteCle && compteCle.id !== compteId) {
        // Clé de sécurité d'un professionnel, connexion PSC d'un autre : pas de rattachement
        compteId = null;
        alerteCompte = `Vous êtes connecté à PSC avec l'identifiant ${nationalId}, différent du RPPS du titulaire de la clé de sécurité présentée (compte « ${compteCle.login} »). Aucun compte n'a été rattaché.`;
      } else if (compteSession && compteSession.id !== compteId) {
        // Compte ouvert par login / mot de passe pour un autre RPPS : on ne le rattache pas
        compteId = null;
        alerteCompte = `Vous êtes connecté à PSC avec l'identifiant ${nationalId}, différent du RPPS du compte « ${compteSession.login} » (${compteSession.rpps}). Le compte a été déconnecté.`;
      } else if (!compteRpps) {
        alerteCompte = `Aucun compte de l'appli n'est rattaché au RPPS ${rpps || '?'} : créez-en un pour enrôler votre clé de sécurité et utiliser la session nomade.`;
      }

      // Ancienne session proxy de ce navigateur : on la ferme
      if (req.session.nomadId) {
        // Ce poste quitte sa session nomade (celle du même compte est remplacée par nomade.creer)
        nomade.quitterPoste(req.session.posteId);
      } else {
        const ancienneSessionProxy = req.session.proxySessionId;
        if (ancienneSessionProxy && ancienneSessionProxy !== proxySessionId) await proxy.disconnect(ancienneSessionProxy);
      }

      // Un seul lieu avec son secteur : choisi d'office ; sinon la fenêtre de choix s'ouvre
      const lieuRequis = choixLieuRequis(userinfo);
      const choix = lieuRequis ? null : { key: listActivites(userinfo)[0].key };

      // Compte rattaché : session nomade partagée par les postes de l'utilisateur
      const nomadeCree = compteId
        ? nomade.creer({
            userId: compteId,
            proxySessionId,
            nationalId,
            userinfo,
            choixActivite: choix,
            choixLieuRequis: lieuRequis,
            libellePoste: libellePoste(req.get('User-Agent')),
          })
        : null;

      // Nouvelle session appli (évite la fixation de session), puis on retire l'identifiant de l'URL
      req.session.regenerate((err) => {
        if (err) return next(err);
        req.session.proxySessionId = proxySessionId;
        req.session.nationalId = nationalId;
        req.session.userinfo = userinfo;
        req.session.compteId = compteId;
        req.session.alerteCompte = alerteCompte;
        req.session.choixLieuRequis = lieuRequis;
        req.session.choixActivite = choix;
        req.session.connecteA = new Date().toISOString();
        if (nomadeCree) {
          req.session.nomadId = nomadeCree.nomadId;
          req.session.posteId = nomadeCree.posteId;
          console.log(`[auth] connexion PSC rattachée au compte ${compteRpps.login} : session nomade créée`);
        }
        req.session.save(() => res.redirect('/'));
      });
    } catch (e) {
      next(e);
    }
  });

  router.post('/alerte/fermer', (req, res) => {
    delete req.session.alerteCompte;
    res.redirect(req.get('Referer')?.startsWith(req.protocol + '://' + req.get('host')) ? req.get('Referer') : '/');
  });

  // Déconnexion complète : session nomade (tous les postes), session proxy (PSC) et session de l'appli
  router.post('/logout', async (req, res) => {
    if (req.session.nomadId) {
      nomade.terminer(req.session.nomadId, 'deconnexion'); // ferme aussi la session du proxy
    } else if (req.session.proxySessionId) {
      await proxy.disconnect(req.session.proxySessionId);
    }
    req.session.destroy(() => {
      res.clearCookie('lps.sid');
      res.redirect('/');
    });
  });

  return router;
}

/** Middleware : utilisateur connecté via PSC (session proxy disponible). */
export function requirePsc(req, res, next) {
  if (req.session.proxySessionId && req.session.userinfo) return next();
  res.redirect('/');
}

/** Middleware : lieu et secteur d'activité choisis (sinon retour à l'accueil, où s'ouvre le choix). */
export function requireLieu(req, res, next) {
  if (!req.session.choixLieuRequis) return next();
  res.redirect('/');
}
