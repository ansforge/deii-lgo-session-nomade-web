/**
 * Construit le contexte du professionnel (données des assertions SAML INSi et DMP) à partir de
 * la userinfo PSC, du lieu d'exercice choisi et des compléments de config.professionnels.
 *
 * Les lieux d'exercice sont repérés de façon tolérante : tout objet de la userinfo qui porte un
 * champ « secteur » (codeSecteurDActivite, Secteur_Activite, …) ou un identifiant de structure est
 * un lieu ; la profession est lue sur l'objet lui-même ou sur l'exercice qui le contient
 * (SubjectRefPro.exercices[].activities[] dans la userinfo PSC). Les codes « SA01^OID » sont
 * ramenés à « SA01 ». La page « Contexte » affiche la userinfo brute pour contrôle.
 */

// TRE_G15 Profession de santé (extrait)
const PROFESSIONS = {
  10: 'Médecin',
  21: 'Pharmacien',
  26: 'Audioprothésiste',
  28: 'Opticien-lunetier',
  40: 'Chirurgien-dentiste',
  50: 'Sage-femme',
  60: 'Infirmier',
  70: 'Masseur-kinésithérapeute',
  80: 'Pédicure-podologue',
  91: 'Orthophoniste',
  92: 'Orthoptiste',
};

// TRE_R38 Spécialité ordinale (extrait)
const SPECIALITES = {
  SM26: 'Qualifié en Médecine Générale (SM)',
  SM53: 'Spécialiste en Médecine Générale (SM)',
  SM54: 'Médecine Générale (SM)',
};

export const OID_PROFESSION = '1.2.250.1.71.1.2.7';
export const OID_SPECIALITE_ORDINALE = '1.2.250.1.71.4.2.5';
export const OID_SECTEUR_ACTIVITE = '1.2.250.1.71.4.2.4';

const code = (v) => (v === undefined || v === null ? '' : String(Array.isArray(v) ? v[0] ?? '' : v).split('^')[0].trim());

/** Première valeur non vide parmi les clés exactes, puis les clés correspondant aux motifs. */
function pick(obj, exacts, motifs = []) {
  for (const k of exacts) if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '' && typeof obj[k] !== 'object') return { k, v: String(obj[k]) };
  for (const re of motifs) {
    const k = Object.keys(obj).find((key) => re.test(key) && obj[key] !== '' && obj[key] !== null && typeof obj[key] !== 'object');
    if (k) return { k, v: String(obj[k]) };
  }
  return null;
}

/** Code secteur (SAxx) : clés connues, sinon toute clé « secteur » dont la valeur est un code SAxx. */
function secteurDe(o) {
  const connu = code(pick(o, ['codeSecteurDActivite', 'Secteur_Activite', 'secteurActivite'])?.v);
  if (connu) return connu;
  for (const [k, v] of Object.entries(o)) {
    if (/secteur/i.test(k) && typeof v !== 'object' && /^SA\d+$/i.test(code(v))) return code(v).toUpperCase();
  }
  return '';
}

/**
 * Identifiant national de structure (attribut VIHF Identifiant_Structure) :
 * 0 + ADELI rang, 1 + FINESS, 2 + SIREN, 3 + SIRET, 4 + RPPS rang (ex. 10B0214185 = 1 + FINESS 0B0214185).
 * Ordre : FINESS, SIRET, SIREN du site ; sinon ancienIdentifiantDeLaStructure, déjà préfixé
 * (cabinet : 499700506928008 = 4 + RPPS rang) ; l'identifiant technique PSC (R108201…) n'est qu'un
 * dernier recours (son format n'est pas celui du VIHF).
 */
function structureDe(o) {
  const idNat = pick(o, ['Identifiant_Structure', 'idNatStruct'], [/id.?nat.*struct/i]);
  if (idNat) return idNat.v;
  const finess = pick(o, ['numeroFinessSite', 'numeroFinessetablissementJuridique'], [/finess/i]);
  if (finess) return '1' + finess.v;
  const siret = pick(o, ['numeroSiretSite'], [/siret/i]);
  if (siret) return '3' + siret.v;
  const siren = pick(o, ['numeroSirenSite'], [/siren/i]);
  if (siren) return '2' + siren.v;
  // Cabinets (SA07…) sans FINESS/SIRET/SIREN : identifiant national déjà préfixé (4 + RPPS rang, 0 + ADELI rang)
  const ancien = pick(o, ['ancienIdentifiantDeLaStructure']);
  if (ancien) return ancien.v;
  const tech = pick(o, ['identifiantTechniqueDeLaStructure'], [/identifiant.*structure/i]);
  return tech ? tech.v : '';
}

const libelleDe = (o) => pick(o, ['raisonSocialeSite', 'enseigneCommercialeSite'], [/raison.?sociale/i, /enseigne/i, /nom.*(structure|organi)/i])?.v || '';

