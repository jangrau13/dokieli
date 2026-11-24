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

// Typing a passage of a PDF (pdfTyping.js, pdfViewer.js): the classes of the document's ontologies (SDMOnto), a
// selection on a PDF's page found in its paragraphs, the typed element in the PDF's text and its statements (parsed
// back as RDFa, as dokieli and the agent's HTML→RDF read them), kept on save, taken off again with the details kept
// about the thing, and the agent's answers written by the browser into a document the agent's server does not keep.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@dokieli/notifications', async (importOriginal) => ({ ...(await importOriginal()), discoverInbox: vi.fn(), postNotification: vi.fn() }));
vi.mock('../../src/consent.js', async (importOriginal) => ({ ...(await importOriginal()), requestOriginConsent: vi.fn() }));
vi.mock('../../src/sync.js', async (importOriginal) => ({ ...(await importOriginal()), markLocalSnapshotPublished: vi.fn(async () => {}) }));

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import rdf from 'rdf-ext';
import { RdfaParser } from 'rdfa-streaming-parser';
import { DOMParser as PMDOMParser } from 'prosemirror-model';
import { EditorState } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { history } from 'prosemirror-history';
import { discoverInbox, postNotification } from '@dokieli/notifications';
import { requestOriginConsent } from '../../src/consent.js';
import Config from '../../src/config.js';
import { createAgentHTML, createOntologiesHTML, getDocument } from '../../src/doc.js';
import { schema } from '../../src/editor/schema/base.js';
import { documentItemsToolsPlugin } from '../../src/editor/plugins/documentItemsTools.js';
import { pdfElementHTML } from '../../src/editor/utils/pdfAssets.js';
import {
  parseOntology, classesOfOntology, searchClasses, matchSelection, pdfParagraphs, typedThingHTML, typePassage, untypePassage,
  findTypedThings, hiddenDetails, addHiddenDetails, planQuads, fillInDetailsPrompt, documentClasses
} from '../../src/editor/utils/pdfTyping.js';
import { PdfViewer, untype, closeTypingPopover } from '../../src/editor/utils/pdfViewer.js';
import { sendAgentEvent } from '../../src/agent.js';

const BASE = 'https://example.org/article';
const ONTOLOGY = 'https://agent.example/ontologies/sdmonto.ttl';
const SDM = 'https://jangrau13.github.io/sdmonto#';
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RDFS = 'http://www.w3.org/2000/01/rdf-schema#';
const PROV = 'http://www.w3.org/ns/prov#';
const C4O = 'http://purl.org/spar/c4o/';
const SDMONTO_TTL = readFileSync(resolve(process.cwd(), 'tests/unit/fixtures/sdmonto.ttl'), 'utf8');
const PREFIX = ['schema', 'dcterms'].map(p => `${p}: ${Config.ns[p]('').value}`).join(' ');

const PARAGRAPH = 'The deer population was 1200 animals at the start, and it never fell below zero.';
const STRUCTURE = {
  title: 'A Small Paper About Deer',
  pageCount: 2,
  sections: [
    { title: '1 Introduction', paragraphs: [{ text: 'Deer live in forests.', page: 1 }, { text: 'A model helps people reason about deer.', page: 1 }] },
    { title: '2 Results', paragraphs: [{ text: PARAGRAPH, page: 2 }, { text: 'The deer population grew each year.', page: 2 }] }
  ]
};
const pdfHTML = () => pdfElementHTML({ id: 'pdf-paper', href: 'paper.pdf', ...STRUCTURE });

let sdmClasses;
async function sdm() {
  sdmClasses ??= classesOfOntology(await parseOntology(SDMONTO_TTL, 'text/turtle', ONTOLOGY), ONTOLOGY);
  return sdmClasses;
}
const stock = async () => (await sdm()).find(c => c.iri === `${SDM}Stock`);

