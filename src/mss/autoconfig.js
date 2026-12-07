import dns from 'node:dns/promises';

/**
 * Autoconfiguration des serveurs d'une BAL MSSanté par le DNS (Référentiel #2, ECO.1.1.9, RFC 6186) :
 * enregistrements SRV _imap._tcp.<domaine> et _submission._tcp.<domaine> ; la priorité 10 désigne les
 * serveurs des BAL personnelles et organisationnelles (authentification PSC), la priorité 20 ceux des
 * BAL applicatives (certificat). Rien n'est configuré en dur.
 */
export const PRIORITE_BAL_PERSONNELLE = 10;

const cache = new Map(); // domaine -> { valeur, expire }

/**
 * @param {string} bal adresse de la BAL (seul son domaine sert)
 * @returns {Promise<{imap: {host, port}, smtp: {host, port}}>}
 */
export async function autoconfig(bal, { resolveSrv = dns.resolveSrv, priorite = PRIORITE_BAL_PERSONNELLE, now = Date.now } = {}) {
  const domaine = String(bal).split('@')[1]?.toLowerCase();
  if (!domaine) throw new Error(`Adresse de BAL invalide : ${bal}`);
  const c = cache.get(`${domaine}|${priorite}`);
  if (c && c.expire > now()) return c.valeur;
  const choisir = async (service) => {
    let srv;
    try {
      srv = await resolveSrv(`_${service}._tcp.${domaine}`);
    } catch (e) {
      throw new Error(`Autoconfiguration impossible : pas d'enregistrement SRV _${service}._tcp.${domaine} (${e.code || e.message})`);
    }
    const candidats = srv.filter((r) => r.priority === priorite).sort((a, b) => b.weight - a.weight);
    if (!candidats.length) throw new Error(`Autoconfiguration : aucun serveur ${service} de priorité ${priorite} pour ${domaine}`);
    return { host: candidats[0].name.replace(/\.$/, ''), port: candidats[0].port };
  };
  const valeur = { imap: await choisir('imap'), smtp: await choisir('submission') };
  cache.set(`${domaine}|${priorite}`, { valeur, expire: now() + 10 * 60000 });
  return valeur;
}

export function viderCacheAutoconfig() {
  cache.clear();
}
