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

// A PDF in the document: the upload beside the document, the structure read from it, the element's markup (and that
// dokieli keeps it and its statements on save), and the ways to add and remove one. pdf.js itself is replaced by
// a fake here; pdfjs.test.js reads the real fixture PDF with pdf.js.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const fakePages = {
  1: [
    { str: 'A Small Paper About Rivers', transform: [20, 0, 0, 20, 72, 720], width: 230, height: 20, hasEOL: true },
    { str: 'Ada Example', transform: [10, 0, 0, 10, 72, 690], width: 60, height: 10, hasEOL: true },
    { str: 'Abstract. Rivers move water and sediment to the sea.', transform: [10, 0, 0, 10, 72, 660], width: 260, height: 10, hasEOL: true },
    { str: '1 Introduction', transform: [13, 0, 0, 13, 72, 630], width: 90, height: 13, hasEOL: true },
    { str: 'Rivers carry water downhill.', transform: [10, 0, 0, 10, 72, 610], width: 130, height: 10, hasEOL: true },
    { str: 'A model helps people reason about floods.', transform: [10, 0, 0, 10, 72, 596], width: 200, height: 10, hasEOL: true },
    { str: '1', transform: [8, 0, 0, 8, 300, 60], width: 4, height: 8, hasEOL: true }
  ],
  2: [
    { str: '2 Results', transform: [13, 0, 0, 13, 72, 720], width: 70, height: 13, hasEOL: true },
    { str: 'Flow followed rainfall with a lag of one day.', transform: [10, 0, 0, 10, 72, 700], width: 230, height: 10, hasEOL: true },
    { str: 'The soil store filled slowly.', transform: [10, 0, 0, 10, 72, 686], width: 140, height: 10, hasEOL: true }
  ]
};

const fakePdf = {
  numPages: 2,
  async getMetadata() { return { info: { Title: 'A Small Paper About Rivers' } }; },
  async getPage(n) {
    return {
      view: [0, 0, 595, 842],
      async getTextContent() { return { items: fakePages[n] }; },
      cleanup() {}
    };
  }
};

vi.mock('pdfjs-dist', () => ({
  getDocument: vi.fn(() => ({ promise: Promise.resolve(fakePdf), destroy: vi.fn() }))
}));
vi.mock('pdfjs-dist/build/pdf.worker.mjs', () => ({ WorkerMessageHandler: {} }));

import { RdfaParser } from 'rdfa-streaming-parser';
import { DOMParser as PMDOMParser } from 'prosemirror-model';
import { EditorState, TextSelection } from 'prosemirror-state';
import { EditorView } from 'prosemirror-view';
import { history } from 'prosemirror-history';
import { getDocument } from '../../src/doc.js';
import Config from '../../src/config.js';
import { schema } from '../../src/editor/schema/base.js';
import { structureFromLines, linesOfPage, pdfElementHTML, pdfFileName, titleFromFileName, uploadPdf, addPdf, findPdfElements, removePdfElement, PDF_PREFIXES } from '../../src/editor/utils/pdfAssets.js';
import { documentItemsToolsPlugin } from '../../src/editor/plugins/documentItemsTools.js';
import { SlashMenu } from '../../src/editor/slashmenu/slashmenu.js';
import { slashCommandPlugin } from '../../src/editor/plugins/slashCommand.js';

const BASE = 'https://example.org/article';
const PREFIX = Object.entries(PDF_PREFIXES).map(([p, ns]) => `${p}: ${ns}`).join(' ');

const FA = 'http://purl.org/spar/fabio/';
const DOCO = 'http://purl.org/spar/doco/';
const PO = 'http://www.essepuntato.it/2008/12/pattern#';
const C4O = 'http://purl.org/spar/c4o/';
const PRISM = 'http://prismstandard.org/namespaces/basic/2.0/';
const DCTERMS = 'http://purl.org/dc/terms/';
const SCHEMA = 'http://schema.org/';

