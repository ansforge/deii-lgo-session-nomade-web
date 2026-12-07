import express from 'express';
import { contexteProfessionnel } from '../psc/professionnel.js';
import { MssErreur, libelleExpediteur } from '../mss/messagerie.js';

/**
 * Messagerie MSSanté (BAL personnelle) : pages web /messagerie et API JSON, montée deux fois :
 *  - /messagerie/api/*  pour le navigateur (cookie de session de l'appli) ;
 *  - /poste/api/mss/*   pour le client lourd (jeton poste).
 * Le serveur de l'appli parle IMAP/SMTP à l'opérateur avec l'access token PSC de la session ; ni le
 * navigateur ni le client lourd ne reçoivent ce jeton ni n'appellent l'API LPS MSSanté.
 */

const HOTE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
const ADRESSE = /^[^\s@<>,;]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
const CSP_MESSAGE = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">`;
const PIECES_MAX_OCTETS = 10 * 1024 * 1024;

/** Réglages MSSanté par compte de l'appli (table mss_reglages). */
export class ReglagesMss {
  constructor(db) {
    this.db = db;
  }
  lire(userId) {
    const r = this.db.prepare('SELECT * FROM mss_reglages WHERE user_id = ?').get(userId);
    return r ? { bal: r.bal || '', imapHote: r.imap_hote || '', smtpHote: r.smtp_hote || '' } : { bal: '', imapHote: '', smtpHote: '' };
  }
  enregistrer(userId, { bal, imapHote, smtpHote }) {
    this.db
      .prepare(
        `INSERT INTO mss_reglages (user_id, bal, imap_hote, smtp_hote, modifie_le) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET bal = excluded.bal, imap_hote = excluded.imap_hote, smtp_hote = excluded.smtp_hote, modifie_le = excluded.modifie_le`
      )
      .run(userId, bal || null, imapHote || null, smtpHote || null, new Date().toISOString());
  }
}

/** Réglages saisis : contrôlés, normalisés ; lève une erreur lisible. */
export function validerReglages(b = {}) {
  const r = {
    bal: String(b.bal || '').trim().toLowerCase(),
    imapHote: String(b.imapHote || '').trim().toLowerCase(),
    smtpHote: String(b.smtpHote || '').trim().toLowerCase(),
  };
  if (r.bal && !ADRESSE.test(r.bal)) throw new MssErreur(`Adresse de BAL invalide : ${r.bal}`, 'config');
  for (const k of ['imapHote', 'smtpHote']) if (r[k] && !HOTE.test(r[k])) throw new MssErreur(`Nom de serveur invalide : ${r[k]}`, 'config');
  return r;
}

// psc : 503 et non 401, que le client lourd prendrait pour la fin de sa session (jeton poste)
const STATUTS = { config: 400, psc: 503, auth: 502, tls: 502, serveur: 502 };

class Indisponible extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function contexteMss({ cfg, messagerie, reglages }) {
  return (req) => {
    const s = req.session;
    if (!messagerie.actif) throw new Indisponible('Messagerie MSSanté désactivée (mss.actif).', 404);
    if (s.horsPsc) throw new Indisponible("Messagerie MSSanté indisponible hors Pro Santé Connect : l'API LPS MSSanté exige l'access token PSC.", 503);
    if (!s.proxySessionId || !s.userinfo) throw new Indisponible('Connectez-vous avec Pro Santé Connect pour accéder à la messagerie MSSanté.', 401);
    const pro = contexteProfessionnel(s.userinfo, s.choixActivite, cfg);
    const r = s.compteId ? reglages.lire(s.compteId) : s.mssReglages || {};
    return {
      proxySessionId: s.proxySessionId,
      bal: r.bal || messagerie.balParDefaut(pro.nationalId),
      balParDefaut: messagerie.balParDefaut(pro.nationalId),
      balSaisie: r.bal || '',
      reglages: { imapHote: r.imapHote || '', smtpHote: r.smtpHote || '' },
      expediteur: libelleExpediteur(pro, s.userinfo),
    };
  };
}

