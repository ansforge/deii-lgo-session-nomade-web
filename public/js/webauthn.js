// WebAuthn côté navigateur : conversions JSON <-> binaire et appels à l'API /fido de l'appli.
(function () {
  if (window.lpsWebAuthn) return; // déjà chargé (en-tête nomade + page)
  const b64urlToBuf = (s) => {
    const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
    return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer;
  };
  const bufToB64url = (buf) => {
    let s = '';
    new Uint8Array(buf).forEach((b) => (s += String.fromCharCode(b)));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };

  function creationOptions(json) {
    if (PublicKeyCredential.parseCreationOptionsFromJSON) return PublicKeyCredential.parseCreationOptionsFromJSON(json);
    return {
      ...json,
      challenge: b64urlToBuf(json.challenge),
      user: { ...json.user, id: b64urlToBuf(json.user.id) },
      excludeCredentials: (json.excludeCredentials || []).map((c) => ({ ...c, id: b64urlToBuf(c.id) })),
    };
  }

  function requestOptions(json) {
    if (PublicKeyCredential.parseRequestOptionsFromJSON) return PublicKeyCredential.parseRequestOptionsFromJSON(json);
    return {
      ...json,
      challenge: b64urlToBuf(json.challenge),
      allowCredentials: (json.allowCredentials || []).map((c) => ({ ...c, id: b64urlToBuf(c.id) })),
    };
  }

  function credentialToJSON(cred) {
    if (typeof cred.toJSON === 'function') return cred.toJSON();
    const r = cred.response;
    const response = { clientDataJSON: bufToB64url(r.clientDataJSON) };
    if (r.attestationObject) {
      response.attestationObject = bufToB64url(r.attestationObject);
      response.transports = r.getTransports ? r.getTransports() : [];
    } else {
      response.authenticatorData = bufToB64url(r.authenticatorData);
      response.signature = bufToB64url(r.signature);
      response.userHandle = r.userHandle ? bufToB64url(r.userHandle) : null;
    }
    return {
      id: cred.id,
      rawId: bufToB64url(cred.rawId),
      type: cred.type,
      response,
      clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
      authenticatorAttachment: cred.authenticatorAttachment || undefined,
    };
  }

  async function post(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.erreur || `HTTP ${res.status}`), { donnees: data });
    return data;
  }

  /** Messages lisibles pour les erreurs WebAuthn du navigateur. */
  function messageErreur(e) {
    if (e.name === 'NotAllowedError') return 'Opération annulée ou délai dépassé (aucune clé de sécurité présentée).';
    if (e.name === 'InvalidStateError') return 'Cette clé de sécurité est déjà enrôlée pour ce compte.';
    if (e.name === 'SecurityError') return "Origine non autorisée pour WebAuthn (utiliser http://localhost ou HTTPS).";
    return e.message || String(e);
  }

  window.lpsWebAuthn = {
    supporte: () => Boolean(window.PublicKeyCredential),
    async enroler(libelle) {
      const options = await post('/fido/enrolement/options');
      const cred = await navigator.credentials.create({ publicKey: creationOptions(options) });
      return post('/fido/enrolement/verification', { credential: credentialToJSON(cred), libelle });
    },
    async authentifier(prefixe, corps) {
      const options = await post(`${prefixe}/options`, corps);
      const cred = await navigator.credentials.get({ publicKey: requestOptions(options) });
      // Le corps (ex. identifiant de demande) accompagne aussi la vérification
      return post(`${prefixe}/verification`, { ...(corps || {}), credential: credentialToJSON(cred) });
    },
    messageErreur,
  };

  // Branchement des boutons de la page compte
  document.addEventListener('DOMContentLoaded', () => {
    const statut = document.getElementById('fido-statut');
    const afficher = (texte, type) => {
      if (!statut) return alert(texte);
      statut.textContent = texte;
      statut.className = type;
    };
    if (!window.PublicKeyCredential) afficher('Ce navigateur ne gère pas WebAuthn / FIDO2.', 'alerte');

    document.querySelectorAll('[data-fido-enroler]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        afficher('Présentez votre clé de sécurité (insérez-la ou approchez-la du lecteur NFC) et suivez les instructions…', 'info');
        try {
          await window.lpsWebAuthn.enroler(document.getElementById('fido-libelle')?.value);
          location.reload();
        } catch (e) {
          afficher('Échec de l\'enrôlement : ' + messageErreur(e), 'alerte');
          btn.disabled = false;
        }
      })
    );
    // Confirmation avant suppression d'une clé de sécurité
    document.querySelectorAll('form[data-confirmer]').forEach((f) =>
      f.addEventListener('submit', (ev) => {
        if (!confirm(f.dataset.confirmer)) ev.preventDefault();
      })
    );
    // Bouton unique « Me connecter avec ma clé de sécurité » : reprise de la session nomade en cours, sinon
    // Pro Santé Connect. Clé inconnue de l'appli : le navigateur attend sans réponse (annulation ou délai) ou le
    // serveur refuse la clé ; le bloc data-cle-inconnue propose alors PSC (sans reprise de session possible).
    document.querySelectorAll('[data-connexion-cle]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const inconnue = btn.parentElement.querySelector('[data-cle-inconnue]');
        if (inconnue) inconnue.hidden = true;
        btn.disabled = true;
        afficher("Présentez votre clé de sécurité (simple contact, sans code PIN). Si rien ne se passe, elle n'est sans doute pas enrôlée dans l'appli : annulez.", 'info');
        try {
          const r = await window.lpsWebAuthn.authentifier('/nomade/connexion');
          if (r.action === 'psc') {
            afficher('Pas de session nomade en cours : connexion avec Pro Santé Connect…', 'info');
            location.href = btn.dataset.psc;
          } else {
            afficher('Session nomade reprise sur ce poste.', 'ok');
            location.href = '/';
          }
        } catch (e) {
          btn.disabled = false;
          if (inconnue && (e.name === 'NotAllowedError' || e.donnees?.inconnue)) {
            afficher('', '');
            inconnue.hidden = false;
          } else afficher('Connexion impossible : ' + messageErreur(e), 'alerte');
        }
      })
    );
    // Accueil : accès hors Pro Santé Connect avec la clé de sécurité (code PIN demandé par la clé)
    document.querySelectorAll('[data-hors-psc]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        const zone = document.getElementById('hors-psc-statut');
        const afficher = (texte, type) => {
          zone.textContent = texte;
          zone.className = type;
        };
        afficher('Présentez votre clé de sécurité et saisissez son code PIN si demandé…', 'info');
        try {
          await window.lpsWebAuthn.authentifier('/hors-psc', { login: document.getElementById('hors-psc-login')?.value || '' });
          location.href = '/';
        } catch (e) {
          afficher('Accès hors PSC impossible : ' + messageErreur(e), 'alerte');
          btn.disabled = false;
        }
      })
    );
    document.querySelectorAll('[data-fido-tester]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        afficher('Présentez votre clé de sécurité…', 'info');
        try {
          await window.lpsWebAuthn.authentifier('/fido/test');
          afficher('Clé de sécurité vérifiée : signature FIDO valide.', 'ok');
        } catch (e) {
          afficher('Échec du test : ' + messageErreur(e), 'alerte');
        }
        btn.disabled = false;
      })
    );
  });
})();
