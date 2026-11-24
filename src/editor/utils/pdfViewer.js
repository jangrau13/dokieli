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

// A PDF's pages in the editor, drawn by pdf.js (a canvas and its text layer, one page at a time, with page and zoom
// buttons), in place of the PDF element's embedded file while the author edits. Text highlighted on a page is found in
// the PDF's text (its paragraphs) and can be typed as a thing of a class of the document's ontologies (pdfTyping.js);
// typed passages show as highlights on the page, and a click on one shows its type, and lets the author ask the agent
// to fill in its details or take the type off. The viewer is dokieli's interface (.do): never part of the document.

import Config from "../../config.js";
import { i18n } from "../../i18n.js";
import { storageFetch } from "../../storage/backend.js";
import { fragmentFromString } from "../../utils/html.js";
import { htmlEncode } from "../../utils/sanitization.js";
import { findPdfElements, loadPdfjs } from "./pdfAssets.js";
import {
  compact, documentClasses, findTypedThings, fillInDetailsPrompt, hiddenDetails, localNameOf, matchSelection,
  pdfParagraphs, removeHiddenDetails, searchClasses, textRange, typePassage, untypePassage
} from "./pdfTyping.js";

const text = (value) => htmlEncode(String(value));
const attr = (value) => htmlEncode(String(value), { mode: 'attribute' });
const t = (key, vars) => i18n.t(`pdf.viewer.${key}.textContent`, vars);

const ZOOMS = [0.75, 1, 1.25, 1.5, 2];

// Class labels by address, as the document's ontologies give them (filled when the picker loads them)
const typeLabels = new Map();
export const typeLabel = (iri) => typeLabels.get(iri) || localNameOf(iri || '') || iri;

// ---- the popover at a selection or a typed passage -----------------------------------------------------------------

let popover = null;

export function closeTypingPopover() {
  popover?.remove();
  popover = null;
}

function openPopover(rect, html) {
  closeTypingPopover();
  popover = fragmentFromString(`<div class="do pdf-typing-popover" role="dialog">${html}</div>`).firstElementChild;
  document.body.appendChild(popover);
  const top = (rect?.bottom ?? 0) + window.scrollY + 6;
  const left = Math.max(8, Math.min((rect?.left ?? 0) + window.scrollX, window.scrollX + window.innerWidth - 340));
  popover.style.top = `${top}px`;
  popover.style.left = `${left}px`;
  popover.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeTypingPopover(); }
  });
  return popover;
}

function say(message, rect) {
  const p = openPopover(rect, `<p class="pdf-typing-message">${text(message)}</p><button class="pdf-typing-close" type="button">${text(t('close'))}</button>`);
  p.querySelector('.pdf-typing-close').addEventListener('click', closeTypingPopover);
  p.querySelector('.pdf-typing-close').focus();
}

function classItemHTML(c, i) {
  return `<li><button class="pdf-typing-class" data-index="${i}" title="${attr(c.comment || c.iri)}" type="button"><span class="pdf-typing-class-label">${text(c.label)}</span> <span class="pdf-typing-class-ontology">${text(c.ontology.title)}</span></button></li>`;
}

// The search of the document's classes for a passage; `choose` takes the class picked
export async function openClassPicker(view, rect, { passage, choose, load } = {}) {
  const p = openPopover(rect, `
    <p class="pdf-typing-passage">${text(t('type-as', { passage }))}</p>
    <input aria-label="${attr(t('search'))}" class="pdf-typing-search" placeholder="${attr(t('search'))}" type="search" value="" />
    <ul aria-live="polite" class="pdf-typing-classes"><li>${text(t('loading'))}</li></ul>`);
  const input = p.querySelector('input');
  const list = p.querySelector('ul');
  input.focus();

  const { classes, failed, ontologies } = await documentClasses(view, load ? { load } : {});
  classes.forEach(c => typeLabels.set(c.iri, c.label));
  if (!ontologies.length) {
    list.replaceChildren(fragmentFromString(`<li>${text(t('no-ontologies'))}</li>`));
    return p;
  }

  let shown = [];
  const render = () => {
    shown = searchClasses(classes, input.value).slice(0, 50);
    const missing = failed.map(f => `<li class="pdf-typing-failed">${text(t('unreadable', { url: f.url }))}</li>`).join('');
    list.replaceChildren(fragmentFromString((shown.map(classItemHTML).join('') || `<li>${text(t('no-classes'))}</li>`) + missing));
  };
  render();
  input.addEventListener('input', render);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && shown.length === 1) { e.preventDefault(); choose(shown[0]); }
  });
  list.addEventListener('click', (e) => {
    const button = e.target.closest('button.pdf-typing-class');
    if (button) choose(shown[Number(button.dataset.index)]);
  });
  return p;
}

