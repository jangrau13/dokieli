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

// The structure of a real PDF, read by pdf.js: tests/unit/fixtures/paper.pdf has a title in its metadata, an
// abstract, four headings, paragraphs on two pages and a page number at the foot. (pdf.js's legacy build is the one
// that runs under Node; the browser gets its usual build.)

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readPdf } from '../../src/editor/utils/pdfAssets.js';

const fixture = readFileSync(resolve(process.cwd(), 'tests/unit/fixtures/paper.pdf'));

describe('reading a PDF with pdf.js', () => {
  let pdfjs;

  beforeAll(async () => {
    pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    globalThis.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  });

  it('reads its title, its page count, its sections and their paragraphs with pages', async () => {
    const structure = await readPdf(fixture, { pdfjs });

    expect(structure.title).toBe('A Small Paper About Rivers');
    expect(structure.pageCount).toBe(2);
    expect(structure.sections.map(s => s.title)).toEqual([null, 'Abstract', '1 Introduction', '2 Method', '3 Results', '4 Conclusion']);

    const paragraphs = structure.sections.flatMap(s => s.paragraphs);
    expect(paragraphs).toContainEqual({
      text: 'Rivers carry water downhill. A model of a river is useful when it helps people to reason about floods, drought and land use. In this paper we describe one such model and what it says about a small catchment.',
      page: 1
    });
    expect(paragraphs).toContainEqual({
      text: 'Flow followed rainfall with a lag of about one day in the first season and of about two days in the second. The soil store filled more slowly than the channel emptied in both seasons.',
      page: 2
    });

    // The page numbers at the foot are not text of the paper
    expect(paragraphs.map(p => p.text)).not.toContain('1');
    expect(paragraphs.map(p => p.text)).not.toContain('2');
    // Every paragraph says which page it starts on
    expect(paragraphs.every(p => p.page >= 1 && p.page <= 2)).toBe(true);
  });
});
