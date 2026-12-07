import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { simpleParser } from 'mailparser';
import { autoconfig } from './autoconfig.js';
import { libelleErreurTls, MssErreurTls } from './tls.js';
import { indicateursXdm } from './xdm.js';

/**
 * Client de messagerie MSSanté du serveur de l'appli (API LPS MSSanté, Référentiel #2) pour la BAL
 * personnelle du professionnel connecté avec Pro Santé Connect :
 *  - IMAP (143) et SMTP submission (587) en STARTTLS, serveurs trouvés par le DNS (ECO.1.1.9) ;
 *  - authentification XOAUTH2 avec l'access token PSC de la session, demandé au proxy à chaque
 *    ouverture de connexion (/psc/access-token, renouvelé par le proxy s'il expire bientôt) ;
 *  - le jeton ne quitte pas ce serveur : ni journalisé, ni persisté (ECO.1.2.5), ni transmis au
 *    navigateur ou au client lourd ;
 *  - une connexion IMAP par session PSC (partagée par les postes de la session nomade), rouverte automatiquement si l'opérateur la ferme
 *    (ECO.1.2.7), fermée quand la session du proxy est fermée (fin de session nomade, déconnexion, refresh PSC refusé) (ECO.1.2.6) ;
 *  - un échec d'authentification n'empêche pas les autres fonctions de l'appli (ECO.1.2.3).
 */

export const PREFIXE_XDM = 'XDM/1.0/DDM+';

/** Libellés des dossiers spéciaux (RFC 6154) ; le nom réel du dossier sur le serveur est inchangé. */
const NOMS_SPECIAUX = { '\\Sent': 'Envoyés', '\\Drafts': 'Brouillons', '\\Junk': 'Indésirables', '\\Trash': 'Corbeille', '\\Archive': 'Archives' };

export class MssErreur extends Error {
  /** @param {'auth'|'tls'|'psc'|'config'|'serveur'} type */
  constructor(message, type = 'serveur', cause) {
    super(message);
    this.type = type;
    this.cause = cause;
  }
}

export class Messagerie {
  /**
   * @param {object} cfg configuration (section mss)
   * @param {object} deps
   * @param {object} deps.proxy ProxyClient (accessTokenPsc)
   * @param {object} deps.confiance ConfianceIgcSante (optionsTls)
   * @param {Function} [deps.resolveSrv] (tests)
   * @param {typeof ImapFlow} [deps.Imap] (tests)
   * @param {Function} [deps.creerTransport] (tests)
   */
  constructor(cfg, { proxy, confiance, resolveSrv, Imap = ImapFlow, creerTransport = (o) => nodemailer.createTransport(o) }) {
    const m = cfg.mss || {};
    this.actif = m.actif !== false;
    this.nil = m.nil || '';
    this.domaine = m.domaine || '';
    this.adressesUsager = (m.adressesUsager || []).map((a) => a.toLowerCase());
    this.timeoutMs = m.timeoutMs || 30000;
    this.proxy = proxy;
    this.confiance = confiance;
    this.resolveSrv = resolveSrv;
    this.Imap = Imap;
    this.creerTransport = creerTransport;
    this.connexions = new Map(); // proxySessionId -> { client, cle, ouverture }
  }

  /** BAL personnelle par défaut : <identifiant national PSC>@<domaine>. */
  balParDefaut(nationalId) {
    return nationalId && this.domaine ? `${nationalId}@${this.domaine}` : '';
  }

  /** Message émis par un usager (Mon espace santé) : domaine patient.mssante.fr, ou adresse de test déclarée. */
  estUsager(adresse = '') {
    const a = String(adresse).toLowerCase();
    return /@([a-z0-9-]+\.)*patient\.mssante\.fr$/.test(a) || this.adressesUsager.includes(a);
  }

  /** Serveurs IMAP et SMTP de la BAL : autoconfiguration DNS, sauf hôte saisi dans les réglages (tests MOTCO2). */
  async serveurs(ctx) {
    if (!ctx.bal) throw new MssErreur('Aucune BAL MSSanté configurée pour ce compte.', 'config');
    const r = ctx.reglages || {};
    let auto = null;
    const dns = async () => (auto ||= await autoconfig(ctx.bal, this.resolveSrv ? { resolveSrv: this.resolveSrv } : {}));
    try {
      return {
        imap: r.imapHote ? { host: r.imapHote, port: r.imapPort || 143 } : (await dns()).imap,
        smtp: r.smtpHote ? { host: r.smtpHote, port: r.smtpPort || 587 } : (await dns()).smtp,
        source: r.imapHote || r.smtpHote ? 'réglages' : 'DNS',
      };
    } catch (e) {
      throw new MssErreur(e.message, 'config', e);
    }
  }

