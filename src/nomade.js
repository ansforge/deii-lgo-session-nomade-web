import crypto from 'node:crypto';

/**
 * Session nomade : créée à la connexion PSC d'un utilisateur qui a un compte, partagée par ses postes.
 *
 * Règles (durées dans cfg.sessionNomade) :
 *  - durée maximale (4 h, comme la session PSC) depuis la connexion PSC : fin sur tous les postes ;
 *  - inactivité sur l'ensemble des postes (30 min ; 5 min pour l'essai) : fin sur tous les postes ;
 *  - un poste inactif depuis `verrouillage` (10 min ; 3 min pour l'essai) alors qu'un autre poste a
 *    été utilisé plus récemment est verrouillé ; il se déverrouille avec le MIE.
 * À la fin de la session nomade, la session du proxy est fermée (/disconnect).
 */

export const MOTIFS = {
  duree_max: 'durée maximale de la session atteinte',
  inactivite: "aucune activité sur l'ensemble des postes",
  deconnexion: 'déconnexion demandée',
  nouvelle_connexion: 'nouvelle connexion Pro Santé Connect',
  poste_quitte: 'vous avez quitté la session sur ce poste',
  inconnue: 'session introuvable',
};

const id = () => crypto.randomBytes(18).toString('base64url');

export class SessionsNomades {
  /**
   * @param {object} opts.proxy  ProxyClient (disconnect)
   * @param {() => number} [opts.now] horloge (tests)
   */
  constructor(db, cfg, { proxy, now = Date.now } = {}) {
    this.db = db;
    this.proxy = proxy;
    this.now = now;
    const s = cfg.sessionNomade || {};
    this.dureeMaxMs = (s.dureeMaxMinutes ?? 240) * 60000;
    this.inactiviteMs = (s.inactiviteMinutes ?? 30) * 60000;
    this.verrouillageMs = (s.verrouillageMinutes ?? 10) * 60000;
  }

  session(nomadId) {
    return this.db.prepare('SELECT * FROM nomad_sessions WHERE id = ?').get(nomadId) || null;
  }
  poste(posteId) {
    return this.db.prepare('SELECT * FROM postes WHERE id = ?').get(posteId) || null;
  }
  postesActifs(nomadId) {
    return this.db.prepare("SELECT * FROM postes WHERE nomad_id = ? AND statut = 'active' ORDER BY cree_le").all(nomadId);
  }
  activeDuCompte(userId) {
    return this.db.prepare("SELECT * FROM nomad_sessions WHERE user_id = ? AND statut = 'active' ORDER BY cree_le DESC").get(userId) || null;
  }
  /** Comptes ayant une session nomade active (MIE proposés à la reprise). */
  comptesActifs() {
    return this.db.prepare("SELECT DISTINCT user_id FROM nomad_sessions WHERE statut = 'active'").all().map((r) => r.user_id);
  }

