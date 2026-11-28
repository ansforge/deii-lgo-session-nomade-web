/**
 * Accès hors Pro Santé Connect (mode dégradé) : en cas d'indisponibilité de PSC, l'utilisateur
 * ouvre une session de l'appli avec son MIE FIDO enrôlé (et son code PIN par défaut).
 * Cette session n'a pas de session du proxy : les API PSC (INSi, DMP) restent inaccessibles.
 */
export const MOTIFS_HORS_PSC = {
  inactivite: "fin après une période d'inactivité",
  dureeMax: 'durée maximale atteinte',
};

export class AccesHorsPsc {
  constructor(cfg) {
    const c = cfg.accesHorsPsc || {};
    this.actif = c.actif !== false;
    // required : MIE + code PIN (deux facteurs), puisque PSC n'authentifie pas l'utilisateur
    this.userVerification = c.userVerification || 'required';
    this.dureeMaxMs = (c.dureeMaxMinutes ?? 240) * 60000;
    this.inactiviteMs = (c.inactiviteMinutes ?? cfg.sessionNomade?.inactiviteMinutes ?? 30) * 60000;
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
