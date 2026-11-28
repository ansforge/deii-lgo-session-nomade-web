'use strict';
/* Interface du client lourd : aucun accès au jeton ni au réseau, tout passe par window.lps (preload.js). */
(() => {
  const $ = (id) => document.getElementById(id);
  const POLLING_MS = 10000;
  const SIGNAL_ACTIVITE_MS = 20000;

  let etat = null; // dernier état de session reçu
  let decalage = 0; // horloge du serveur - horloge locale
  let dernierSignal = 0;
  let patientPrerempli = false;
  let enConnexion = false; // authentification en cours dans le navigateur
  let deverrouillageJusqua = 0; // déverrouillage en cours dans le navigateur (échéance)

  // ------------------------------------------------------------------ outils
  function el(tag, attrs = {}, ...enfants) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const c of enfants.flat()) if (c !== null && c !== undefined) e.append(c instanceof Node ? c : String(c));
    return e;
  }
  const mmss = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
  };
  const heure = (t) => new Date(t - decalage).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

  function journal(msg, type = '') {
    const li = el('li', { class: type }, el('time', {}, new Date().toLocaleTimeString('fr-FR')), msg);
    $('journal').prepend(li);
  }
  window.lps.surJournal((msg) => journal(msg));

  // ------------------------------------------------------------------ voile (attente, verrou, fin)
  function voile(titre, texte, actions = []) {
    $('voile-titre').textContent = titre;
    // texte : chaîne, ou [paragraphe, [éléments de liste], note]
    if (Array.isArray(texte)) {
      const [intro, items = [], note] = texte;
      $('voile-texte').replaceChildren(el('span', {}, intro), el('ul', { class: 'choix-mie' }, items.map((i) => el('li', {}, i))),
        note ? el('span', { class: 'meta' }, note) : null);
    } else {
      $('voile-texte').textContent = texte;
    }
    $('voile-actions').replaceChildren(...actions.map(([libelle, fn, secondaire]) =>
      el('button', { class: 'bouton' + (secondaire ? ' secondaire' : ''), onclick: fn }, libelle)));
    $('voile').hidden = false;
  }
  const masquerVoile = () => ($('voile').hidden = true);

  // ------------------------------------------------------------------ état de la session
  function ecranDeconnecte() {
    etat = null;
    $('ecran-deconnecte').hidden = false;
    $('ecran-connecte').hidden = true;
    $('barre').hidden = true;
    $('qui').hidden = true;
  }

  function afficherSession() {
    const u = etat.utilisateur;
    const horsPsc = etat.mode === 'horsPsc';
    $('ecran-deconnecte').hidden = true;
    $('ecran-connecte').hidden = false;
    $('qui').hidden = false;
    $('qui-nom').textContent = [u.prenom, u.nom].filter(Boolean).join(' ') || u.login || '';
    $('qui-mode').textContent = horsPsc ? 'hors PSC' : 'PSC';
    $('qui-mode').className = 'pastille' + (horsPsc ? ' hors-psc' : '');
    $('barre').hidden = false;
    $('barre-titre').textContent = horsPsc ? 'Accès hors PSC' : 'Session nomade';
    $('barre-postes').textContent = horsPsc
      ? 'sans INSi ni DMP'
      : (etat.postes || []).map((p) => `${p.libelle}${p.ceposte ? ' (ce poste)' : ''}${p.verrouille ? ' 🔒' : ''}`).join(' · ');
    $('note-hors-psc').hidden = !horsPsc;
    $('note-lieu').hidden = horsPsc || !etat.lieuRequis;
    const bloque = horsPsc || etat.lieuRequis;
    $('btn-insi').disabled = bloque;
    $('btn-dmp').disabled = bloque;
    if (!patientPrerempli && etat.patientParDefaut) {
      const p = etat.patientParDefaut;
      const f = $('form-insi').elements;
      for (const k of ['nomNaissance', 'prenom', 'sexe', 'dateNaissance', 'lieuNaissance']) if (p[k]) f[k].value = p[k];
      $('form-dmp').elements.ins.value = p.ins || '';
      $('form-dmp').elements.oid.value = p.oid || '';
      patientPrerempli = true;
    }
    compteARebours();
  }

  function compteARebours() {
    if (!etat || etat.statut !== 'active') return;
    const maintenant = Date.now() + decalage;
    $('barre-inactivite').textContent = mmss(etat.finInactivite - maintenant);
    $('barre-finmax').textContent = heure(etat.finMax);
    $('barre-verrou').hidden = !etat.finVerrouillage;
    if (etat.finVerrouillage) $('barre-verrou-reste').textContent = mmss(etat.finVerrouillage - maintenant);
  }

  /** Traite toute réponse de l'API : état à jour, poste verrouillé (440) ou session terminée (401). */
  function traiter(r, { silencieux = false } = {}) {
    if (r.ok) return true;
    if (r.status === 440) {
      if (etat) etat.statut = 'verrouille';
      if (Date.now() < deverrouillageJusqua) return false; // attente du MIE dans le navigateur
      const titulaire = r.corps?.titulaire || 'son titulaire';
      voile(
        '🔒 Poste verrouillé',
        [
          `Session de ${titulaire}, inactive ici pendant qu'elle était utilisée sur un autre poste. Présentez votre MIE dans le navigateur :`,
          [`vous êtes ${titulaire} : le poste est déverrouillé ;`,
            `vous êtes un autre professionnel déjà connecté ailleurs : ce poste passe sur votre session (celle de ${titulaire} continue sur ses autres postes).`],
          "Pas encore connecté aujourd'hui ? Quittez ce poste, puis connectez-vous.",
        ],
        [
          ['Présenter mon MIE (navigateur)', deverrouiller],
          ['Quitter ce poste', quitter, true],
        ]
      );
      return false;
    }
    if (r.status === 401) {
      const etaitConnecte = Boolean(etat);
      ecranDeconnecte();
      if (etaitConnecte) {
        journal(r.erreur, 'ko');
        voile('Session terminée', `${r.erreur} Reconnectez-vous pour continuer.`, [
          ['Se reconnecter', () => connecter('')],
          ['Fermer', masquerVoile, true],
        ]);
      }
      return false;
    }
    if (!silencieux) journal(r.erreur, 'ko');
    return false;
  }

  async function rafraichir(r) {
    r ||= await window.lps.etat();
    if (!traiter(r, { silencieux: true })) return;
    const verrouilleAvant = etat?.statut === 'verrouille';
    etat = r.donnees;
    decalage = etat.maintenant - Date.now();
    if (verrouilleAvant || !$('voile').hidden) masquerVoile();
    afficherSession();
  }

  // ------------------------------------------------------------------ actions
  async function connecter(mode) {
    voile(
      mode === 'nomade' ? 'Présentez votre MIE dans le navigateur' : 'Authentification dans le navigateur',
      mode === 'nomade'
        ? "Le navigateur s'est ouvert : présentez votre MIE (ou connectez-vous avec Pro Santé Connect), puis autorisez le client lourd."
        : "Le navigateur s'est ouvert : connectez-vous (Pro Santé Connect, MIE ou accès hors PSC), puis autorisez le client lourd.",
      []
    );
    enConnexion = true;
    const r = await window.lps.connecter(mode);
    enConnexion = false;
    masquerVoile();
    if (!r.ok) {
      journal(`Connexion : ${r.erreur}`, 'ko');
      if (etat) await rafraichir();
      return;
    }
    journal(`Client connecté (${r.donnees.mode === 'psc' ? 'session nomade PSC' : 'hors PSC'})`, 'ok');
    await rafraichir();
  }

  // Déverrouillage : même poste, même jeton ; le client attend que l'état redevienne actif
  async function deverrouiller() {
    const r = await window.lps.deverrouiller();
    if (!r.ok) {
      if (r.status !== 401) journal(`Déverrouillage : ${r.erreur}`, 'ko');
      return traiter(r);
    }
    deverrouillageJusqua = Date.now() + r.donnees.duree * 1000;
    const avant = etat?.utilisateur ? [etat.utilisateur.prenom, etat.utilisateur.nom].join(' ') : null;
    voile('Présentez votre MIE dans le navigateur',
      "Le navigateur s'est ouvert et demande votre MIE : présentez-le (simple contact). Le client reprend dès que le poste est déverrouillé ou passé sur votre session.",
      [['Annuler', () => { deverrouillageJusqua = 0; rafraichir(); }, true]]);
    const suivre = setInterval(async () => {
      if (!deverrouillageJusqua || Date.now() >= deverrouillageJusqua) {
        clearInterval(suivre);
        if (deverrouillageJusqua) {
          deverrouillageJusqua = 0;
          rafraichir();
        }
        return;
      }
      const e = await window.lps.etat();
      if (e.ok) {
        clearInterval(suivre);
        deverrouillageJusqua = 0;
        const apres = [e.donnees.utilisateur.prenom, e.donnees.utilisateur.nom].join(' ');
        journal(avant && apres !== avant ? `Poste passé sur la session de ${apres}` : 'Poste déverrouillé par le MIE', 'ok');
        rafraichir(e);
      } else if (e.status === 401) {
        clearInterval(suivre);
        deverrouillageJusqua = 0;
        traiter(e);
      }
    }, 2000);
  }

  async function quitter() {
    await window.lps.quitter();
    masquerVoile();
    ecranDeconnecte();
    journal('Le client a quitté la session sur ce poste (les autres postes continuent).');
  }

  function afficherInsi(d) {
    const zone = $('resultat');
    const r = d.resultat;
    const titre = el('h3', {}, `INSi · ${d.dureeMs} ms · HTTP ${d.http}`);
    if (!r) return zone.replaceChildren(titre, el('p', { class: 'alerte' }, d.erreur || 'Réponse non SOAP.'));
    if (r.fault) return zone.replaceChildren(titre, el('p', { class: 'alerte' }, `SOAP Fault : ${r.fault.reason || r.fault.code || ''}`));
    const individus = (r.individus || []).map((ind) =>
      el('table', {},
        el('tr', {}, el('th', {}, 'INS'), el('td', {}, el('strong', {}, ind.ins?.matricule || '—'), ` (${ind.ins?.oid || ''})`)),
        el('tr', {}, el('th', {}, 'Nom de naissance'), el('td', {}, ind.traits.nomNaissance)),
        el('tr', {}, el('th', {}, 'Prénoms'), el('td', {}, ind.traits.listePrenom || ind.traits.prenom)),
        el('tr', {}, el('th', {}, 'Sexe · naissance'), el('td', {}, `${ind.traits.sexe} · ${ind.traits.dateNaissance} · ${ind.traits.lieuNaissance || ''}`)),
        el('tr', {}, el('th', {}, ''), el('td', {},
          el('button', { class: 'bouton secondaire', onclick: () => dmp(ind.ins?.matricule, ind.ins?.oid) }, 'Consulter le DMP avec cet INS')))
      ));
    zone.replaceChildren(
      titre,
      el('p', {}, el('span', { class: r.codeCR === '00' ? 'ok' : '' }, `CR ${r.codeCR}`), ` ${r.libelleCR || ''}`),
      ...individus
    );
  }

  function afficherDmp(d) {
    const zone = $('resultat');
    const r = d.resultat;
    const titre = el('h3', {}, `DMP TD0.2 · ${d.dureeMs} ms · HTTP ${d.http}`);
    if (!r) return zone.replaceChildren(titre, el('p', { class: 'alerte' }, d.erreur || 'Réponse non SOAP.'));
    if (r.fault) return zone.replaceChildren(titre, el('p', { class: 'alerte' }, `SOAP Fault : ${r.fault.reason || r.fault.code || ''}`));
    zone.replaceChildren(
      titre,
      el('table', {},
        el('tr', {}, el('th', {}, 'INS'), el('td', {}, `${d.patient.ins} (${d.patient.oid})`)),
        el('tr', {}, el('th', {}, 'Résultat'), el('td', {}, el('strong', {}, r.queryResponseCode), ` ${r.resultat || ''}`)),
        el('tr', {}, el('th', {}, 'Patient'), el('td', {}, r.patient ? `${r.patient.nom} ${r.patient.prenoms}` : '—')),
        el('tr', {}, el('th', {}, 'Autorisation d\'accès'), el('td', {}, r.autorisationLibelle || '—')),
        el('tr', {}, el('th', {}, 'Médecin traitant DMP'), el('td', {}, r.medecinTraitant === null ? '—' : r.medecinTraitant ? 'oui' : 'non')),
        el('tr', {}, el('th', {}, 'Acquittement'), el('td', {}, r.acquittement || '—',
          ...(r.details || []).map((x) => el('div', { class: 'meta' }, `${x.code} ${x.texte}`))))
      )
    );
  }

  async function insi(ev) {
    ev.preventDefault();
    const patient = Object.fromEntries(new FormData($('form-insi')));
    $('btn-insi').disabled = true;
    journal(`INSi : recherche ${patient.nomNaissance} ${patient.prenom}`);
    const r = await window.lps.insi(patient);
    $('btn-insi').disabled = false;
    if (!traiter(r)) return;
    afficherInsi(r.donnees);
    journal(`INSi : HTTP ${r.donnees.http}, ${r.donnees.dureeMs} ms`, r.donnees.resultat ? 'ok' : 'ko');
    dernierSignal = Date.now();
  }

  async function dmp(ins, oid) {
    const f = $('form-dmp').elements;
    if (ins) f.ins.value = ins;
    if (oid) f.oid.value = oid;
    $('btn-dmp').disabled = true;
    journal(`DMP : test d'existence pour l'INS ${f.ins.value}`);
    const r = await window.lps.dmp({ ins: f.ins.value, oid: f.oid.value });
    $('btn-dmp').disabled = false;
    if (!traiter(r)) return;
    afficherDmp(r.donnees);
    journal(`DMP TD0.2 : HTTP ${r.donnees.http}, ${r.donnees.dureeMs} ms`, r.donnees.resultat ? 'ok' : 'ko');
    dernierSignal = Date.now();
  }

  // Signal d'activité de l'utilisateur (clics, saisie), au plus toutes les 20 s
  function activite() {
    if (!etat || etat.statut !== 'active' || Date.now() - dernierSignal < SIGNAL_ACTIVITE_MS) return;
    dernierSignal = Date.now();
    window.lps.activite().then((r) => !enConnexion && rafraichir(r));
  }

  // ------------------------------------------------------------------ démarrage
  window.lps.config().then((c) => {
    $('serveur').textContent = c.serveur;
    $('poste').textContent = c.poste;
  });
  $('btn-connecter').addEventListener('click', () => connecter(''));
  $('btn-changer').addEventListener('click', () => connecter('nomade'));
  $('btn-quitter').addEventListener('click', quitter);
  $('form-insi').addEventListener('submit', insi);
  $('form-dmp').addEventListener('submit', (ev) => {
    ev.preventDefault();
    dmp();
  });
  document.addEventListener('click', activite, true);
  document.addEventListener('keydown', activite, true);
  setInterval(() => etat && !enConnexion && rafraichir(), POLLING_MS);
  setInterval(compteARebours, 1000);
  journal('Client démarré : non connecté.');
})();