  /** Crée la session nomade à la connexion PSC ; termine la précédente du même utilisateur. */
  creer({ userId, proxySessionId, nationalId, userinfo, choixActivite, choixLieuRequis, libellePoste }) {
    for (const ancienne of this.db.prepare("SELECT * FROM nomad_sessions WHERE user_id = ? AND statut = 'active'").all(userId)) {
      this.terminer(ancienne.id, 'nouvelle_connexion', { deconnecterProxy: ancienne.proxy_session_id !== proxySessionId });
    }
    const t = this.now();
    const nomadId = id();
    this.db
      .prepare(
        `INSERT INTO nomad_sessions (id, user_id, proxy_session_id, national_id, userinfo, choix_activite, choix_lieu_requis,
           cree_le, expire_le, derniere_activite) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(nomadId, userId, proxySessionId, nationalId, JSON.stringify(userinfo), JSON.stringify(choixActivite ?? null),
        choixLieuRequis ? 1 : 0, t, t + this.dureeMaxMs, t);
    return { nomadId, posteId: this.ajouterPoste(nomadId, libellePoste, 'psc') };
  }

  /** Rattache un nouveau poste (reprise par le MIE). */
  ajouterPoste(nomadId, libelle, mode = 'fido') {
    const t = this.now();
    const posteId = id();
    this.db
      .prepare('INSERT INTO postes (id, nomad_id, libelle, mode, cree_le, derniere_activite) VALUES (?, ?, ?, ?, ?, ?)')
      .run(posteId, nomadId, libelle || 'poste', mode, t, t);
    this.db.prepare('UPDATE nomad_sessions SET derniere_activite = ? WHERE id = ?').run(t, nomadId);
    return posteId;
  }

  /** Activité de l'utilisateur sur un poste non verrouillé. */
  activite(nomadId, posteId) {
    const t = this.now();
    const r = this.db
      .prepare("UPDATE postes SET derniere_activite = ? WHERE id = ? AND nomad_id = ? AND verrouille = 0 AND statut = 'active'")
      .run(t, posteId, nomadId);
    if (r.changes) this.db.prepare("UPDATE nomad_sessions SET derniere_activite = ? WHERE id = ? AND statut = 'active'").run(t, nomadId);
    return r.changes > 0;
  }

  /** Applique les règles (fin, verrouillage) et retourne la session à jour. */
  evaluer(nomadId) {
    const n = this.session(nomadId);
    if (!n || n.statut !== 'active') return n;
    const t = this.now();
    if (t >= n.expire_le) return this.terminer(nomadId, 'duree_max');
    if (t - n.derniere_activite >= this.inactiviteMs) return this.terminer(nomadId, 'inactivite');
    const postes = this.postesActifs(nomadId);
    for (const p of postes) {
      if (!p.verrouille && t - p.derniere_activite >= this.verrouillageMs && autreUtilisePlusRecemment(postes, p)) {
        this.db.prepare('UPDATE postes SET verrouille = 1, verrouille_le = ? WHERE id = ?').run(t, p.id);
        console.log(`[nomade] poste ${p.libelle} verrouillé (inactif, autre poste utilisé)`);
      }
    }
    return n;
  }

  /** État vu d'un poste : active | verrouille | terminee, et les échéances pour l'affichage. */
  etat(nomadId, posteId) {
    const n = this.evaluer(nomadId);
    const p = posteId ? this.poste(posteId) : null;
    const t = this.now();
    if (!n || !p || p.nomad_id !== nomadId) return { statut: 'terminee', motif: 'inconnue', libelleMotif: MOTIFS.inconnue, maintenant: t };
    if (n.statut !== 'active' || p.statut !== 'active') {
      const motif = n.statut !== 'active' ? n.motif_fin : 'poste_quitte';
      return { statut: 'terminee', motif, libelleMotif: MOTIFS[motif] || motif, maintenant: t };
    }
    const postes = this.postesActifs(nomadId);
    const autreUtilise = autreUtilisePlusRecemment(postes, p);
    return {
      statut: p.verrouille ? 'verrouille' : 'active',
      maintenant: t,
      finInactivite: n.derniere_activite + this.inactiviteMs,
      finMax: n.expire_le,
      // Échéance de verrouillage de ce poste : seulement si un autre poste est utilisé plus récemment
      finVerrouillage: !p.verrouille && autreUtilise ? p.derniere_activite + this.verrouillageMs : null,
      autreUtilisePlusRecemment: autreUtilise,
      postes: postes.map((q) => ({ libelle: q.libelle, mode: q.mode, ceposte: q.id === p.id, verrouille: Boolean(q.verrouille) })),
    };
  }

  deverrouiller(nomadId, posteId) {
    const t = this.now();
    this.db.prepare("UPDATE postes SET verrouille = 0, verrouille_le = NULL, derniere_activite = ? WHERE id = ? AND nomad_id = ? AND statut = 'active'").run(t, posteId, nomadId);
    this.db.prepare("UPDATE nomad_sessions SET derniere_activite = ? WHERE id = ? AND statut = 'active'").run(t, nomadId);
  }

  majChoix(nomadId, choixActivite, choixLieuRequis) {
    this.db.prepare('UPDATE nomad_sessions SET choix_activite = ?, choix_lieu_requis = ? WHERE id = ?').run(JSON.stringify(choixActivite ?? null), choixLieuRequis ? 1 : 0, nomadId);
  }

  /** Le poste quitte la session ; les autres postes continuent. */
  quitterPoste(posteId) {
    this.db.prepare("UPDATE postes SET statut = 'terminee' WHERE id = ?").run(posteId);
  }

  /** Termine la session nomade sur tous les postes et ferme la session du proxy. */
  terminer(nomadId, motif, { deconnecterProxy = true } = {}) {
    const n = this.session(nomadId);
    if (!n || n.statut !== 'active') return n;
    const t = this.now();
    this.db.prepare("UPDATE nomad_sessions SET statut = 'terminee', motif_fin = ?, termine_le = ? WHERE id = ?").run(motif, t, nomadId);
    this.db.prepare("UPDATE postes SET statut = 'terminee' WHERE nomad_id = ?").run(nomadId);
    console.log(`[nomade] session terminée (${MOTIFS[motif] || motif})`);
    if (deconnecterProxy && this.proxy) this.proxy.disconnect(n.proxy_session_id).catch(() => {});
    return this.session(nomadId);
  }

  /** Passage périodique : fins et verrouillages même sans requête des postes. */
  balayer() {
    for (const { id: nomadId } of this.db.prepare("SELECT id FROM nomad_sessions WHERE statut = 'active'").all()) this.evaluer(nomadId);
  }
}

/**
 * Un autre poste (non verrouillé) a-t-il été utilisé plus récemment que `p` ? Condition du
 * verrouillage de `p` : le dernier poste utilisé n'est jamais verrouillé, et un poste verrouillé
 * ne compte pas comme « utilisé ».
 */
function autreUtilisePlusRecemment(postes, p) {
  return postes.some((q) => q.id !== p.id && !q.verrouille && q.derniere_activite > p.derniere_activite);
}

/** Libellé lisible d'un poste à partir du User-Agent. */
export function libellePoste(ua = '') {
  const nav = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Navigateur';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return [nav, os].filter(Boolean).join(' · ');
}
