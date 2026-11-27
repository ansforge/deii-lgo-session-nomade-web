// Fenêtre de choix du lieu d'exercice et du secteur d'activité
(function () {
  const dlg = document.getElementById('choix-lieu');
  if (!dlg) return;
  const secteur = document.getElementById('lieu-secteur');
  const structure = document.getElementById('lieu-structure');
  const obligatoire = dlg.dataset.obligatoire === '1';

  // Le choix d'un lieu reporte son secteur ; la structure saisie reste une surcharge facultative
  dlg.querySelectorAll('input[name="activiteKey"][type="radio"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      secteur.value = radio.dataset.secteur || '';
      structure.value = '';
      structure.placeholder = radio.dataset.structure || 'valeur du lieu choisi';
    });
  });
  const coche = dlg.querySelector('input[name="activiteKey"]:checked');
  if (coche) {
    structure.placeholder = coche.dataset.structure || 'valeur du lieu choisi';
    if (!secteur.value) secteur.value = coche.dataset.secteur || '';
  }

  // Choix obligatoire après la connexion : pas de fermeture par Échap
  dlg.addEventListener('cancel', (e) => { if (obligatoire) e.preventDefault(); });
  dlg.querySelector('[data-fermer]')?.addEventListener('click', () => dlg.close());
  document.querySelectorAll('[data-ouvrir-lieu]').forEach((a) =>
    a.addEventListener('click', (e) => { e.preventDefault(); dlg.showModal(); })
  );
  if (obligatoire) dlg.showModal();
})();
