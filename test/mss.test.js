import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { prochaineMiseAJour, ConfianceIgcSante, libelleErreurTls, AC_IGC_SANTE } from '../src/mss/tls.js';
import { autoconfig, viderCacheAutoconfig } from '../src/mss/autoconfig.js';
import { indicateursXdm, lireZip } from '../src/mss/xdm.js';
import { Messagerie, MssErreur, sujetAffiche, libelleExpediteur, resumeJeton } from '../src/mss/messagerie.js';
import { mssApi, ReglagesMss, validerReglages } from '../src/routes/mss.js';
import { ProxyError } from '../src/proxyClient.js';
import { openDb } from '../src/db.js';

const ICI = path.dirname(fileURLToPath(import.meta.url));
const CRL_RACINE = fs.readFileSync(path.join(ICI, 'fixtures', 'ACR-EL.crl'));
const JETON = 'jeton-psc-secret';
const BAL = '899700914536@mail-tests-editeur.espacedeconfiance.mssante.fr';

/** Message brut avec les entêtes dépliés (nodemailer replie les lignes longues). */
const deplier = (brut) => brut.toString().replace(/\r\n[ \t]+/g, ' ');

// --- Archive ZIP (méthode stockée ou deflate) pour les tests IHE_XDM
function zip(fichiers, { deflate = false } = {}) {
  const locaux = [];
  const centraux = [];
  let offset = 0;
  for (const [nom, texte] of Object.entries(fichiers)) {
    const brut = Buffer.from(texte);
    const donnees = deflate ? zlib.deflateRawSync(brut) : brut;
    const n = Buffer.from(nom);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0);
    l.writeUInt16LE(deflate ? 8 : 0, 8);
    l.writeUInt32LE(zlib.crc32(brut), 14);
    l.writeUInt32LE(donnees.length, 18);
    l.writeUInt32LE(brut.length, 22);
    l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(deflate ? 8 : 0, 10);
    c.writeUInt32LE(zlib.crc32(brut), 16);
    c.writeUInt32LE(donnees.length, 20);
    c.writeUInt32LE(brut.length, 24);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(offset, 42);
    locaux.push(l, n, donnees);
    centraux.push(c, n);
    offset += 30 + n.length + donnees.length;
  }
  const central = Buffer.concat(centraux);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0);
  fin.writeUInt16LE(centraux.length / 2, 8);
  fin.writeUInt16LE(centraux.length / 2, 10);
  fin.writeUInt32LE(central.length, 12);
  fin.writeUInt32LE(offset, 16);
  return Buffer.concat([...locaux, central, fin]);
}

const cda = ({ code = '11488-4', ins = true } = {}) => `<?xml version="1.0" encoding="UTF-8"?>
<ClinicalDocument xmlns="urn:hl7-org:v3">
  <templateId root="1.2.250.1.213.1.1.1.1"/>
  <id root="1.2.3" extension="doc1"/>
  <code code="${code}" codeSystem="2.16.840.1.113883.6.1" displayName="Compte rendu"/>
  <title>CR</title>
  <recordTarget><patientRole>
    ${ins ? '<id root="1.2.250.1.213.1.4.10" extension="277076322082910"/>' : '<id root="1.2.3.4" extension="IPP1"/>'}
    <patient>
      <name><given>RUTH</given><family qualifier="BR">NESSI</family></name>
      <administrativeGenderCode code="F" codeSystem="2.16.840.1.113883.5.1"/>
      <birthTime value="19770714"/>
    </patient>
  </patientRole></recordTarget>
  <component><structuredBody/></component>
</ClinicalDocument>`;

test('CRL : nextUpdate lu dans le DER (CRL de l\'AC racine IGC Santé)', () => {
  const t = prochaineMiseAJour(CRL_RACINE);
  assert.equal(new Date(t).toISOString(), '2026-12-31T08:59:50.000Z');
  assert.throws(() => prochaineMiseAJour(Buffer.from('pas une crl')));
});

