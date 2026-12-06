import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

/** Empreinte de mot de passe scrypt : scrypt$N$r$p$sel$empreinte (base64url). */
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export async function verifyPassword(password, stored) {
  const [algo, N, r, p, salt, hash] = String(stored).split('$');
  if (algo !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64url');
  const key = await scrypt(password, Buffer.from(salt, 'base64url'), expected.length, { N: +N, r: +r, p: +p });
  return crypto.timingSafeEqual(key, expected);
}

/** Identifiant national PSC (SubjectNameID) d'un RPPS : 8 + RPPS. */
export const nationalIdDuRpps = (rpps) => '8' + rpps;
/** RPPS d'un identifiant national PSC 8 + RPPS (sinon null). */
export const rppsDuNationalId = (id) => (/^8\d{11}$/.test(id || '') ? id.slice(1) : null);

export const MOT_DE_PASSE_MIN = 12;

/** Accès aux comptes utilisateurs. */
export class Comptes {
  constructor(db) {
    this.db = db;
  }

  /** Valide et crée un compte. Retourne { compte } ou { erreurs: {champ: message} }. */
  async creer({ login, motDePasse, confirmation, rpps, nom, prenom }) {
    login = (login || '').trim();
    rpps = (rpps || '').trim();
    const erreurs = {};
    if (!/^[A-Za-z0-9._@-]{3,64}$/.test(login)) erreurs.login = '3 à 64 caractères : lettres, chiffres, . _ @ -';
    if ((motDePasse || '').length < MOT_DE_PASSE_MIN) erreurs.motDePasse = `${MOT_DE_PASSE_MIN} caractères au minimum`;
    else if (motDePasse !== confirmation) erreurs.confirmation = 'Les deux mots de passe diffèrent';
    if (!/^\d{11}$/.test(rpps)) erreurs.rpps = 'Le RPPS compte 11 chiffres';
    if (!erreurs.login && this.parLogin(login)) erreurs.login = 'Ce login est déjà utilisé';
    if (!erreurs.rpps && this.parRpps(rpps)) erreurs.rpps = 'Un compte existe déjà pour ce RPPS';
    if (Object.keys(erreurs).length) return { erreurs };

    const hash = await hashPassword(motDePasse);
    const r = this.db
      .prepare('INSERT INTO users (login, password_hash, rpps, nom, prenom, cree_le) VALUES (?, ?, ?, ?, ?, ?)')
      .run(login, hash, rpps, (nom || '').trim().toUpperCase(), (prenom || '').trim(), new Date().toISOString());
    return { compte: this.parId(Number(r.lastInsertRowid)) };
  }

  /** Vérifie login et mot de passe ; retourne le compte ou null. */
  async authentifier(login, motDePasse) {
    const row = this.db.prepare('SELECT * FROM users WHERE login = ?').get((login || '').trim());
    // Calcul scrypt même si le login est inconnu : temps de réponse comparable
    const ok = await verifyPassword(motDePasse || '', row?.password_hash || FAUSSE_EMPREINTE);
    if (!row || !ok) return null;
    this.db.prepare('UPDATE users SET derniere_connexion = ? WHERE id = ?').run(new Date().toISOString(), row.id);
    return publier(row);
  }

  /** Remplace le mot de passe d'un compte (administration locale). Retourne { compte } ou { erreur }. */
  async changerMotDePasse(login, motDePasse) {
    const compte = this.parLogin((login || '').trim());
    if (!compte) return { erreur: `Compte inconnu : ${login}` };
    if ((motDePasse || '').length < MOT_DE_PASSE_MIN) return { erreur: `${MOT_DE_PASSE_MIN} caractères au minimum` };
    this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(motDePasse), compte.id);
    return { compte };
  }

  /** Attribue ou retire le rôle administrateur (administration locale). Retourne { compte } ou { erreur }. */
  definirAdmin(login, admin = true) {
    const compte = this.parLogin((login || '').trim());
    if (!compte) return { erreur: `Compte inconnu : ${login}` };
    this.db.prepare('UPDATE users SET admin = ? WHERE id = ?').run(admin ? 1 : 0, compte.id);
    return { compte: this.parId(compte.id) };
  }

  parId(id) {
    return publier(this.db.prepare('SELECT * FROM users WHERE id = ?').get(id));
  }
  parLogin(login) {
    return publier(this.db.prepare('SELECT * FROM users WHERE login = ?').get(login));
  }
  parRpps(rpps) {
    return publier(this.db.prepare('SELECT * FROM users WHERE rpps = ?').get(rpps));
  }

  confirmerEnrolementPsc(id, confirme = true) {
    this.db.prepare('UPDATE users SET psc_enrolement_confirme = ? WHERE id = ?').run(confirme ? new Date().toISOString() : null, id);
  }
}

// Empreinte d'un mot de passe aléatoire, pour les logins inconnus
const FAUSSE_EMPREINTE = await hashPassword(crypto.randomBytes(16).toString('hex'));

/** Compte sans l'empreinte du mot de passe. */
function publier(row) {
  if (!row) return null;
  const { password_hash, ...compte } = row; // eslint-disable-line no-unused-vars
  return { ...compte, nationalId: nationalIdDuRpps(compte.rpps) };
}

/** Limitation des essais de connexion : 5 échecs par login => blocage 5 minutes (en mémoire). */
export class LimiteurConnexion {
  constructor({ max = 5, dureeMs = 5 * 60 * 1000 } = {}) {
    this.max = max;
    this.dureeMs = dureeMs;
    this.echecs = new Map();
  }
  bloque(login) {
    const e = this.echecs.get((login || '').toLowerCase());
    return Boolean(e && e.n >= this.max && Date.now() - e.depuis < this.dureeMs);
  }
  echec(login) {
    const k = (login || '').toLowerCase();
    const e = this.echecs.get(k);
    if (!e || Date.now() - e.depuis >= this.dureeMs) this.echecs.set(k, { n: 1, depuis: Date.now() });
    else e.n++;
  }
  succes(login) {
    this.echecs.delete((login || '').toLowerCase());
  }
}