// What a typed passage is, and what can be done with it
export function openTypedPopover(view, id, rect) {
  const thing = findTypedThings(view.state.doc).find(x => x.id === id);
  if (!thing) return null;
  const p = openPopover(rect, `
    <p class="pdf-typing-typed"><strong>${text(thing.name)}</strong> <span class="pdf-typing-type">${text(t('is-a', { type: typeLabel(thing.typeIRI) }))}</span></p>
    <button class="pdf-typing-fill" type="button">${text(t('fill-in'))}</button>
    <button class="pdf-typing-untype" type="button">${text(t('untype'))}</button>
    <button class="pdf-typing-close" type="button">${text(t('close'))}</button>`);
  p.querySelector('.pdf-typing-fill').addEventListener('click', () => { closeTypingPopover(); fillInDetails(view, id); });
  p.querySelector('.pdf-typing-untype').addEventListener('click', () => untype(view, id));
  p.querySelector('.pdf-typing-close').addEventListener('click', closeTypingPopover);
  p.querySelector('.pdf-typing-fill').focus();
  return p;
}

const thingIRI = (id) => `${Config.DocumentURL.split('#')[0]}#${id}`;

// Takes the type off a passage, and the details kept about the thing with it (after asking, when there are some)
export async function untype(view, id, { confirm = (message) => window.confirm(message) } = {}) {
  const details = await hiddenDetails(thingIRI(id));
  if (details.length && !confirm(t('untype-confirm'))) return false;
  untypePassage(view, id);
  if (details.length) await removeHiddenDetails(thingIRI(id));
  closeTypingPopover();
  return true;
}

// Asks the document's agent, in its chat after the PDF, to fill in the passage's details from the PDF
export async function fillInDetails(view, id) {
  const { showAgentChat, getEditorSelectionContext } = await import('../../agent.js');
  const thing = findTypedThings(view.state.doc).find(x => x.id === id);
  if (!thing) return null;
  const pdf = findPdfElements(view.state.doc).find(({ pos, node }) => thing.pos > pos && thing.pos < pos + node.nodeSize);
  const pos = pdf ? pdf.pos + pdf.node.nodeSize : view.state.doc.content.size;
  const context = getEditorSelectionContext(view, Config.DocumentURL, { pos: thing.pos + 1 });
  const chat = await showAgentChat(view, { pos, context });
  if (!chat) return null;
  const form = chat.querySelector('form');
  form.querySelector('textarea').value = fillInDetailsPrompt({ name: thing.name, thing: thingIRI(id), typeLabel: typeLabel(thing.typeIRI), pdfTitle: pdf?.title || '' });
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  return chat;
}

// ---- the viewer -------------------------------------------------------------------------------------------------

