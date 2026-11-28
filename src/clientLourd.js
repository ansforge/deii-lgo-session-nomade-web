import crypto from 'node:crypto';

/**
 * Client lourd (architecture mixte) : l'application installée sur le poste ouvre le navigateur système
 * sur /poste/connexion ; l'utilisateur s'y authentifie (PSC, MIE de la session nomade ou accès hors PSC),
 * puis l'appli renvoie un code à usage unique sur l'adresse de retour locale du client
 * (http://127.0.0.1:<port>/retour, RFC 8252). Le client échange ce code, avec son code_verifier PKCE
 * (RFC 7636), contre un jeton poste opaque qu'il présente ensuite en `Authorization: Bearer`.
 *
 * Le client lourd devient un poste de la session nomade (mode « client ») : verrouillage, inactivité,
 * durée maximale et fin de session s'appliquent comme pour un navigateur. Les jetons PSC restent sur
 * le serveur (session du proxy) ; le client ne voit que son jeton poste.
 *
 * Codes, demandes et jetons sont gardés en mémoire : un redémarrage de l'appli impose de se reconnecter.
 */

const b64url = (buf) => buf.toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
const aleatoire = (n = 32) => b64url(crypto.randomBytes(n));

const RE_STATE = /^[A-Za-z0-9._~-]{8,256}$/;
const RE_PKCE = /^[A-Za-z0-9._~-]{43,128}$/; // code_verifier (RFC 7636 §4.1) ; le challenge S256 fait 43 caractères
const LOOPBACK = new Set(['127.0.0.1', '[::1]']);

export const MODES_CONNEXION = ['', 'nomade'];

/** Libellé du poste affiché dans la session nomade (texte libre court, caractères imprimables). */
export function libelleClient(brut) {
  const s = String(brut || '').replace(/[^\p{L}\p{N} ._()·-]/gu, '').trim().slice(0, 40);
  return `Client lourd${s ? ' · ' + s : ''}`;
}

/** Contrôle PKCE S256 : BASE64URL(SHA256(code_verifier)) == code_challenge. */
export function verifierPkce(codeVerifier, codeChallenge) {
  if (!RE_PKCE.test(codeVerifier || '')) return false;
  const attendu = Buffer.from(b64url(sha256(codeVerifier)));
  const recu = Buffer.from(String(codeChallenge || ''));
  return attendu.length === recu.length && crypto.timingSafeEqual(attendu, recu);
}

export class ClientsLourds {
  /** @param {() => number} [opts.now] horloge (tests) */
  constructor(cfg, { now = Date.now } = {}) {
    const c = cfg.clientLourd || {};
    this.now = now;
    this.actif = c.actif !== false;
    this.chemins = c.cheminsRetour || ['/retour'];
    this.demandeMs = (c.demandeMinutes ?? 10) * 60000;
    this.codeMs = (c.codeSecondes ?? 60) * 1000;
    this.jetonMaxMs = (c.jetonDureeMaxMinutes ?? cfg.sessionNomade?.dureeMaxMinutes ?? 240) * 60000;
    this.demandes = new Map(); // id -> demande (navigateur, en cours d'authentification)
    this.codes = new Map(); // code -> { demande, lien, expireLe }
    this.jetons = new Map(); // sha256(jeton) -> { lien, expireLe }
    this.deverrouillageMs = (c.deverrouillageSecondes ?? 120) * 1000;
    this.deverrouillages = new Map(); // id -> { nomadId, posteId, creeLe, challenge }
  }

  /**
   * Déverrouillage du poste client : demande à usage unique, liée au poste verrouillé, ouverte par le
   * client dans le navigateur (/poste/deverrouiller?demande=…). Le poste et le jeton restent les mêmes.
   */
  ouvrirDeverrouillage({ nomadId, posteId }) {
    this.purger();
    for (const [k, d] of this.deverrouillages) if (d.posteId === posteId) this.deverrouillages.delete(k); // une seule par poste
    const id = aleatoire(18);
    this.deverrouillages.set(id, { nomadId, posteId, creeLe: this.now(), challenge: null });
    return id;
  }

  deverrouillage(id) {
    const d = id ? this.deverrouillages.get(String(id)) : null;
    if (!d) return null;
    if (this.now() - d.creeLe >= this.deverrouillageMs) {
      this.deverrouillages.delete(String(id));
      return null;
    }
    return d;
  }

  fermerDeverrouillage(id) {
    this.deverrouillages.delete(String(id));
  }

  /** Poste client repris par un autre professionnel : ses jetons pointent vers le nouveau poste. */
  relierPoste(ancienPosteId, lien) {
    let n = 0;
    for (const j of this.jetons.values()) {
      if (j.lien.type === 'nomade' && j.lien.posteId === ancienPosteId) {
        j.lien = lien;
        n++;
      }
    }
    return n;
  }