/**
 * Lieux d'exercice de la userinfo : [{ key, secteur, identifiantStructure, libelle, exercice, label }].
 * `exercice` est l'objet le plus proche portant la profession (codeProfession).
 */
export function listActivites(userinfo) {
  const lieux = [];
  const walk = (node, chemin, exercice, modeHerite) => {
    if (node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((n, i) => walk(n, `${chemin}[${i}]`, exercice, modeHerite));
      return;
    }
    const ex = node.codeProfession !== undefined ? node : exercice;
    const mode = node.codeModeExercice !== undefined ? node.codeModeExercice : modeHerite;
    const secteur = secteurDe(node);
    const identifiantStructure = structureDe(node);
    if (chemin && (secteur || identifiantStructure)) {
      lieux.push({ key: chemin, secteur, identifiantStructure, libelle: libelleDe(node), exercice: ex || {}, modeExercice: code(mode) });
    }
    for (const [k, v] of Object.entries(node)) walk(v, chemin ? `${chemin}.${k}` : k, ex, mode);
  };
  walk(userinfo || {}, '', null, undefined);

  // Repli : secteur porté directement à la racine de la userinfo
  if (!lieux.length && userinfo && (secteurDe(userinfo) || structureDe(userinfo))) {
    lieux.push({ key: '.', secteur: secteurDe(userinfo), identifiantStructure: structureDe(userinfo), libelle: libelleDe(userinfo), exercice: {} });
  }
  // Un même lieu peut être repéré deux fois (objet et sous-objet) : on garde le plus complet
  const uniques = lieux.filter(
    (l, i) => !lieux.some((m, j) => j !== i && m.key.startsWith(l.key + '.') && m.secteur === l.secteur && m.identifiantStructure === l.identifiantStructure)
  );
  return uniques.map((l) => ({
    ...l,
    label: [l.libelle || 'Structure', l.identifiantStructure && `(${l.identifiantStructure})`, l.secteur ? `— ${l.secteur}` : '— secteur non renseigné']
      .filter(Boolean)
      .join(' '),
  }));
}

/**
 * Contexte du professionnel.
 * @param {object} choix { key, secteur?, identifiantStructure? } : lieu choisi et surcharges saisies
 */
export function contexteProfessionnel(userinfo, choix, cfg) {
  const nationalId = userinfo?.SubjectNameID || userinfo?.preferred_username || '';
  const lieux = listActivites(userinfo);
  const lieu = lieux.find((l) => l.key === choix?.key) || lieux[0] || { exercice: {} };
  const ex = lieu.exercice || {};
  const complements = { ...(cfg.professionnels?.default || {}), ...(cfg.professionnels?.[nationalId] || {}) };

  const exercices = userinfo?.SubjectRefPro?.exercices || [];
  const codeProfession = code(ex.codeProfession ?? exercices[0]?.codeProfession);
  const savoirFaire = ex.codeTypeSavoirFaire !== undefined ? ex : exercices[0] || {};
  const codeSpecialite = savoirFaire.codeTypeSavoirFaire === 'S' ? code(savoirFaire.codeSavoirFaire) : '';

  return {
    nationalId,
    nom: ex.nomDexercice || userinfo?.family_name || '',
    prenom: ex.prenomDexercice || userinfo?.given_name || '',
    profession: codeProfession
      ? { code: codeProfession, codeSystem: OID_PROFESSION, displayName: PROFESSIONS[codeProfession] || codeProfession }
      : null,
    specialite: codeSpecialite
      ? { code: codeSpecialite, codeSystem: OID_SPECIALITE_ORDINALE, displayName: SPECIALITES[codeSpecialite] || codeSpecialite }
      : null,
    secteurActivite: code(choix?.secteur).toUpperCase() || lieu.secteur || '',
    identifiantStructure: choix?.identifiantStructure || complements.identifiantStructure || lieu.identifiantStructure || '',
    structureLibelle: lieu.libelle || '',
    // Mode d'exercice de l'activité choisie (TRE_R23) : attribut codeModeExercice de l'assertion PS, obligatoire
    // avec PSC si la userinfo contient plusieurs activités (cadre d'interopérabilité TLSi AMO 1.2.3)
    codeModeExercice: lieu.modeExercice || complements.codeModeExercice || '',
    nombreActivites: lieux.length,
    identifiantFacturation: complements.identifiantFacturation || '',
    codeSpecialiteAMO: complements.codeSpecialiteAMO || '',
    activiteKey: lieu.key,
  };
}

/** Le choix du lieu est-il nécessaire après la connexion ? (plusieurs lieux, ou secteur inconnu) */
export function choixLieuRequis(userinfo) {
  const lieux = listActivites(userinfo);
  return lieux.length !== 1 || !lieux[0].secteur;
}
