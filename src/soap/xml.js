import { XMLParser } from 'fast-xml-parser';

/** Échappe une valeur pour l'insérer dans du XML (texte ou attribut). */
export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Horodatage ISO 8601 UTC avec millisecondes (2026-11-26T16:03:00.482Z). */
export const isoNow = (d = new Date()) => d.toISOString();

/** Horodatage HL7 AAAAMMJJhhmmss (UTC). */
export const hl7Now = (d = new Date()) => d.toISOString().replace(/[-:T]/g, '').slice(0, 14);

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  removeNSPrefix: true,
  // Garder les valeurs en texte : un NIR, un code ou un numéro de facturation perdraient leurs zéros
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
});

/**
 * Extrait l'enveloppe SOAP d'une réponse, y compris si elle arrive en multipart (MTOM).
 */
export function extractEnvelope(body) {
  const m = /<([\w.-]+:)?Envelope[\s\S]*<\/([\w.-]+:)?Envelope>/.exec(body || '');
  return m ? m[0] : null;
}

/** Analyse un document XML en objet JS (préfixes d'espaces de noms retirés). */
export function parseXml(xml) {
  return parser.parse(xml);
}

/** Premier nœud de nom local `name`, en profondeur. */
export function find(node, name) {
  if (node === null || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const n of node) {
      const r = find(n, name);
      if (r !== undefined) return r;
    }
    return undefined;
  }
  if (name in node) return node[name];
  for (const [k, v] of Object.entries(node)) {
    if (k.startsWith('@')) continue;
    const r = find(v, name);
    if (r !== undefined) return r;
  }
  return undefined;
}

/** Valeur sous forme de tableau (fast-xml-parser renvoie un objet seul ou un tableau). */
export const asArray = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

/** Texte d'un nœud (chaîne directe ou #text). */
export function text(node) {
  if (node === undefined || node === null) return '';
  if (typeof node !== 'object') return String(node);
  if (Array.isArray(node)) return node.map(text).join(' ');
  return node['#text'] !== undefined ? String(node['#text']) : '';
}

/** Détecte une SOAP Fault (SOAP 1.1 ou 1.2) et la résume. */
export function soapFault(doc) {
  const fault = find(doc, 'Fault');
  if (!fault) return null;
  const code = text(find(fault, 'Value')) || text(find(fault, 'faultcode'));
  const subcode = text(find(find(fault, 'Subcode') || {}, 'Value'));
  const reason = text(find(fault, 'Text')) || text(find(fault, 'faultstring'));
  const detail = find(fault, 'Detail') ?? find(fault, 'detail');
  return { code, subcode, reason, detail: detail ? JSON.stringify(detail, null, 2) : '' };
}

/** Indente un XML pour l'affichage (pas une mise en forme canonique). */
export function prettyXml(xml) {
  if (!xml) return '';
  const tokens = xml
    .replace(/>\s+</g, '><')
    .split(/(<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[^>]+>)/)
    .filter((t) => t.trim() !== '');
  const out = [];
  let depth = 0;
  const pad = () => '  '.repeat(Math.max(depth, 0));
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith('</')) {
      depth--;
      out.push(pad() + t);
    } else if (t.startsWith('<?') || t.startsWith('<!') || t.endsWith('/>')) {
      out.push(pad() + t);
    } else if (t.startsWith('<')) {
      const next = tokens[i + 1];
      const after = tokens[i + 2];
      if (next !== undefined && !next.startsWith('<') && after?.startsWith('</')) {
        out.push(pad() + t + next.trim() + after);
        i += 2;
      } else {
        out.push(pad() + t);
        depth++;
      }
    } else {
      out.push(pad() + t.trim());
    }
  }
  return out.join('\n');
}
