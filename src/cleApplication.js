import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Clé de l'application pour s'authentifier auprès du proxy (JWT signé ES256, RFC 7523).
 * La clé privée reste dans config/ (non suivi par Git) ; la clé publique est à déclarer dans la
 * configuration du proxy (proxy-auth.applications.<appId>.public-key-file).
 */
export class CleApplication {
  /**
   * @param {string} fichierPrive chemin de la clé privée PEM (PKCS#8) ; créée avec sa clé publique
   *                              (<nom>.pub.pem) si elle n'existe pas
   */
  constructor(fichierPrive) {
    this.fichierPrive = fichierPrive;
    this.fichierPublic = fichierPrive.replace(/\.pem$/, '') + '.pub.pem';
    if (!fs.existsSync(fichierPrive)) {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
      fs.mkdirSync(path.dirname(fichierPrive), { recursive: true });
      fs.writeFileSync(fichierPrive, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
      fs.writeFileSync(this.fichierPublic, publicKey.export({ type: 'spki', format: 'pem' }));
      this.creee = true;
    }
    this.cle = crypto.createPrivateKey(fs.readFileSync(fichierPrive));
    if (!fs.existsSync(this.fichierPublic)) {
      fs.writeFileSync(this.fichierPublic, crypto.createPublicKey(this.cle).export({ type: 'spki', format: 'pem' }));
    }
  }

  /** Assertion client : iss = sub = appId, aud = audience du proxy, durée de vie 60 s, jti unique. */
  assertion(appId, audience) {
    const maintenant = Math.floor(Date.now() / 1000);
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const entete = b64({ alg: 'ES256', typ: 'JWT' });
    const charge = b64({ iss: appId, sub: appId, aud: audience, iat: maintenant, exp: maintenant + 60, jti: crypto.randomUUID() });
    const signature = crypto.sign('sha256', Buffer.from(`${entete}.${charge}`), { key: this.cle, dsaEncoding: 'ieee-p1363' });
    return `${entete}.${charge}.${signature.toString('base64url')}`;
  }
}
