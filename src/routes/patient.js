import express from 'express';
import { requirePsc, requireLieu } from './auth.js';
import { refuserHorsPsc } from './horsPsc.js';
import { contexteProfessionnel } from '../psc/professionnel.js';
import { buildInsiRequest, parseInsiResponse, INSI_ACTION } from '../soap/insi.js';
import { buildDmpTestExistence, parseDmpTestExistence, DMP_TD02_ACTION } from '../soap/dmp.js';
import { extractEnvelope, prettyXml } from '../soap/xml.js';
import { buildTd03, parseTd03, td03Parametres, buildTd31, parseTd31, TD31_ACTION, dateParDefaut } from '../soap/dmpConsultation.js';
import { buildTd32, parseTd32, TD32_ACTION, lireCda, sectionsVsm, syntheseParcours } from '../soap/dmpDocument.js';
import { buildConsulterEPrescription, parseConsulterEPrescription, EPRESCRIPTION_ACTION, numeroPrescriptionValide, numeroAMValide } from '../soap/eprescription.js';
import { code2D } from '../soap/code2d.js';
import { buildRechercherOrdonnances, parseRechercherOrdonnances, controlerCriteres, actionRecherche, SERVICE_RECHERCHE_DEFAUT, ROLE_PRESCRIPTEUR, rechercheAutorisee } from '../soap/recherchePrescription.js';

/** Critères de recherche proposés par défaut : type produits de santé, période de prescription des 30 derniers jours. */
function rechercheParDefaut(pro, role = ROLE_PRESCRIPTEUR, service = SERVICE_RECHERCHE_DEFAUT) {
  const jour = (d) => d.toISOString().slice(0, 10);
  const auj = new Date();
  return {
    type: 'PRODUITS_SANTE', sousType: '', modePatient: 'nir', nirOD: '', nir: '', dateNai: '', rang: '1',
    matriculeINS: '', dateNaiINS: '', periode: 'prescription',
    debut: jour(new Date(auj.getTime() - 30 * 86400000)), fin: jour(new Date(auj.getTime() + 86400000)), // jour X : fin = X + 1
    specialite: pro?.codeSpecialiteAMO || '',
    role, // vide : balise Role non transmise
    service,
    gipProfessionCode: true, // obligatoire avec PSC (SEL-DT-023, ORDONUM-MP-001 § 10.2)
  };
}

/** Échange SOAP présenté à l'écran : requête, réponse brute, statut. */
function echange(requete, reponse) {
  return {
    requete: prettyXml(requete),
    status: reponse.status,
    durationMs: reponse.durationMs,
    contentType: reponse.contentType,
    reponse: prettyXml(extractEnvelope(reponse.body) || reponse.body),
  };
}

/** Message lisible pour un statut HTTP du proxy hors réponse SOAP. */
export function erreurProxy(status) {
  if (status === 401) return 'Session du proxy expirée ou inconnue : reconnectez-vous via Pro Santé Connect.';
  if (status === 404) return 'Route inconnue du proxy : vérifier proxy.routes dans la configuration.';
  if (status >= 500) return `Erreur du proxy ou du service distant (HTTP ${status}).`;
  return null;
}

