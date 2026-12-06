import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from '@simplewebauthn/server';

/**
 * Enrôlement et vérification des clés de sécurité FIDO2 (WebAuthn) pour l'appli.
 * La même clé de sécurité est enrôlée séparément sur le portail PSC : ce sont deux credentials distincts
 * (un par site), l'appli ne peut donc pas vérifier l'enrôlement PSC.
 */
export class Fido {
  constructor(db, cfg) {
    this.db = db;
    const origin = cfg.fido?.origin || cfg.app.publicUrl;
    this.rp = {
      name: cfg.fido?.rpName || 'POC LPS web',
      id: cfg.fido?.rpId || new URL(origin).hostname,
      origin,
    };
    this.userVerification = cfg.fido?.userVerification || 'preferred';
  }

  cles(userId) {
    return this.db
      .prepare('SELECT * FROM fido_credentials WHERE user_id = ? ORDER BY cree_le')
      .all(userId)
      .map((c) => ({ ...c, transports: c.transports ? JSON.parse(c.transports) : [] }));
  }

  /** Comptes ayant au moins une clé de sécurité enrôlée. */
  comptesEnroles() {
    return this.db.prepare('SELECT DISTINCT user_id FROM fido_credentials').all().map((r) => r.user_id);
  }

  /** Options de création de credential (navigator.credentials.create). */
  async optionsEnrolement(compte) {
    return generateRegistrationOptions({
      rpName: this.rp.name,
      rpID: this.rp.id,
      // userHandle = identifiant national : permettra de retrouver le compte depuis la clé seule
      userID: new TextEncoder().encode(compte.nationalId),
      userName: compte.login,
      userDisplayName: [compte.prenom, compte.nom].filter(Boolean).join(' ') || compte.login,
      attestationType: 'none',
      excludeCredentials: this.cles(compte.id).map((c) => ({ id: c.id, transports: c.transports })),
      authenticatorSelection: {
        // clé de sécurité externe (USB / NFC) ; clé « découvrable » pour la reprise de session nomade
        authenticatorAttachment: 'cross-platform',
        residentKey: 'preferred',
        userVerification: this.userVerification,
      },
      timeout: 120000,
    });
  }

  /** Vérifie la réponse d'enrôlement et enregistre la clé. */
  async verifierEnrolement(compte, response, expectedChallenge, libelle) {
    const v = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: this.rp.origin,
      expectedRPID: this.rp.id,
      requireUserVerification: false,
    });
    if (!v.verified) return null;
    const { credential, aaguid } = v.registrationInfo;
    this.db
      .prepare(
        'INSERT INTO fido_credentials (id, user_id, public_key, counter, transports, aaguid, libelle, cree_le) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        credential.id,
        compte.id,
        Buffer.from(credential.publicKey).toString('base64url'),
        credential.counter,
        JSON.stringify(credential.transports || response.response?.transports || []),
        aaguid || null,
        (libelle || '').trim().slice(0, 60) || 'Clé de sécurité',
        new Date().toISOString()
      );
    return credential.id;
  }

  /** Options d'authentification ; sans compte : toute clé découvrable (reprise de session nomade). */
  async optionsAuthentification(compte = null) {
    return generateAuthenticationOptions({
      rpID: this.rp.id,
      allowCredentials: compte ? this.cles(compte.id).map((c) => ({ id: c.id, transports: c.transports })) : [],
      userVerification: this.userVerification,
      timeout: 120000,
    });
  }

  /**
   * Options d'authentification limitées aux clés de sécurité des comptes donnés, avec la vérification de
   * l'utilisateur demandée (session nomade : 'discouraged', simple présence sans code PIN).
   * Fournir la liste des clés (allowCredentials) évite à la clé de sécurité d'exiger le PIN pour retrouver la clé.
   */
  async optionsAuthentificationPour(userIds, userVerification) {
    const allowCredentials = userIds.flatMap((u) => this.cles(u).map((c) => ({ id: c.id, transports: c.transports })));
    if (!allowCredentials.length) return null;
    return generateAuthenticationOptions({ rpID: this.rp.id, allowCredentials, userVerification, timeout: 120000 });
  }

  /** Options sans liste de clés : la clé de sécurité propose ses clés découvrables pour ce site (accès hors PSC). */
  async optionsDecouvrables(userVerification) {
    return generateAuthenticationOptions({ rpID: this.rp.id, allowCredentials: [], userVerification, timeout: 120000 });
  }

  /**
   * Vérifie une assertion. Retourne { userId, credentialId } ou null.
   * @param {number|null} userIdAttendu si fourni, la clé doit appartenir à ce compte
   * @param {{exigerUv?: boolean}} options exigerUv : la vérification de l'utilisateur (code PIN) doit avoir eu lieu
   */
  async verifierAuthentification(response, expectedChallenge, userIdAttendu = null, { exigerUv = false } = {}) {
    const cle = this.db.prepare('SELECT * FROM fido_credentials WHERE id = ?').get(response?.id || '');
    if (!cle || (userIdAttendu !== null && cle.user_id !== userIdAttendu)) return null;
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: this.rp.origin,
      expectedRPID: this.rp.id,
      credential: {
        id: cle.id,
        publicKey: Buffer.from(cle.public_key, 'base64url'),
        counter: cle.counter,
        transports: cle.transports ? JSON.parse(cle.transports) : undefined,
      },
      requireUserVerification: exigerUv,
    });
    if (!v.verified || (exigerUv && !v.authenticationInfo.userVerified)) return null;
    this.db
      .prepare('UPDATE fido_credentials SET counter = ?, derniere_utilisation = ? WHERE id = ?')
      .run(v.authenticationInfo.newCounter, new Date().toISOString(), cle.id);
    return { userId: cle.user_id, credentialId: cle.id };
  }

  supprimer(userId, credentialId) {
    return this.db.prepare('DELETE FROM fido_credentials WHERE id = ? AND user_id = ?').run(credentialId, userId).changes > 0;
  }
}
