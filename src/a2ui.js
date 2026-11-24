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
// as an attachment of a turn of the conversation, drawn inside the agent chat, and the user's answer to them: a button
// tap or a form submit goes back to the agent as { surface, event, data }. The renderer (@a2ui/lit, a2ui-render.js) is
// loaded in a chunk of its own when the first surface arrives. A form the agent built for a type is kept first in the
// user's own storage as a SHACL NodeShape, private to the user (the page links it); dokieli reads the forms the page
// links with the user's session and sends them with each request and answer, so that the agent can reuse them without
// any access to the user's storage. The answers themselves are saved by the agent on the page.

// A conversation turn is text to read: dokieli's usual allowance for scripts and frames does not apply
export const CONVERSATION_SANITIZE = { ADD_TAGS: [], FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'style'] };

let renderer = null;

/** The A2UI renderer (a2ui-render.js), loaded once, in a chunk of its own. */
export function loadRenderer() {
  renderer ??= import(/* webpackChunkName: "a2ui" */ './a2ui-render.js').catch((error) => { renderer = null; throw error; });
  return renderer;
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

/** Draws a surface's messages into `host`; `onEvent` takes each event (the user's answer) and the messages, once. */
export async function mountSurface(host, messages, { onEvent } = {}) {
  const { mountSurface: mount } = await loadRenderer();
  return mount(host, messages, { onEvent });
}

/** Draws every surface in a rendered conversation list that is not drawn yet; the renderer is loaded only when there is
 *  one. Answers the processors of those drawn. */
export async function renderSurfaces(root, { onEvent } = {}) {
  const items = [...root.querySelectorAll('[data-a2ui]')].filter(item => !item.dataset.rendered);
  if (!items.length) return [];
  for (const item of items) item.dataset.rendered = 'true';

  let mount;
  try {
    ({ mountSurface: mount } = await loadRenderer());
  }
  catch (error) {
    console.warn('dokieli: could not load the renderer of the agent\'s surfaces', error);
    return [];
  }

  const rendered = [];
  for (const item of items) {
    let messages;
    try { messages = JSON.parse(item.dataset.a2ui); }
    catch { continue; }
    try {
      rendered.push(mount(item, messages, { onEvent }));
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
 * Keeps a form the agent built from a type in the user's storage: the SHACL shape it sends, in `<storage>forms/<name>`,
 * private to the user. `put` is the user's own write (Config.Storage.put); `privateContainer` gives a container the
 * owner's access only, for what it holds too (setContainerACL, not public), and `privateResource` takes public read off
 * a resource (setPublicRead(url, false)), as dokieli does for its own private settings. All go through the user's
 * Solid session; the agent gets no token. Answers: the form's address, `<document>#form`.
 */
export async function saveFormDefinition({ form, storage, put, privateContainer, privateResource }) {
  if (!storage) throw new Error('no storage of the signed-in user to keep the form in');
  if (!form?.shape || !form?.name) throw new Error('the form has no shape to keep');
  const container = new URL('forms/', storage).href;
  try {
    await put(container, '', 'text/turtle', null, { headers: { 'If-None-Match': '*' } });
    await privateContainer?.(container);
  }
  catch (e) {
    if (!exists(e)) throw e;
  }
  const url = new URL(form.name, container).href;
  try {
    await put(url, form.shape, 'text/turtle', null, { headers: { 'If-None-Match': '*' } });
  }
  catch (e) {
    if (!exists(e)) throw e;
  }
  // (also a form kept before, when forms were public: no one but the user reads it)
  await privateResource?.(url);
  return `${url}#form`;
}

/** The documents of the forms a page links (its Forms item: rel sh:shapesGraph), without fragments, each once. */
export function formLinks(root = document) {
  const links = [...root.querySelectorAll('#document-forms a[href]')]
    .filter(a => (a.getAttribute('rel') || '').split(/\s+/).some(r => r === 'sh:shapesGraph' || r === 'http://www.w3.org/ns/shacl#shapesGraph'))
    .map(a => { try { const u = new URL(a.getAttribute('href'), root.baseURI || undefined); u.hash = ''; return u.href; } catch { return null; } })
    .filter(Boolean);
  return [...new Set(links)];
}

/** The most forms sent with a request. */
export const MAX_FORMS = 20;

/** The forms at `links`, read with the user's own session (`fetch`): [{ url, content }]; one that cannot be read is left
 *  out (the agent then builds the form again). */
export async function readFormShapes(links, { fetch }) {
  const read = await Promise.all(links.slice(0, MAX_FORMS).map(async (url) => {
    try {
      const response = await fetch(url, { method: 'GET', headers: { 'Accept': 'text/turtle' } });
      if (!response?.ok) return null;
      const type = response.headers?.get?.('Content-Type') || 'text/turtle';
      if (!/^text\/turtle\b/.test(type)) return null;
      return { url, content: await response.text() };
    }
    catch {
      return null;
    }
  }));
  return read.filter(Boolean);
}

/** The forms as attachments of a request's object, as the agent takes them. */
export function formAttachments(shapes) {
  return (shapes || []).map(({ url, content }) => ({ 'type': 'Object', 'mediaType': 'text/turtle', 'url': url, 'content': content }));
}
