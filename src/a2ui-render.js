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

// The A2UI renderer: @a2ui/lit's elements for the basic catalog, and markdown in a Text (@a2ui/markdown-it, its HTML
// sanitised as a conversation turn is). Loaded by a2ui.js in a chunk of its own when a surface first arrives.

import { MessageProcessor } from '@a2ui/web_core';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import { registerUniversalElement, setMarkdownRenderer } from '@a2ui/web_core/universal';
import { renderMarkdown } from '@a2ui/markdown-it';
import '@a2ui/lit';
import { domSanitize } from './utils/sanitization.js';
import { CONVERSATION_SANITIZE, eventForAction } from './a2ui.js';

let registered = false;

/** A Text's markdown as HTML, sanitised the way dokieli sanitises a conversation turn. */
export async function markdownHTML(value, options) {
  return domSanitize(await renderMarkdown(String(value ?? ''), options), CONVERSATION_SANITIZE);
}

// The catalog's elements and the markdown renderer are registered once, on first use
function register() {
  if (registered) return;
  for (const component of basicCatalog.components.values()) registerUniversalElement(component);
  setMarkdownRenderer(markdownHTML);
  registered = true;
}

/** Draws a surface's messages into `host`; `onEvent` takes each event (the user's answer), once. */
export function mountSurface(host, messages, { onEvent } = {}) {
  register();

  const processor = new MessageProcessor([basicCatalog], (action) => {
    if (host.dataset.answered) return;
    host.dataset.answered = 'true';
    for (const el of host.querySelectorAll('button')) el.disabled = true;
    onEvent?.(eventForAction(action), messages);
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
