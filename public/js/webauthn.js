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
    if (!res.ok) throw new Error(data.erreur || `HTTP ${res.status}`);
    return data;
  }

  /** Messages lisibles pour les erreurs WebAuthn du navigateur. */
  function messageErreur(e) {
    if (e.name === 'NotAllowedError') return 'Opération annulée ou délai dépassé (aucun MIE présenté).';
    if (e.name === 'InvalidStateError') return 'Ce MIE est déjà enrôlé pour ce compte.';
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
        afficher('Présentez votre MIE (insérez-le ou approchez-le du lecteur NFC) et suivez les instructions…', 'info');
        try {
          await window.lpsWebAuthn.enroler(document.getElementById('fido-libelle')?.value);
          location.reload();
        } catch (e) {
          afficher('Échec de l\'enrôlement : ' + messageErreur(e), 'alerte');
          btn.disabled = false;
        }
      })
    );
    // Confirmation avant suppression d'un MIE
    document.querySelectorAll('form[data-confirmer]').forEach((f) =>
      f.addEventListener('submit', (ev) => {
        if (!confirm(f.dataset.confirmer)) ev.preventDefault();
      })
    );
    // Accueil : reprise de la session nomade sur ce poste avec le MIE (sans code PIN)
    document.querySelectorAll('[data-nomade-reprise]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        afficher('Présentez votre MIE (simple contact, sans code PIN)…', 'info');
        try {
          await window.lpsWebAuthn.authentifier('/nomade/reprise');
          location.href = '/';
        } catch (e) {
          afficher('Reprise impossible : ' + messageErreur(e), 'alerte');
          btn.disabled = false;
        }
      })
    );
    // Accueil : accès hors Pro Santé Connect avec le MIE (code PIN demandé par le MIE)
    document.querySelectorAll('[data-hors-psc]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        const zone = document.getElementById('hors-psc-statut');
        const afficher = (texte, type) => {
          zone.textContent = texte;
          zone.className = type;
        };
        afficher('Présentez votre MIE et saisissez son code PIN si demandé…', 'info');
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
        afficher('Présentez votre MIE…', 'info');
        try {
          await window.lpsWebAuthn.authentifier('/fido/test');
          afficher('MIE vérifié : signature FIDO valide.', 'ok');
        } catch (e) {
          afficher('Échec du test : ' + messageErreur(e), 'alerte');
        }
        btn.disabled = false;
      })
    );
  });
})();
