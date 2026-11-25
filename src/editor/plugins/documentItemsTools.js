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

import { Plugin, PluginKey } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import Config from "../../config.js";
import { i18n } from "../../i18n.js";
import { Icon } from "../../ui/icons.js";
import { fragmentFromString } from "../../utils/html.js";
import { widgetButton } from "./sectionsNavDecorations.js";
import { DOCUMENT_ITEMS, addItemURL, documentItemPosition, findDocumentItem, removeItemURL } from "../utils/documentItems.js";
import { documentItemResultsHTML } from "../../agent-setup.js";
import { addPdf, findPdfElements, removePdfElement } from "../utils/pdfAssets.js";
import { findTypedThings } from "../utils/pdfTyping.js";
import { PdfViewer, openTypedPopover, typeLabel } from "../utils/pdfViewer.js";
import { addMessageToLog, showActionMessage } from "../../doc.js";

// Author-mode controls for the agent, knowledge graphs, ontologies and extensions, as documentTypeTools does for Document Type:
// a "−" per entry and a "+ Add …" at the end of each block. A block without entries shows as an empty, unsaved
// placeholder where it would go, so it can be found. "+ Add …", and /knowledge graph and /ontology, open a search
// in place: Linked Open Vocabularies, the agent's catalog, or a pasted address. An extension takes a pasted address only. "+ Add PDF" takes a file instead:
// the PDF element goes into the document where reading happens, and its "−" takes it out again (the file stays).
// A PDF element shows its pages drawn by pdf.js while the author edits, where text can be typed (pdfViewer.js), and
// each typed passage in its text carries the label of its type.

export const documentItemsToolsKey = new PluginKey("documentItemsTools");

const KINDS = ["agent", "sources", "ontologies", "extensions"];

function isAddress(value) {
  return /^https?:\/\/\S+$/i.test(value);
}

function closeSearch(view) {
  view.dispatch(view.state.tr.setMeta(documentItemsToolsKey, { open: null }));
}

// Opens the search for kind in its block, e.g. from the slash menu
export function openDocumentItemSearch(view, kind) {
  view.dispatch(view.state.tr.setMeta(documentItemsToolsKey, { open: kind }));
}

function add(view, kind, url) {
  if (addItemURL(kind, url, view)) closeSearch(view);
}

function searchWidget(view, kind) {
  const searchable = kind !== "agent" && kind !== "extensions";
  // The button label: Search for a catalog, Set for the agent, Add for a list of addresses
  const action = searchable ? "search" : kind === "extensions" ? "add" : "set";
  const dom = fragmentFromString(`<span class="do document-item-search">
      <input aria-label="${i18n.t(`editor.document-items.${kind}.search.input.aria-label`)}" dir="auto" placeholder="${i18n.t(`editor.document-items.${kind}.search.input.placeholder`)}" type="${searchable ? "search" : "url"}" value="" />
      <button class="document-item-search-submit" data-i18n="editor.document-items.${action}.button" type="button">${i18n.t(`editor.document-items.${action}.button.textContent`)}</button>
      <button class="document-item-search-cancel" data-i18n="editor.toolbar.form.cancel.button" type="button">${i18n.t("editor.toolbar.form.cancel.button.textContent")}</button>
      <ul aria-live="polite" class="document-item-results"></ul>
    </span>`).firstElementChild;
  // Sanitising drops contenteditable; the search is not part of the editable document
  dom.setAttribute("contenteditable", "false");

  const input = dom.querySelector("input");
  const results = dom.querySelector(".document-item-results");

  const run = async () => {
    const value = input.value.trim();
    if (!value) return;
    // A pasted address is added as it is
    if (isAddress(value)) {
      add(view, kind, value);
      return;
    }
    if (!searchable) return;
    results.replaceChildren(fragmentFromString(`<li data-i18n="dialog.agent-setup.searching.li">${i18n.t("dialog.agent-setup.searching.li.textContent")}</li>`));
    results.replaceChildren(fragmentFromString(await documentItemResultsHTML(kind, value, view)));
  };

  dom.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      run();
    }
    else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeSearch(view);
      view.focus();
    }
  });

  dom.addEventListener("click", (e) => {
    if (e.target.closest(".document-item-search-submit")) run();
    else if (e.target.closest(".document-item-search-cancel")) closeSearch(view);
    else {
      const result = e.target.closest("button.agent-setup-add");
      if (result) add(view, kind, result.dataset.url);
    }
  });

  setTimeout(() => input.focus());
  return dom;
}