  async #jeton(ctx) {
    try {
      return (await this.proxy.accessTokenPsc(ctx.proxySessionId)).accessToken;
    } catch (e) {
      if (e.response?.status === 401) {
        this.fermer(ctx.proxySessionId, 'session PSC terminée');
        throw new MssErreur('Session Pro Santé Connect terminée : messagerie fermée. Reconnectez-vous.', 'psc', e);
      }
      throw new MssErreur(`Access token PSC indisponible : ${e.message}`, 'psc', e);
    }
  }

  async #tls(host) {
    try {
      return await this.confiance.optionsTls(host);
    } catch (e) {
      throw new MssErreur(e instanceof MssErreurTls ? e.message : `TLS : ${e.message}`, 'tls', e);
    }
  }

  /** Erreur IMAP/SMTP traduite pour l'utilisateur (sans le jeton). */
  #traduire(e, protocole, host) {
    if (e instanceof MssErreur) return e;
    const tls = libelleErreurTls(e);
    if (tls) return new MssErreur(`${protocole} ${host} : ${tls}`, 'tls', e);
    if (e.authenticationFailed || e.code === 'EAUTH' || e.responseCode === 535) {
      return new MssErreur(
        `${protocole} ${host} : authentification XOAUTH2 refusée par l'opérateur (${e.response || e.responseText || 'Authentication failed'})`,
        'auth',
        e
      );
    }
    return new MssErreur(`${protocole} ${host} : ${e.responseText || e.response || e.message}`, 'serveur', e);
  }

  /** Connexion IMAP de la session PSC, ouverte (ou rouverte) à la demande. */
  async #imap(ctx) {
    const { imap } = await this.serveurs(ctx);
    const cle = `${ctx.bal}|${imap.host}:${imap.port}`;
    const c = this.connexions.get(ctx.proxySessionId);
    if (c && c.cle === cle && c.client.usable) return c.client;
    if (c && c.cle === cle && c.ouverture) return c.ouverture;
    if (c) this.fermer(ctx.proxySessionId, 'réglages modifiés ou connexion perdue');

    const ouverture = (async () => {
      const tls = await this.#tls(imap.host);
      const accessToken = await this.#jeton(ctx);
      const client = new this.Imap({
        host: imap.host,
        port: imap.port,
        secure: false,
        doSTARTTLS: true,
        tls,
        auth: { user: ctx.bal, accessToken },
        logger: false,
        connectionTimeout: this.timeoutMs,
        greetingTimeout: this.timeoutMs,
        socketTimeout: 5 * 60000,
        disableAutoIdle: true,
      });
      client.on('error', (e) => console.warn(`[mss] IMAP ${imap.host} : ${e.message}`));
      client.on('close', () => {
        const actuelle = this.connexions.get(ctx.proxySessionId);
        if (actuelle?.client === client) this.connexions.delete(ctx.proxySessionId);
        console.log(`[mss] IMAP ${imap.host} : connexion fermée (rouverte à la prochaine action)`);
      });
      try {
        await client.connect();
      } catch (e) {
        this.connexions.delete(ctx.proxySessionId);
        const err = this.#traduire(e, 'IMAP', imap.host);
        if (err.type === 'auth') diagnostiquerRefus('IMAP', ctx.bal, accessToken);
        throw err;
      }
      console.log(`[mss] IMAP ${imap.host}:${imap.port} : connecté (STARTTLS, XOAUTH2) pour la BAL ${ctx.bal}`);
      this.connexions.set(ctx.proxySessionId, { client, cle });
      return client;
    })();
    this.connexions.set(ctx.proxySessionId, { client: { usable: false }, cle, ouverture });
    try {
      return await ouverture;
    } catch (e) {
      if (this.connexions.get(ctx.proxySessionId)?.ouverture === ouverture) this.connexions.delete(ctx.proxySessionId);
      throw e;
    }
  }

  /** Action IMAP ; si l'opérateur a fermé la connexion entre-temps, une seule réouverture et nouvel essai. */
  async #avecImap(ctx, action) {
    for (let essai = 0; ; essai++) {
      const client = await this.#imap(ctx);
      try {
        return await action(client);
      } catch (e) {
        const coupee = !client.usable || /connection not available|not connected|socket closed|ECONNRESET|EPIPE/i.test(e.message || '');
        if (coupee && essai === 0 && !(e instanceof MssErreur)) {
          console.log('[mss] IMAP : connexion fermée par le serveur, réouverture');
          this.fermer(ctx.proxySessionId, 'connexion fermée par le serveur');
          continue;
        }
        throw this.#traduire(e, 'IMAP', client.host || '');
      }
    }
  }

  /** Dossiers de la BAL avec le nombre de messages et de non lus. */
  async dossiers(ctx) {
    return this.#avecImap(ctx, async (client) => {
      const liste = await client.list({ statusQuery: { messages: true, unseen: true } });
      const ordre = { '\\Inbox': 0, '\\Sent': 1, '\\Drafts': 2, '\\Junk': 3, '\\Trash': 4 };
      return liste
        .filter((d) => !d.flags?.has('\\Noselect'))
        .map((d) => ({
          chemin: d.path,
          nom: d.path === 'INBOX' ? 'Boîte de réception' : NOMS_SPECIAUX[d.specialUse] || d.name,
          usage: d.specialUse || (d.path === 'INBOX' ? '\\Inbox' : null),
          messages: d.status?.messages ?? null,
          nonLus: d.status?.unseen ?? null,
        }))
        .sort((a, b) => (ordre[a.usage] ?? 9) - (ordre[b.usage] ?? 9) || a.chemin.localeCompare(b.chemin));
    });
  }

  /** Messages d'un dossier, du plus récent au plus ancien. */
  async liste(ctx, dossier = 'INBOX', { page = 1, parPage = 25 } = {}) {
    return this.#avecImap(ctx, async (client) => {
      const verrou = await client.getMailboxLock(dossier);
      try {
        const total = client.mailbox.exists;
        const fin = total - (page - 1) * parPage;
        const debut = Math.max(1, fin - parPage + 1);
        const messages = [];
        if (fin >= 1) {
          for await (const m of client.fetch(`${debut}:${fin}`, { uid: true, envelope: true, flags: true, internalDate: true, size: true, bodyStructure: true })) {
            const de = m.envelope?.from?.[0] || {};
            messages.push({
              uid: m.uid,
              date: m.envelope?.date || m.internalDate,
              sujet: sujetAffiche(m.envelope?.subject),
              de: { nom: de.name || '', adresse: de.address || '' },
              usager: this.estUsager(de.address),
              a: (m.envelope?.to || []).map((t) => t.address).join(', '),
              lu: m.flags?.has('\\Seen'),
              taille: m.size,
              pieces: aDesPieces(m.bodyStructure),
            });
          }
        }
        messages.sort((a, b) => b.uid - a.uid);
        return { dossier, total, page, pages: Math.max(1, Math.ceil(total / parPage)), messages };
      } finally {
        verrou.release();
      }
    });
  }

  async #source(ctx, dossier, uid, { marquerLu = false } = {}) {
    return this.#avecImap(ctx, async (client) => {
      const verrou = await client.getMailboxLock(dossier);
      try {
        const m = await client.fetchOne(String(uid), { source: true, uid: true }, { uid: true });
        if (!m) throw new MssErreur('Message introuvable (supprimé ou déplacé ?).', 'serveur');
        if (marquerLu) await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
        return m.source;
      } finally {
        verrou.release();
      }
    });
  }

  /** Message complet (marqué lu) : texte, HTML (à afficher isolé), pièces jointes, entêtes MSSanté. */
  async lire(ctx, dossier, uid) {
    const p = await simpleParser(await this.#source(ctx, dossier, uid, { marquerLu: true }));
    const de = p.from?.value?.[0] || {};
    const usager = this.estUsager(de.address);
    const entetes = {};
    for (const [k, v] of p.headers) if (/^x-mss-|^return-receipt-to$|^disposition-notification-to$/i.test(k)) entetes[k] = String(v?.text ?? v);
    return {
      uid: Number(uid),
      dossier,
      sujet: sujetAffiche(p.subject),
      de: { nom: de.name || '', adresse: de.address || '' },
      // Usager : nom de naissance et 1er prénom (libellé du From) et matricule INS (partie locale de l'adresse) (ECO.3.1.2)
      usager: usager ? { identite: de.name || '', ins: (de.address || '').split('@')[0] } : null,
      a: p.to?.text || '',
      cc: p.cc?.text || '',
      date: p.date,
      texte: p.text || '',
      html: p.html || null,
      entetes,
      pieces: (p.attachments || []).map((a, i) => ({ index: i, nom: a.filename || `piece-${i + 1}`, type: a.contentType, taille: a.size })),
    };
  }

  async pieceJointe(ctx, dossier, uid, index) {
    const p = await simpleParser(await this.#source(ctx, dossier, uid));
    const a = p.attachments?.[Number(index)];
    if (!a) throw new MssErreur('Pièce jointe introuvable.', 'serveur');
    return { nom: a.filename || `piece-${Number(index) + 1}`, type: a.contentType || 'application/octet-stream', contenu: a.content };
  }

  /**
   * Envoi par SMTP submission (STARTTLS, XOAUTH2) avec les entêtes MSSanté, puis copie dans le dossier
   * des messages envoyés si la BAL en a un.
   * @param {object} m { a, cc, sujet, texte, pieces: [{nom, type, contenu}], dsn, mdn, mesFin }
   */
  async envoyer(ctx, m) {
    if (!this.nil) throw new MssErreur('mss.nil (référence produit Convergence) absent de la configuration : entête X-MSS-NIL obligatoire.', 'config');
    const destinataires = adresses(m.a);
    const copies = adresses(m.cc);
    if (!destinataires.length) throw new MssErreur('Destinataire obligatoire.', 'config');
    const pieces = m.pieces || [];
    const headers = { 'X-MSS-NIL': this.nil };
    const xdm = indicateursXdm(pieces);
    let sujet = String(m.sujet || '');
    if (xdm) {
      if (xdm.codes.length) headers['X-MSS-CODECDA'] = xdm.codes.join(',');
      headers['X-MSS-INS'] = xdm.insQualifiee ? 'O' : 'N';
      if (!sujet.startsWith(PREFIXE_XDM)) sujet = PREFIXE_XDM + sujet; // objet normalisé (ECO.3.1.3)
    }
    if (m.dsn) headers['Return-Receipt-To'] = `<${ctx.bal}>`;
    if (m.mesFin && [...destinataires, ...copies].some((a) => this.estUsager(a))) headers['X-MSS-MES'] = 'FIN';
    const message = {
      from: { name: ctx.expediteur || ctx.bal, address: ctx.bal },
      to: destinataires,
      cc: copies.length ? copies : undefined,
      subject: sujet,
      text: m.texte || '',
      headers,
      attachments: pieces.map((p) => ({ filename: p.nom, contentType: p.type || 'application/octet-stream', content: p.contenu })),
    };
    if (m.mdn) message.headers['Disposition-Notification-To'] = ctx.bal;
    if (m.dsn) message.dsn = { return: 'headers', notify: ['success', 'failure', 'delay'], recipient: ctx.bal };

    // Message brut (copie dans « Envoyés »)
    const brut = entetesMssEnMajuscules(
      (await nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' }).sendMail(message)).message
    );

    const { smtp } = await this.serveurs(ctx);
    const tls = await this.#tls(smtp.host);
    const accessToken = await this.#jeton(ctx);
    const transport = this.creerTransport({
      host: smtp.host,
      port: smtp.port,
      secure: false,
      requireTLS: true,
      tls,
      auth: { type: 'OAuth2', user: ctx.bal, accessToken },
      connectionTimeout: this.timeoutMs,
      greetingTimeout: this.timeoutMs,
      socketTimeout: 2 * 60000,
      logger: false,
    });
    let info;
    try {
      info = await transport.sendMail({
        envelope: { from: ctx.bal, to: [...destinataires, ...copies] },
        raw: brut,
        dsn: message.dsn,
      });
    } catch (e) {
      const err = this.#traduire(e, 'SMTP', smtp.host);
      if (err.type === 'auth') diagnostiquerRefus('SMTP', ctx.bal, accessToken);
      throw err;
    } finally {
      transport.close?.();
    }
    console.log(`[mss] SMTP ${smtp.host}:${smtp.port} : message envoyé (STARTTLS, XOAUTH2), entêtes ${Object.keys(headers).join(', ')}`);

    let copie = null;
    try {
      copie = await this.#avecImap(ctx, async (client) => {
        const envoyes = (await client.list()).find((d) => d.specialUse === '\\Sent');
        if (!envoyes) return null;
        await client.append(envoyes.path, brut, ['\\Seen']);
        return envoyes.path;
      });
    } catch (e) {
      console.warn(`[mss] copie dans les messages envoyés impossible : ${e.message}`);
    }
    return { messageId: info?.messageId, accepte: info?.accepted, refuse: info?.rejected, entetes: headers, sujet, copie };
  }

  /** Ferme la connexion IMAP d'une session du proxy (fin de la session nomade ou PSC, déconnexion, réglages modifiés). */
  fermer(proxySessionId, motif = 'fin de la session PSC') {
    const c = this.connexions.get(proxySessionId);
    if (!c) return;
    this.connexions.delete(proxySessionId);
    if (c.client?.logout) {
      c.client.logout().catch(() => c.client.close?.());
      console.log(`[mss] IMAP : connexion fermée (${motif})`);
    }
  }

  fermerTout() {
    for (const id of [...this.connexions.keys()]) this.fermer(id, 'arrêt');
  }
}