test('TLS : AC IGC Santé seules, CRL téléchargées puis dernière valide conservée, refus sans CRL', async () => {
  const dossier = fs.mkdtempSync(path.join(os.tmpdir(), 'mss-crl-'));
  let t = Date.UTC(2026, 11, 7);
  let panne = false;
  let appels = 0;
  const fakeFetch = async () => {
    appels++;
    if (panne) throw new Error('réseau');
    return new Response(CRL_RACINE);
  };
  const c = new ConfianceIgcSante({ dossier, urls: ['http://igc/CRL/ACR-EL.crl'], fetch: fakeFetch, now: () => t, rafraichissementHeures: 6 });
  const o = await c.optionsTls('mail.exemple');
  assert.equal(o.ca.length, 2);
  assert.deepEqual(o.ca, AC_IGC_SANTE);
  assert.match(o.crl[0], /BEGIN X509 CRL/);
  assert.equal(o.minVersion, 'TLSv1.2');
  assert.equal(o.minDHSize, 2048);
  assert.equal(o.rejectUnauthorized, true);
  assert.match(o.ciphers, /^ECDHE-RSA-AES256-GCM-SHA384:/);
  assert.ok(fs.existsSync(path.join(dossier, 'ACR-EL.crl')));

  // Téléchargement en échec : la dernière CRL valide est conservée (ECO.1.1.7)
  panne = true;
  t += 7 * 3600000;
  assert.match((await c.optionsTls('x')).crl[0], /BEGIN X509 CRL/);
  assert.equal(appels, 2);

  // CRL expirée et téléchargement impossible : connexion refusée ; nouvelle instance relit le cache disque
  t = Date.UTC(2027, 0, 15);
  const c2 = new ConfianceIgcSante({ dossier, urls: ['http://igc/CRL/ACR-EL.crl'], fetch: fakeFetch, now: () => t });
  await assert.rejects(c2.optionsTls('x'), /indisponible/);
});

test('TLS : erreurs de certificat traduites', () => {
  assert.match(libelleErreurTls({ code: 'CERT_HAS_EXPIRED' }), /expiré/);
  assert.match(libelleErreurTls({ code: 'CERT_REVOKED' }), /révoqué/);
  assert.match(libelleErreurTls({ code: 'UNABLE_TO_GET_CRL' }), /IGC Santé/);
  assert.equal(libelleErreurTls({ message: 'autre' }), null);
});

test('Autoconfig DNS : serveurs de priorité 10 (BAL personnelles)', async () => {
  viderCacheAutoconfig();
  const demandes = [];
  const resolveSrv = async (nom) => {
    demandes.push(nom);
    const hote = nom.startsWith('_imap') ? 'imap' : 'smtp';
    return [
      { name: `mail-org.${hote}.test`, port: nom.startsWith('_imap') ? 143 : 587, priority: 20, weight: 0 },
      { name: `mail-psc.${hote}.test`, port: nom.startsWith('_imap') ? 143 : 587, priority: 10, weight: 0 },
    ];
  };
  const r = await autoconfig('a@dom.test', { resolveSrv });
  assert.deepEqual(r, { imap: { host: 'mail-psc.imap.test', port: 143 }, smtp: { host: 'mail-psc.smtp.test', port: 587 } });
  assert.deepEqual(demandes, ['_imap._tcp.dom.test', '_submission._tcp.dom.test']);
  await assert.rejects(autoconfig('sans-domaine', { resolveSrv }), /invalide/);
});

