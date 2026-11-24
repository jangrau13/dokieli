/*!
Copyright 2012-2026 Sarven Capadisli <https://csarven.ca/>
Copyright 2023-2026 Virginia Balseiro <https://virginiabalseiro.com/>

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

// Typing a passage of a PDF: text the author highlights on a PDF's page is declared a thing of a class from the
// ontologies the document declares (dl#document-ontologies). The thing is written in the PDF's text (its collapsed
// details), in place, around the same words of the paragraph they were read from: a typed element with the class
// (typeof), a fragment of the document as its subject (about, also its id), the passage as its name (the ontology's
// own name property when it has one, else rdfs:label), and where it came from: the paragraph and the PDF's page
// (prov:wasDerivedFrom). The element declares its prefixes itself, so it reads the same wherever it is placed; the
// paragraph's text stays its literal through its content attribute. Details filled in later (the agent's formFor) are
// hidden data about the same subject in the document's embedded data (head script#meta-turtle); untyping a passage
// takes them out with it.

import { DOMParser as PMDOMParser, DOMSerializer } from "prosemirror-model";
import rdf from "rdf-ext";
import { Readable } from "readable-stream";
import Config from "../../config.js";
import { getRDFParser, getRDFSerializer, getGraphFromData, streamToString } from "../../graph.js";
import { setAcceptRDFTypes } from "../../fetcher.js";
import { slugify } from "../../util.js";
import { htmlEncode } from "../../utils/sanitization.js";
import { fragmentFromString } from "../../utils/html.js";
import { getItemURLs } from "./documentItems.js";
import { findPdfElements, usedIds } from "./pdfAssets.js";

const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const OWL = 'http://www.w3.org/2002/07/owl#';
const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const SCHEMA = 'http://schema.org/';
const DCTERMS = 'http://purl.org/dc/terms/';
const FOAF = 'http://xmlns.com/foaf/0.1/';
const VANN = 'http://purl.org/vocab/vann/';
export const PROV = 'http://www.w3.org/ns/prov#';

const LABELS = [`${RDFS}label`, `${SKOS}prefLabel`, `${SCHEMA}name`, `${DCTERMS}title`, `${FOAF}name`];
// Well known namespaces keep their usual prefixes
const KNOWN_PREFIXES = { rdfs: RDFS, prov: PROV, schema: SCHEMA, skos: SKOS, dcterms: DCTERMS, foaf: FOAF };

const attr = (value) => htmlEncode(String(value), { mode: 'attribute' });
const text = (value) => htmlEncode(String(value));

export const namespaceOf = (iri) => iri.replace(/[^#/]*$/, '');
export const localNameOf = (iri) => iri.slice(namespaceOf(iri).length);
const words = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();

// ---- the classes of the document's ontologies -------------------------------------------------------------------

// An ontology document's statements and the prefixes it declares (Turtle's @prefix, an RDFa prefix, a JSON-LD context)
export async function parseOntology(data, contentType, url) {
  const parser = getRDFParser(url, contentType);
  const stream = parser.import(Readable.from([data]), { baseIRI: url });
  const quads = [];
  const prefixes = {};
  await new Promise((resolve, reject) => {
    stream.on('prefix', (prefix, ns) => { prefixes[prefix] = typeof ns === 'string' ? ns : ns.value; });
    stream.on('data', (q) => quads.push(q));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return { quads, prefixes };
}

// Reads an ontology from where the document links it, as any RDF document is read
export async function loadOntology(url) {
  const response = await Config.Storage.get(url, { 'Accept': setAcceptRDFTypes() });
  const contentType = (response.headers.get('Content-Type') || 'text/turtle').split(';')[0].trim().toLowerCase();
  return parseOntology(await response.text(), contentType, url);
}

function index(quads) {
  const bySubject = new Map();
  for (const q of quads) {
    if (!bySubject.has(q.subject.value)) bySubject.set(q.subject.value, []);
    bySubject.get(q.subject.value).push(q);
  }
  const objects = (s, p) => (bySubject.get(s) || []).filter(q => q.predicate.value === p).map(q => q.object);
  const subjects = (p, o) => quads.filter(q => q.predicate.value === p && (o === undefined || q.object.value === o)).map(q => q.subject);
  return { objects, subjects };
}

function labelOf(g, iri, language) {
  for (const p of [`${RDFS}label`, `${SKOS}prefLabel`, `${SCHEMA}name`, `${DCTERMS}title`]) {
    const values = g.objects(iri, p).filter(o => o.termType === 'Literal');
    const chosen = values.find(o => o.language === language) || values.find(o => !o.language || o.language === 'en') || values[0];
    if (chosen) return chosen.value;
  }
  return undefined;
}

// The prefix a namespace is written with: the ontology's preferred one, its document's own, a well known one, else
// one made from the namespace's last word
export function prefixFor(namespace, { preferred = {}, declared = {} } = {}) {
  const find = (map) => Object.entries(map).find(([p, ns]) => ns === namespace && /^[A-Za-z][\w-]*$/.test(p))?.[0];
  const known = Object.entries(Config.ns || {}).find(([, ns]) => typeof ns === 'function' && ns('').value === namespace)?.[0];
  return find(preferred) || find(declared) || find(KNOWN_PREFIXES) || known ||
    (namespace.replace(/[#/]+$/, '').split(/[/#:.]/).filter(Boolean).pop() || 'ns').toLowerCase().replace(/[^a-z0-9]+/g, '').replace(/^[^a-z]+/, '') || 'ns';
}

// The classes an ontology declares, each with its label, its comment, the ontology's name, its namespace's prefix,
// and the property its things are named by: the ontology's own property below a label (rdfs:subPropertyOf) that the
// class or a class above it asks (a restriction or a domain), or that names anything; else rdfs:label
export function classesOfOntology({ quads, prefixes = {} }, url, { language = 'en' } = {}) {
  const g = index(quads);
  const named = (t) => t.termType === 'NamedNode';

  const ontology = g.subjects(`${RDF}type`, `${OWL}Ontology`).find(named);
  const ontologyTitle = (ontology && labelOf(g, ontology.value, language)) || url;
  const preferred = {};
  if (ontology) {
    const p = g.objects(ontology.value, `${VANN}preferredNamespacePrefix`)[0]?.value;
    const ns = g.objects(ontology.value, `${VANN}preferredNamespaceUri`)[0]?.value;
    if (p && ns) preferred[p] = ns;
  }

  const classes = new Set([
    ...g.subjects(`${RDF}type`, `${OWL}Class`), ...g.subjects(`${RDF}type`, `${RDFS}Class`), ...g.subjects(`${RDFS}subClassOf`)
  ].filter(named).map(t => t.value));

  const supers = (c) => {
    const out = [c];
    for (let i = 0; i < out.length; i++) {
      for (const s of g.objects(out[i], `${RDFS}subClassOf`)) if (named(s) && !out.includes(s.value)) out.push(s.value);
    }
    return out;
  };
  const restricted = (c) => supers(c).flatMap(s => g.objects(s, `${RDFS}subClassOf`))
    .flatMap(r => g.objects(r.value, `${OWL}onProperty`)).map(p => p.value);

  // Properties below a label, however far
  const nameProperties = [];
  const queue = [...LABELS];
  while (queue.length) {
    const p = queue.shift();
    for (const s of g.subjects(`${RDFS}subPropertyOf`, p)) {
      if (named(s) && !nameProperties.includes(s.value) && !LABELS.includes(s.value)) { nameProperties.push(s.value); queue.push(s.value); }
    }
  }

  const nameProperty = (c) => {
    const above = supers(c);
    const asked = restricted(c);
    const fits = nameProperties.filter(p => asked.includes(p) || g.objects(p, `${RDFS}domain`).some(d => above.includes(d.value)));
    const open = nameProperties.filter(p => !g.objects(p, `${RDFS}domain`).length);
    return fits[0] || open[0] || `${RDFS}label`;
  };

  const term = (iri) => {
    const namespace = namespaceOf(iri);
    return { iri, namespace, prefix: prefixFor(namespace, { preferred, declared: prefixes }) };
  };

  return [...classes].map(iri => ({
    ...term(iri),
    label: labelOf(g, iri, language) || words(localNameOf(iri)) || iri,
    comment: g.objects(iri, `${RDFS}comment`)[0]?.value || '',
    ontology: { url, title: ontologyTitle },
    nameProperty: term(nameProperty(iri))
  })).sort((a, b) => a.label.localeCompare(b.label));
}

const ontologyCache = new Map();

// The classes of every ontology the document declares; an ontology that cannot be read is left out (and said)
export async function documentClasses(view, { load = loadOntology, language = (Config.User?.UI?.Language || 'en').split('-')[0] } = {}) {
  const urls = getItemURLs('ontologies', view);
  const classes = [];
  const failed = [];
  for (const url of urls) {
    try {
      if (!ontologyCache.has(url) || load !== loadOntology) ontologyCache.set(url, load(url));
      classes.push(...classesOfOntology(await ontologyCache.get(url), url, { language }));
    }
    catch (error) {
      ontologyCache.delete(url);
      failed.push({ url, error });
    }
  }
  return { classes, failed, ontologies: urls };
}

// Classes whose label, name or ontology holds every word of the query; labels that start with it first
export function searchClasses(classes, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return classes;
  const terms = q.split(/\s+/);
  const hay = (c) => `${c.label} ${localNameOf(c.iri)} ${c.ontology.title} ${c.prefix}`.toLowerCase();
  return classes
    .filter(c => terms.every(t => hay(c).includes(t)))
    .sort((a, b) => Number(!a.label.toLowerCase().startsWith(q)) - Number(!b.label.toLowerCase().startsWith(q)) || a.label.localeCompare(b.label));
}

// ---- from a selection on a PDF's page to a paragraph of its text --------------------------------------------------

// The text without white space (and soft hyphens), and for each of its characters where it is in the text
export function compact(s) {
  let out = '';
  const map = [];
  for (let i = 0; i < s.length; i++) {
    if (/\s|­/.test(s[i])) continue;
    out += s[i];
    map.push(i);
  }
  return { text: out, map };
}

// A selection's text as it may stand in a paragraph: as selected, and with a word broken at a line's end joined
const variants = (selected) => {
  const c = compact(selected).text;
  const joined = c.replace(/(\p{L})-(\p{Ll})/gu, '$1$2');
  return joined === c ? [c] : [c, joined];
};

const commonSuffix = (a, b) => {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
};

// The paragraphs of a PDF element as its text holds them: subject, page, text
export function pdfParagraphs(figure) {
  return [...figure.querySelectorAll('[typeof~="doco:Paragraph"][about]')].map((p) => {
    const content = p.querySelector('[property~="c4o:hasContent"]');
    return {
      about: p.getAttribute('about'),
      page: Number(p.querySelector('[property~="prism:startingPage"]')?.getAttribute('content')) || 1,
      text: content?.getAttribute('content') ?? content?.textContent ?? ''
    };
  });
}

// The paragraph a selection on page `page` is in, and where in its text: { paragraph, start, end }, or { error }:
// 'several-paragraphs' when it runs over more than one, 'not-found' when its words are in none. The text is compared
// without white space, and a word broken at a line's end may be joined; text before the selection on the page picks
// among several places with the same words.
export function matchSelection(paragraphs, { page, selected, before = '' }) {
  if (!compact(selected).text) return { error: 'not-found' };
  // A paragraph is on the pages from the one it starts on to the one the next starts on
  const onPage = paragraphs.map((p, i) => ({ p, i })).filter(({ p, i }) => {
    const next = paragraphs[i + 1];
    return p.page <= page && (!next || next.page >= page);
  });
  const context = compact(before).text;
  const hits = [];
  for (const { p, i } of onPage) {
    const { text: ptext, map } = compact(p.text);
    for (const v of variants(selected)) {
      for (let at = ptext.indexOf(v); at !== -1; at = ptext.indexOf(v, at + 1)) {
        const earlier = paragraphs.slice(Math.max(0, i - 1), i).map(x => compact(x.text).text).join('') + ptext.slice(0, at);
        hits.push({ paragraph: p, start: map[at], end: map[at + v.length - 1] + 1, score: commonSuffix(earlier, context) });
      }
    }
  }
  if (hits.length) {
    hits.sort((a, b) => b.score - a.score);
    const { paragraph, start, end } = hits[0];
    return { paragraph, start, end };
  }
  // Over the end of one paragraph into the next
  for (let k = 0; k + 1 < onPage.length; k++) {
    const joined = onPage.slice(k).map(({ p }) => compact(p.text).text).join('');
    if (variants(selected).some(v => joined.includes(v))) return { error: 'several-paragraphs' };
  }
  return { error: 'not-found' };
}

// ---- the typed element ------------------------------------------------------------------------------------------

export const curie = ({ iri, prefix, namespace }) => {
  const local = iri.slice(namespace.length);
  return /^[A-Za-z_][\w.-]*$/.test(local) ? `${prefix}:${local}` : iri;
};

// The typed element: wherever it is placed, it states the thing (subject `#id`) of the class, named `name`, derived
// from the paragraph and from the PDF's page (document-relative addresses). Its statements are on the two elements
// that hold the words, so that they are kept wherever dokieli keeps text: the thing's type and the paragraph on the
// outer one, its name and the page on the inner one (each naming the thing again, as a link's object is the subject
// of what is inside it).
export function typedThingHTML({ id, type, name, paragraph, page }) {
  const declared = new Map();
  [type, type.nameProperty, { namespace: PROV, prefix: 'prov' }].forEach(({ namespace, prefix }) => {
    if (!declared.has(prefix)) declared.set(prefix, namespace);
  });
  const prefix = [...declared].map(([p, ns]) => `${p}: ${ns}`).join(' ');
  return `<span about="#${attr(id)}" class="pdf-typed" id="${attr(id)}" prefix="${attr(prefix)}" rel="prov:wasDerivedFrom" resource="${attr(paragraph)}" typeof="${attr(curie(type))}">` +
    `<span about="#${attr(id)}" property="${attr(curie(type.nameProperty))}" rel="prov:wasDerivedFrom" resource="${attr(page)}">${text(name)}</span></span>`;
}

// An id for a thing named `name`, not used in the document
export function freeThingId(doc, name) {
  const ids = usedIds(doc);
  doc.descendants((node) => {
    const about = node.attrs?.originalAttributes?.about || node.attrs?.originalAttributes?.resource;
    if (about?.startsWith('#')) ids.add(about.slice(1));
  });
  const base = slugify(name, 60) || 'thing';
  const start = /^[a-z]/.test(base) ? base : `thing-${base}`;
  let id = start;
  for (let n = 2; ids.has(id); n++) id = `${start}-${n}`;
  return id;
}

// The paragraph node of the document whose subject is `about`, and where it is
function findParagraph(doc, about) {
  let found = null;
  doc.descendants((node, pos) => {
    if (found) return false;
    if (node.type.name === 'p' && node.attrs.originalAttributes?.about === about) {
      found = { node, pos };
      return false;
    }
  });
  return found;
}

const serialize = (schema, node) => DOMSerializer.fromSchema(schema).serializeNode(node, { document });

function replaceParagraph(view, { pos, node }, element) {
  const wrapper = document.createElement('div');
  wrapper.appendChild(element);
  const parsed = PMDOMParser.fromSchema(view.state.schema).parseSlice(wrapper).content.firstChild;
  view.dispatch(view.state.tr.replaceWith(pos, pos + node.nodeSize, parsed));
}

// A DOM range over characters start..end of an element's text
export function textRange(element, start, end) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let offset = 0;
  let begun = false;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const length = n.data.length;
    if (!begun && start <= offset + length) { range.setStart(n, start - offset); begun = true; }
    if (begun && end <= offset + length) { range.setEnd(n, end - offset); return range; }
    offset += length;
  }
  return null;
}

// Wraps characters start..end of a PDF paragraph's text in a typed element; the thing's id. Refused (error.reason)
// when the words are typed already, in part or whole.
export function typePassage(view, { paragraph, start, end, type, pdfHref }) {
  const found = findParagraph(view.state.doc, paragraph.about);
  if (!found) throw Object.assign(new Error('the paragraph is not in the document'), { reason: 'not-found' });

  const p = serialize(view.state.schema, found.node);
  const content = p.querySelector('[property~="c4o:hasContent"]');
  const full = content.getAttribute('content') ?? content.textContent;

  // The passage without the white space around it
  while (start < end && /\s/.test(full[start])) start++;
  while (end > start && /\s/.test(full[end - 1])) end--;
  if (start >= end) throw Object.assign(new Error('nothing selected'), { reason: 'not-found' });

  const range = textRange(content, start, end);
  if (!range || [...content.querySelectorAll('.pdf-typed')].some(t => range.intersectsNode(t))) {
    throw Object.assign(new Error('these words are typed already'), { reason: 'typed' });
  }

  const name = full.slice(start, end);
  const id = freeThingId(view.state.doc, name);
  const typed = fragmentFromString(typedThingHTML({ id, type, name, paragraph: paragraph.about, page: `${pdfHref}#page=${paragraph.page}` })).firstElementChild;
  range.deleteContents();
  range.insertNode(typed);
  // The paragraph's text stays its literal, whatever is marked up in it
  content.setAttribute('content', full);

  replaceParagraph(view, found, p);
  return id;
}

// The typed passages of the document: id, subject, class (address), name, the paragraph it is in, and where it is
export function findTypedThings(doc) {
  const found = [];
  let paragraph = null;
  doc.descendants((node, pos) => {
    const a = node.attrs?.originalAttributes || {};
    if (node.type.name === 'p' && a.typeof?.split(/\s+/).includes('doco:Paragraph')) paragraph = a.about;
    if (node.type.name === 'inlineSpan' && (a.class || '').split(/\s+/).includes('pdf-typed') && a.id) {
      const prefixes = Object.fromEntries((a.prefix || '').trim().split(/\s+/).reduce((out, token, i, all) => (token.endsWith(':') ? [...out, [token.slice(0, -1), all[i + 1]]] : out), []));
      const expand = (c) => { const m = /^([\w-]+):(.*)$/.exec(c || ''); return m && prefixes[m[1]] ? prefixes[m[1]] + m[2] : c; };
      found.push({ id: a.id, typeIRI: expand(a.typeof), typeCurie: a.typeof, name: node.textContent, paragraph, pos, node });
      return false;
    }
  });
  return found;
}

// Takes the typing off a passage: its words stay as they were in the paragraph
export function untypePassage(view, id) {
  const thing = findTypedThings(view.state.doc).find(t => t.id === id);
  if (!thing) return false;
  const found = findParagraph(view.state.doc, thing.paragraph);
  const p = serialize(view.state.schema, found.node);
  const typed = [...p.querySelectorAll('.pdf-typed')].find(e => e.id === id);
  typed.replaceWith(document.createTextNode(typed.textContent));
  const content = p.querySelector('[property~="c4o:hasContent"]');
  if (!content.querySelector('.pdf-typed')) content.removeAttribute('content');
  content.normalize();
  replaceParagraph(view, found, p);
  return true;
}

// The PDF element a typed passage is in: { id, href }
export function pdfOfThing(doc, id) {
  return findPdfElements(doc).find(({ node }) => {
    let has = false;
    node.descendants((n) => { if (n.attrs?.originalAttributes?.id === id) has = true; return !has; });
    return has;
  });
}

// ---- hidden details: the document's embedded data ---------------------------------------------------------------

const embedded = () => document.querySelector('head script#meta-turtle');

function embeddedTurtle() {
  const s = embedded();
  if (!s) return '';
  return (s.textContent || '').split(/\r\n|\r|\n/)
    .filter(l => l.trim() !== `#${Config.CDATAStart}` && l.trim() !== `#${Config.CDATAEnd}`).join('\n').trim();
}

async function embeddedQuads(base) {
  const turtle = embeddedTurtle();
  if (!turtle) return [];
  const g = await getGraphFromData(turtle, { contentType: 'text/turtle', subjectURI: base });
  return [...g.dataset];
}

async function setEmbeddedQuads(quads, base) {
  if (!quads.length) {
    embedded()?.remove();
    return;
  }
  const turtle = await streamToString(getRDFSerializer('text/turtle').import(Readable.from(quads), { compact: true, prettyPrint: true }));
  let s = embedded();
  if (!s) {
    s = document.createElement('script');
    s.id = 'meta-turtle';
    s.title = 'Turtle';
    s.type = 'text/turtle';
    document.head.appendChild(s);
  }
  s.textContent = `#${Config.CDATAStart}\n${turtle.trim()}\n#${Config.CDATAEnd}`;
}

// The statements about a thing in the embedded data: its own, those of the things made for its details
// (`thing`-…, what it links to) and of the statements that say where a value came from (rdf:subject the thing)
export function detailsOf(quads, thing) {
  const made = new Set(quads.filter(q => q.subject.value === thing && q.object.value.startsWith(`${thing}-`)).map(q => q.object.value));
  quads.filter(q => q.predicate.value === `${RDF}subject` && q.object.value === thing && q.subject.value.startsWith(`${thing}-`)).forEach(q => made.add(q.subject.value));
  return quads.filter(q => q.subject.value === thing || made.has(q.subject.value));
}

export async function hiddenDetails(thing, base = Config.DocumentURL) {
  return detailsOf(await embeddedQuads(base), thing);
}

export async function removeHiddenDetails(thing, base = Config.DocumentURL) {
  const quads = await embeddedQuads(base);
  const gone = new Set(detailsOf(quads, thing));
  if (!gone.size) return 0;
  await setEmbeddedQuads(quads.filter(q => !gone.has(q)), base);
  return gone.size;
}

// Adds statements to the embedded data (those it holds already once)
export async function addHiddenDetails(added, base = Config.DocumentURL) {
  const quads = await embeddedQuads(base);
  const dataset = rdf.dataset(quads);
  added.forEach(q => dataset.add(q));
  await setEmbeddedQuads([...dataset], base);
}

// Restores the embedded data as it was (a write that could not be saved)
export function embeddedSnapshot() {
  const s = embedded();
  const copy = s ? s.cloneNode(true) : null;
  return () => {
    embedded()?.remove();
    if (copy) document.head.appendChild(copy);
  };
}

// The statements of the answers to the agent's form by the plan the surface carries (the agent server's planQuads):
// the thing with each field's checked values, a value left as it was read stated as derived from its source
export function planQuads(plan, values, form) {
  const { namedNode, literal, quad } = rdf;
  const s = namedNode(plan.thing);
  const out = [quad(s, namedNode(`${RDF}type`), namedNode(plan.type)), quad(s, namedNode(`${DCTERMS}conformsTo`), namedNode(form))];
  const textOf = (dt, v) => {
    const t = typeof v === 'boolean' ? String(v) : String(v).trim();
    return !dt || dt === 'http://www.w3.org/2001/XMLSchema#string' ? literal(t) : literal(t, namedNode(dt));
  };
  for (const f of plan.fields) {
    const v = values[f.key];
    const given = (Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v])
      .filter(x => x !== '' && x !== null && x !== undefined && !f.stated?.includes(String(x).trim()));
    if (!given.length) continue;
    const p = namedNode(f.path);
    const objects = f.as === 'made' ? [namedNode(f.made.thing)]
      : f.as === 'thing' ? given.map(x => namedNode(String(x).trim())) : given.map(x => textOf(f.datatype, x));
    if (f.made) out.push(quad(objects[0], namedNode(`${RDF}type`), namedNode(f.made.type)), quad(objects[0], namedNode(f.made.path), textOf(f.made.datatype, given[0])));
    objects.forEach(o => out.push(quad(s, p, o)));
    if (f.source && f.statement && f.prefilled !== undefined && JSON.stringify(v) === JSON.stringify(f.prefilled)) {
      objects.forEach((o, i) => {
        const st = namedNode(i ? `${f.statement}-${i + 1}` : f.statement);
        out.push(quad(st, namedNode(`${RDF}type`), namedNode(`${RDF}Statement`)), quad(st, namedNode(`${RDF}subject`), s), quad(st, namedNode(`${RDF}predicate`), p),
          quad(st, namedNode(`${RDF}object`), o), quad(st, namedNode(`${PROV}wasDerivedFrom`), namedNode(f.source)));
      });
    }
  }
  return out;
}

// The request to the agent for a typed passage's details, in the author's words
export function fillInDetailsPrompt({ name, thing, typeLabel, pdfTitle }) {
  return `Fill in the details of “${name}” (${thing}), a ${typeLabel}, from what the PDF “${pdfTitle}” in this document says: show me the form for it with the values you find there filled in, each with the part of the PDF it comes from, so that I can check them.`;
}
