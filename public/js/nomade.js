// Session nomade côté navigateur : signal d'activité, consultation périodique de l'état,
// barre d'état (échéances) et fenêtres de verrouillage, d'avertissement et de fin.
(function () {
  const conf = document.getElementById('nomade-conf');
  if (!conf) return;
  const HEARTBEAT_MS = Number(conf.dataset.heartbeat) * 1000;
  const POLLING_MS = Number(conf.dataset.polling) * 1000;
  const AVERTISSEMENT_MS = 60 * 1000; // avertir 1 min avant la fin pour inactivité

  const $ = (id) => document.getElementById(id);
  const dlgVerrou = $('nomade-verrou');
  const dlgFin = $('nomade-fin');
  const dlgAvert = $('nomade-avert');
  let etat = JSON.parse(conf.dataset.etat);
  let decalage = etat.maintenant - Date.now(); // horloge serveur - horloge locale
  let derniereActiviteLocale = 0;
  let dernierEnvoi = Date.now(); // le chargement de la page vaut activité côté serveur
  let termine = false;

  const mmss = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const heure = (t) => new Date(t - decalage).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  const ouvrir = (d) => { if (d && !d.open) d.showModal(); };
  const fermer = (d) => { if (d && d.open) d.close(); };
  [dlgVerrou, dlgFin].forEach((d) => d?.addEventListener('cancel', (e) => e.preventDefault())); // pas d'Échap

  function appliquer(e) {
    etat = e;
    if (e.maintenant) decalage = e.maintenant - Date.now();
    if (e.statut === 'terminee' || e.statut === 'aucune') {
      if (termine) return;
      termine = true;
      fermer(dlgVerrou); fermer(dlgAvert);
      $('nomade-fin-motif').textContent = e.libelleMotif || e.motif || 'session terminée';
      document.body.classList.add('nomade-bloque');
      ouvrir(dlgFin);
      return;
    }
    // Page de déverrouillage du client lourd : la fenêtre de verrouillage de ce navigateur ne la masque pas
    if (e.statut === 'verrouille' && document.querySelector('[data-poste-deverrouiller]')) {
      afficherBarre();
      return;
    }
    if (e.statut === 'verrouille') {
      fermer(dlgAvert);
      document.body.classList.add('nomade-bloque');
      ouvrir(dlgVerrou);
    } else {
      document.body.classList.remove('nomade-bloque');
      fermer(dlgVerrou);
    }
    afficherBarre();
  }

  function afficherBarre() {
    if (etat.statut !== 'active' && etat.statut !== 'verrouille') return;
    const maintenant = Date.now() + decalage;
    const resteInactivite = etat.finInactivite - maintenant;
    $('nomade-postes').textContent = etat.postes
      .map((p) => `${p.libelle}${p.ceposte ? ' (ce poste)' : ''}${p.verrouille ? ' 🔒' : ''}`)
      .join(' · ');
    $('nomade-inactivite').textContent = mmss(resteInactivite);
    $('nomade-finmax').textContent = heure(etat.finMax);
    const v = $('nomade-verrouillage');
    if (etat.finVerrouillage && etat.statut === 'active') {
      v.hidden = false;
      $('nomade-verrouillage-reste').textContent = mmss(etat.finVerrouillage - maintenant);
    } else v.hidden = true;
    $('nomade-dernier').hidden = !(etat.statut === 'active' && !etat.finVerrouillage && etat.postes.length > 1);
    // Avertissement avant la fin pour inactivité
    if (etat.statut === 'active' && resteInactivite <= AVERTISSEMENT_MS && resteInactivite > 0) {
      $('nomade-avert-reste').textContent = mmss(resteInactivite);
      ouvrir(dlgAvert);
    } else if (resteInactivite > AVERTISSEMENT_MS) fermer(dlgAvert);
  }

  async function appel(method, url) {
    try {
      const r = await fetch(url, { method, credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (r.ok || r.status === 440) appliquer(await r.json());
    } catch { /* réseau : on réessaie au prochain tour */ }
  }

  // Activité de l'utilisateur sur ce poste
  const noterActivite = () => { derniereActiviteLocale = Date.now(); };
  ['click', 'keydown', 'mousemove', 'wheel', 'touchstart', 'scroll'].forEach((ev) =>
    window.addEventListener(ev, noterActivite, { passive: true })
  );
  // Page de déverrouillage du client lourd : l'utilisateur agit pour le client, pas pour ce navigateur
  const pageClient = Boolean(document.querySelector('[data-poste-deverrouiller]'));
  setInterval(() => {
    if (termine || pageClient || etat.statut !== 'active') return;
    if (derniereActiviteLocale > dernierEnvoi && Date.now() - dernierEnvoi >= HEARTBEAT_MS) {
      dernierEnvoi = Date.now();
      appel('POST', '/nomade/activite');
    }
  }, 2000);

  setInterval(() => { if (!termine) appel('GET', '/nomade/etat'); }, POLLING_MS);
  // Les navigateurs ralentissent les minuteries des fenêtres en arrière-plan : état relu au retour
  const relire = () => { if (!termine && document.visibilityState === 'visible') appel('GET', '/nomade/etat'); };
  document.addEventListener('visibilitychange', relire);
  window.addEventListener('focus', relire);
  setInterval(() => { if (!termine) afficherBarre(); }, 1000);

  // Boutons
  $('nomade-continuer')?.addEventListener('click', () => {
    dernierEnvoi = Date.now();
    appel('POST', '/nomade/activite');
    fermer(dlgAvert);
  });
  $('nomade-deverrouiller')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const statut = $('nomade-verrou-statut');
    btn.disabled = true;
    statut.textContent = 'Présentez votre clé de sécurité (simple contact, sans code PIN)…';
    statut.className = 'info';
    try {
      // La clé de sécurité décide : titulaire → déverrouillage ; autre professionnel → ce poste passe sur sa session
      const r = await window.lpsWebAuthn.authentifier('/nomade/poste');
      statut.textContent = r.action === 'change' ? `Ce poste passe sur la session de ${r.titulaire}…` : 'Poste déverrouillé.';
      statut.className = 'ok';
      location.reload();
    } catch (e) {
      statut.textContent = 'Échec : ' + window.lpsWebAuthn.messageErreur(e);
      statut.className = 'alerte';
      btn.disabled = false;
    }
  });

  // Changer d'utilisateur sur un poste actif : la clé de sécurité décide (même règle que sur un poste verrouillé)
  const dlgChanger = $('nomade-changer');
  $('nomade-changer-ouvrir')?.addEventListener('click', () => {
    $('nomade-changer-statut').textContent = '';
    $('nomade-changer-inconnue').hidden = true;
    ouvrir(dlgChanger);
  });
  $('nomade-changer-annuler')?.addEventListener('click', () => fermer(dlgChanger));
  $('nomade-changer-mie')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const statut = $('nomade-changer-statut');
    const inconnue = $('nomade-changer-inconnue');
    inconnue.hidden = true;
    btn.disabled = true;
    statut.textContent = "Présentez votre clé de sécurité (simple contact, sans code PIN). Si rien ne se passe, elle n'est sans doute pas enrôlée dans l'appli : annulez.";
    statut.className = 'info';
    try {
      const r = await window.lpsWebAuthn.authentifier('/nomade/poste');
      if (r.action === 'change') {
        statut.textContent = `Ce poste passe sur la session de ${r.titulaire}…`;
        statut.className = 'ok';
        location.reload();
        return;
      }
      statut.textContent = 'C’est la clé de sécurité du titulaire : la session reste la sienne.';
      statut.className = 'info';
    } catch (e) {
      if (e.donnees?.sansSession) {
        // Pas de session nomade en cours : connexion PSC d'un nouvel utilisateur sur ce poste
        statut.textContent = 'Pas de session nomade en cours : connexion avec Pro Santé Connect…';
        statut.className = 'info';
        $('nomade-changer-psc').submit();
        return;
      }
      if (e.name === 'NotAllowedError' || e.donnees?.inconnue) {
        statut.textContent = '';
        inconnue.hidden = false;
      } else {
        statut.textContent = window.lpsWebAuthn.messageErreur(e);
        statut.className = 'alerte';
      }
    }
    btn.disabled = false;
  });

  appliquer(etat);
})();