function addWidget(view, kind) {
  return widgetButton({
    className: "do document-type-add document-item-add",
    label: i18n.t(`editor.document-items.${kind}.add.button.textContent`),
    icon: Icon[".fas.fa-plus"],
    onClick: (e) => {
      e.preventDefault();
      openDocumentItemSearch(view, kind);
    }
  });
}

function addOrSearch(view, kind, open) {
  return open === kind ? searchWidget(view, kind) : addWidget(view, kind);
}

function removeWidget(view, kind, url) {
  return widgetButton({
    className: "do document-type-remove document-item-remove",
    label: "",
    icon: Icon[".fas.fa-minus"],
    title: i18n.t(`editor.document-items.${kind}.remove.button.title`),
    onClick: (e) => {
      e.preventDefault();
      removeItemURL(kind, url, view);
    }
  });
}

// The empty block, as dokieli UI: never part of the document
function placeholderWidget(view, kind, open) {
  const { id } = DOCUMENT_ITEMS[kind];
  const dl = fragmentFromString(`<dl class="do document-item-placeholder" data-item="${kind}"><dt>${i18n.tDoc(`${id}.dt.textContent`)}</dt><dd></dd></dl>`).firstElementChild;
  dl.setAttribute("contenteditable", "false");
  dl.querySelector("dd").appendChild(addOrSearch(view, kind, open));
  return dl;
}

function entryURL(dd, rel) {
  let url = null;
  dd.descendants((node) => {
    if (url) return false;
    node.marks?.forEach((mark) => {
      const { rel: rels, href } = mark.attrs.originalAttributes || {};
      if (!url && href && String(rels || "").split(/\s+/).includes(rel)) url = href;
    });
  });
  return url;
}

const widgetSpec = (key, side) => ({ key, side, ignoreSelection: true, stopEvent: () => true });

function pdfMessage(key, vars = {}) {
  const message = { content: `<span data-i18n="${key}">${i18n.t(`${key}.textContent`, vars)}</span>`, type: "error", timer: null };
  addMessageToLog(message, Config.MessageLog);
  return showActionMessage(document.body, message);
}

// A PDF chosen from the author's files, added at the end of the document
function choosePdf(view) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "application/pdf,.pdf";
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    input.remove();
    if (!file) return;
    try {
      await addPdf(view, file, { pos: view.state.doc.content.size });
    }
    catch (error) {
      pdfMessage(error?.notPdf ? "editor.toolbar.pdf.form.not-pdf" : "editor.toolbar.pdf.form.failed", { error: error?.message || "" });
    }
  });
  input.hidden = true;
  document.body.appendChild(input);
  input.click();
}

function pdfAddWidget(view) {
  return widgetButton({
    className: "do document-type-add document-item-add document-pdf-add",
    label: i18n.t("editor.document-items.pdf.add.button.textContent"),
    icon: Icon[".fas.fa-plus"],
    onClick: (e) => {
      e.preventDefault();
      choosePdf(view);
    }
  });
}

function pdfRemoveWidget(view, id) {
  return widgetButton({
    className: "do document-type-remove document-item-remove document-pdf-remove",
    label: "",
    icon: Icon[".fas.fa-minus"],
    title: i18n.t("editor.document-items.pdf.remove.button.title"),
    onClick: (e) => {
      e.preventDefault();
      removePdfElement(view, id);
    }
  });
}

// The PDF's file, as its element links it
function pdfHref(node) {
  let href = null;
  node.descendants((child) => {
    if (href) return false;
    child.marks?.forEach((mark) => {
      const a = mark.attrs.originalAttributes || {};
      if (!href && a.href && String(a.rel || "").split(/\s+/).includes("fabio:hasRepresentation")) href = a.href;
    });
  });
  return href;
}