/**
 * Refus XOAUTH2 : caractéristiques du jeton utiles au diagnostic, sans le jeton ni sa signature ni
 * l'identité du professionnel (émetteur, client, audience, scope, liaison au certificat, validité).
 */
export function resumeJeton(jwt, now = Date.now()) {
  try {
    const c = JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString('utf8'));
    const aud = Array.isArray(c.aud) ? c.aud.join(',') : c.aud;
    return (
      `iss=${c.iss || '?'} azp=${c.azp || '?'} aud=${aud || '(absente)'} scope="${c.scope || ''}" ` +
      `lié au certificat (cnf)=${c.cnf ? `oui (${Object.keys(c.cnf).join(',')})` : 'non'} ` +
      `validité restante=${c.exp ? Math.round(c.exp - now / 1000) + ' s' : '?'}`
    );
  } catch {
    return 'jeton non JWT (illisible)';
  }
}

function diagnostiquerRefus(protocole, bal, jeton) {
  console.warn(`[mss] ${protocole} : XOAUTH2 refusé pour la BAL ${bal} ; jeton PSC : ${resumeJeton(jeton)}`);
}

/** Objet affiché : sans le préfixe XDM/1.0/DDM+ (ECO.3.1.3). */
export function sujetAffiche(s = '') {
  const t = String(s || '');
  return t.startsWith(PREFIXE_XDM) ? t.slice(PREFIXE_XDM.length).trimStart() : t;
}

