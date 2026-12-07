import zlib from 'node:zlib';

/**
 * Archive IHE_XDM jointe à un message MSSanté : documents CDA qu'elle contient, pour les entêtes
 * d'indicateurs (Référentiel #2, ECO.2.4.1 et ECO.2.4.2) :
 *  - X-MSS-CODECDA : code de l'entête de chaque document CDA (multivalué, séparé par des virgules) ;
 *  - X-MSS-INS : O si un document porte une INS qualifiée (matricule et OID INS, nom de naissance,
 *    1er prénom, date de naissance, sexe), N sinon.
 * Sans document CDA dans une archive IHE_XDM, aucun de ces entêtes.
 */

const OID_INS = ['1.2.250.1.213.1.4.8', '1.2.250.1.213.1.4.9', '1.2.250.1.213.1.4.10', '1.2.250.1.213.1.4.11'];

/** Fichiers d'une archive ZIP (méthodes stockée et deflate) : [{ nom, contenu: Buffer }]. */
export function lireZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("ce n'est pas une archive ZIP");
  const nb = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const fichiers = [];
  for (let i = 0; i < nb; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('répertoire ZIP invalide');
    const methode = buf.readUInt16LE(p + 10);
    const taille = buf.readUInt32LE(p + 20);
    const lgNom = buf.readUInt16LE(p + 28);
    const lgExtra = buf.readUInt16LE(p + 30);
    const lgCom = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const nom = buf.subarray(p + 46, p + 46 + lgNom).toString('utf8');
    p += 46 + lgNom + lgExtra + lgCom;
    if (nom.endsWith('/')) continue;
    const debut = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const brut = buf.subarray(debut, debut + taille);
    if (methode === 0) fichiers.push({ nom, contenu: brut });
    else if (methode === 8) fichiers.push({ nom, contenu: zlib.inflateRawSync(brut) });
  }
  return fichiers;
}

/** Analyse d'un entête CDA : code du document et présence d'une INS qualifiée. */
export function analyserCda(xml) {
  if (!/<(\w+:)?ClinicalDocument[\s>]/.test(xml)) return null;
  const avantPatient = xml.split(/<(\w+:)?recordTarget[\s>]/)[0];
  const code = /<(?:\w+:)?code\b[^>]*?\scode="([^"]+)"/.exec(avantPatient)?.[1] || null;
  const patient = /<(?:\w+:)?patientRole[\s>][\s\S]*?<\/(?:\w+:)?patientRole>/.exec(xml)?.[0] || '';
  const insPresente = [...patient.matchAll(/<(?:\w+:)?id\b[^>]*>/g)].some((m) => {
    const root = /\sroot="([^"]+)"/.exec(m[0])?.[1];
    return OID_INS.includes(root) && /\sextension="[^"]+"/.test(m[0]);
  });
  const nomNaissance = /<(?:\w+:)?family\b[^>]*qualifier="[^"]*\bBR\b[^"]*"[^>]*>\s*[^<\s]/.test(patient);
  const prenom = /<(?:\w+:)?given\b[^>]*>\s*[^<\s]/.test(patient);
  const naissance = /<(?:\w+:)?birthTime\b[^>]*\svalue="\d{4}/.test(patient);
  const sexe = /<(?:\w+:)?administrativeGenderCode\b[^>]*\scode="[^"]+"/.test(patient);
  return { code, insQualifiee: insPresente && nomNaissance && prenom && naissance && sexe };
}

/**
 * Entêtes d'indicateurs pour les pièces jointes d'un message.
 * @param {{nom: string, contenu: Buffer}[]} pieces
 * @returns {{codes: string[], insQualifiee: boolean} | null} null : aucun CDA dans une archive IHE_XDM
 */
export function indicateursXdm(pieces) {
  const codes = [];
  let documents = 0;
  let ins = false;
  for (const pj of pieces) {
    let fichiers;
    try {
      fichiers = lireZip(pj.contenu);
    } catch {
      continue;
    }
    for (const f of fichiers) {
      if (!/^IHE_XDM\/[^/]+\/[^/]+\.xml$/i.test(f.nom) || /\/METADATA\.XML$/i.test(f.nom)) continue;
      const cda = analyserCda(f.contenu.toString('utf8'));
      if (!cda) continue;
      documents++;
      if (cda.code && !codes.includes(cda.code)) codes.push(cda.code);
      ins ||= cda.insQualifiee;
    }
  }
  return documents ? { codes, insQualifiee: ins } : null;
}
