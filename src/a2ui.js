/*!
Copyright 2012-2026 Sarven Capadisli <https://csarven.ca/>
Copyright 2023-2026 Virginia Balseiro <https://virginiabalseiro.com/>

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

// The agent's surfaces: A2UI v1.0 messages (createSurface, updateComponents, updateDataModel, basic catalog) that come
// as an attachment of a turn of the conversation, drawn by @a2ui/lit inside the agent chat, and the user's answer to
// them: a button tap or a form submit goes back to the agent as { surface, event, data }. A form the agent built for a
// type is kept first in the user's own storage as a SHACL NodeShape (the page links it), so that the agent can reuse it;
// the answers themselves are saved by the agent on the page.

import { MessageProcessor } from '@a2ui/web_core';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import { registerUniversalElement } from '@a2ui/web_core/universal';
import '@a2ui/lit';

let registered = false;

// The catalog's elements are registered once, on first use
function registerElements() {
  if (registered) return;
  for (const component of basicCatalog.components.values()) registerUniversalElement(component);
  registered = true;
}

/** The A2UI messages an attachment list carries (the agent's surface), or null. */
export function surfaceMessages(attachments) {
  for (const attachment of [].concat(attachments || [])) {
    if (typeof attachment?.content !== 'string') continue;
    try {
      const messages = JSON.parse(attachment.content);
      if (Array.isArray(messages) && messages.some(m => m?.createSurface?.surfaceId)) return messages;
    }
    catch {
      // not a surface
    }
  }
  return null;
}

/** The form a surface asks for, when it is one the agent built from a type: { type, label, shape, name } or { link }. */
export function surfaceForm(messages) {
  for (const message of messages) {
    if (message?.updateDataModel?.value && typeof message.updateDataModel.value === 'object') {
      const form = message.updateDataModel.value.form;
      if (form && typeof form === 'object') return form;
    }
  }
  return null;
}

/** The event a surface's action makes: { surface, event, data }, as the agent takes it. */
export function eventForAction(action) {
  return {
    surface: action.surfaceId,
    event: action.name,
    data: action.context && typeof action.context === 'object' ? action.context : {}
  };
}

/** Draws a surface's messages into `host`; `onEvent` takes each event (the user's answer), once. */
export function mountSurface(host, messages, { onEvent } = {}) {
  registerElements();

  const processor = new MessageProcessor([basicCatalog], (action) => {
    if (host.dataset.answered) return;
    host.dataset.answered = 'true';
    for (const el of host.querySelectorAll('button')) el.disabled = true;
    onEvent?.(eventForAction(action));
  });

  let surface = null;
  processor.onSurfaceCreated(s => { surface = s; });
  processor.processMessages(messages);
  if (!surface) throw new Error('the surface was not created');

  const element = document.createElement('a2ui-surface');
  element.surface = surface;
  host.replaceChildren(element);
  return processor;
}

/** The messages of every surface in a rendered conversation list; each drawn when it arrives. */
export function renderSurfaces(root, { onEvent } = {}) {
  const rendered = [];
  for (const item of root.querySelectorAll('[data-a2ui]')) {
    if (item.dataset.rendered) continue;
    item.dataset.rendered = 'true';
    let messages;
    try { messages = JSON.parse(item.dataset.a2ui); }
    catch { continue; }
    try {
      const processor = mountSurface(item, messages, { onEvent });
      rendered.push(processor);
    }
    catch (error) {
      console.warn('dokieli: could not draw the agent\'s surface', error);
      item.textContent = '';
    }
  }
  return rendered;
}

/** Whether a form is already kept: a 412 from If-None-Match, or a 409 or 405 from a server that holds it. */
const exists = (e) => [405, 409, 412].includes(e?.status);

/**
 * Keeps a form the agent built from a type in the user's storage: the SHACL shape it sends, in `<storage>forms/<name>`.
 * `put` is the user's own write (Config.Storage.put), `setPublic` gives the form public read (setPublicRead); both go
 * through the user's Solid session, the agent gets no token. Answers: the form's address, `<document>#form`.
 */
export async function saveFormDefinition({ form, storage, put, setPublic }) {
  if (!storage) throw new Error('no storage of the signed-in user to keep the form in');
  if (!form?.shape || !form?.name) throw new Error('the form has no shape to keep');
  const container = new URL('forms/', storage).href;
  try {
    await put(container, '', 'text/turtle', null, { headers: { 'If-None-Match': '*' } });
    await setPublic?.(container, true);
  }
  catch (e) {
    if (!exists(e)) throw e;
  }
  const url = new URL(form.name, container).href;
  try {
    await put(url, form.shape, 'text/turtle', null, { headers: { 'If-None-Match': '*' } });
    await setPublic?.(url, true);
  }
  catch (e) {
    if (!exists(e)) throw e;
  }
  return `${url}#form`;
}
