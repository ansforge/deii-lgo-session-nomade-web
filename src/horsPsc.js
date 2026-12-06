/**
 * Accès hors Pro Santé Connect (mode dégradé) : en cas d'indisponibilité de PSC, l'utilisateur
 * ouvre une session de l'appli avec son MIE FIDO enrôlé (et son code PIN par défaut).
 * Cette session n'a pas de session du proxy : les API PSC (INSi, DMP) restent inaccessibles.
 *
 * La fonctionnalité n'est proposée que lorsqu'un administrateur l'a activée (page /admin), quand PSC est
 * inaccessible. L'état est enregistré en base (table parametres) et survit au redémarrage de l'appli.
 * accesHorsPsc.actif: false dans la configuration la retire complètement (l'administrateur ne peut pas l'activer).
 */
export const MOTIFS_HORS_PSC = {
  inactivite: "fin après une période d'inactivité",
  dureeMax: 'durée maximale atteinte',
  desactive: "accès hors PSC désactivé par l'administrateur : connectez-vous avec Pro Santé Connect",
};

const PARAMETRE = 'accesHorsPsc';

export class AccesHorsPsc {
  /** @param {{db?: object}} options db : base SQLite (état persistant) ; sans base, état en mémoire */
  constructor(cfg, { db = null } = {}) {
    const c = cfg.accesHorsPsc || {};
    this.autorise = c.actif !== false;
    this.db = db;
    this.memoire = { actif: false, par: null, le: null };
    // required : MIE + code PIN (deux facteurs), puisque PSC n'authentifie pas l'utilisateur
    this.userVerification = c.userVerification || 'required';
    this.dureeMaxMs = (c.dureeMaxMinutes ?? 240) * 60000;
    this.inactiviteMs = (c.inactiviteMinutes ?? cfg.sessionNomade?.inactiviteMinutes ?? 30) * 60000;
  }

  /** Activation par un administrateur : { actif, par (login), le (date ISO) }. */
  etat() {
    if (!this.db) return { ...this.memoire };
    const r = this.db.prepare('SELECT valeur, modifie_le, modifie_par FROM parametres WHERE cle = ?').get(PARAMETRE);
    return r ? { actif: Boolean(JSON.parse(r.valeur).actif), par: r.modifie_par, le: r.modifie_le } : { actif: false, par: null, le: null };
  }

  /** Fonctionnalité proposée aux utilisateurs : autorisée par la configuration et activée par un administrateur. */
  get actif() {
    return this.autorise && this.etat().actif;
  }

  /** Active ou désactive l'accès hors PSC (administrateur). */
  activer(actif, par) {
    if (!this.autorise) throw new Error('Accès hors PSC retiré par la configuration (accesHorsPsc.actif: false).');
    const e = { actif: Boolean(actif), par: par || null, le: new Date().toISOString() };
    if (this.db) {
      this.db
        .prepare('INSERT INTO parametres (cle, valeur, modifie_le, modifie_par) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(cle) DO UPDATE SET valeur = excluded.valeur, modifie_le = excluded.modifie_le, modifie_par = excluded.modifie_par')
        .run(PARAMETRE, JSON.stringify({ actif: e.actif }), e.le, e.par);
    } else this.memoire = e;
    return e;
  }

  /** Nouvel état de session hors PSC. */
  ouvrir(credentialId, maintenant = Date.now()) {
    return { depuis: maintenant, derniereActivite: maintenant, credentialId };
  }

  /** Motif de fin (clé de MOTIFS_HORS_PSC) ou null si la session reste valide. */
  evaluer(etat, maintenant = Date.now()) {
    if (maintenant - etat.depuis >= this.dureeMaxMs) return 'dureeMax';
    if (maintenant - etat.derniereActivite >= this.inactiviteMs) return 'inactivite';
    return null;
  }
}