// One viewer per PDF element, kept while its widget is
const viewers = new Map();

function viewerWidget(view, id, href) {
  const viewer = new PdfViewer(view, { id, href });
  viewers.set(id, viewer);
  // pdf.js and the file load once the pages are in sight
  if (typeof IntersectionObserver !== "undefined") {
    const seen = new IntersectionObserver((entries) => {
      if (entries.some(e => e.isIntersecting)) {
        seen.disconnect();
        viewer.open();
      }
    });
    seen.observe(viewer.dom);
  }
  return viewer.dom;
}

function typedLabelWidget(view, id, typeIRI) {
  const label = document.createElement("button");
  label.className = "do pdf-typed-label";
  label.type = "button";
  label.textContent = typeLabel(typeIRI);
  label.title = i18n.t("pdf.viewer.typed-label.title");
  label.addEventListener("click", (e) => {
    e.preventDefault();
    openTypedPopover(view, id, label.getBoundingClientRect());
  });
  return label;
}

function buildDecorations(doc, open) {
  const decos = [];

  KINDS.forEach((kind, index) => {
    const { id, rel } = DOCUMENT_ITEMS[kind];
    const item = findDocumentItem(doc, id);
    const state = open === kind ? "search" : "add";

    if (!item) {
      decos.push(Decoration.widget(documentItemPosition(doc, id), (view) => placeholderWidget(view, kind, open), widgetSpec(`${kind}-placeholder-${state}`, index + 1)));
      return;
    }

    let off = item.pos + 1;
    let entries = 0;
    item.node.forEach((child) => {
      const url = child.type.name === "dd" ? entryURL(child, rel) : null;
      if (url) {
        entries++;
        decos.push(Decoration.widget(off + child.nodeSize - 1, (view) => removeWidget(view, kind, url), widgetSpec(`${kind}-remove-${url}`, 1)));
      }
      off += child.nodeSize;
    });

    // One agent per document
    if (kind !== "agent" || !entries) {
      decos.push(Decoration.widget(item.pos + 1 + item.node.content.size, (view) => addOrSearch(view, kind, open), widgetSpec(`${kind}-${state}`, 1)));
    }
  });

  // "+ Add PDF" after the document details' blocks, and a "−" on every PDF element
  decos.push(Decoration.widget(documentItemPosition(doc, "document-type"), (view) => pdfAddWidget(view), widgetSpec("pdf-add", 1)));

  findPdfElements(doc).forEach(({ id, pos, node }) => {
    decos.push(Decoration.widget(pos + node.nodeSize - 1, (view) => pdfRemoveWidget(view, id), widgetSpec(`pdf-remove-${id}`, 1)));
    const href = pdfHref(node);
    if (href) decos.push(Decoration.widget(pos + 1, (view) => viewerWidget(view, id, href), widgetSpec(`pdf-viewer-${id}-${href}`, -1)));
  });

  findTypedThings(doc).forEach(({ id, typeIRI, pos, node }) => {
    decos.push(Decoration.widget(pos + node.nodeSize, (view) => typedLabelWidget(view, id, typeIRI), widgetSpec(`pdf-typed-${id}-${typeIRI}`, 1)));
  });

  return DecorationSet.create(doc, decos);
}

export const documentItemsToolsPlugin = new Plugin({
  key: documentItemsToolsKey,
  state: {
    init: (_config, state) => ({ open: null, decorations: buildDecorations(state.doc, null) }),
    apply(tr, value, _oldState, newState) {
      const meta = tr.getMeta(documentItemsToolsKey);
      const open = meta ? meta.open : value.open;
      if (!meta && !tr.docChanged) return value;
      return { open, decorations: buildDecorations(newState.doc, open) };
    }
  },
  props: {
    decorations(state) { return documentItemsToolsKey.getState(state).decorations; }
  },
  // The highlights on a PDF's page follow the typed passages in its text
  view: () => ({
    update(view, previous) {
      if (view.state.doc.eq(previous.doc)) return;
      viewers.forEach((viewer, id) => {
        if (!viewer.dom.isConnected) viewers.delete(id);
        else viewer.refresh();
      });
    }
  })
});