export class PdfViewer {
  constructor(view, { id, href, pdfjs = null }) {
    this.view = view;
    this.id = id;
    this.href = href;
    this.pdfjsGiven = pdfjs;
    this.pageNumber = 1;
    this.zoom = 1;
    this.pdf = null;

    this.dom = fragmentFromString(`
      <div class="do pdf-viewer" data-pdf="${attr(id)}">
        <div class="pdf-viewer-bar">
          <button class="pdf-viewer-prev" title="${attr(t('previous'))}" type="button">‹</button>
          <span class="pdf-viewer-where"></span>
          <button class="pdf-viewer-next" title="${attr(t('next'))}" type="button">›</button>
          <button class="pdf-viewer-zoom-out" title="${attr(t('zoom-out'))}" type="button">−</button>
          <button class="pdf-viewer-zoom-in" title="${attr(t('zoom-in'))}" type="button">+</button>
          <span class="pdf-viewer-hint">${text(t('hint'))}</span>
        </div>
        <div class="pdf-viewer-page"><canvas></canvas><div class="textLayer"></div><div class="pdf-viewer-overlays"></div></div>
        <p aria-live="polite" class="pdf-viewer-status"></p>
      </div>`).firstElementChild;
    // Sanitising drops contenteditable; the viewer is not part of the editable document
    this.dom.setAttribute('contenteditable', 'false');

    this.page = this.dom.querySelector('.pdf-viewer-page');
    this.canvas = this.dom.querySelector('canvas');
    this.textLayer = this.dom.querySelector('.textLayer');
    this.overlays = this.dom.querySelector('.pdf-viewer-overlays');
    this.status = this.dom.querySelector('.pdf-viewer-status');

    this.dom.querySelector('.pdf-viewer-prev').addEventListener('click', () => this.show(this.pageNumber - 1));
    this.dom.querySelector('.pdf-viewer-next').addEventListener('click', () => this.show(this.pageNumber + 1));
    this.dom.querySelector('.pdf-viewer-zoom-out').addEventListener('click', () => this.setZoom(-1));
    this.dom.querySelector('.pdf-viewer-zoom-in').addEventListener('click', () => this.setZoom(1));
    this.textLayer.addEventListener('mouseup', () => setTimeout(() => this.selected()));
    this.textLayer.addEventListener('keyup', (e) => { if (e.shiftKey) this.selected(); });
    this.overlays.addEventListener('click', (e) => {
      const mark = e.target.closest('.pdf-typed-overlay');
      if (mark) openTypedPopover(this.view, mark.dataset.thing, mark.getBoundingClientRect());
    });
  }

  async open() {
    try {
      const pdfjs = this.pdfjsGiven || await loadPdfjs();
      this.pdfjs = pdfjs;
      const url = new URL(this.href, Config.DocumentURL).href;
      const response = await storageFetch(url, { method: 'GET' });
      if (!response.ok) throw new Error(`${response.status}`);
      const data = new Uint8Array(await response.arrayBuffer());
      this.pdf = await pdfjs.getDocument({ data, isEvalSupported: false, verbosity: 0 }).promise;
      await this.show(1);
    }
    catch (error) {
      this.dom.classList.add('pdf-viewer-failed');
      this.status.textContent = t('failed', { error: error?.message || '' });
    }
  }

  setZoom(step) {
    const i = Math.max(0, Math.min(ZOOMS.length - 1, ZOOMS.indexOf(this.zoom) + step));
    this.zoom = ZOOMS[i];
    return this.show(this.pageNumber);
  }

  async show(n) {
    if (!this.pdf || n < 1 || n > this.pdf.numPages) return;
    this.pageNumber = n;
    closeTypingPopover();
    const page = await this.pdf.getPage(n);
    const viewport = page.getViewport({ scale: this.zoom * 1.25 });
    const ratio = window.devicePixelRatio || 1;
    this.canvas.width = Math.floor(viewport.width * ratio);
    this.canvas.height = Math.floor(viewport.height * ratio);
    this.canvas.style.width = `${Math.floor(viewport.width)}px`;
    this.canvas.style.height = `${Math.floor(viewport.height)}px`;
    this.page.style.setProperty('--scale-factor', String(viewport.scale));
    this.page.style.setProperty('--total-scale-factor', String(viewport.scale));
    this.page.style.width = `${Math.floor(viewport.width)}px`;
    this.page.style.height = `${Math.floor(viewport.height)}px`;

    const canvasContext = this.canvas.getContext?.('2d');
    if (canvasContext) {
      await page.render({ canvas: this.canvas, canvasContext, viewport, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null }).promise;
    }
    this.textLayer.replaceChildren();
    const textContent = await page.getTextContent();
    await new this.pdfjs.TextLayer({ textContentSource: textContent, container: this.textLayer, viewport }).render();

    this.dom.querySelector('.pdf-viewer-where').textContent = t('page', { page: n, count: this.pdf.numPages });
    this.dom.querySelector('.pdf-viewer-prev').disabled = n <= 1;
    this.dom.querySelector('.pdf-viewer-next').disabled = n >= this.pdf.numPages;
    this.refresh();
  }

