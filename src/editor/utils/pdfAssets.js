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

// A PDF in the document: the file is stored beside the document with the author's session, and one element in the
// document shows it and holds what pdf.js reads from it, in a collapsed details: its sections and paragraphs, each
// paragraph with its page. The element states this in RDFa with SPAR vocabularies (FaBiO for the PDF's content and
// its file, DoCO for sections and paragraphs, the Pattern Ontology for what contains what, C4O for a paragraph's
// text, PRISM for its page), subjects as fragments of the document. pdf.js is loaded only when a PDF is added.

import { DOMParser as PMDOMParser } from "prosemirror-model";
import Config from "../../config.js";
import { i18n } from "../../i18n.js";
import { getBaseURL } from "../../uri.js";
import { htmlEncode } from "../../utils/sanitization.js";
import { fragmentFromString } from "../../utils/html.js";

// Declared on the element itself, so its statements read the same wherever it is copied
export const PDF_PREFIXES = {
  schema: 'http://schema.org/',
  dcterms: 'http://purl.org/dc/terms/',
  xsd: 'http://www.w3.org/2001/XMLSchema#',
  fabio: 'http://purl.org/spar/fabio/',
  doco: 'http://purl.org/spar/doco/',
  po: 'http://www.essepuntato.it/2008/12/pattern#',
  c4o: 'http://purl.org/spar/c4o/',
  prism: 'http://prismstandard.org/namespaces/basic/2.0/'
};

const attr = (value) => htmlEncode(String(value), { mode: 'attribute' });
const text = (value) => htmlEncode(String(value));

export function isPdfBytes(bytes) {
  const head = new Uint8Array(bytes.slice ? bytes.slice(0, 1024) : bytes);
  const s = String.fromCharCode(...head);
  return s.includes('%PDF-');
}

export function pdfFileName(name) {
  let stem = String(name || 'document').replace(/\.pdf$/i, '')
    .toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return `${stem || 'document'}.pdf`;
}

// A title when the PDF names none: the file's name in words
export function titleFromFileName(name) {
  const words = String(name || '').replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return words || 'PDF';
}

// ---- reading the PDF -------------------------------------------------------------------------------------------

// pdf.js runs its worker code on the page's thread (its "fake worker"), so no separate worker file has to be found
export async function loadPdfjs() {
  const [pdfjs, worker] = await Promise.all([
    import(/* webpackChunkName: "pdfjs" */ 'pdfjs-dist'),
    import(/* webpackChunkName: "pdfjs-worker" */ 'pdfjs-dist/build/pdf.worker.mjs')
  ]);
  globalThis.pdfjsWorker ??= worker;
  return pdfjs;
}

// The lines of a page in the order of its text, each with where it starts and ends, its size and its page.
// A line ends where pdf.js marks an end of line or the baseline moves, so the columns of a page stay apart.
export function linesOfPage(items, { page, height }) {
  const lines = [];
  let line = null;

  const close = () => {
    if (line && line.text.trim()) {
      line.text = line.text.replace(/\s+/g, ' ').trim();
      lines.push(line);
    }
    line = null;
  };

  for (const item of items) {
    if (typeof item.str !== 'string') continue;
    const [a, b, c, d, x, y] = item.transform;
    const size = Math.hypot(c, d) || item.height || Math.hypot(a, b) || 0;
    const str = item.str;

    if (line && str && Math.abs(y - line.y) > Math.max(size, line.size) * 0.5) close();

    if (str) {
      if (!line) {
        line = { text: '', x, y, endX: x, size: 0, page, rel: height ? y / height : 0.5 };
      }
      const gap = x - line.endX;
      if (line.text && gap > size * 0.2 && !/\s$/.test(line.text) && !/^\s/.test(str)) line.text += ' ';
      line.text += str;
      line.endX = Math.max(line.endX, x + (item.width || 0));
      if (str.trim()) line.size = Math.max(line.size, size);
    }

    if (item.hasEOL) close();
  }
  close();

  return lines;
}

export async function readPdf(bytes, { pdfjs } = {}) {
  pdfjs = pdfjs || await loadPdfjs();
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), disableFontFace: true, isEvalSupported: false, verbosity: 0 });
  const pdf = await task.promise;

  try {
    let info = {};
    try { info = (await pdf.getMetadata())?.info || {}; } catch { /* none */ }

    const pages = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      const [, y0, , y1] = page.view;
      pages.push(linesOfPage(content.items, { page: n, height: y1 - y0 }));
      page.cleanup();
    }

    return structureFromLines(pages, { metadataTitle: info.Title, pageCount: pdf.numPages });
  }
  finally {
    await task.destroy();
  }
}

// ---- from lines to sections and paragraphs ---------------------------------------------------------------------