  /**
   * Valide les paramètres de /poste/connexion. Retourne { erreur } ou { demande }.
   * Le redirect_uri n'est jamais utilisé tant qu'il n'est pas validé (pas de redirection ouverte).
   */
  validerDemande(q) {
    let uri;
    try {
      uri = new URL(String(q.redirect_uri || ''));
    } catch {
      return { erreur: 'redirect_uri absent ou invalide.' };
    }
    // Retour local uniquement (RFC 8252 §7.3) : http, adresse de bouclage littérale, port libre, chemin déclaré
    if (uri.protocol !== 'http:' || !LOOPBACK.has(uri.hostname) || !uri.port || uri.username || uri.password || uri.hash
        || !this.chemins.includes(uri.pathname)) {
      return { erreur: `redirect_uri refusé : attendu http://127.0.0.1:<port>${this.chemins[0]} (adresse de bouclage du poste).` };
    }
    if (!RE_STATE.test(q.state || '')) return { erreur: 'state absent ou invalide (8 à 256 caractères).' };
    if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge || '')) {
      return { erreur: 'PKCE obligatoire : code_challenge (SHA-256, base64url) et code_challenge_method=S256.' };
    }
    const mode = q.mode || '';
    if (!MODES_CONNEXION.includes(mode)) return { erreur: `mode inconnu : ${mode}` };
    return {
      demande: {
        redirectUri: uri.toString(),
        state: q.state,
        codeChallenge: q.code_challenge,
        mode,
        libelle: libelleClient(q.libelle),
        creeLe: this.now(),
      },
    };
  }

  /** Mémorise une demande validée le temps de l'authentification dans le navigateur. */
  ouvrirDemande(demande) {
    this.purger();
    const id = aleatoire(18);
    this.demandes.set(id, demande);
    return id;
  }

  demande(id) {
    const d = id ? this.demandes.get(id) : null;
    if (!d) return null;
    if (this.now() - d.creeLe >= this.demandeMs) {
      this.demandes.delete(id);
      return null;
    }
    return d;
  }

  fermerDemande(id) {
    this.demandes.delete(id);
  }

  /** URL de retour vers le client : ?code=…&state=… (ou ?error=…&state=…). */
  urlRetour(demande, params) {
    const u = new URL(demande.redirectUri);
    for (const [k, v] of Object.entries({ ...params, state: demande.state })) u.searchParams.set(k, v);
    return u.toString();
  }

  /**
   * Code à usage unique lié à la demande (PKCE, redirect_uri) et au poste créé pour le client.
   * @param lien { type: 'nomade', nomadId, posteId } | { type: 'horsPsc', compteId, horsPsc }
   */
  emettreCode(demande, lien) {
    const code = aleatoire(32);
    this.codes.set(code, { demande, lien, expireLe: this.now() + this.codeMs });
    return code;
  }

  /**
   * Échange code + code_verifier contre un jeton poste. Le code est consommé dès la première
   * tentative, même en échec (RFC 6749 §4.1.2).
   * Retourne { jeton, expiresIn, lien } ou { erreur, description } (codes d'erreur OAuth 2).
   */
  echangerCode({ code, codeVerifier, redirectUri }) {
    const c = code ? this.codes.get(code) : null;
    if (code) this.codes.delete(code);
    if (!c || this.now() >= c.expireLe) return { erreur: 'invalid_grant', description: 'Code inconnu, expiré ou déjà utilisé.' };
    if (redirectUri !== c.demande.redirectUri) return { erreur: 'invalid_grant', description: 'redirect_uri différent de celui de la demande.' };
    if (!verifierPkce(codeVerifier, c.demande.codeChallenge)) return { erreur: 'invalid_grant', description: 'code_verifier PKCE invalide.' };
    const jeton = aleatoire(32);
    const expireLe = this.now() + this.jetonMaxMs;
    this.jetons.set(b64url(sha256(jeton)), { lien: c.lien, expireLe });
    return { jeton, expiresIn: Math.floor(this.jetonMaxMs / 1000), lien: c.lien };
  }

  /** Lien (poste nomade ou accès hors PSC) d'un jeton valide, sinon null. */
  jeton(valeur) {
    const cle = b64url(sha256(String(valeur || '')));
    const j = this.jetons.get(cle);
    if (!j) return null;
    if (this.now() >= j.expireLe) {
      this.jetons.delete(cle);
      return null;
    }
    return j.lien;
  }

  revoquer(valeur) {
    this.jetons.delete(b64url(sha256(String(valeur || ''))));
  }

  purger() {
    const t = this.now();
    for (const [k, d] of this.demandes) if (t - d.creeLe >= this.demandeMs) this.demandes.delete(k);
    for (const [k, c] of this.codes) if (t >= c.expireLe) this.codes.delete(k);
    for (const [k, j] of this.jetons) if (t >= j.expireLe) this.jetons.delete(k);
    for (const [k, d] of this.deverrouillages) if (t - d.creeLe >= this.deverrouillageMs) this.deverrouillages.delete(k);
  }
}