test('IHE_XDM : X-MSS-CODECDA et X-MSS-INS', () => {
  const xdm = zip({ 'IHE_XDM/SUBSET01/METADATA.XML': '<x/>', 'IHE_XDM/SUBSET01/DOC0001.XML': cda(), 'INDEX.HTM': 'x' }, { deflate: true });
  assert.equal(lireZip(xdm).length, 3);
  assert.deepEqual(indicateursXdm([{ nom: 'IHE_XDM.ZIP', contenu: xdm }]), { codes: ['11488-4'], insQualifiee: true });
  const deux = zip({ 'IHE_XDM/SUBSET01/DOC0001.XML': cda({ ins: false }), 'IHE_XDM/SUBSET01/DOC0002.XML': cda({ code: 'PRESC-BIO', ins: false }) });
  assert.deepEqual(indicateursXdm([{ nom: 'a.zip', contenu: deux }]), { codes: ['11488-4', 'PRESC-BIO'], insQualifiee: false });
  assert.equal(indicateursXdm([{ nom: 'a.pdf', contenu: Buffer.from('%PDF') }]), null);
  assert.equal(indicateursXdm([{ nom: 'a.zip', contenu: zip({ 'autre/doc.xml': cda() }) }]), null);
});

test('Libellés : préfixe XDM masqué, expéditeur « Dr Prénom NOM »', () => {
  assert.equal(sujetAffiche('XDM/1.0/DDM+Compte rendu'), 'Compte rendu');
  assert.equal(sujetAffiche('Bonjour'), 'Bonjour');
  assert.equal(libelleExpediteur({ prenom: 'Marie', nom: 'Martin', profession: { code: '10' } }, {}), 'Dr Marie MARTIN');
  assert.equal(libelleExpediteur({ prenom: 'Jean', nom: 'Durand', profession: { code: '60' } }, {}), 'Jean DURAND');
  assert.equal(libelleExpediteur({ prenom: 'Paul', nom: 'Petit' }, { x: { codeCiviliteDExercice: 'PR' } }), 'Pr Paul PETIT');
  assert.equal(libelleExpediteur({ prenom: 'CHARLES', nom: 'CARDIOCH0075124', profession: { code: '10' } }, {}), 'Dr Charles CARDIOCH0075124');
  assert.equal(libelleExpediteur({ prenom: "JEAN-PIERRE D'ÉLOI", nom: 'x' }, {}), "Jean-Pierre D'Éloi X");
});

// --- Faux IMAP / SMTP
function fauxImap() {
  const instances = [];
  class FakeImap {
    constructor(o) {
      this.options = o;
      this.host = o.host;
      this.usable = false;
      this.ecouteurs = {};
      this.ajouts = [];
      this.flags = [];
      instances.push(this);
    }
    on(ev, fn) {
      this.ecouteurs[ev] = fn;
    }
    async connect() {
      if (FakeImap.refus) throw Object.assign(new Error('Authentication failed'), { authenticationFailed: true, response: 'NO Authentication failed' });
      this.usable = true;
    }
    async list() {
      return [
        { path: 'INBOX', name: 'INBOX', flags: new Set(), status: { messages: 2, unseen: 1 } },
        { path: 'Sent', name: 'Sent', specialUse: '\\Sent', flags: new Set(), status: { messages: 0, unseen: 0 } },
      ];
    }
    async getMailboxLock() {
      this.mailbox = { exists: 2 };
      return { release() {} };
    }
    async *fetch() {
      yield { uid: 1, envelope: { subject: 'XDM/1.0/DDM+CR', from: [{ name: 'Léo Dupond', address: '123456789012345@patient.mssante.fr' }], date: new Date() }, flags: new Set(), bodyStructure: { childNodes: [{ disposition: 'attachment' }] } };
      yield { uid: 2, envelope: { subject: 'Bonjour', from: [{ name: 'Dr X', address: 'x@pro.mssante.fr' }], date: new Date() }, flags: new Set(['\\Seen']) };
    }
    async fetchOne(uid) {
      return { source: Buffer.from(`From: Léo Dupond <123456789012345@patient.mssante.fr>\r\nTo: ${BAL}\r\nSubject: XDM/1.0/DDM+CR\r\nX-MSS-INS: O\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nBonjour ${uid}\r\n`) };
    }
    async messageFlagsAdd(uid, f) {
      this.flags.push([uid, f]);
    }
    async append(chemin, brut) {
      this.ajouts.push({ chemin, brut: brut.toString() });
    }
    async logout() {
      this.usable = false;
      this.deconnecte = true;
    }
    fermerParLeServeur() {
      this.usable = false;
      this.ecouteurs.close?.();
    }
  }
  return { FakeImap, instances };
}

