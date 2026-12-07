import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Confiance TLS des serveurs MSSanté (Référentiel #2, ECO.1.1.x) :
 *  - seuls les certificats émis par l'IGC Santé (gamme Élémentaire, domaine Organisations) sont
 *    acceptés : AC racine IGC-SANTE ELEMENTAIRE et AC IGC-SANTE ELEMENTAIRE ORGANISATIONS (ECO.1.1.10) ;
 *  - date de validité (ECO.1.1.5) et révocation par les CRL de toute la chaîne (ECO.1.1.6) : sans CRL
 *    valide, pas de connexion ;
 *  - la dernière CRL non expirée est conservée si son téléchargement échoue (ECO.1.1.7) ;
 *  - TLS 1.2 au moins (1.3 accepté), suites de chiffrement du référentiel, DH ≥ 2048 bits.
 */

const ICI = path.dirname(fileURLToPath(import.meta.url));

export const AC_IGC_SANTE = ['ACR-EL.pem', 'ACI-EL-ORG.pem'].map((f) => fs.readFileSync(path.join(ICI, 'ac', f), 'utf8'));

/** CRL de l'AC racine (révocation de l'AC intermédiaire) et de l'AC Organisations (serveurs). */
export const CRL_IGC_SANTE = [
  'http://igc-sante.esante.gouv.fr/CRL/ACR-EL.crl',
  'http://igc-sante.esante.gouv.fr/CRL/ACI-EL-ORG.crl',
];

// Suites TLS 1.2 du référentiel (noms OpenSSL), puis les suites TLS 1.3
export const SUITES_TLS = [
  'ECDHE-RSA-AES256-GCM-SHA384',
  'ECDHE-RSA-AES128-GCM-SHA256',
  'ECDHE-RSA-AES256-SHA384',
  'ECDHE-RSA-AES128-SHA256',
  'DHE-RSA-AES256-GCM-SHA384',
  'DHE-RSA-AES128-GCM-SHA256',
  'TLS_AES_256_GCM_SHA384',
  'TLS_AES_128_GCM_SHA256',
  'TLS_CHACHA20_POLY1305_SHA256',
].join(':');

export class ConfianceIgcSante {
  /**
   * @param {object} o
   * @param {string} o.dossier  cache des CRL (data/mss-crl)
   * @param {string[]} [o.urls] CRL à télécharger
   * @param {number} [o.rafraichissementHeures] nouveau téléchargement au plus tard toutes les N h
   * @param {typeof fetch} [o.fetch] (tests)
   * @param {() => number} [o.now] (tests)
   */
  constructor({ dossier, urls = CRL_IGC_SANTE, rafraichissementHeures = 6, fetch: f = fetch, now = Date.now }) {
    this.dossier = dossier;
    this.urls = urls;
    this.rafraichissementMs = rafraichissementHeures * 3600000;
    this.fetch = f;
    this.now = now;
    this.crls = new Map(); // url -> { pem, prochaine (ms), telechargee (ms) }
    this.enCours = null;
  }

  fichier(url) {
    return path.join(this.dossier, path.basename(new URL(url).pathname));
  }

  /** CRL valide pour url : mémoire, sinon cache disque ; null si aucune ou expirée. */
  #valide(url) {
    let c = this.crls.get(url);
    if (!c && fs.existsSync(this.fichier(url))) {
      try {
        const der = fs.readFileSync(this.fichier(url));
        c = { pem: derEnPem(der), prochaine: prochaineMiseAJour(der), telechargee: fs.statSync(this.fichier(url)).mtimeMs };
        this.crls.set(url, c);
      } catch {
        c = null;
      }
    }
    return c && c.prochaine > this.now() ? c : null;
  }

  async #telecharger(url) {
    const res = await this.fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const der = Buffer.from(await res.arrayBuffer());
    const prochaine = prochaineMiseAJour(der); // vérifie au passage que c'est bien une CRL
    if (prochaine <= this.now()) throw new Error('CRL publiée déjà expirée');
    fs.mkdirSync(this.dossier, { recursive: true });
    fs.writeFileSync(this.fichier(url), der);
    const c = { pem: derEnPem(der), prochaine, telechargee: this.now() };
    this.crls.set(url, c);
    console.log(`[mss] CRL ${path.basename(url)} téléchargée (prochaine mise à jour ${new Date(prochaine).toISOString()})`);
    return c;
  }

  /** CRL à jour : téléchargées si absentes, expirées ou anciennes ; la dernière valide est gardée en cas d'échec. */
  async #crls() {
    const t = this.now();
    const out = [];
    for (const url of this.urls) {
      let c = this.#valide(url);
      if (!c || t - c.telechargee >= this.rafraichissementMs) {
        try {
          c = await this.#telecharger(url);
        } catch (e) {
          if (!c) throw new MssErreurTls(`liste de révocation ${path.basename(url)} indisponible (${e.message}) : connexion refusée`);
          console.warn(`[mss] CRL ${path.basename(url)} non téléchargée (${e.message}) : dernière CRL valide conservée`);
        }
      }
      out.push(c.pem);
    }
    return out;
  }

  /** Options TLS (tls.connect) pour IMAP et SMTP. */
  async optionsTls(servername) {
    this.enCours ||= this.#crls().finally(() => (this.enCours = null));
    const crl = await this.enCours;
    return {
      servername,
      ca: AC_IGC_SANTE,
      crl,
      minVersion: 'TLSv1.2',
      ciphers: SUITES_TLS,
      honorCipherOrder: true,
      minDHSize: 2048,
      ecdhCurve: 'P-256:P-384:P-521',
      rejectUnauthorized: true,
    };
  }
}