  figure() {
    return this.dom.closest('figure.pdf');
  }

  // A selection on the page: the paragraph it is in, then the class it is to be a thing of
  selected() {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    if (!this.textLayer.contains(range.commonAncestorContainer)) return null;

    const selectedText = selection.toString();
    const before = document.createRange();
    before.setStart(this.textLayer, 0);
    before.setEnd(range.startContainer, range.startOffset);
    const figure = this.figure();
    const paragraphs = figure ? pdfParagraphs(figure) : [];
    const rect = range.getBoundingClientRect();

    const match = matchSelection(paragraphs, { page: this.pageNumber, selected: selectedText, before: before.toString().slice(-200) });
    if (match.error) {
      say(t(match.error), rect);
      return match;
    }

    const passage = match.paragraph.text.slice(match.start, match.end);
    openClassPicker(this.view, rect, {
      passage,
      choose: (type) => {
        try {
          const id = typePassage(this.view, { ...match, type, pdfHref: this.href });
          selection.removeAllRanges();
          this.refresh();
          openTypedPopover(this.view, id, rect);
        }
        catch (error) {
          say(t(error.reason === 'typed' ? 'typed-already' : 'not-found'), rect);
        }
      }
    });
    return match;
  }

  // Highlights over the typed passages on the page shown: each found in the page's text after the words of its
  // paragraph before it
  refresh() {
    this.overlays.replaceChildren();
    const figure = this.figure();
    if (!figure || !this.textLayer.firstChild) return;
    const paragraphs = pdfParagraphs(figure);
    const pageText = compact(this.textLayer.textContent || '');
    const box = this.page.getBoundingClientRect();

    for (const thing of findTypedThings(this.view.state.doc)) {
      const i = paragraphs.findIndex(p => p.about === thing.paragraph);
      if (i < 0) continue;
      const p = paragraphs[i];
      const next = paragraphs[i + 1];
      if (p.page > this.pageNumber || (next && next.page < this.pageNumber)) continue;

      const typed = [...figure.querySelectorAll('.pdf-typed')].find(e => e.id === thing.id);
      const content = typed?.closest('[property~="c4o:hasContent"]');
      if (!content) continue;
      const at = textRange(content, 0, 0);
      at.setEndBefore(typed);
      const earlier = compact(at.toString()).text;
      const name = compact(thing.name).text;

      let best = -1, score = -1;
      for (let k = pageText.text.indexOf(name); k !== -1; k = pageText.text.indexOf(name, k + 1)) {
        let s = 0;
        while (s < earlier.length && s < k && earlier[earlier.length - 1 - s] === pageText.text[k - 1 - s]) s++;
        if (s > score) { score = s; best = k; }
      }
      if (best < 0) continue;

      const range = textRange(this.textLayer, pageText.map[best], pageText.map[best + name.length - 1] + 1);
      if (!range) continue;
      for (const r of range.getClientRects()) {
        const mark = document.createElement('span');
        mark.className = 'pdf-typed-overlay';
        mark.dataset.thing = thing.id;
        mark.title = `${thing.name}: ${typeLabel(thing.typeIRI)}`;
        mark.style.left = `${r.left - box.left}px`;
        mark.style.top = `${r.top - box.top}px`;
        mark.style.width = `${r.width}px`;
        mark.style.height = `${r.height}px`;
        this.overlays.appendChild(mark);
      }
    }
  }
}