function parseRDFa(html) {
  return new Promise((resolve, reject) => {
    const quads = [];
    const parser = new RdfaParser({ baseIRI: BASE, contentType: 'text/html' });
    parser.on('data', q => quads.push([q.subject.value, q.predicate.value, q.object.value]));
    parser.on('error', reject);
    parser.on('end', () => resolve(quads));
    parser.write(`<html><body about="" prefix="${PREFIX}"><article about="">${html}</article></body></html>`);
    parser.end();
  });
}

const has = (quads, s, p, o) => quads.some(([qs, qp, qo]) => qs === s && qp === p && qo === o);

function stubLayout() {
  const RangePrototype = document.createRange().constructor.prototype;
  const rect = { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
  RangePrototype.getClientRects = () => [];
  RangePrototype.getBoundingClientRect = () => rect;
  document.elementFromPoint = () => null;
}

function mountEditor(html, plugins = [history(), documentItemsToolsPlugin]) {
  stubLayout();
  document.body.setAttribute('about', '');
  document.body.setAttribute('prefix', PREFIX);
  document.body.innerHTML = '<main><article></article></main>';
  const container = document.createElement('div');
  container.innerHTML = html;
  const state = EditorState.create({ doc: PMDOMParser.fromSchema(schema).parse(container), plugins });
  return new EditorView(document.querySelector('article'), { state });
}

// The caret right after the "/" of a paragraph holding only "/", as typing a slash command leaves it
function caretOnSlashLine(view) {
  let pos = null;
  view.state.doc.descendants((node, p) => {
    if (pos == null && node.type.name === 'p' && node.textContent === '/') pos = p + 2;
  });
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
}

const savedDocument = () => getDocument(document.documentElement, { ...Config.DOMProcessing, format: true, sanitize: true, normalize: true });

// jsdom's File has no arrayBuffer: the file as the browser gives it to addPdf
const fakeFile = (bytes, name, type) => ({ name, type, arrayBuffer: async () => bytes.buffer });
const pdfFile = (name = 'paper.pdf') => fakeFile(new TextEncoder().encode('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n'), name, 'application/pdf');

describe('reading the structure of a PDF', () => {
  it('joins the lines of a page into lines, keeping its columns apart', () => {
    const items = [
      { str: 'Left one', transform: [10, 0, 0, 10, 72, 700], width: 50, height: 10, hasEOL: true },
      { str: 'Right one', transform: [10, 0, 0, 10, 320, 700], width: 50, height: 10, hasEOL: true },
      { str: 'Left two', transform: [10, 0, 0, 10, 72, 686], width: 50, height: 10, hasEOL: true }
    ];

    const lines = linesOfPage(items, { page: 1, height: 842 });
    expect(lines.map(l => l.text)).toEqual(['Left one', 'Right one', 'Left two']);
    expect(lines.every(l => l.page === 1)).toBe(true);
  });

  it('finds headings, drops running heads and captions, and joins a broken word', () => {
    const page = (lines) => lines.map(([size, x, y, text]) => ({ text, x, y, endX: x + text.length * size * 0.5, size, page: 1, rel: y / 842 }));
    const pages = [
      page([
        [16, 72, 760, 'A Paper'],
        [10, 72, 700, 'First paragraph begins here and'],
        [10, 72, 686, 'goes on to the next line.'],
        [10, 72, 660, 'A second paragraph, after a gap,'],
        [10, 72, 646, 'that starts a new thought.'],
        [12, 72, 610, '2 Method'],
        [10, 72, 590, 'The method was a survey of'],
        [10, 72, 576, 'peo-'],
        [10, 72, 562, 'ple.'],
        [12, 72, 530, 'Table 1 Counts of people'],
        [10, 72, 510, 'Caption text of the table.'],
        [10, 72, 530, '3 Results'],
        [8, 300, 40, '1']
      ])
    ];

    const structure = structureFromLines(pages, { pageCount: 1 });
    expect(structure.sections.map(s => s.title)).toEqual([null, '2 Method', '3 Results']);
    expect(structure.sections[1].paragraphs[0].text).toBe('The method was a survey of people.');
    // "Table 1 …" is a caption at the same height as "3 Results" on purpose: only the heading is a title
    expect(structure.sections.flatMap(s => s.paragraphs.map(p => p.text))).not.toContain('Caption text of the table.');
    expect(structure.sections[0].paragraphs.map(p => p.text)).toEqual([
      'First paragraph begins here and goes on to the next line.',
      'A second paragraph, after a gap, that starts a new thought.'
    ]);
  });

  it('gives each paragraph the page it starts on', () => {
    const pages = [
      [{ text: 'A paragraph that runs', x: 72, y: 700, endX: 240, size: 10, page: 1, rel: 0.83 }],
      [{ text: 'over onto the next page.', x: 72, y: 700, endX: 240, size: 10, page: 2, rel: 0.83 }]
    ];

    // (a line at the top of a page is not taken for a running foot)
    const structure = structureFromLines(pages, { pageCount: 2 });
    expect(structure.sections[0].paragraphs).toEqual([{ text: 'A paragraph that runs over onto the next page.', page: 1 }]);
  });
});

describe('the PDF element', () => {
  const structure = {
    title: 'A Small Paper About Rivers',
    pageCount: 2,
    sections: [
      { title: '1 Introduction', paragraphs: [{ text: 'Rivers carry water downhill.', page: 1 }, { text: 'A model helps people reason about floods.', page: 1 }] },
      { title: '2 Results', paragraphs: [{ text: 'Flow followed rainfall with a lag of one day.', page: 2 }] }
    ]
  };

  it('shows the PDF and holds its structure in a collapsed details', () => {
    const html = pdfElementHTML({ id: 'pdf-paper', href: 'paper.pdf', title: structure.title, pageCount: 2, sections: structure.sections });
    expect(html).toContain('<figure class="pdf" id="pdf-paper"');
    expect(html).toContain('<iframe height="600" loading="lazy" src="paper.pdf"');
    expect(html).toContain('<details class="pdf-text" rel="po:contains">');
    expect(html).toContain('<a href="paper.pdf" rel="fabio:hasRepresentation" type="application/pdf" typeof="fabio:ComputerFile">');
    expect(html).toContain('2 pages');
    expect(html).toContain('Rivers carry water downhill.');
    expect(html).toContain('p. 2');
  });

  it('states the PDF, its sections and their paragraphs as data', async () => {
    const html = pdfElementHTML({ id: 'pdf-paper', href: 'paper.pdf', title: structure.title, pageCount: 2, sections: structure.sections });
    const quads = await parseRDFa(html);

    const pdf = `${BASE}#pdf-paper`;
    expect(has(quads, BASE, `${SCHEMA}hasPart`, pdf)).toBe(true);
    expect(has(quads, pdf, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', `${FA}Expression`)).toBe(true);
    expect(has(quads, pdf, `${DCTERMS}title`, 'A Small Paper About Rivers')).toBe(true);
    expect(has(quads, pdf, `${FA}hasPageCount`, '2')).toBe(true);
    expect(has(quads, pdf, `${FA}hasRepresentation`, 'https://example.org/paper.pdf')).toBe(true);

    const section = `${BASE}#pdf-paper-s1`;
    expect(has(quads, pdf, `${PO}contains`, section)).toBe(true);
    expect(has(quads, section, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', `${DOCO}Section`)).toBe(true);
    expect(has(quads, section, `${DCTERMS}title`, '1 Introduction')).toBe(true);
    expect(has(quads, section, `${FA}hasSequenceIdentifier`, '1')).toBe(true);

    const paragraph = `${BASE}#pdf-paper-p1`;
    expect(has(quads, section, `${PO}contains`, paragraph)).toBe(true);
    expect(has(quads, paragraph, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', `${DOCO}Paragraph`)).toBe(true);
    expect(has(quads, paragraph, `${C4O}hasContent`, 'Rivers carry water downhill.')).toBe(true);
    expect(has(quads, paragraph, `${PRISM}startingPage`, '1')).toBe(true);
    expect(has(quads, paragraph, `${FA}hasSequenceIdentifier`, '1')).toBe(true);

    // The second paragraph of the first section, on its page
    const second = `${BASE}#pdf-paper-p2`;
    expect(has(quads, second, `${C4O}hasContent`, 'A model helps people reason about floods.')).toBe(true);
    expect(has(quads, second, `${PRISM}startingPage`, '1')).toBe(true);
    expect(has(quads, `${BASE}#pdf-paper-s2`, `${FA}hasSequenceIdentifier`, '2')).toBe(true);
  });
});

describe('adding a PDF to the document', () => {
  let put;

  beforeEach(() => {
    Config.DocumentURL = BASE;
    Config.User.IRI = 'https://example.org/profile#me';
    put = vi.fn(async () => ({ ok: true }));
    Config.Storage = { put };
  });

  afterEach(() => {
    delete Config.Storage;
    delete Config.User.IRI;
  });

  it('names the stored file and titles it when the PDF does not', () => {
    expect(pdfFileName('My Paper (final).PDF')).toBe('my-paper-final.pdf');
    expect(pdfFileName('')).toBe('document.pdf');
    expect(titleFromFileName('my-paper_final.pdf')).toBe('my paper final');
  });

  it('stores the file beside the document as text/pdf, never overwriting one there', async () => {
    const file = pdfFile('My Paper.pdf');

    const ok = await uploadPdf(file, { storage: { put } });
    expect(ok).toEqual({ url: 'https://example.org/my-paper.pdf', href: 'my-paper.pdf' });
    expect(put).toHaveBeenCalledWith('https://example.org/my-paper.pdf', expect.anything(), 'application/pdf', null, { headers: { 'If-None-Match': '*' } });

    put.mockRejectedValueOnce(Object.assign(new Error('412'), { status: 412 }));
    const second = await uploadPdf(file, { storage: { put } });
    expect(second.href).toBe('my-paper-2.pdf');
  });

  it('reads the PDF, stores it, and inserts the element where the caret was', async () => {
    const view = mountEditor('<h1>A Paper</h1><p>Some text.</p>');
    const result = await addPdf(view, pdfFile(), { pos: view.state.doc.content.size });

    expect(result.href).toBe('paper.pdf');
    expect(result.structure.title).toBe('A Small Paper About Rivers');
    expect(result.structure.pageCount).toBe(2);

    const elements = findPdfElements(view.state.doc);
    expect(elements).toHaveLength(1);
    expect(elements[0].id).toBe('pdf-paper');
    expect(elements[0].title).toBe('A Small Paper About Rivers');

    // dokieli keeps the element and every attribute its statements are made of
    const saved = savedDocument();
    expect(saved).toContain('<figure class="pdf" id="pdf-paper"');
    expect(saved).toContain('prefix="schema: http://schema.org/');
    expect(saved).toContain('rel="schema:hasPart"');
    expect(saved).toContain('typeof="fabio:Expression"');
    expect(saved).toContain('property="dcterms:title"');
    expect(saved).toContain('property="fabio:hasPageCount"');
    expect(saved).toContain('typeof="doco:Section"');
    expect(saved).toContain('typeof="doco:Paragraph"');
    expect(saved).toContain('property="c4o:hasContent"');
    expect(saved).toContain('property="prism:startingPage"');
    expect(saved).toContain('<details class="pdf-text" rel="po:contains">');
    expect(saved).toContain('src="paper.pdf"');
  });

  it('keeps a title the author gives, over the PDF’s own', async () => {
    const view = mountEditor('<h1>A Paper</h1>');
    await addPdf(view, pdfFile(), { title: 'Rivers, revisited', pos: view.state.doc.content.size });
    expect(findPdfElements(view.state.doc)[0].title).toBe('Rivers, revisited');
  });

  it('refuses a file that is not a PDF, before storing anything', async () => {
    const view = mountEditor('<h1>A Paper</h1>');
    const file = fakeFile(new TextEncoder().encode('not a pdf at all'), 'notes.txt', 'text/plain');
    await expect(addPdf(view, file, { storage: { put } })).rejects.toMatchObject({ notPdf: true });
    expect(put).not.toHaveBeenCalled();
    expect(findPdfElements(view.state.doc)).toHaveLength(0);
  });

  it('takes the element out and leaves the file where it is', async () => {
    const view = mountEditor('<h1>A Paper</h1>');
    await addPdf(view, pdfFile(), { pos: view.state.doc.content.size });
    expect(removePdfElement(view, 'pdf-paper')).toBe(true);
    expect(findPdfElements(view.state.doc)).toHaveLength(0);
    expect(put).toHaveBeenCalledTimes(1);
    expect(savedDocument()).not.toContain('class="pdf"');
  });
});

describe('the PDF commands in the editor', () => {
  let put;

  beforeEach(() => {
    Config.DocumentURL = BASE;
    Config.User.IRI = 'https://example.org/profile#me';
    put = vi.fn(async () => ({ ok: true }));
    Config.Storage = { put };
    document.getElementById('document-action-message')?.remove();
  });

  afterEach(() => {
    delete Config.Storage;
    delete Config.User.IRI;
  });

  it('shows "+ Add PDF" beside the document details and "−" on every PDF', async () => {
    const view = mountEditor('<h1>A Paper</h1><p>Some text.</p>');
    expect(document.querySelector('button.document-pdf-add')).not.toBeNull();
    expect(document.querySelector('button.document-pdf-add').textContent).toContain('Add PDF');

    await addPdf(view, pdfFile(), { pos: view.state.doc.content.size });
    expect(document.querySelector('button.document-pdf-remove')).not.toBeNull();

    document.querySelector('button.document-pdf-remove').click();
    expect(findPdfElements(view.state.doc)).toHaveLength(0);
  });

  it('is found by /pdf and by the words people use for it', () => {
    const view = mountEditor('<h1>A Paper</h1><p>Some text.</p>');
    const slashMenu = new SlashMenu(view);
    slashMenu.createMenuItems();

    const found = (query) => {
      slashMenu.filterMenuItems(query);
      return slashMenu.visibleMenuButtons().map(b => b.id);
    };

    expect(found('pdf')).toContain('editor-button-pdf');
    expect(found('paper')).toContain('editor-button-pdf');
    expect(found('article')).toContain('editor-button-pdf');
  });

  it('opens a form for the file and adds it where the "/" was', async () => {
    const html = '<h1>A Paper</h1><p>Some text.</p><p>/</p>';
    const view = mountEditor(html, [history(), documentItemsToolsPlugin, slashCommandPlugin]);

    caretOnSlashLine(view);
    const slashMenu = new SlashMenu(view);
    slashMenu.showMenu(0, 0);
    slashMenu.handlePopups('pdf');

    const form = document.querySelector('#document-slashmenu form');
    expect(form).not.toBeNull();
    expect(form.querySelector('input[type="file"][name="pdf-file"]').accept).toContain('application/pdf');
    expect(form.querySelector('input[name="pdf-title"]')).not.toBeNull();

    const file = pdfFile();
    Object.defineProperty(form.querySelector('input[name="pdf-file"]'), 'files', { value: [file], configurable: true });
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(findPdfElements(view.state.doc)).toHaveLength(1));

    // The "/" line it was typed on is gone; the element is in its place
    expect(view.state.doc.textContent).not.toContain('/');
    expect(document.querySelector('#document-slashmenu').style.display).toBe('none');
  });

  it('says so when the file chosen is not a PDF', async () => {
    const view = mountEditor('<h1>A Paper</h1><p>/</p>');
    caretOnSlashLine(view);
    const slashMenu = new SlashMenu(view);
    slashMenu.showMenu(0, 0);
    slashMenu.handlePopups('pdf');

    const form = document.querySelector('#document-slashmenu form');
    const file = fakeFile(new TextEncoder().encode('not a pdf'), 'notes.txt', 'text/plain');
    Object.defineProperty(form.querySelector('input[name="pdf-file"]'), 'files', { value: [file], configurable: true });
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(form.querySelector('.pdf-form-status').textContent).toContain('not a PDF'));
    expect(findPdfElements(view.state.doc)).toHaveLength(0);
    expect(put).not.toHaveBeenCalled();
  });
});