export class MssErreurTls extends Error {}

/** Message lisible d'une erreur de vérification du certificat d'un serveur MSSanté, sinon null. */
export function libelleErreurTls(e) {
  // Nodemailer remplace le code OpenSSL par ESOCKET : le motif est alors lu dans le message
  const msg = e?.message || '';
  const parMessage = [
    [/certificate has expired/i, 'CERT_HAS_EXPIRED'],
    [/certificate revoked/i, 'CERT_REVOKED'],
    [/certificate is not yet valid/i, 'CERT_NOT_YET_VALID'],
    [/unable to get certificate CRL|unable to get (local )?issuer certificate|self[- ]signed certificate|unable to verify the first certificate/i, 'UNABLE_TO_GET_ISSUER_CERT'],
    [/Hostname\/IP does not match/i, 'ERR_TLS_CERT_ALTNAME_INVALID'],
  ].find(([re]) => re.test(msg))?.[1];
  const code = [e?.code, e?.cause?.code].find((c) => c && c !== 'ESOCKET' && c !== 'ETLS') || parMessage || e?.code;
  switch (code) {
    case 'CERT_HAS_EXPIRED':
      return 'certificat du serveur expiré : connexion refusée';
    case 'CERT_REVOKED':
      return 'certificat du serveur révoqué : connexion refusée';
    case 'CERT_NOT_YET_VALID':
      return 'certificat du serveur pas encore valide : connexion refusée';
    case 'UNABLE_TO_GET_CRL':
    case 'UNABLE_TO_GET_ISSUER_CERT':
    case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
      return "certificat du serveur non émis par l'IGC Santé : connexion refusée";
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return 'certificat du serveur émis pour un autre nom : connexion refusée';
    default:
      return /certificate|ssl|tls/i.test(e?.message || '') && code ? `échec TLS (${code}) : connexion refusée` : null;
  }
}

function derEnPem(der) {
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN X509 CRL-----\n${b64}\n-----END X509 CRL-----\n`;
}

/**
 * nextUpdate d'une CRL X.509 v2 (DER) : CertificateList ::= SEQUENCE { tbsCertList SEQUENCE {
 * version INTEGER OPTIONAL, signature AlgorithmIdentifier, issuer Name, thisUpdate Time,
 * nextUpdate Time OPTIONAL, ... } ... }.
 */
export function prochaineMiseAJour(der) {
  const lire = (buf, pos) => {
    const tag = buf[pos];
    let len = buf[pos + 1];
    let debut = pos + 2;
    if (len & 0x80) {
      const n = len & 0x7f;
      len = 0;
      for (let i = 0; i < n; i++) len = len * 256 + buf[pos + 2 + i];
      debut += n;
    }
    if (debut + len > buf.length) throw new Error('DER tronqué');
    return { tag, debut, fin: debut + len };
  };
  const liste = lire(der, 0);
  if (liste.tag !== 0x30) throw new Error("ce n'est pas une CRL");
  const tbs = lire(der, liste.debut);
  let p = tbs.debut;
  let el = lire(der, p);
  if (el.tag === 0x02) el = lire(der, (p = el.fin)); // version
  el = lire(der, (p = el.fin)); // issuer (après signature)
  const thisUpdate = lire(der, (p = el.fin));
  const next = lire(der, thisUpdate.fin);
  if (next.tag !== 0x17 && next.tag !== 0x18) throw new Error('nextUpdate absent');
  return lireTemps(der.subarray(next.debut, next.fin).toString('latin1'), next.tag);
}

function lireTemps(s, tag) {
  const m = tag === 0x17 ? /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s) : /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s);
  if (!m) throw new Error(`date invalide ${s}`);
  let an = Number(m[1]);
  if (tag === 0x17) an += an < 50 ? 2000 : 1900;
  return Date.UTC(an, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}