/**
 * Nodemailer écrit les noms d'entête en « X-Mss-Nil » : les noms sont insensibles à la casse (RFC 5322),
 * mais on garde la graphie du référentiel (X-MSS-NIL…) pour les contrôles des opérateurs et de MOTCO2.
 * Seul le bloc d'entêtes du message est modifié.
 */
export function entetesMssEnMajuscules(brut) {
  const fin = brut.indexOf('\r\n\r\n');
  if (fin < 0) return brut;
  const entetes = brut
    .subarray(0, fin)
    .toString('latin1')
    .replace(/^X-Mss-(Nil|Codecda|Ins|Mes):/gim, (_, n) => `X-MSS-${n.toUpperCase()}:`);
  return Buffer.concat([Buffer.from(entetes, 'latin1'), brut.subarray(fin)]);
}

function adresses(v) {
  return String(v || '')
    .split(/[,;\s]+/)
    .map((a) => a.trim())
    .filter(Boolean);
}

function aDesPieces(s) {
  if (!s) return false;
  if (s.disposition === 'attachment') return true;
  return (s.childNodes || []).some(aDesPieces);
}

/**
 * Libellé de l'expéditeur (ECO.2.2.7) : <Titre> <Prénom> <NOM>, ex. « Dr Marie MARTIN ». Titre : civilité
 * d'exercice de la userinfo PSC (DR, PR…), sinon « Dr » pour un médecin (profession 10).
 */
export function libelleExpediteur(pro, userinfo) {
  const civ = trouver(userinfo, /civilit.*exercice/i);
  const titres = { DR: 'Dr', PR: 'Pr', MC: 'Mc', ME: 'Me' };
  const titre = titres[String(civ || '').split('^')[0].toUpperCase()] || (pro?.profession?.code === '10' ? 'Dr' : '');
  return [titre, prenomEnForme(pro?.prenom), String(pro?.nom || '').toUpperCase()].filter(Boolean).join(' ');
}

/** Prénom avec l'initiale de chaque partie en majuscule : « JEAN-PIERRE » -> « Jean-Pierre ». */
export function prenomEnForme(p = '') {
  return String(p || '')
    .trim()
    .toLocaleLowerCase('fr-FR')
    .replace(/(^|[\s'-])(\p{L})/gu, (_, sep, l) => sep + l.toLocaleUpperCase('fr-FR'));
}

function trouver(o, re, prof = 0) {
  if (!o || typeof o !== 'object' || prof > 6) return null;
  for (const [k, v] of Object.entries(o)) {
    if (re.test(k) && v && typeof v !== 'object') return v;
    const r = trouver(v, re, prof + 1);
    if (r) return r;
  }
  return null;
}