function messagerieDeTest({ jeton = async () => ({ accessToken: JETON, expiresIn: 120 }) } = {}) {
  const { FakeImap, instances } = fauxImap();
  const envois = [];
  const transports = [];
  const proxy = { appels: 0, accessTokenPsc: async (id) => (proxy.appels++, jeton(id)) };
  const m = new Messagerie(
    { mss: { nil: 'NIL-TEST-1', domaine: 'mail-tests-editeur.espacedeconfiance.mssante.fr', adressesUsager: ['184131175@mail-tests-editeur.espacedeconfiance.mssante.fr'] } },
    {
      proxy,
      confiance: { optionsTls: async (servername) => ({ servername, ca: ['AC'], minVersion: 'TLSv1.2' }) },
      resolveSrv: async (nom) => [{ name: nom.startsWith('_imap') ? 'imap.test' : 'smtp.test', port: nom.startsWith('_imap') ? 143 : 587, priority: 10, weight: 0 }],
      Imap: FakeImap,
      creerTransport: (o) => {
        transports.push(o);
        return { sendMail: async (msg) => (envois.push(msg), { messageId: '<id@test>', accepted: msg.envelope.to, rejected: [] }), close() {} };
      },
    }
  );
  const ctx = { proxySessionId: 'sess-1', bal: BAL, reglages: {}, expediteur: 'Dr Marie MARTIN' };
  return { m, ctx, instances, envois, transports, proxy, FakeImap };
}

test('IMAP : STARTTLS + XOAUTH2 avec le jeton PSC du proxy, connexion réutilisée puis rouverte après fermeture', async () => {
  viderCacheAutoconfig();
  const { m, ctx, instances, proxy } = messagerieDeTest();
  const dossiers = await m.dossiers(ctx);
  assert.equal(dossiers[0].nom, 'Boîte de réception');
  assert.deepEqual(dossiers[1], { chemin: 'Sent', nom: 'Envoyés', usage: '\\Sent', messages: 0, nonLus: 0 }, 'libellé traduit, nom serveur conservé');
  assert.equal(instances.length, 1);
  const o = instances[0].options;
  assert.equal(o.host, 'imap.test');
  assert.equal(o.port, 143);
  assert.equal(o.secure, false);
  assert.equal(o.doSTARTTLS, true);
  assert.deepEqual(o.auth, { user: BAL, accessToken: JETON });
  assert.equal(o.tls.servername, 'imap.test');
  assert.equal(o.logger, false);

  const liste = await m.liste(ctx, 'INBOX');
  assert.equal(instances.length, 1, 'connexion réutilisée');
  assert.equal(liste.messages[0].uid, 2);
  const usager = liste.messages.find((x) => x.uid === 1);
  assert.equal(usager.usager, true);
  assert.equal(usager.sujet, 'CR', 'préfixe XDM masqué');
  assert.equal(usager.pieces, true);
  assert.equal(liste.messages.find((x) => x.uid === 2).usager, false);

  // L'opérateur ferme la session (test MOTCO2 de réouverture) : nouvelle connexion, nouveau jeton
  instances[0].fermerParLeServeur();
  await m.liste(ctx, 'INBOX');
  assert.equal(instances.length, 2);
  assert.equal(proxy.appels, 2);

  // Lecture : usager identifié (identité du From et INS), marqué lu
  const lu = await m.lire(ctx, 'INBOX', 1);
  assert.deepEqual(lu.usager, { identite: 'Léo Dupond', ins: '123456789012345' });
  assert.equal(lu.entetes['x-mss-ins'], 'O');
  assert.deepEqual(instances[1].flags[0], ['1', ['\\Seen']]);

  // Fin de la session du proxy : connexion fermée
  m.fermer('sess-1');
  assert.equal(instances[1].deconnecte, true);
});