const KNOWN_HEADINGS = /^(abstract|introduction|background|related work|literature review|methods?|methodology|materials and methods|model|the model|model description|results|results and discussion|discussion|conclusions?|conclusions and future work|summary|references|bibliography|acknowledg(e)?ments?|appendix( [a-z0-9]+)?|future work|limitations|case study|evaluation)$/i;
const NUMBERED = /^((\d{1,2}(\.\d{1,2}){0,3})\.?|[IVX]{1,5}\.|[A-H]\.)\s+(\p{Lu}.*)$/u;
const SENTENCE_END = /[.!?:)\]"”]$/;

function round(size) {
  return Math.round(size * 2) / 2;
}

// The size most of the text has
function bodySize(lines) {
  const weights = new Map();
  lines.forEach(l => weights.set(round(l.size), (weights.get(round(l.size)) || 0) + l.text.length));
  let best = 0, weight = -1;
  weights.forEach((w, s) => { if (w > weight) { best = s; weight = w; } });
  return best || 10;
}

// The usual distance between the baselines of two lines of a paragraph
function lineSpacing(pages, body) {
  const gaps = [];
  pages.forEach(lines => {
    for (let i = 1; i < lines.length; i++) {
      const gap = lines[i - 1].y - lines[i].y;
      if (gap > 0 && gap < body * 3 && Math.abs(lines[i].size - body) < 0.6) gaps.push(gap);
    }
  });
  if (!gaps.length) return body * 1.2;
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}

// Running heads and feet: the same words (numbers aside) near the top or bottom of many pages, and bare page numbers
function marginLines(pages) {
  const counts = new Map();
  const key = l => l.text.replace(/\d+/g, '#').toLowerCase();
  const inMargin = l => l.rel > 0.92 || l.rel < 0.08;
  pages.forEach(lines => {
    new Set(lines.filter(inMargin).map(key)).forEach(k => counts.set(k, (counts.get(k) || 0) + 1));
  });
  const repeated = new Set([...counts].filter(([, n]) => pages.length >= 3 && n >= Math.max(2, pages.length / 2)).map(([k]) => k));
  return l => inMargin(l) && (repeated.has(key(l)) || /^[\divxlc\s\-–—|/]*$/i.test(l.text));
}

function usableMetadataTitle(title) {
  const t = String(title || '').replace(/\s+/g, ' ').trim();
  if (t.length < 4 || !/\s/.test(t)) return null;
  if (/\.(docx?|pdf|tex|dvi|ps|rtf|odt)$/i.test(t) || /^microsoft (word|powerpoint)/i.test(t) || /^untitled/i.test(t)) return null;
  return t;
}

function headingOf(line, { body, spacing, prev, title }) {
  const t = line.text;
  const words = t.split(/\s+/).length;
  if (t.length < 2 || t.length > 120 || words > 14 || !/\p{L}/u.test(t) || /[,;]$/.test(t) || title.has(line)) return null;
  // A caption or a label in a figure is not a section's title
  if (/^(fig(ure)?|tab(le)?|chart|scheme|algorithm|exhibit|plate)\s*[\d.:]/i.test(t)) return null;
  if ((t.match(/\d/g) || []).length > t.length * 0.4) return null;

  const spaceBefore = !prev || prev.page !== line.page || prev.y - line.y > spacing * 1.35 || prev.y < line.y;
  const bare = t.replace(NUMBERED, '$4').replace(/[.:]$/, '');

  if (KNOWN_HEADINGS.test(bare) && line.size >= body * 0.95) return NUMBERED.test(t) ? t.replace(/[.:]$/, '') : bare;
  // One word alone is a label more often than a section's title
  if (words < 2) return null;
  if (line.size >= body * 1.15 && /^[\p{Lu}\d]/u.test(t) && spaceBefore) return t;
  if (NUMBERED.test(t) && line.size >= body * 0.95 && words <= 10 && spaceBefore && (!/\.$/.test(t) || words <= 6)) return t.replace(/\.$/, '');
  return null;
}

