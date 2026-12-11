// Builds schemaorg-subset.json from the official vocabulary:
//   curl -o v.jsonld https://raw.githubusercontent.com/schemaorg/schemaorg/main/data/releases/29.4/schemaorg-current-https.jsonld
//   node tests/fixtures/schemaorg/build.mjs v.jsonld
// Keeps the types masterPress emits (and their ancestors), every property whose domain includes one of
// them, and each property's ranges, so tests can check graphs against schema.org without the network.
import { readFileSync, writeFileSync } from 'node:fs';

const USED = [
  'WebSite',
  'Organization',
  'Person',
  'ImageObject',
  'WebPage',
  'AboutPage',
  'ContactPage',
  'FAQPage',
  'ItemPage',
  'CollectionPage',
  'SearchResultsPage',
  'ProfilePage',
  'BreadcrumbList',
  'ListItem',
  'ItemList',
  'Article',
  'BlogPosting',
  'NewsArticle',
  'TechArticle',
  'Question',
  'Answer',
  'VideoObject',
  'SearchAction',
  'EntryPoint',
];
const src = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const strip = (id) => id.replace(/^schema:/, '');
const arr = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const types = {};
const props = {};
for (const n of src['@graph']) {
  const t = arr(n['@type']);
  if (t.includes('rdfs:Class'))
    types[strip(n['@id'])] = arr(n['rdfs:subClassOf']).map((x) => strip(x['@id']));
  if (t.includes('rdf:Property'))
    props[strip(n['@id'])] = {
      d: arr(n['schema:domainIncludes']).map((x) => strip(x['@id'])),
      r: arr(n['schema:rangeIncludes']).map((x) => strip(x['@id'])),
    };
}
const ancestors = (t, out = new Set()) => {
  if (out.has(t)) return out;
  out.add(t);
  for (const s of types[t] ?? []) ancestors(s, out);
  return out;
};
const keep = new Set();
for (const t of USED) {
  if (!types[t]) throw new Error(`unknown type ${t}`);
  for (const a of ancestors(t)) keep.add(a);
}
const outProps = {};
for (const [p, v] of Object.entries(props)) if (v.d.some((d) => keep.has(d))) outProps[p] = v;
// Range types (and their ancestors) too, so a value's type can be checked against a property's range.
const all = new Set(keep);
for (const v of Object.values(outProps))
  for (const r of v.r) if (types[r]) for (const a of ancestors(r)) all.add(a);
const outTypes = Object.fromEntries([...all].sort().map((t) => [t, types[t]]));
writeFileSync(
  new URL('./schemaorg-subset.json', import.meta.url),
  `${JSON.stringify({ source: 'schema.org 29.4 (schemaorg-current-https.jsonld)', types: outTypes, properties: outProps })}\n`,
);
console.log(Object.keys(outTypes).length, 'types', Object.keys(outProps).length, 'properties');
