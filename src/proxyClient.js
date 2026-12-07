import crypto from 'node:crypto';

/**
 * Appels de l'appli vers le proxy EDC PSC. La session du proxy est portée par le cookie
 * proxy_session_id (SessionConfiguration du proxy),
 * envoyé par le serveur de l'appli : le navigateur ne connaît pas l'identifiant de session du proxy.
 */
export class ProxyClient {
  constructor(cfg) {
    this.cfg = cfg;
  }

  /**
   * @param {CleApplication} [cle] clé de l'application : si fournie avec proxy.appId, le proxy renvoie
   *   un code à usage unique (échangé par echangerCode) au lieu de l'identifiant de session
   */
  setCleApplication(cle) {
    this.cle = cle;
  }

  get modeCode() {
    return Boolean(this.cle && this.cfg.proxy.appId);
  }

  /**
   * URL /authorize du proxy (flux Authorization Code), vers laquelle on redirige le navigateur. nouvelUtilisateur : prompt=login, PSC redemande l'authentification malgré la
   * session SSO du navigateur (changement d'utilisateur sur un poste partagé).
   */
  authorizeUrl({ state, nonce, nouvelUtilisateur = false }) {
    const { proxy, app } = this.cfg;
    const q = new URLSearchParams({
      clientId: proxy.clientId,
      redirectUri: `${proxy.publicUrl}/callback`,
      state,
      nonce,
      postAuthRedirect: `${app.publicUrl}/auth/psc-retour`,
    });
    if (this.modeCode) q.set('appId', proxy.appId);
    if (nouvelUtilisateur) q.set('prompt', 'login');
    return `${proxy.publicUrl}/authorize?${q}`;
  }

  /**
   * Échange le code à usage unique contre l'identifiant de session du proxy (serveur à serveur),
   * en s'authentifiant par un JWT signé (RFC 7523).
   * @returns {Promise<{proxy_session_id: string, session_state: string, national_id: string}>}
   */
  async echangerCode(code) {
    const { proxy } = this.cfg;
    const start = Date.now();
    const res = await fetch(proxy.url + '/session/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        code,
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: this.cle.assertion(proxy.appId, proxy.audience || 'psc-edc-proxy'),
      }),
      signal: AbortSignal.timeout(proxy.timeoutMs || 30000),
    });
    const texte = await res.text();
    console.log(`[proxy] POST /session/exchange -> HTTP ${res.status} (${Date.now() - start} ms)`);
    let corps = {};
    try {
      corps = JSON.parse(texte);
    } catch {
      /* corps non JSON */
    }
    if (res.status !== 200) {
      throw new ProxyError(
        `Échange du code refusé par le proxy (HTTP ${res.status}${corps.error ? ` ${corps.error} : ${corps.error_description}` : ''})`,
        { status: res.status, body: texte }
      );
    }
    return corps;
  }

  async #call(method, path, proxySessionId, { body, headers = {} } = {}) {
    const start = Date.now();
    // Mode application : chaque appel porte un JWT signé neuf (jti unique), exigé par le proxy
    const assertion = this.modeCode
      ? { 'Client-Assertion': this.cle.assertion(this.cfg.proxy.appId, this.cfg.proxy.audience || 'psc-edc-proxy') }
      : {};
    const res = await fetch(this.cfg.proxy.url + path, {
      method,
      headers: { ...headers, ...assertion, Cookie: `${this.cfg.proxy.sessionCookie || 'proxy_session_id'}=${proxySessionId}` },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(this.cfg.proxy.timeoutMs || 30000),
    });
    // Corps brut conservé (réponses MTOM : pièces jointes binaires), et sa lecture en texte
    const buffer = Buffer.from(await res.arrayBuffer());
    const text = buffer.toString('utf8');
    const durationMs = Date.now() - start;
    // Pas de corps dans les traces : il contient des données patient
    console.log(`[proxy] ${method} ${path} -> HTTP ${res.status} (${durationMs} ms)`);
    return { status: res.status, contentType: res.headers.get('content-type') || '', body: text, buffer, durationMs };
  }

  /** Renouvelle le jeton PSC et refait les token exchanges des API (jetons DMP, DESIR). */
  refresh(proxySessionId) {
    return this.#call('POST', '/refresh', proxySessionId);
  }

  /** Userinfo PSC ; en cas de 401 (access token expiré), /refresh puis nouvel essai. */
  async userinfo(proxySessionId) {
    let r = await this.#call('GET', '/userinfo', proxySessionId);
    if (r.status === 401) {
      const refresh = await this.refresh(proxySessionId);
      if (refresh.status === 200) r = await this.#call('GET', '/userinfo', proxySessionId);
    }
    if (r.status !== 200) {
      throw new ProxyError(`Userinfo refusée par le proxy (HTTP ${r.status})`, r);
    }
    return JSON.parse(r.body);
  }

  /**
   * Envoi d'une requête SOAP 1.2 vers une route /send/... du proxy. Filet de sécurité : en cas de 401 (jeton
   * d'API ou session expirés), /refresh puis un seul nouvel essai ; le rafraîchissement proactif de la
   * session nomade évite en principe ce cas.
   */
  async sendSoap(proxySessionId, path, xml, action) {
    const envoyer = () =>
      this.#call('POST', path, proxySessionId, {
        body: xml,
        headers: { 'Content-Type': `application/soap+xml;charset=UTF-8;action="${action}"` },
      });
    const r = await envoyer();
    if (r.status !== 401) return r;
    const refresh = await this.refresh(proxySessionId);
    if (refresh.status !== 200) return r;
    console.log(`[proxy] ${path} : 401, jetons renouvelés par /refresh, nouvel essai`);
    return { ...(await envoyer()), rafraichi: true };
  }

  /**
   * Access token PSC valide de la session (renouvelé par le proxy s'il expire bientôt), pour l'API
   * LPS MSSanté (XOAUTH2, sans token exchange). Le jeton reste sur ce serveur : ni journalisé, ni
   * persisté, ni transmis au navigateur ou au client lourd.
   * @returns {Promise<{accessToken: string, expiresIn: number}>}
   * @throws {ProxyError} status 401 : session PSC terminée (refresh token refusé)
   */
  async accessTokenPsc(proxySessionId) {
    const r = await this.#call('POST', '/psc/access-token', proxySessionId, { headers: { Accept: 'application/json' } });
    if (r.status !== 200) {
      throw new ProxyError(`Access token PSC refusé par le proxy (HTTP ${r.status})`, { status: r.status });
    }
    const { access_token: accessToken, expires_in: expiresIn } = JSON.parse(r.body);
    return { accessToken, expiresIn: Number(expiresIn) || 0 };
  }

  /** @param {(proxySessionId: string) => void} fn appelée à chaque fermeture d'une session du proxy */
  surDeconnexion(fn) {
    (this.ecouteursDeconnexion ||= []).push(fn);
  }

  async disconnect(proxySessionId) {
    for (const fn of this.ecouteursDeconnexion || []) {
      try {
        fn(proxySessionId);
      } catch (e) {
        console.warn('[proxy] écouteur de déconnexion :', e.message);
      }
    }
    try {
      await this.#call('DELETE', '/disconnect', proxySessionId);
    } catch (e) {
      console.warn('[proxy] /disconnect en échec :', e.message);
    }
  }
}

export class ProxyError extends Error {
  constructor(message, response) {
    super(message);
    this.response = response;
  }
}

export const randomToken = () => crypto.randomBytes(16).toString('hex');