// Sections (a title, or none before the first heading) and their paragraphs, each with the page it starts on
export function structureFromLines(pages, { metadataTitle = null, pageCount = pages.length } = {}) {
  const margin = marginLines(pages);
  pages = pages.map(lines => lines.filter(l => !margin(l)));
  const all = pages.flat();
  const body = bodySize(all);
  const spacing = lineSpacing(pages, body);

  // The title: the PDF's own, else the largest lines at the top of the first page
  const titleLines = new Set();
  let title = usableMetadataTitle(metadataTitle);
  const first = pages[0] || [];
  const largest = Math.max(0, ...first.filter(l => l.rel > 0.4).map(l => l.size));
  if (largest >= body * 1.2) {
    const start = first.findIndex(l => l.size === largest && l.rel > 0.4);
    for (let i = start; i < first.length && first[i].size === largest; i++) titleLines.add(first[i]);
    if (!title) title = [...titleLines].map(l => l.text).join(' ');
  }

  const sections = [];
  let section = { title: null, paragraphs: [] };
  let paragraph = null;
  let prev = null;

  const endParagraph = () => {
    if (paragraph && paragraph.text.trim()) section.paragraphs.push({ text: paragraph.text.trim(), page: paragraph.page });
    paragraph = null;
  };
  const startSection = (heading) => {
    endParagraph();
    if (section.title || section.paragraphs.length) sections.push(section);
    section = { title: heading, paragraphs: [] };
  };

  // The title again at the top of the first page, when the PDF's metadata names it
  const titleKey = title ? title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() : '';
  const repeatsTitle = (line) => !!titleKey && line.page === 1 && line.size > body * 1.1 &&
    titleKey.startsWith(line.text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim());

  for (const line of all) {
    if (titleLines.has(line) || repeatsTitle(line)) { prev = line; continue; }

    // "Abstract. The text …" and "Abstract—The text …" run in
    const runIn = /^(abstract)\s*[.:—–-]\s*(\S.*)$/i.exec(line.text);
    if (runIn && !section.title?.match(/^abstract$/i)) {
      startSection(runIn[1].charAt(0).toUpperCase() + runIn[1].slice(1).toLowerCase());
      paragraph = { text: runIn[2], page: line.page, x: line.x, maxEnd: line.endX };
      prev = line;
      continue;
    }

    const heading = headingOf(line, { body, spacing, prev, title: titleLines });
    if (heading) {
      // A heading set on two lines
      if (prev && section.title && !section.paragraphs.length && !paragraph && prev.page === line.page && Math.abs(prev.size - line.size) < 0.3 && prev.y - line.y <= spacing * 1.5 && line.size >= body * 1.15) {
        section.title += ` ${heading}`;
      }
      else {
        startSection(heading);
      }
      prev = line;
      continue;
    }

    if (paragraph && prev) {
      const ended = SENTENCE_END.test(paragraph.text);
      const samePage = prev.page === line.page;
      const sameColumn = samePage && prev.y > line.y;
      const gap = sameColumn ? prev.y - line.y : 0;
      const short = prev.endX < paragraph.maxEnd - (paragraph.maxEnd - paragraph.x) * 0.15;
      const indented = sameColumn && line.x - prev.x > body * 0.8;
      const unindented = sameColumn && prev.x - line.x > body * 0.8 && ended;

      if (gap > spacing * 1.45 || (ended && (short || indented)) || (!sameColumn && ended && short) || unindented || Math.abs(line.size - prev.size) > body * 0.25) {
        endParagraph();
      }
    }

    if (!paragraph) {
      paragraph = { text: line.text, page: line.page, x: line.x, maxEnd: line.endX };
    }
    else {
      // A word broken at the end of a line is joined again
      if (/\p{L}-$/u.test(paragraph.text) && /^\p{Ll}/u.test(line.text)) paragraph.text = paragraph.text.slice(0, -1) + line.text;
      else paragraph.text += ` ${line.text}`;
      paragraph.maxEnd = Math.max(paragraph.maxEnd, line.endX);
      paragraph.x = Math.min(paragraph.x, line.x);
    }
    prev = line;
  }
  startSection(null);

  return { title, pageCount, sections };
}

// ---- the element --------------------------------------------------------------------------------------------------

export function pdfElementHTML({ id, href, title, pageCount, sections = [] }) {
  const prefix = Object.entries(PDF_PREFIXES).map(([p, ns]) => `${p}: ${ns}`).join(' ');
  let paragraphNumber = 0;

  const sectionsHTML = sections.map((section, i) => {
    const sectionId = `${id}-s${i + 1}`;
    const paragraphs = section.paragraphs.map((p, j) => {
      paragraphNumber++;
      return `<p about="#${attr(`${id}-p${paragraphNumber}`)}" content="${j + 1}" property="fabio:hasSequenceIdentifier" typeof="doco:Paragraph"><span property="c4o:hasContent">${text(p.text)}</span> <span class="pdf-page" content="${p.page}" property="prism:startingPage">${text(i18n.tDoc('pdf.page.textContent', { page: p.page }))}</span></p>`;
    }).join('');

    return `<div about="#${attr(sectionId)}" class="pdf-section" content="${i + 1}" property="fabio:hasSequenceIdentifier" typeof="doco:Section">${section.title ? `<p class="pdf-section-title" property="dcterms:title"><strong>${text(section.title)}</strong></p>` : ''}<div rel="po:contains">${paragraphs || '<p></p>'}</div></div>`;
  }).join('');

  const pages = pageCount ? `, <span content="${pageCount}" datatype="xsd:positiveInteger" property="fabio:hasPageCount">${text(i18n.tDoc('pdf.pages.textContent', { count: pageCount }))}</span>` : '';

  return `<figure class="pdf" id="${attr(id)}" prefix="${attr(prefix)}" rel="schema:hasPart" resource="#${attr(id)}" typeof="fabio:Expression">` +
    `<iframe height="600" loading="lazy" src="${attr(href)}" title="${attr(title)}" width="100%"></iframe>` +
    `<figcaption><p><span property="dcterms:title">${text(title)}</span>${pages}, <a href="${attr(href)}" rel="fabio:hasRepresentation" type="application/pdf" typeof="fabio:ComputerFile">${text(href)}</a></p></figcaption>` +
    (sectionsHTML ? `<details class="pdf-text" rel="po:contains"><summary>${text(i18n.tDoc('pdf.details.summary.textContent'))}</summary>${sectionsHTML}</details>` : '') +
    `</figure>`;
}

