import QRCode from 'qrcode';

/**
 * Code 2D (QR code) de l'ordonnance numérique, reconstitué à partir d'une consultation (WS_EP3).
 * Référence : SEL-SFG-026 (dictionnaire des données, package médecins V03.00.00), annexes 2 et 4 :
 *  - JSON compact, UTF-8, sans en-tête ECI : {"S":{"V":2},"D":{"ID":…,"P":{"N","P","D"},"M":{"RPPS","RPPS2","AM","F"}}}
 *  - QR code ISO/IEC 18004, correction d'erreur « M », mode binaire, version 13 au plus, 331 caractères au plus.
 * Ce n'est pas une copie du code imprimé par le prescripteur : les données viennent de l'Assurance Maladie.
 */
export const VERSION_STANDARD_CODE2D = 2;
export const CODE2D_MAX_CARACTERES = 331;
export const CODE2D_VERSION_QR_MAX = 13;

/**
 * Contenu JSON du code 2D à partir du résultat de parseConsulterEPrescription.
 * Retourne { json, donnees } ou { manque: [...] } si une donnée obligatoire est absente
 * (le nom du patient n'est connu que si l'ordonnance a été exécutée).
 */
export function contenuCode2D(r) {
  const p = r?.patient || {};
  const m = r?.prescripteur || {};
  const manque = [];
  if (!r?.numero) manque.push("identifiant de la prescription");
  if (!p.nom) manque.push('nom du patient (connu seulement après une exécution)');
  if (!p.prenom) manque.push('prénom du patient');
  if (manque.length) return { manque };
  // Ne pas insérer de balise pour une donnée non renseignée (annexe 4, NB2) ; ordre des balises de l'annexe
  const patient = { N: p.nom, P: p.prenom };
  if (p.dateNaissance) patient.D = p.dateNaissance;
  const prescripteur = {};
  if (m.rpps) prescripteur.RPPS = m.rpps;
  if (m.rppsRemplacant) prescripteur.RPPS2 = m.rppsRemplacant;
  if (m.am) prescripteur.AM = m.am;
  if (m.finess) prescripteur.F = m.finess;
  const donnees = { S: { V: VERSION_STANDARD_CODE2D }, D: { ID: r.numero, P: patient, M: prescripteur } };
  return { json: JSON.stringify(donnees), donnees }; // JSON.stringify : forme compacte, sans espace
}

/**
 * Code 2D complet : contenu JSON, image SVG, version et taille du QR code.
 * Retourne aussi { manque } ou { erreur } si le code ne peut pas être produit conformément.
 */
export async function code2D(r) {
  const c = contenuCode2D(r);
  if (c.manque) return c;
  if ([...c.json].length > CODE2D_MAX_CARACTERES) {
    return { ...c, erreur: `Contenu de ${[...c.json].length} caractères : plus que les ${CODE2D_MAX_CARACTERES} autorisés.` };
  }
  // Mode binaire imposé, octets UTF-8 (« é » = C3 A9), sans bloc ECI
  const segments = [{ data: new Uint8Array(Buffer.from(c.json, 'utf8')), mode: 'byte' }];
  const qr = QRCode.create(segments, { errorCorrectionLevel: 'M' });
  if (qr.version > CODE2D_VERSION_QR_MAX) {
    return { ...c, erreur: `QR code de version ${qr.version} : au-delà de la version ${CODE2D_VERSION_QR_MAX} autorisée.` };
  }
  const svg = await QRCode.toString(segments, { type: 'svg', errorCorrectionLevel: 'M', margin: 1, width: 220 });
  return { ...c, svg, version: qr.version, modules: qr.modules.size, qr };
}
