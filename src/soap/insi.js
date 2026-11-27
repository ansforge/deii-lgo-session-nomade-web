import crypto from 'node:crypto';
import { esc, isoNow, parseXml, extractEnvelope, find, asArray, text, soapFault } from './xml.js';

export const INSI_ACTION = 'urn:ServiceIdentiteCertifiee:1.0.0:rechercherInsAvecTraitsIdentite';

/**
 * Requête INSi rechercherInsAvecTraitsIdentite (RECSANSVITALE).
 * @param {object} p
 * @param {object} p.pro     contexte professionnel (psc/professionnel.js)
 * @param {object} p.patient { nomNaissance, prenom, sexe, dateNaissance (AAAA-MM-JJ), lieuNaissance? }
 * @param {object} p.lps     cfg.lps.insi
 */
export function buildInsiRequest({ pro, patient, lps, now = new Date() }) {
  const t = isoNow(now);
  const lieu = patient.lieuNaissance ? `\n      <ins:LieuNaissance>${esc(patient.lieuNaissance)}</ins:LieuNaissance>` : '';
  return `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope" xmlns:urn="urn:siram:bam:ctxbam" xmlns:add="http://www.w3.org/2005/08/addressing" xmlns:urn1="urn:siram:lps:ctxlps" xmlns:oas="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:ins="http://www.cnamts.fr/INSiRecSans">
  <soap:Header>
    <urn:ContexteBAM Version="01_02">
      <urn:Id>${crypto.randomUUID()}</urn:Id>
      <urn:Temps>${t}</urn:Temps>
      <urn:Emetteur>${esc(pro.nationalId)}</urn:Emetteur>
      <urn:COUVERTURE/>
    </urn:ContexteBAM>
    <add:MessageID>${crypto.randomUUID()}</add:MessageID>
    <add:Action>${INSI_ACTION}</add:Action>
    <urn1:ContexteLPS Version="01_00">
      <urn1:Id>${crypto.randomUUID()}</urn1:Id>
      <urn1:Temps>${t}</urn1:Temps>
      <urn1:Emetteur>${esc(pro.nationalId)}</urn1:Emetteur>
      <urn1:LPS>
        <urn1:IDAM R="${esc(lps.idamR)}">${esc(lps.idam)}</urn1:IDAM>
        <urn1:Version>${esc(lps.version)}</urn1:Version>
        <urn1:Instance>${esc(lps.instance)}</urn1:Instance>
        <urn1:Nom>${esc(lps.nom)}</urn1:Nom>
      </urn1:LPS>
    </urn1:ContexteLPS>
    <oas:Security>
      <saml2:Assertion xmlns:saml2="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${crypto.randomUUID()}" IssueInstant="${t}" Version="2.0">
        <saml2:Issuer>${esc(lps.samlIssuer)}</saml2:Issuer>
        <saml2:Subject>
          <saml2:NameID NameQualifier="PSC">${esc(pro.nationalId)}</saml2:NameID>
        </saml2:Subject>
        <saml2:AttributeStatement>
${samlString('identifiantFacturation', pro.identifiantFacturation)}
${samlString('codeSpecialiteAMO', pro.codeSpecialiteAMO)}
${samlString('secteurActivite', pro.secteurActivite)}
        </saml2:AttributeStatement>
      </saml2:Assertion>
    </oas:Security>
  </soap:Header>
  <soap:Body>
    <ins:RECSANSVITALE>
      <ins:NomNaissance>${esc(patient.nomNaissance)}</ins:NomNaissance>
      <ins:Prenom>${esc(patient.prenom)}</ins:Prenom>
      <ins:Sexe>${esc(patient.sexe)}</ins:Sexe>
      <ins:DateNaissance>${esc(patient.dateNaissance)}</ins:DateNaissance>${lieu}
    </ins:RECSANSVITALE>
  </soap:Body>
</soap:Envelope>`;
}

function samlString(name, value) {
  return `          <saml2:Attribute Name="${name}">
            <saml2:AttributeValue xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string">${esc(value)}</saml2:AttributeValue>
          </saml2:Attribute>`;
}

const CR_LIBELLES = {
  '00': 'Une identité trouvée',
  '01': 'Aucune identité trouvée',
  '02': 'Plusieurs identités trouvées : préciser les traits (lieu de naissance…)',
};

function ins(node) {
  if (!node) return null;
  const id = find(node, 'IdIndividu') || {};
  const nir = text(find(id, 'NumIdentifiant'));
  const cle = text(find(id, 'Cle'));
  return {
    nir,
    cle,
    matricule: nir + cle,
    oid: text(find(node, 'OID')),
    dateDeb: text(find(node, 'DateDeb')),
    dateFin: text(find(node, 'DateFin')),
  };
}

/** Analyse la réponse INSi. */
export function parseInsiResponse(body) {
  const envelope = extractEnvelope(body);
  if (!envelope) return { erreur: 'Réponse non SOAP' };
  const doc = parseXml(envelope);
  const fault = soapFault(doc);
  if (fault) return { fault };

  const cr = find(doc, 'CR') || {};
  const codeCR = text(find(cr, 'CodeCR'));
  const individus = asArray(find(doc, 'INDIVIDU')).map((ind) => {
    const tiq = find(ind, 'TIQ') || {};
    const listePrenom = text(find(tiq, 'ListePrenom'));
    return {
      ins: ins(find(ind, 'INSACTIF')),
      historique: asArray(find(ind, 'INSHISTO')).map(ins),
      traits: {
        nomNaissance: text(find(tiq, 'NomNaissance')),
        // INSi renvoie la liste des prénoms ; le premier prénom n'est pas toujours fourni à part
        prenom: text(find(tiq, 'Prenom')) || listePrenom.split(/\s+/)[0] || '',
        listePrenom,
        sexe: text(find(tiq, 'Sexe')),
        dateNaissance: text(find(tiq, 'DateNaissance')),
        lieuNaissance: text(find(tiq, 'LieuNaissance')),
      },
    };
  });
  return {
    codeCR,
    libelleCR: text(find(cr, 'LibelleCR')) || CR_LIBELLES[codeCR] || '',
    interpretation: CR_LIBELLES[codeCR] || '',
    individus,
  };
}
