// Messagerie MSSanté : envoi d'un message par l'API JSON du serveur de l'appli (pièces jointes en base64).
(function () {
  const form = document.getElementById('mss-nouveau');
  if (!form) return;
  const statut = document.getElementById('mss-statut');
  const bouton = document.getElementById('mss-envoyer');

  const lire = (f) =>
    new Promise((ok, ko) => {
      const r = new FileReader();
      r.onload = () => ok({ nom: f.name, type: f.type || 'application/octet-stream', base64: String(r.result).split(',')[1] || '' });
      r.onerror = () => ko(r.error);
      r.readAsDataURL(f);
    });

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    bouton.disabled = true;
    statut.className = 'meta';
    statut.textContent = 'Envoi en cours…';
    try {
      const pieces = await Promise.all([...form.pieces.files].map(lire));
      const res = await fetch('/messagerie/api/envoyer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          a: form.a.value,
          cc: form.cc.value,
          sujet: form.sujet.value,
          texte: form.texte.value,
          dsn: form.dsn.checked,
          mdn: form.mdn.checked,
          mesFin: form.mesFin.checked,
          pieces,
        }),
      });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(r.erreur || `HTTP ${res.status}`);
      statut.className = 'info';
      statut.textContent =
        'Message envoyé. Entêtes : ' + Object.entries(r.entetes || {}).map(([k, v]) => `${k}: ${v}`).join(' · ') +
        (r.copie ? ` · copie dans « ${r.copie} »` : '');
      form.reset();
    } catch (e) {
      statut.className = 'alerte';
      statut.textContent = 'Envoi impossible : ' + e.message;
    } finally {
      bouton.disabled = false;
    }
  });
})();