// ---- in the editor ------------------------------------------------------------------------------------------------

function isPdfElement(node) {
  if (node.type.name !== 'figure') return false;
  const { class: className = '', typeof: types = '' } = node.attrs.originalAttributes || {};
  return className.split(/\s+/).includes('pdf') && types.split(/\s+/).includes('fabio:Expression');
}

function titleOfElement(node) {
  let title = '';
  node.descendants((child) => {
    if (title) return false;
    if (child.isText && child.marks.some(m => m.attrs.originalAttributes?.property === 'dcterms:title')) title = child.text;
  });
  return title;
}

// The PDF elements of the document: id, title, and where they are
export function findPdfElements(doc) {
  const found = [];
  doc.descendants((node, pos) => {
    if (isPdfElement(node)) {
      found.push({ id: node.attrs.originalAttributes.id, title: titleOfElement(node), pos, node });
      return false;
    }
  });
  return found;
}

// The ids the document's elements have
export function usedIds(doc) {
  const ids = new Set();
  doc.descendants((node) => {
    const id = node.attrs?.originalAttributes?.id;
    if (id) ids.add(id);
  });
  return ids;
}

export function freePdfId(doc, fileName) {
  const base = `pdf-${fileName.replace(/\.pdf$/, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'document'}`;
  const ids = usedIds(doc);
  let id = base;
  for (let n = 2; ids.has(id) || [...ids].some(i => i.startsWith(`${id}-s`) || i.startsWith(`${id}-p`)); n++) id = `${base}-${n}`;
  return id;
}

// Stores the file beside the document under a name not taken yet; its address and the name the document links with
export async function uploadPdf(file, { documentURL = Config.DocumentURL, storage = Config.Storage, bytes = null } = {}) {
  const base = getBaseURL(documentURL);
  const body = bytes || await file.arrayBuffer();
  const name = pdfFileName(file.name);
  const stem = name.replace(/\.pdf$/, '');

  for (let n = 1; n <= 50; n++) {
    const candidate = n === 1 ? name : `${stem}-${n}.pdf`;
    try {
      await storage.put(base + candidate, body, 'application/pdf', null, { headers: { 'If-None-Match': '*' } });
      return { url: base + candidate, href: candidate };
    }
    catch (error) {
      if (error?.status !== 412) throw error;
    }
  }
  throw new Error('no free name for the PDF beside the document');
}

export function insertPdfElement(view, html, pos) {
  const nodes = PMDOMParser.fromSchema(view.state.schema).parseSlice(fragmentFromString(html)).content;
  const at = Math.max(0, Math.min(pos ?? view.state.doc.content.size, view.state.doc.content.size));
  view.dispatch(view.state.tr.insert(at, nodes).scrollIntoView());
}

// Takes the element out of the document; the file stays where it is
export function removePdfElement(view, id) {
  const element = findPdfElements(view.state.doc).find(e => e.id === id);
  if (!element) return false;
  view.dispatch(view.state.tr.delete(element.pos, element.pos + element.node.nodeSize));
  return true;
}

// Reads, stores and inserts a chosen PDF: read first, so a file pdf.js cannot read is not stored
export async function addPdf(view, file, { title = '', pos = null, documentURL = Config.DocumentURL, storage = Config.Storage, pdfjs } = {}) {
  const bytes = await file.arrayBuffer();
  if (!isPdfBytes(bytes)) {
    const error = new Error('not a PDF');
    error.notPdf = true;
    throw error;
  }

  // pdf.js may take over the buffer it reads; the stored bytes are a copy
  const structure = await readPdf(bytes.slice(0), { pdfjs });
  const { href } = await uploadPdf(file, { documentURL, storage, bytes });
  const id = freePdfId(view.state.doc, href);
  const html = pdfElementHTML({ id, href, title: title.trim() || structure.title || titleFromFileName(file.name), pageCount: structure.pageCount, sections: structure.sections });

  insertPdfElement(view, html, pos);
  return { id, href, structure };
}
