// Client lourd, pages du navigateur : déverrouillage du poste client, changement d'utilisateur en une étape.
document.addEventListener('DOMContentLoaded', () => {
  const statut = document.getElementById('poste-statut');
  const afficher = (texte, type) => {
    statut.textContent = texte;
    statut.className = type;
  };
  const erreur = (e) => (window.lpsWebAuthn.messageErreur ? window.lpsWebAuthn.messageErreur(e) : e.message);

  // Poste client verrouillé : l'utilisateur a déjà cliqué « Présenter ma clé de sécurité » dans le client lourd ;
  // la demande WebAuthn part donc dès l'ouverture de la page. Le bouton ne sert qu'en secours (onglet
  // sans focus, délai dépassé, annulation).
  const btnDeverrouiller = document.querySelector('[data-poste-deverrouiller]');
  let enCours = false;
  async function presenterMie(auto) {
    if (enCours) return;
    enCours = true;
    btnDeverrouiller.disabled = true;
    afficher('Présentez votre clé de sécurité (simple contact, sans code PIN)…', 'info');
    try {
      const r = await window.lpsWebAuthn.authentifier('/poste/deverrouiller', { demande: btnDeverrouiller.dataset.demande });
      btnDeverrouiller.hidden = true;
      afficher(r.action === 'change'
        ? `✅ Le client lourd passe sur la session de ${r.titulaire} : vous pouvez fermer cet onglet et revenir au client lourd.`
        : '✅ Client lourd déverrouillé : vous pouvez fermer cet onglet et revenir au client lourd.', 'ok');
    } catch (e) {
      afficher(auto && e.name === 'NotAllowedError'
        ? 'Cliquez sur « Présenter ma clé de sécurité » pour lancer la demande.'
        : 'Déverrouillage impossible : ' + erreur(e), auto ? 'info' : 'alerte');
      btnDeverrouiller.disabled = false;
    } finally {
      enCours = false;
    }
  }
  if (btnDeverrouiller) {
    btnDeverrouiller.addEventListener('click', () => presenterMie(false));
    // WebAuthn exige un onglet au premier plan : lancement immédiat, ou dès que l'onglet prend le focus
    if (document.hasFocus()) presenterMie(true);
    else window.addEventListener('focus', () => presenterMie(true), { once: true });
  }

  // Changement d'utilisateur : reprise de la session nomade avec la clé de sécurité, puis autorisation du client
  // (le bouton vaut consentement : son libellé l'indique)
  document.querySelectorAll('[data-poste-reprise]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      afficher('Présentez votre clé de sécurité (simple contact, sans code PIN)…', 'info');
      try {
        await window.lpsWebAuthn.authentifier('/nomade/reprise');
        afficher('Clé de sécurité reconnue : autorisation du client lourd…', 'info');
        document.getElementById('form-autoriser').submit();
      } catch (e) {
        afficher('Échec : ' + erreur(e), 'alerte');
        btn.disabled = false;
      }
    })
  );
});