function parseRDFa(html) {
  return new Promise((resolve, reject) => {
    const quads = [];
    const parser = new RdfaParser({ baseIRI: BASE, contentType: 'text/html' });
    parser.on('data', q => quads.push([q.subject.value, q.predicate.value, q.object.value]));
    parser.on('error', reject);
    parser.on('end', () => resolve(quads));
    parser.write(html);
    parser.end();
  });
}
const objects = (quads, s, p) => quads.filter(([qs, qp]) => qs === s && qp === p).map(([, , o]) => o);

function stubLayout() {
  const RangePrototype = document.createRange().constructor.prototype;
  const rect = { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
  RangePrototype.getClientRects = () => [];
  RangePrototype.getBoundingClientRect = () => rect;
  document.elementFromPoint = () => null;
}

function mountEditor(html) {
  stubLayout();
  document.head.querySelector('script#meta-turtle')?.remove();
  document.body.setAttribute('about', '');
  document.body.setAttribute('prefix', PREFIX);
  document.body.innerHTML = '<main><article></article></main>';
  const container = document.createElement('div');
  container.innerHTML = html;
  const state = EditorState.create({ doc: PMDOMParser.fromSchema(schema).parse(container), plugins: [history(), documentItemsToolsPlugin] });
  return new EditorView(document.querySelector('article'), { state });
}

const savedDocument = () => getDocument(document.documentElement, { ...Config.DOMProcessing, format: true, sanitize: true, normalize: true });
const paragraphsOf = () => pdfParagraphs(document.querySelector('figure.pdf'));

describe('the classes of the document’s ontologies', () => {
  it('reads SDMOnto’s classes, their labels, the ontology’s name, its own prefix and its name property', async () => {
    const classes = await sdm();
    const s = classes.find(c => c.iri === `${SDM}Stock`);
    expect(s.label).toBe('Stock');
    expect(s.comment).toMatch(/Stores an amount/);
    expect(s.ontology).toEqual({ url: ONTOLOGY, title: 'SDMOnto (System Dynamics Model Ontology), rebuilt' });
    // (the prefix the ontology's document declares for its namespace)
    expect(s.prefix).toBe('sdm');
    // (hasName is SDMOnto's own label, which Primitive, a class above Stock, asks for)
    expect(s.nameProperty).toEqual({ iri: `${SDM}hasName`, namespace: SDM, prefix: 'sdm' });
    expect(classes.map(c => c.label)).toEqual(expect.arrayContaining(['Flow', 'Model', 'Variable', 'Converter', 'Expression']));
    expect(classes.every(c => !c.iri.startsWith('_:'))).toBe(true);
  });

  it('finds classes by label, those that start with the words first', async () => {
    const classes = await sdm();
    expect(searchClasses(classes, 'sto')[0].label).toBe('Stock');
    expect(searchClasses(classes, 'flow').map(c => c.label)).toEqual(['Flow']);
    expect(searchClasses(classes, 'sdmonto').length).toBe(classes.length);
    expect(searchClasses(classes, 'nothing like this')).toEqual([]);
  });

  it('names the things of an ontology without a name property of its own by rdfs:label, and makes a prefix when none is declared', async () => {
    const ttl = `<https://example.org/zoo#Animal> a <http://www.w3.org/2002/07/owl#Class> ; <${RDFS}label> "Animal"@en, "Tier"@de .`;
    const [animal] = classesOfOntology(await parseOntology(ttl, 'text/turtle', 'https://example.org/zoo'), 'https://example.org/zoo', { language: 'de' });
    expect(animal.label).toBe('Tier');
    expect(animal.prefix).toBe('zoo');
    expect(animal.nameProperty).toEqual({ iri: `${RDFS}label`, namespace: RDFS, prefix: 'rdfs' });
  });

  it('loads the ontologies the document declares, and says which could not be read', async () => {
    const view = mountEditor(createOntologiesHTML([ONTOLOGY, 'https://broken.example/onto.ttl']));
    const load = vi.fn(async (url) => {
      if (url === ONTOLOGY) return parseOntology(SDMONTO_TTL, 'text/turtle', url);
      throw new Error('404');
    });
    const { classes, failed } = await documentClasses(view, { load });
    expect(classes.some(c => c.iri === `${SDM}Stock`)).toBe(true);
    expect(failed.map(f => f.url)).toEqual(['https://broken.example/onto.ttl']);
  });
});

describe('a selection on a PDF’s page in its paragraphs', () => {
  const paragraphs = [
    { about: '#p1', page: 1, text: 'Deer live in forests.' },
    { about: '#p2', page: 1, text: 'A model helps people reason about deer.' },
    { about: '#p3', page: 2, text: PARAGRAPH },
    { about: '#p4', page: 2, text: 'The deer population grew each year.' }
  ];

  it('finds the words in the paragraph on the page, white space aside', () => {
    expect(matchSelection(paragraphs, { page: 2, selected: 'deer\n population' })).toMatchObject({ paragraph: paragraphs[2], start: 4, end: 19 });
    expect(PARAGRAPH.slice(4, 19)).toBe('deer population');
  });

  it('joins a word broken at the end of a line', () => {
    const m = matchSelection(paragraphs, { page: 2, selected: 'deer popu-\nlation was' });
    expect(PARAGRAPH.slice(m.start, m.end)).toBe('deer population was');
  });

  it('picks among the same words by the text before them on the page', () => {
    const first = matchSelection(paragraphs, { page: 2, selected: 'deer population', before: '2 Results The' });
    expect(first.paragraph.about).toBe('#p3');
    const second = matchSelection(paragraphs, { page: 2, selected: 'deer population', before: `${PARAGRAPH} The` });
    expect(second.paragraph.about).toBe('#p4');
  });

  it('looks only at the paragraphs on that page', () => {
    expect(matchSelection(paragraphs, { page: 1, selected: 'deer population' })).toEqual({ error: 'not-found' });
  });

  it('refuses a selection over two paragraphs, and words that are not in the text', () => {
    expect(matchSelection(paragraphs, { page: 2, selected: 'below zero. The deer' })).toEqual({ error: 'several-paragraphs' });
    expect(matchSelection(paragraphs, { page: 2, selected: 'wolves' })).toEqual({ error: 'not-found' });
    expect(matchSelection(paragraphs, { page: 2, selected: '  ' })).toEqual({ error: 'not-found' });
  });
});

describe('a typed passage in the PDF’s text', () => {
  beforeEach(() => {
    Config.DocumentURL = BASE;
    closeTypingPopover();
  });

  it('wraps the words in place, as a thing of the class, named by them, derived from the paragraph and the page', async () => {
    const view = mountEditor(`<h1>A Paper</h1>${pdfHTML()}`);
    const p3 = paragraphsOf()[2];
    const m = matchSelection(paragraphsOf(), { page: 2, selected: 'deer population' });
    const id = typePassage(view, { ...m, type: await stock(), pdfHref: 'paper.pdf' });
    expect(id).toBe('deer-population');

    const typed = document.querySelector('figure.pdf .pdf-typed');
    expect(typed.outerHTML).toBe(typedThingHTML({ id, type: await stock(), name: 'deer population', paragraph: p3.about, page: 'paper.pdf#page=2' }));
    expect(typed.outerHTML).toBe('<span about="#deer-population" class="pdf-typed" id="deer-population" prefix="sdm: https://jangrau13.github.io/sdmonto# prov: http://www.w3.org/ns/prov#" rel="prov:wasDerivedFrom" resource="#pdf-paper-p3" typeof="sdm:Stock"><span about="#deer-population" property="sdm:hasName" rel="prov:wasDerivedFrom" resource="paper.pdf#page=2">deer population</span></span>');
    // (the paragraph reads as before)
    const shown = typed.closest('p').cloneNode(true);
    shown.querySelectorAll('.do').forEach(n => n.remove());
    expect(shown.textContent.startsWith(PARAGRAPH)).toBe(true);
    // (the label of its type, as dokieli's interface beside it)
    expect(typed.nextElementSibling.matches('button.do.pdf-typed-label')).toBe(true);

    const quads = await parseRDFa(savedDocument());
    const thing = `${BASE}#deer-population`;
    expect(objects(quads, thing, `${RDF}type`)).toEqual([`${SDM}Stock`]);
    expect(objects(quads, thing, `${SDM}hasName`)).toEqual(['deer population']);
    expect(objects(quads, thing, `${PROV}wasDerivedFrom`).sort()).toEqual([`${BASE}#pdf-paper-p3`, 'https://example.org/paper.pdf#page=2'].sort());
    expect(objects(quads, `${BASE}#pdf-paper-p3`, `${C4O}hasContent`)).toEqual([PARAGRAPH]);
    expect(findTypedThings(view.state.doc).map(t => [t.id, t.typeIRI, t.name, t.paragraph])).toEqual([['deer-population', `${SDM}Stock`, 'deer population', '#pdf-paper-p3']]);
  });

  it('keeps the markup on save, sanitised, and reads the same statements when the saved document is opened again', async () => {
    const view = mountEditor(`<h1>A Paper</h1>${pdfHTML()}`);
    typePassage(view, { ...matchSelection(paragraphsOf(), { page: 2, selected: 'deer population' }), type: await stock(), pdfHref: 'paper.pdf' });
    const saved = savedDocument();
    expect(saved).toContain('typeof="sdm:Stock"');
    expect(saved).toContain('prefix="sdm: https://jangrau13.github.io/sdmonto# prov: http://www.w3.org/ns/prov#"');
    expect(saved).toContain('rel="prov:wasDerivedFrom" resource="#pdf-paper-p3" typeof="sdm:Stock"');
    expect(saved).toContain('property="sdm:hasName" rel="prov:wasDerivedFrom" resource="paper.pdf#page=2">deer population</span>');
    expect(saved).toContain(`content="${PARAGRAPH}" property="c4o:hasContent"`);
    // (dokieli's interface is not saved: the viewer, the label of the type)
    expect(saved).not.toContain('pdf-viewer');
    expect(saved).not.toContain('pdf-typed-label');

    const again = mountEditor(new DOMParser().parseFromString(saved, 'text/html').querySelector('article').innerHTML);
    expect(findTypedThings(again.state.doc).map(t => t.id)).toEqual(['deer-population']);
    expect(await parseRDFa(savedDocument())).toEqual(await parseRDFa(saved));
  });

  it('gives a second thing of the same name its own id, and refuses words typed already', async () => {
    const view = mountEditor(`<h1>A Paper</h1>${pdfHTML()}`);
    const type = await stock();
    typePassage(view, { ...matchSelection(paragraphsOf(), { page: 2, selected: 'deer population', before: '2 Results The' }), type, pdfHref: 'paper.pdf' });
    const second = typePassage(view, { ...matchSelection(paragraphsOf(), { page: 2, selected: 'deer population', before: `${PARAGRAPH} The` }), type, pdfHref: 'paper.pdf' });
    expect(second).toBe('deer-population-2');
    const overlap = matchSelection(paragraphsOf(), { page: 2, selected: 'population was 1200' });
    expect(() => typePassage(view, { ...overlap, type, pdfHref: 'paper.pdf' })).toThrow(expect.objectContaining({ reason: 'typed' }));
  });

  it('takes the type off, leaving the paragraph as it was', async () => {
    const view = mountEditor(`<h1>A Paper</h1>${pdfHTML()}`);
    const before = savedDocument();
    const id = typePassage(view, { ...matchSelection(paragraphsOf(), { page: 2, selected: 'deer population' }), type: await stock(), pdfHref: 'paper.pdf' });
    expect(untypePassage(view, id)).toBe(true);
    expect(findTypedThings(view.state.doc)).toEqual([]);
    expect(savedDocument()).toBe(before);
  });
});

describe('details kept about a typed thing', () => {
  const thing = `${BASE}#deer-population`;
  const PLAN = {
    thing, type: `${SDM}Stock`,
    fields: [
      { key: 'f1', path: `${SDM}hasInitialValue`, as: 'made', made: { thing: `${thing}-initial-value`, type: `${SDM}Expression`, path: `${SDM}hasStrExpression`, datatype: 'http://www.w3.org/2001/XMLSchema#string' }, source: `${BASE}#pdf-paper-p3`, prefilled: '1200', statement: `${thing}-initial-value-source` },
      { key: 'f2', path: `${SDM}hasName`, as: 'text', stated: ['deer population'] },
      { key: 'f3', path: `${SDM}isNonNegative`, as: 'text', datatype: 'http://www.w3.org/2001/XMLSchema#boolean', source: `${BASE}#pdf-paper-p3`, prefilled: true, statement: `${thing}-never-below-zero-source` },
      { key: 'f4', path: `${SDM}primitiveOf`, as: 'thing' }
    ]
  };
  const FORM = 'https://storage.example/forms/stock.ttl#form';
  const show = (quads) => quads.map(q => [q.subject.value, q.predicate.value, q.object.value]);

  beforeEach(() => { Config.DocumentURL = BASE; });

  it('are the statements of the agent’s plan: values left as read derived from their source, what the passage states not again', () => {
    const quads = show(planQuads(PLAN, { f1: '1200', f2: 'deer population', f3: false, f4: 'https://example.org/models/deer.ttl#model' }, FORM));
    expect(quads).toEqual(expect.arrayContaining([
      [thing, `${RDF}type`, `${SDM}Stock`],
      [thing, 'http://purl.org/dc/terms/conformsTo', FORM],
      [thing, `${SDM}hasInitialValue`, `${thing}-initial-value`],
      [`${thing}-initial-value`, `${SDM}hasStrExpression`, '1200'],
      [`${thing}-initial-value-source`, `${PROV}wasDerivedFrom`, `${BASE}#pdf-paper-p3`],
      [`${thing}-initial-value-source`, `${RDF}object`, `${thing}-initial-value`],
      [thing, `${SDM}isNonNegative`, 'false'],
      [thing, `${SDM}primitiveOf`, 'https://example.org/models/deer.ttl#model']
    ]));
    expect(quads.some(([, p]) => p === `${SDM}hasName`)).toBe(false);
    // ("never below zero" was changed from what was read: no statement says where it came from)
    expect(quads.some(([s]) => s === `${thing}-never-below-zero-source`)).toBe(false);
  });

  it('go into the embedded data, and go with the type when it is taken off, after asking', async () => {
    const view = mountEditor(`<h1>A Paper</h1>${pdfHTML()}`);
    const id = typePassage(view, { ...matchSelection(paragraphsOf(), { page: 2, selected: 'deer population' }), type: await stock(), pdfHref: 'paper.pdf' });
    const other = rdf.quad(rdf.namedNode(`${BASE}#else`), rdf.namedNode(`${RDFS}label`), rdf.literal('Something else'));
    await addHiddenDetails([...planQuads(PLAN, { f1: '1200', f4: 'https://example.org/models/deer.ttl#model' }, FORM), other]);
    const script = document.querySelector('head script#meta-turtle');
    expect(script.textContent).toMatch(/^#\/\/<!\[CDATA\[\n/);
    expect(script.textContent).toContain('"1200"');
    expect(savedDocument()).toContain('id="meta-turtle"');
    // (hidden: nothing shows in the document)
    expect(document.querySelector('article').textContent).not.toContain('1200"');
    expect((await hiddenDetails(`${BASE}#${id}`)).length).toBeGreaterThan(5);

    // (asked, and kept when the author says no)
    const no = vi.fn(() => false);
    expect(await untype(view, id, { confirm: no })).toBe(false);
    expect(no).toHaveBeenCalledWith('Details are kept about this thing. Remove the type and its details?');
    expect(findTypedThings(view.state.doc)).toHaveLength(1);

    expect(await untype(view, id, { confirm: () => true })).toBe(true);
    expect(findTypedThings(view.state.doc)).toHaveLength(0);
    expect(await hiddenDetails(`${BASE}#${id}`)).toEqual([]);
    // (the rest of the embedded data stays)
    expect(document.querySelector('head script#meta-turtle').textContent).toContain('Something else');
  });

  it('asks nothing when no details are kept', async () => {
    const view = mountEditor(`<h1>A Paper</h1>${pdfHTML()}`);
    const id = typePassage(view, { ...matchSelection(paragraphsOf(), { page: 2, selected: 'deer population' }), type: await stock(), pdfHref: 'paper.pdf' });
    const confirm = vi.fn(() => true);
    expect(await untype(view, id, { confirm })).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('are asked of the agent in the author’s words, naming the thing', () => {
    expect(fillInDetailsPrompt({ name: 'deer population', thing, typeLabel: 'Stock', pdfTitle: 'A Small Paper About Deer' }))
      .toBe(`Fill in the details of “deer population” (${thing}), a Stock, from what the PDF “A Small Paper About Deer” in this document says: show me the form for it with the values you find there filled in, each with the part of the PDF it comes from, so that I can check them.`);
  });
});

describe('highlighting text on a PDF’s page', () => {
  beforeEach(() => {
    Config.DocumentURL = BASE;
    closeTypingPopover();
    Config.Storage = { get: vi.fn(async () => new Response(SDMONTO_TTL, { headers: { 'Content-Type': 'text/turtle' } })) };
  });
  afterEach(() => { delete Config.Storage; });

  // The page as pdf.js's text layer shows it: a span per piece of text, a line break after a line
  function textLayer(viewer, lines) {
    viewer.textLayer.innerHTML = lines.map(l => `<span>${l}</span><br role="presentation">`).join('');
    viewer.pageNumber = 2;
  }
  function select(node, from, toNode, to) {
    const range = document.createRange();
    range.setStart(node, from);
    range.setEnd(toNode, to);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  it('finds the words in the paragraph, offers the classes of the document’s ontologies, and types them', async () => {
    const view = mountEditor(`<h1>A Paper</h1>${createOntologiesHTML([ONTOLOGY])}${pdfHTML()}`);
    // (the viewer the editor shows in the PDF element, before pdf.js draws it)
    const dom = document.querySelector('figure.pdf .pdf-viewer');
    expect(dom).not.toBeNull();
    const viewer = new PdfViewer(view, { id: 'pdf-paper', href: 'paper.pdf' });
    dom.replaceWith(viewer.dom);
    textLayer(viewer, ['2 Results', 'The deer popu-', 'lation was 1200 animals at the start, and it never', 'fell below zero.']);
    const spans = viewer.textLayer.querySelectorAll('span');
    select(spans[1].firstChild, 4, spans[2].firstChild, 6);

    const match = viewer.selected();
    expect(match.paragraph.about).toBe('#pdf-paper-p3');
    expect(PARAGRAPH.slice(match.start, match.end)).toBe('deer population');

    // (the picker: SDMOnto's classes, with the ontology's name)
    await vi.waitFor(() => expect(document.querySelectorAll('.pdf-typing-class').length).toBeGreaterThan(5));
    const search = document.querySelector('.pdf-typing-search');
    search.value = 'stock';
    search.dispatchEvent(new Event('input'));
    const choice = document.querySelector('.pdf-typing-class');
    expect(choice.textContent).toContain('Stock');
    expect(choice.textContent).toContain('SDMOnto (System Dynamics Model Ontology), rebuilt');
    choice.click();

    expect(findTypedThings(view.state.doc).map(t => [t.id, t.name])).toEqual([['deer-population', 'deer population']]);
    // (what it is now, and what can be done with it)
    const popover = document.querySelector('.pdf-typing-popover');
    expect(popover.textContent).toContain('is a Stock');
    expect(popover.querySelector('.pdf-typing-fill').textContent).toBe('Fill in details');
    expect(popover.querySelector('.pdf-typing-untype').textContent).toBe('Remove type');
    // (and its type labels the passage in the PDF's text)
    expect(document.querySelector('.pdf-typed-label').textContent).toBe('Stock');
  });

  it('says so when the highlight runs over two paragraphs', () => {
    const view = mountEditor(`<h1>A Paper</h1>${pdfHTML()}`);
    const viewer = new PdfViewer(view, { id: 'pdf-paper', href: 'paper.pdf' });
    document.querySelector('figure.pdf .pdf-viewer').replaceWith(viewer.dom);
    textLayer(viewer, ['fell below zero.', 'The deer population grew each year.']);
    const spans = viewer.textLayer.querySelectorAll('span');
    select(spans[0].firstChild, 5, spans[1].firstChild, 8);

    expect(viewer.selected()).toEqual({ error: 'several-paragraphs' });
    expect(document.querySelector('.pdf-typing-popover').textContent).toContain('more than one paragraph');
    expect(findTypedThings(view.state.doc)).toEqual([]);
  });
});

describe('the answers to the agent’s form for a document kept elsewhere (a pod)', () => {
  const POD_DOC = 'https://pod.example/notes/paper.html';
  const thing = `${POD_DOC}#deer-population`;
  const form = 'https://storage.example/forms/stock.ttl#form';
  const plan = {
    thing, type: `${SDM}Stock`,
    fields: [{ key: 'f1', path: `${SDM}hasInitialValue`, as: 'made', made: { thing: `${thing}-initial-value`, type: `${SDM}Expression`, path: `${SDM}hasStrExpression`, datatype: 'http://www.w3.org/2001/XMLSchema#string' }, source: `${POD_DOC}#pdf-paper-p3`, prefilled: '1200', statement: `${thing}-initial-value-source` }]
  };
  const messages = [
    { version: '1.0', createSurface: { surfaceId: 's1', catalogId: 'basic' } },
    { version: '1.0', updateDataModel: { surfaceId: 's1', path: '/', value: { values: { f1: '1200' }, form: { type: `${SDM}Stock`, label: 'Stock', link: form, writer: 'browser', thing, plan } } } }
  ];
  let puts;

  beforeEach(() => {
    vi.clearAllMocks();
    stubLayout();
    Config.DocumentURL = POD_DOC;
    Config.DocumentAction = 'open';
    Config.Editor = { mode: 'author' };
    Config.User.IRI = 'https://alice.example/#me';
    Config.Resource[POD_DOC] = { digestSRI: 'not the document on screen' };
    requestOriginConsent.mockResolvedValue(true);
    discoverInbox.mockResolvedValue('https://agent.example/inbox/agent/');
    postNotification.mockResolvedValue({ outcome: 'created', location: 'https://agent.example/inbox/agent/1' });
    document.head.querySelector('script#meta-turtle')?.remove();
    document.body.innerHTML = `<main><article>${createAgentHTML('https://agent.example/')}<p>Text.</p></article></main>`;
    // (the author's own requests: dokieli's save through the storage, as a fetch with their session)
    puts = [];
    const fetchMock = vi.fn(async (url, init) => { puts.push({ url, body: init.body }); return { ok: true, status: 205, headers: new Headers() }; });
    Config.Storage = { save: vi.fn((url, _links, data) => fetchMock(url, { method: 'PUT', body: data })) };
  });
  afterEach(() => { delete Config.Storage; });

  it('writes them into the document’s embedded data with the author’s session, then tells the agent the thing it saved', async () => {
    const result = await sendAgentEvent({ surface: 's1', event: 'submit', data: { f1: '1200' } }, { messages, agent: 'https://agent.example/' });
    expect(result).not.toBeNull();
    expect(puts.map(p => p.url)).toEqual([POD_DOC]);
    expect(puts[0].body).toContain('<script id="meta-turtle"');
    expect(puts[0].body).toContain('"1200"');
    expect(puts[0].body).toContain('http://www.w3.org/ns/prov#wasDerivedFrom');
    const [, body] = postNotification.mock.calls[0];
    const event = JSON.parse(body.object.attachment[0].content);
    expect(event.data).toEqual({ f1: '1200', form, saved: thing });
  });

  it('sends nothing and keeps nothing when the author may not write the document', async () => {
    Config.Storage.save.mockImplementation(async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); });
    const result = await sendAgentEvent({ surface: 's1', event: 'submit', data: { f1: '1200' } }, { messages, agent: 'https://agent.example/' });
    expect(result).toBeNull();
    expect(postNotification).not.toHaveBeenCalled();
    expect(document.querySelector('head script#meta-turtle')).toBeNull();
    expect(document.body.textContent).toContain('the document could not be saved');
  });
});