test('IMAP : authentification refusée par l\'opérateur → erreur « auth », sans le jeton', async () => {
  viderCacheAutoconfig();
  const { m, ctx, FakeImap } = messagerieDeTest();
  FakeImap.refus = true;
  const e = await m.dossiers(ctx).catch((x) => x);
  assert.ok(e instanceof MssErreur);
  assert.equal(e.type, 'auth');
  assert.match(e.message, /XOAUTH2 refusée/);
  assert.ok(!e.message.includes(JETON));
});

test('Session PSC terminée (proxy 401) : erreur « psc » et connexion fermée', async () => {
  viderCacheAutoconfig();
  const { m, ctx } = messagerieDeTest({
    jeton: async () => {
      throw new ProxyError('refusé', { status: 401 });
    },
  });
  const e = await m.dossiers(ctx).catch((x) => x);
  assert.equal(e.type, 'psc');
  assert.equal(m.connexions.size, 0);
});

test('SMTP : submission STARTTLS + XOAUTH2, entêtes MSSanté, copie dans Envoyés', async () => {
  viderCacheAutoconfig();
  const { m, ctx, envois, transports, instances } = messagerieDeTest();
  const xdm = zip({ 'IHE_XDM/SUBSET01/DOC0001.XML': cda() });
  const r = await m.envoyer(ctx, {
    a: '184131175@mail-tests-editeur.espacedeconfiance.mssante.fr',
    sujet: 'Compte rendu',
    texte: 'Bonjour',
    dsn: true,
    mdn: true,
    mesFin: true,
    pieces: [{ nom: 'IHE_XDM.ZIP', type: 'application/zip', contenu: xdm }],
  });
  const t = transports[0];
  assert.equal(t.host, 'smtp.test');
  assert.equal(t.port, 587);
  assert.equal(t.secure, false);
  assert.equal(t.requireTLS, true);
  assert.deepEqual(t.auth, { type: 'OAuth2', user: BAL, accessToken: JETON });
  const brut = deplier(envois[0].raw);
  assert.match(brut, /^From: "?Dr Marie MARTIN"? <899700914536@mail-tests-editeur\.espacedeconfiance\.mssante\.fr>/m);
  assert.match(brut, /^X-MSS-NIL: NIL-TEST-1/m);
  assert.match(brut, /^X-MSS-CODECDA: 11488-4/m);
  assert.match(brut, /^X-MSS-INS: O/m);
  assert.match(brut, /^X-MSS-MES: FIN/m);
  assert.match(brut, /^Return-Receipt-To: <899700914536@/m);
  assert.match(brut, /^Disposition-Notification-To: 899700914536@/m);
  assert.match(brut, /^Subject: XDM\/1\.0\/DDM\+Compte rendu/m);
  assert.ok(!brut.includes(JETON), 'le jeton ne figure pas dans le message');
  assert.deepEqual(envois[0].dsn.notify, ['success', 'failure', 'delay']);
  assert.equal(r.entetes['X-MSS-NIL'], 'NIL-TEST-1');
  assert.equal(r.copie, 'Sent');
  assert.equal(instances[0].ajouts[0].chemin, 'Sent');

  // Sans CDA : ni X-MSS-CODECDA ni X-MSS-INS, objet inchangé ; X-MSS-MES seulement vers un usager
  await m.envoyer(ctx, { a: 'x@pro.mssante.fr', sujet: 'Simple', texte: 't', mesFin: true });
  const simple = deplier(envois[1].raw);
  assert.doesNotMatch(simple, /X-MSS-CODECDA|X-MSS-INS|X-MSS-MES|Return-Receipt-To/);
  assert.match(simple, /^X-MSS-NIL: NIL-TEST-1/m);
  assert.match(simple, /^Subject: Simple/m);
});

test('SMTP : NIL absent → envoi refusé', async () => {
  const { m, ctx } = messagerieDeTest();
  m.nil = '';
  await assert.rejects(m.envoyer(ctx, { a: 'x@y.fr' }), /X-MSS-NIL/);
});