export function patientRouter({ cfg, proxy }) {
  const router = express.Router();
  const pro = (req) => contexteProfessionnel(req.session.userinfo, req.session.choixActivite, cfg);

  // Accès hors PSC (clé de sécurité) : l'écran patient reste consultable, les appels INSi et DMP sont désactivés
  router.get('/', (req, res, next) => {
    if (req.session.horsPsc) {
      return res.render('patient', {
        patient: req.session.dernierPatient || cfg.patientParDefaut,
        dmpDefaut: { ins: cfg.patientParDefaut.ins || '', oid: cfg.patientParDefaut.oid || '' },
        numeroPrescription: req.session.dernierePrescription || cfg.patientParDefaut.numeroPrescription || '',
        numeroAM: req.session.numeroAM || '', // saisi par le professionnel (absent de la userinfo)
        recherche: req.session.rechercheON || rechercheParDefaut(null, cfg.lps.ePrescription?.role ?? ROLE_PRESCRIPTEUR, cfg.lps.ePrescription?.serviceRecherche || SERVICE_RECHERCHE_DEFAUT),
        pro: null,
        rechercheAutorisee: true,
      });
    }
    next();
  });

  router.use(refuserHorsPsc, requirePsc, requireLieu);

  router.get('/', (req, res) => {
    res.render('patient', {
      patient: req.session.dernierPatient || cfg.patientParDefaut,
      dmpDefaut: { ins: cfg.patientParDefaut.ins || '', oid: cfg.patientParDefaut.oid || '' },
      numeroPrescription: req.session.dernierePrescription || cfg.patientParDefaut.numeroPrescription || '',
      numeroAM: req.session.numeroAM || pro(req).identifiantFacturation || '', // saisi (absent de la userinfo), prérempli par config.professionnels
      recherche: req.session.rechercheON || rechercheParDefaut(pro(req), cfg.lps.ePrescription?.role ?? ROLE_PRESCRIPTEUR, cfg.lps.ePrescription?.serviceRecherche || SERVICE_RECHERCHE_DEFAUT),
      pro: pro(req),
      rechercheAutorisee: rechercheAutorisee(pro(req)),
    });
  });

  // Recherche INSi par traits d'identité
  router.post('/insi', async (req, res, next) => {
    try {
      const patient = {
        nomNaissance: (req.body.nomNaissance || '').trim().toUpperCase(),
        prenom: (req.body.prenom || '').trim().toUpperCase(),
        sexe: req.body.sexe,
        dateNaissance: req.body.dateNaissance,
        lieuNaissance: (req.body.lieuNaissance || '').trim(),
      };
      req.session.dernierPatient = patient;
      const xml = buildInsiRequest({ pro: pro(req), patient, lps: cfg.lps.insi });
      const r = await proxy.sendSoap(req.session.proxySessionId, cfg.proxy.routes.insi, xml, INSI_ACTION);
      const resultat = r.contentType.includes('xml') || r.body.includes('Envelope') ? parseInsiResponse(r.body) : null;
      res.render('insi', { patient, resultat, erreur: resultat ? null : erreurProxy(r.status), echange: echange(xml, r) });
    } catch (e) {
      next(e);
    }
  });

  // Ordonnance numérique (API PSC, via DESIR) : consultation d'une prescription par son numéro
  router.post('/eprescription', async (req, res, next) => {
    try {
      const numero = (req.body.numero || '').trim().toUpperCase();
      // Numéro AM (identifiant de facturation) : absent de la userinfo PSC, saisi par le professionnel
      const numeroAM = (req.body.numeroAM || '').trim();
      if (!numeroPrescriptionValide(numero)) {
        return res.status(400).render('error', { titre: 'Numéro de prescription invalide', message: 'Saisir un numéro alphanumérique (40 caractères au plus).' });
      }
      if (!numeroAMValide(numeroAM)) {
        return res.status(400).render('error', { titre: 'Numéro AM invalide', message: "Saisir le numéro d'identification Assurance Maladie (identifiant de facturation, 9 chiffres)." });
      }
      req.session.dernierePrescription = numero;
      req.session.numeroAM = numeroAM;
      const route = cfg.proxy.routes.ePrescription || cfg.proxy.routes.insi; // même point d'accès DESIR qu'INSi
      const xml = buildConsulterEPrescription({ pro: { ...pro(req), identifiantFacturation: numeroAM }, numero, lps: { ...cfg.lps.insi, ...(cfg.lps.ePrescription || {}) } });
      const r = await proxy.sendSoap(req.session.proxySessionId, route, xml, EPRESCRIPTION_ACTION);
      const resultat = r.body.includes('Envelope') ? parseConsulterEPrescription(r.body) : null;
      // Code 2D (QR code) reconstitué à partir des données consultées (SEL-SFG-026, annexes 2 et 4)
      const qr = resultat && resultat.prescription ? await code2D(resultat) : null;
      res.render('eprescription', { numero, numeroAM, resultat, qr, erreur: resultat ? null : erreurProxy(r.status), echange: echange(xml, r) });
    } catch (e) {
      next(e);
    }
  });

  // Ordonnance numérique : recherche des prescriptions (WS_EP2, rôle prescripteur)
  router.post('/eprescription/recherche', async (req, res, next) => {
    if (!rechercheAutorisee(pro(req))) {
      return res.status(403).render('eprescription-recherche', {
        criteres: rechercheParDefaut(pro(req)), resultat: null, echange: null,
        erreurs: ['La recherche des ordonnances est réservée aux prescripteurs : un pharmacien consulte l’ordonnance par son numéro (QR code).'],
        erreur: null,
      });
    }
    try {
      const b = req.body;
      const criteres = {
        type: b.type,
        sousType: b.sousType || '',
        modePatient: b.modePatient,
        nirOD: (b.nirOD || '').trim().toUpperCase(),
        nir: (b.nir || '').trim().toUpperCase(),
        dateNai: (b.dateNai || '').trim(),
        rang: (b.rang || '').trim(),
        matriculeINS: (b.matriculeINS || '').trim().toUpperCase(),
        dateNaiINS: (b.dateNaiINS || '').trim(),
        periode: b.periode || '',
        debut: b.debut || '',
        fin: b.fin || '',
        numeroAM: (b.numeroAM || '').trim(),
        specialite: (b.specialite || '').trim(),
        role: (b.role || '').trim(),
        service: b.service || SERVICE_RECHERCHE_DEFAUT,
        gipProfessionCode: b.gipProfessionCode === 'on',
      };
      req.session.rechercheON = criteres;
      if (/^\d{9}$/.test(criteres.numeroAM)) req.session.numeroAM = criteres.numeroAM;
      const erreurs = controlerCriteres(criteres);
      if (erreurs.length) {
        return res.status(400).render('eprescription-recherche', { criteres, erreurs, resultat: null, erreur: null, echange: null });
      }
      const route = cfg.proxy.routes.ePrescription || cfg.proxy.routes.insi;
      const xml = buildRechercherOrdonnances({ pro: pro(req), criteres, lps: { ...cfg.lps.insi, ...(cfg.lps.ePrescription || {}) }, role: criteres.role });
      const r = await proxy.sendSoap(req.session.proxySessionId, route, xml, actionRecherche(criteres.service));
      const resultat = r.body.includes('Envelope') ? parseRechercherOrdonnances(r.body) : null;
      res.render('eprescription-recherche', { criteres, erreurs: [], resultat, erreur: resultat ? null : erreurProxy(r.status), echange: echange(xml, r) });
    } catch (e) {
      next(e);
    }
  });

  // DMP : test d'existence (TD0.2) à partir de l'INS saisi ou retourné par INSi
  router.post('/dmp', async (req, res, next) => {
    try {
      const oidSaisi = (req.body.oid || '').trim();
      // Environnement de test : le DMP attend les OID des INS de test (cfg.lps.dmp.correspondanceOid)
      const oid = cfg.lps.dmp.correspondanceOid?.[oidSaisi] || oidSaisi;
      const patient = {
        ins: (req.body.ins || '').trim(),
        oid,
        oidOrigine: oid !== oidSaisi ? oidSaisi : null,
        libelle: req.body.libelle || '',
      };
      req.session.dmpCourant = patient;
      // Redirection : l'écran d'accès au DMP devient un lien (bouton Précédent, navigation)
      req.session.save(() => res.redirect('/patient/dmp'));
    } catch (e) {
      next(e);
    }
  });

  // Écran d'accès au DMP du patient courant : TD0.2 (existence, autorisation)
  router.get('/dmp', async (req, res, next) => {
    try {
      const patient = req.session.dmpCourant;
      if (!patient) return res.redirect('/patient');
      const xml = buildDmpTestExistence({ pro: pro(req), patient, dmp: cfg.lps.dmp });
      const r = await proxy.sendSoap(req.session.proxySessionId, cfg.proxy.routes.dmpPatients, xml, DMP_TD02_ACTION);
      const resultat = r.body.includes('Envelope') ? parseDmpTestExistence(r.body) : null;
      // Patient courant pour la suite (autorisation TD0.3, recherche TD3.1)
      req.session.dmpPatient = resultat?.queryResponseCode === 'OK' ? { ...patient, autorisation: resultat.autorisation } : null;
      res.render('dmp', {
        patient,
        resultat,
        erreur: resultat ? null : erreurProxy(r.status),
        echange: echange(xml, r),
        criteres: { depuis: dateParDefaut() },
      });
    } catch (e) {
      next(e);
    }
  });

  /** Patient DMP courant (après un test d'existence réussi). */
  const dmpPatient = (req, res) => {
    const p = req.session.dmpPatient;
    if (!p) res.redirect('/patient');
    return p;
  };

  const lireCriteres = (body) => ({
    depuis: /^\d{4}-\d{2}-\d{2}$/.test(body.depuis || '') ? body.depuis : '',
    archives: body.archives === 'on',
    obsoletes: body.obsoletes === 'on',
    typeCode: (body.typeCode || '').trim(),
  });

  /** TD3.1 : recherche des documents ; rend la page documents (avec un éventuel échange TD0.3 préalable). */
  async function rechercher(req, res, patient, criteres, echangeTd03 = null) {
    const xml = buildTd31({ pro: pro(req), patient, dmp: cfg.lps.dmp, criteres });
    const r = await proxy.sendSoap(req.session.proxySessionId, cfg.proxy.routes.dmpRegistry, xml, TD31_ACTION);
    const resultat = r.body.includes('Envelope') ? parseTd31(r.body) : null;
    res.render('dmp-documents', {
      patient,
      criteres,
      resultat,
      erreur: resultat ? null : erreurProxy(r.status),
      echange: echange(xml, r),
      echangeTd03,
      maintenant: new Date(),
    });
  }

  // DMP_0.3a : ajout de l'autorisation d'accès (TD0.3), sur demande explicite et avec le consentement
  // du patient (EX_0.3-1030, RG_0430), puis recherche des documents (TD3.1)
  router.post('/dmp/autorisation', async (req, res, next) => {
    try {
      const patient = dmpPatient(req, res);
      if (!patient) return;
      if (req.body.consentement !== 'on') {
        return res.status(400).render('error', {
          titre: 'Consentement requis',
          message: "L'autorisation d'accès ne peut être ajoutée qu'avec le consentement du patient à la consultation de son DMP.",
        });
      }
      const xml = buildTd03({ pro: pro(req), patient, dmp: cfg.lps.dmp, action: 'AJOUT' });
      const r = await proxy.sendSoap(req.session.proxySessionId, cfg.proxy.routes.dmpHabilitations, xml, td03Parametres(cfg.lps.dmp).soapAction);
      const resultat = r.body.includes('Envelope') ? parseTd03(r.body) : null;
      const echangeTd03 = { ...echange(xml, r), resultat, erreur: resultat ? null : erreurProxy(r.status) };
      if (!resultat?.ok) {
        return res.render('dmp-autorisation', { patient, echange: echangeTd03 });
      }
      console.log('[dmp] autorisation d\'accès ajoutée (TD0.3)');
      req.session.dmpPatient = { ...patient, autorisation: 'VALIDE' };
      // Recherche des documents sur la page (lien) des documents, avec l'échange TD0.3 affiché une fois
      req.session.flashTd03 = echangeTd03;
      req.session.save(() => res.redirect('/patient/dmp/documents'));
    } catch (e) {
      next(e);
    }
  });

  // Synthèse médicale : Volet de Synthèse Médicale (VSM) le plus récent, lu par TD3.2 ;
  // à défaut, synthèse du parcours de soins à partir des métadonnées TD3.1 (secours)
  router.all('/dmp/synthese', async (req, res, next) => {
    try {
      const patient = dmpPatient(req, res);
      if (!patient) return;
      const echanges = [];
      const appel = async (titre, route, xml, action) => {
        const r = await proxy.sendSoap(req.session.proxySessionId, route, xml, action);
        echanges.push({ titreEchange: titre, ...echange(xml, r) });
        return r;
      };
      const vsmCfg = cfg.lps.dmp.vsm || {};
      const typeVsm = vsmCfg.typeCode || '60591-5^^2.16.840.1.113883.6.1';

      // 1. Recherche du VSM (tous les VSM actifs, sans limite de date)
      const xmlRecherche = buildTd31({ pro: pro(req), patient, dmp: cfg.lps.dmp, criteres: { typeCode: typeVsm } });
      const rRecherche = await appel('TD3.1 : recherche du VSM', cfg.proxy.routes.dmpRegistry, xmlRecherche, TD31_ACTION);
      const recherche = rRecherche.body.includes('Envelope') ? parseTd31(rRecherche.body) : null;
      const vsm = recherche?.documents?.[0] || null; // le plus récent
      let motif = recherche ? (recherche.erreurs[0] ? `${recherche.erreurs[0].code} ${recherche.erreurs[0].contexte || ''}` : 'aucun VSM dans ce DMP') : erreurProxy(rRecherche.status) || 'recherche du VSM en échec';

      // 2. Récupération et lecture du VSM (TD3.2)
      if (vsm) {
        const xmlLecture = buildTd32({ pro: pro(req), patient, dmp: cfg.lps.dmp, repositoryUniqueId: vsm.repositoryUniqueId, documentUniqueId: vsm.uniqueId });
        const rLecture = await appel('TD3.2 : récupération du VSM', cfg.proxy.routes.dmpRepository, xmlLecture, TD32_ACTION);
        const lecture = rLecture.body.includes('Envelope') ? parseTd32(rLecture) : null;
        const contenu = lecture?.documents?.[0]?.contenu;
        let cda = null;
        try {
          cda = contenu ? lireCda(contenu.toString('utf8')) : null;
        } catch (e) {
          motif = `VSM illisible : ${e.message}`;
        }
        if (cda) {
          return res.render('dmp-synthese', { patient, mode: 'vsm', vsm, cda, sections: sectionsVsm(cda), echanges });
        }
        if (!cda && !motif.startsWith('VSM illisible')) {
          motif = lecture?.fault ? `SOAP Fault ${lecture.fault.reason}` : lecture?.erreurs?.[0] ? `${lecture.erreurs[0].code} ${lecture.erreurs[0].contexte || ''}` : 'VSM non récupéré ou non CDA';
        }
      }

      // 3. Secours : parcours de soins à partir des métadonnées de tous les documents actifs
      await afficherParcours(req, res, patient, { motif, vsm, echanges, appel });
    } catch (e) {
      next(e);
    }
  });

  /** Synthèse du parcours de soins (TD3.1, tous les documents actifs), en secours ou à la demande. */
  async function afficherParcours(req, res, patient, { motif = null, vsm = null, echanges = [], appel }) {
    const xmlTous = buildTd31({ pro: pro(req), patient, dmp: cfg.lps.dmp, criteres: {} });
    const rTous = await appel('TD3.1 : documents du DMP (synthèse du parcours)', cfg.proxy.routes.dmpRegistry, xmlTous, TD31_ACTION);
    const tous = rTous.body.includes('Envelope') ? parseTd31(rTous.body) : null;
    res.render('dmp-synthese', {
      patient,
      mode: 'parcours',
      motif,
      vsm,
      synthese: tous?.documents ? syntheseParcours(tous.documents) : null,
      erreurs: tous ? tous.erreurs : [{ code: `HTTP ${rTous.status}`, contexte: erreurProxy(rTous.status) || '' }],
      echanges,
    });
  }

  // Parcours de soins à la demande (lien « Voir aussi le parcours de soins » sous un VSM)
  router.all('/dmp/parcours', async (req, res, next) => {
    try {
      const patient = dmpPatient(req, res);
      if (!patient) return;
      const echanges = [];
      const appel = async (titre, route, xml, action) => {
        const r = await proxy.sendSoap(req.session.proxySessionId, route, xml, action);
        echanges.push({ titreEchange: titre, ...echange(xml, r) });
        return r;
      };
      await afficherParcours(req, res, patient, { echanges, appel });
    } catch (e) {
      next(e);
    }
  });

  // DMP_3.1a : recherche de documents (TD3.1, FindDocuments)
  // GET (lien, critères dans l'URL) ou POST ; sans critère : recherche par défaut (deux ans)
  router.all('/dmp/documents', async (req, res, next) => {
    try {
      const patient = dmpPatient(req, res);
      if (!patient) return;
      const source = req.method === 'GET' ? req.query : req.body;
      const criteres = Object.keys(source).length ? lireCriteres(source) : lireCriteres({ depuis: dateParDefaut() });
      const echangeTd03 = req.session.flashTd03 || null;
      delete req.session.flashTd03;
      await rechercher(req, res, patient, criteres, echangeTd03);
    } catch (e) {
      next(e);
    }
  });

  return router;
}

export function contexteRouter({ cfg, nomade }) {
  const router = express.Router();
  router.use(refuserHorsPsc, requirePsc);

  router.get('/', (req, res) => {
    res.render('contexte', {
      userinfo: JSON.stringify(req.session.userinfo, null, 2),
      lps: cfg.lps,
    });
  });

  // Choix du lieu d'exercice et du secteur (fenêtre ouverte après la connexion PSC)
  router.post('/activite', (req, res) => {
    const secteur = (req.body.secteur || '').trim().toUpperCase();
    const choix = {
      key: req.body.activiteKey,
      secteur,
      identifiantStructure: (req.body.identifiantStructure || '').trim(),
    };
    req.session.choixActivite = choix;
    req.session.choixLieuRequis = !contexteProfessionnel(req.session.userinfo, choix, cfg).secteurActivite;
    // Session nomade : le lieu choisi vaut pour tous les postes
    if (req.session.nomadId) nomade.majChoix(req.session.nomadId, choix, req.session.choixLieuRequis);
    const retour = req.body.retour || '';
    res.redirect(retour.startsWith('/') && !retour.startsWith('//') ? retour : '/contexte');
  });

  return router;
}
