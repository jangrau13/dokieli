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

import { test, expect } from 'vitest';
import Config from '../../src/config.js';
import { normalizeWhitespace } from '../../src/utils/normalization.js';
import { getDocument } from '../../src/doc.js';

const BLOCK = '#//<![CDATA[\n@prefix ex: <https://example.org/> .\n<#k7f> a ex:Q8z .\n#//]]>';

// A data block's line breaks are part of it: its first line is a comment (#//<![CDATA[), and joined to the rest it
// would make the whole block one comment
test('a data block keeps its line breaks; other text is collapsed as before', () => {
  const doc = document.implementation.createHTMLDocument('k7f');
  doc.head.innerHTML = `<script id="meta-turtle" type="text/turtle">${BLOCK}</script>`;
  doc.body.innerHTML = '<div>k7f\n\n  q8z</div>';
  normalizeWhitespace(doc.documentElement);
  expect(doc.querySelector('script').textContent).toBe(BLOCK);
  expect(doc.querySelector('div').textContent).toBe('k7f q8z');
});

test('a page saved keeps its data block as it is', () => {
  const doc = document.implementation.createHTMLDocument('k7f');
  doc.head.innerHTML = `<script id="meta-turtle" title="Turtle" type="text/turtle">${BLOCK}</script>`;
  doc.body.innerHTML = '<main><article><h1>k7f</h1></article></main>';
  const html = getDocument(doc.documentElement.outerHTML, { ...Config.DOMProcessing, format: true, sanitize: true, normalize: true });
  expect(html).toContain(BLOCK);
});