function enregistrerReglages({ reglages, messagerie }, req, ctx, b) {
  const r = validerReglages(b);
  if (req.session.compteId) reglages.enregistrer(req.session.compteId, r);
  else req.session.mssReglages = r;
  messagerie.fermer(ctx.proxySessionId, 'réglages modifiés'); // prochaine action : nouveaux serveurs
  return r;
}

/** Pièces jointes reçues en JSON (base64) : [{ nom, type, contenu: Buffer }]. */
function piecesRecues(liste = []) {
  let total = 0;
  return (Array.isArray(liste) ? liste : []).map((p) => {
    const contenu = Buffer.from(String(p.base64 || ''), 'base64');
    total += contenu.length;
    if (total > PIECES_MAX_OCTETS) throw new MssErreur('Pièces jointes trop volumineuses (10 Mo au plus).', 'config');
    return { nom: String(p.nom || 'piece').replace(/[\r\n"\\/]/g, '_').slice(0, 200), type: String(p.type || 'application/octet-stream'), contenu };
  });
}

export function mssApi(deps) {
  const { messagerie } = deps;
  const contexte = contexteMss(deps);
  const api = express.Router();
  api.use(express.json({ limit: '15mb' }));

  const route = (fn) => async (req, res) => {
    try {
      const ctx = contexte(req);
      await fn(req, res, ctx);
    } catch (e) {
      if (e instanceof Indisponible) return res.status(e.status).json({ erreur: e.message });
      if (e instanceof MssErreur) {
        console.warn(`[mss] ${e.type} : ${e.message}`);
        return res.status(STATUTS[e.type] || 502).json({ erreur: e.message, type: e.type });
      }
      console.error('[mss]', e);
      res.status(500).json({ erreur: e.message });
    }
  };
  const dossier = (req) => String(req.query.d || 'INBOX');
  const uid = (req) => {
    const u = Number(req.query.uid);
    if (!Number.isInteger(u) || u < 1) throw new MssErreur('uid invalide', 'config');
    return u;
  };

  api.get('/etat', route(async (req, res, ctx) => {
    let serveurs = null;
    let erreur = null;
    try {
      serveurs = ctx.bal ? await messagerie.serveurs(ctx) : null;
    } catch (e) {
      erreur = e.message;
    }
    res.json({ bal: ctx.bal, balParDefaut: ctx.balParDefaut, expediteur: ctx.expediteur, reglages: ctx.reglages, serveurs, erreur, nil: Boolean(messagerie.nil) });
  }));
  api.get('/dossiers', route(async (req, res, ctx) => res.json(await messagerie.dossiers(ctx))));
  api.get('/messages', route(async (req, res, ctx) => {
    res.json(await messagerie.liste(ctx, dossier(req), { page: Math.max(1, Number(req.query.page) || 1) }));
  }));
  api.get('/message', route(async (req, res, ctx) => res.json(await messagerie.lire(ctx, dossier(req), uid(req)))));
  api.get('/piece', route(async (req, res, ctx) => {
    const p = await messagerie.pieceJointe(ctx, dossier(req), uid(req), Number(req.query.i) || 0);
    res.set('Content-Type', p.type);
    res.set('X-Content-Type-Options', 'nosniff');
    res.attachment(p.nom);
    res.send(p.contenu);
  }));
  api.post('/envoyer', route(async (req, res, ctx) => {
    if (!req.is('application/json')) throw new MssErreur('Corps JSON attendu.', 'config');
    const b = req.body || {};
    const r = await messagerie.envoyer(ctx, {
      a: b.a,
      cc: b.cc,
      sujet: b.sujet,
      texte: b.texte,
      dsn: Boolean(b.dsn),
      mdn: Boolean(b.mdn),
      mesFin: Boolean(b.mesFin),
      pieces: piecesRecues(b.pieces),
    });
    res.json(r);
  }));
  api.get('/reglages', route(async (req, res, ctx) => res.json({ bal: ctx.bal, balParDefaut: ctx.balParDefaut, ...ctx.reglages })));
  api.post('/reglages', route(async (req, res, ctx) => res.json(enregistrerReglages(deps, req, ctx, req.body))));
  return api;
}

const valeurs = (ctx) => ({ bal: ctx.balSaisie, imapHote: ctx.reglages.imapHote, smtpHote: ctx.reglages.smtpHote });

/** Pages web /messagerie (rendu serveur ; l'envoi passe par l'API JSON). */
export function mssRouter(deps) {
  const { messagerie } = deps;
  const contexte = contexteMss(deps);
  const router = express.Router();
  router.use('/api', mssApi(deps));

  const page = (fn) => async (req, res, next) => {
    let ctx;
    try {
      ctx = contexte(req);
    } catch (e) {
      if (e instanceof Indisponible) {
        if (e.status === 401) return res.redirect('/');
        return res.status(e.status).render('error', { titre: 'Messagerie MSSanté indisponible', message: e.message });
      }
      return next(e);
    }
    try {
      await fn(req, res, ctx);
    } catch (e) {
      if (!(e instanceof MssErreur)) return next(e);
      console.warn(`[mss] ${e.type} : ${e.message}`);
      res.status(STATUTS[e.type] || 502).render('mss/erreur', { titrePage: 'Messagerie', ctx, erreur: e });
    }
  };

  router.get('/', (req, res) => res.redirect('/messagerie/dossier?d=INBOX'));

  router.get('/dossier', page(async (req, res, ctx) => {
    const d = String(req.query.d || 'INBOX');
    if (!ctx.bal) return res.redirect('/messagerie/reglages');
    const dossiers = await messagerie.dossiers(ctx);
    const liste = await messagerie.liste(ctx, d, { page: Math.max(1, Number(req.query.page) || 1) });
    res.render('mss/boite', { titrePage: 'Messagerie', ctx, dossiers, liste, envoye: req.query.envoye === '1' });
  }));

  router.get('/message', page(async (req, res, ctx) => {
    const d = String(req.query.d || 'INBOX');
    const m = await messagerie.lire(ctx, d, Number(req.query.uid));
    // HTML du message affiché dans une iframe sandbox (sans script) : la CSP bloque aussi toute ressource externe
    const htmlIsole = m.html ? CSP_MESSAGE + m.html : null;
    res.render('mss/message', { titrePage: m.sujet || 'Message', ctx, m, d, htmlIsole });
  }));

  router.get('/nouveau', page(async (req, res, ctx) => {
    res.render('mss/nouveau', {
      titrePage: 'Nouveau message',
      ctx,
      nilPresent: Boolean(messagerie.nil),
      brouillon: { a: String(req.query.a || ''), sujet: String(req.query.sujet || '') },
    });
  }));

  router.get('/reglages', page(async (req, res, ctx) => {
    res.render('mss/reglages', { titrePage: 'Réglages messagerie', ctx, valeurs: valeurs(ctx), message: null, erreur: null });
  }));
  router.post('/reglages', page(async (req, res, ctx) => {
    try {
      enregistrerReglages(deps, req, ctx, req.body);
    } catch (e) {
      if (!(e instanceof MssErreur)) throw e;
      return res.status(400).render('mss/reglages', { titrePage: 'Réglages messagerie', ctx, valeurs: req.body, message: null, erreur: e.message });
    }
    const nouveau = contexte(req);
    res.render('mss/reglages', { titrePage: 'Réglages messagerie', ctx: nouveau, valeurs: valeurs(nouveau), message: 'Réglages enregistrés.', erreur: null });
  }));

  return router;
}