test('Réglages : validation et persistance par compte', () => {
  assert.throws(() => validerReglages({ bal: 'pas-une-adresse' }), /invalide/);
  assert.throws(() => validerReglages({ imapHote: 'a b' }), /invalide/);
  assert.deepEqual(validerReglages({ bal: ' A@B.FR ', imapHote: 'Mail.Test.fr' }), { bal: 'a@b.fr', imapHote: 'mail.test.fr', smtpHote: '' });
  const db = openDb(':memory:');
  db.prepare("INSERT INTO users (login, password_hash, rpps, cree_le) VALUES ('u', 'h', '1', 'x')").run();
  const r = new ReglagesMss(db);
  assert.deepEqual(r.lire(1), { bal: '', imapHote: '', smtpHote: '' });
  r.enregistrer(1, { bal: 'a@b.fr', imapHote: 'h.fr', smtpHote: '' });
  r.enregistrer(1, { bal: 'c@d.fr', imapHote: '', smtpHote: 's.fr' });
  assert.deepEqual(r.lire(1), { bal: 'c@d.fr', imapHote: '', smtpHote: 's.fr' });
});

test('API : hors PSC 503, sans PSC 401 ; le jeton PSC n\'est jamais renvoyé', async () => {
  viderCacheAutoconfig();
  const { m } = messagerieDeTest();
  const db = openDb(':memory:');
  db.prepare("INSERT INTO users (login, password_hash, rpps, cree_le) VALUES ('u', 'h', '99700914536', 'x')").run();
  let sessionCourante = {};
  const app = express();
  app.use((req, res, next) => ((req.session = sessionCourante), next()));
  app.use('/api', mssApi({ cfg: { professionnels: {} }, messagerie: m, reglages: new ReglagesMss(db) }));
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/api`;
  try {
    sessionCourante = { horsPsc: { depuis: 1 }, compteId: 1 };
    assert.equal((await fetch(`${base}/dossiers`)).status, 503);
    sessionCourante = {};
    assert.equal((await fetch(`${base}/dossiers`)).status, 401);

    sessionCourante = { proxySessionId: 's', userinfo: { SubjectNameID: '899700914536', given_name: 'Marie', family_name: 'Martin' }, compteId: 1 };
    const etat = await (await fetch(`${base}/etat`)).text();
    assert.match(etat, /899700914536@mail-tests-editeur/);
    const liste = await (await fetch(`${base}/messages?d=INBOX`)).text();
    const envoi = await fetch(`${base}/envoyer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ a: 'x@pro.mssante.fr', sujet: 's', texte: 't', pieces: [{ nom: 'a.txt', type: 'text/plain', base64: Buffer.from('pj').toString('base64') }] }),
    });
    assert.equal(envoi.status, 200);
    const corps = await envoi.text();
    for (const t of [etat, liste, corps]) assert.ok(!t.includes(JETON));

    const reg = await fetch(`${base}/reglages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bal: 'faux' }) });
    assert.equal(reg.status, 400);
  } finally {
    srv.close();
  }
});

test('Pages /messagerie : boîte, lecture (HTML isolé), rédaction, réglages, erreur TLS', async () => {
  viderCacheAutoconfig();
  const { mssRouter } = await import('../src/routes/mss.js');
  const { m, FakeImap } = messagerieDeTest();
  FakeImap.refus = false;
  m.lire = async () => ({
    uid: 1, dossier: 'INBOX', sujet: 'CR', de: { nom: 'Léo Dupond', adresse: '123456789012345@patient.mssante.fr' },
    usager: { identite: 'Léo Dupond', ins: '123456789012345' }, a: BAL, cc: '', date: new Date(), texte: 't',
    html: '<p>Bonjour</p><script>alert(1)</script><img src="https://pisteur.example/x.png">', entetes: { 'x-mss-ins': 'O' },
    pieces: [{ index: 0, nom: 'IHE_XDM.ZIP', type: 'application/zip', taille: 2048 }],
  });
  const db = openDb(':memory:');
  db.prepare("INSERT INTO users (login, password_hash, rpps, cree_le) VALUES ('u', 'h', '99700914536', 'x')").run();
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(ICI, '..', 'views'));
  app.use(express.urlencoded({ extended: false }));
  app.use((req, res, next) => {
    req.session = { proxySessionId: 's', userinfo: { SubjectNameID: '899700914536', given_name: 'Marie', family_name: 'Martin' }, compteId: 1 };
    Object.assign(res.locals, {
      connecte: true, pro: { prenom: 'Marie', nom: 'Martin', nationalId: '899700914536' }, lieux: [], choixLieuRequis: false, choixActivite: {},
      cheminActuel: '/', cfg: { proxyUrl: 'p', clientId: 'c' }, compte: null, alerteCompte: null, nomade: null, nomadeTermine: null,
      horsPsc: null, horsPscTermine: null, horsPscActif: false, messagerieActive: true,
    });
    next();
  });
  app.use('/messagerie', mssRouter({ cfg: { professionnels: {} }, messagerie: m, reglages: new ReglagesMss(db) }));
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/messagerie`;
  try {
    const boite = await (await fetch(`${base}/dossier?d=INBOX`)).text();
    assert.match(boite, /Boîte de réception/);
    assert.match(boite, /pastille usager/);
    assert.match(boite, />CR</, 'préfixe XDM masqué dans la liste');
    assert.match(boite, /href="\/messagerie">Messagerie</);

    const lecture = await (await fetch(`${base}/message?d=INBOX&uid=1`)).text();
    assert.match(lecture, /INS <span class="ins">123456789012345/);
    assert.match(lecture, /<iframe class="mss-corps" sandbox /);
    assert.match(lecture, /srcdoc="&lt;meta http-equiv=&#34;Content-Security-Policy&#34; content=&#34;default-src &#39;none&#39;/);
    assert.doesNotMatch(lecture, /<script>alert/, 'HTML du message échappé dans srcdoc');

    assert.match(await (await fetch(`${base}/nouveau?a=x@y.fr`)).text(), /value="x@y.fr"/);
    assert.match(await (await fetch(`${base}/reglages`)).text(), /placeholder="899700914536@mail-tests-editeur/);
    const invalide = await fetch(`${base}/reglages`, { method: 'POST', body: new URLSearchParams({ bal: 'faux' }) });
    assert.equal(invalide.status, 400);
    assert.match(await invalide.text(), /Adresse de BAL invalide/);
    const ok = await fetch(`${base}/reglages`, { method: 'POST', body: new URLSearchParams({ imapHote: 'mail-psc-revoq-tests-editeur.espacedeconfiance.mssante.fr' }) });
    assert.match(await ok.text(), /Réglages enregistrés/);

    m.dossiers = async () => {
      throw new MssErreur('IMAP x : certificat du serveur révoqué : connexion refusée', 'tls');
    };
    const tls = await fetch(`${base}/dossier?d=INBOX`);
    assert.equal(tls.status, 502);
    assert.match(await tls.text(), /Connexion refusée \(certificat du serveur\)[\s\S]*révoqué/);
  } finally {
    srv.close();
  }
});

test('Diagnostic du refus XOAUTH2 : claims utiles seulement, ni jeton ni identité', () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const jwt = `${b64({ alg: 'RS256' })}.${b64({ iss: 'https://auth.bas.psc.esante.gouv.fr/auth/realms/esante-wallet', azp: 'ans-ssi-lps-edc-bas', aud: ['a', 'b'], scope: 'openid scope_all', cnf: { 'x5t#S256': 'abc' }, exp: 1000, SubjectNameID: '899700751243', preferred_username: 'secret' })}.signature`;
  const r = resumeJeton(jwt, 940000);
  assert.match(r, /azp=ans-ssi-lps-edc-bas aud=a,b scope="openid scope_all" lié au certificat \(cnf\)=oui \(x5t#S256\) validité restante=60 s/);
  for (const secret of ['signature', '899700751243', 'preferred_username', 'abc']) assert.ok(!r.includes(secret));
  assert.equal(resumeJeton('opaque'), 'jeton non JWT (illisible)');
});
