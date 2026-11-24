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

// The agent's surfaces in the chat: the messages of an attachment, the form a surface asks, an event from a click, the
// renderer loaded only when a surface arrives, markdown in a Text, the form kept private in the user's own storage, the
// forms the document links read with the user's session, and the requests that carry them and an answer back.

import { readFileSync } from 'node:fs';

import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';

vi.mock('@dokieli/notifications', async (importOriginal) => ({ ...(await importOriginal()), discoverInbox: vi.fn(), postNotification: vi.fn() }));
vi.mock('../../src/consent.js', async (importOriginal) => ({ ...(await importOriginal()), requestOriginConsent: vi.fn() }));

const SID = 'surface-1';

const MESSAGES = [
  { version: '1.0', createSurface: { surfaceId: SID, catalogId: 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json' } },
  {
    version: '1.0',
    updateComponents: {
      surfaceId: SID,
      components: [
        { id: 'root', component: 'Column', children: ['heading', 'field_f1', 'submit'] },
        { id: 'heading', component: 'Text', text: { '@path': '/heading' } },
        { id: 'field_f1', component: 'TextField', label: 'Name', value: { '@path': '/values/f1' } },
        { id: 'submit_label', component: 'Text', text: 'Save' },
        { id: 'submit', component: 'Button', child: 'submit_label', variant: 'primary', action: { event: { name: 'submit', context: { f1: { '@path': '/values/f1' } } } } }
      ]
    }
  },
  {
    version: '1.0',
    updateDataModel: {
      surfaceId: SID,
      path: '/',
      value: {
        heading: 'New Stock',
        values: { f1: '' },
        form: { type: 'https://example.org/onto#Stock', label: 'Stock', shape: '@prefix sh: <http://www.w3.org/ns/shacl#> .\n<#form> a sh:NodeShape .\n', name: 'stock.ttl' }
      }
    }
  }
];

const SURFACE_NOTE = { actor: 'https://agent.example/', content: '<p>Here you go.</p>', published: '2026-11-24T10:00:00Z', attachment: [{ type: 'Object', mediaType: 'application/json', content: JSON.stringify(MESSAGES) }] };

let a2ui;
let agent;

beforeAll(async () => {
  // (the setup's document is another realm's than vitest's globals: the A2UI elements are made in this one)
  for (const key of ['HTMLElement', 'customElements', 'Node', 'Element', 'Document', 'ShadowRoot', 'Event', 'CustomEvent', 'MutationObserver', 'HTMLInputElement']) {
    vi.stubGlobal(key, window[key]);
  }
  a2ui = await import('../../src/a2ui.js');
  agent = await import('../../src/agent.js');
});

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('the agent\'s surfaces', () => {
  it('reads the messages of an attachment, and the form a surface asks', () => {
    expect(a2ui.surfaceMessages(SURFACE_NOTE.attachment)).toEqual(MESSAGES);
    expect(a2ui.surfaceMessages([{ type: 'Object', mediaType: 'application/json', content: '{"a":1}' }])).toBeNull();
    expect(a2ui.surfaceMessages(null)).toBeNull();
    expect(a2ui.surfaceForm(MESSAGES)).toMatchObject({ type: 'https://example.org/onto#Stock', label: 'Stock', name: 'stock.ttl' });
    expect(a2ui.surfaceForm(MESSAGES.slice(0, 2))).toBeNull();
  });

  it('makes an event of an action, naming the surface', () => {
    expect(a2ui.eventForAction({ surfaceId: SID, name: 'submit', sourceComponentId: 'submit', timestamp: 't', context: { f1: 'x' } }))
      .toEqual({ surface: SID, event: 'submit', data: { f1: 'x' } });
    expect(a2ui.eventForAction({ surfaceId: SID, name: 'press' })).toEqual({ surface: SID, event: 'press', data: {} });
  });

  it('puts a surface in a conversation turn, and nothing in a turn without one', () => {
    const withSurface = agent.conversationItemHTML(SURFACE_NOTE, { agent: 'https://agent.example/' });
    const host = document.createElement('div');
    host.innerHTML = withSurface;
    const surface = host.querySelector('.agent-surface');
    expect(surface).not.toBeNull();
    expect(JSON.parse(surface.dataset.a2ui)).toEqual(MESSAGES);

    const plain = agent.conversationItemHTML({ actor: 'https://agent.example/', content: '<p>Done.</p>' }, { agent: 'https://agent.example/' });
    expect(plain).not.toContain('agent-surface');
  });

  it('draws a surface and sends a click back as an event, once', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const events = [];
    await a2ui.mountSurface(host, MESSAGES, { onEvent: (event) => events.push(event) });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(host.querySelector('a2ui-surface')).not.toBeNull();
    expect(host.textContent).toContain('New Stock');
    const input = host.querySelector('input');
    input.value = 'Deer';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));

    host.querySelector('button').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual([{ surface: SID, event: 'submit', data: { f1: 'Deer' } }]);
    expect(host.dataset.answered).toBe('true');
    expect(host.querySelector('button').disabled).toBe(true);

    host.querySelector('button').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toHaveLength(1);
  });

  it('draws every surface a conversation list holds', async () => {
    const list = document.createElement('ul');
    list.innerHTML = agent.conversationItemHTML(SURFACE_NOTE, { agent: 'https://agent.example/' });
    document.body.appendChild(list);
    const seen = [];
    expect(await a2ui.renderSurfaces(list, { onEvent: (event, messages) => seen.push([event, messages]) })).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(list.querySelector('a2ui-surface')).not.toBeNull();
    expect(await a2ui.renderSurfaces(list, { onEvent: (event, messages) => seen.push([event, messages]) })).toHaveLength(0);
    // (a click hands the event and the surface's messages on: a form the agent built is kept from them)
    list.querySelector('button').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seen).toEqual([[{ surface: SID, event: 'submit', data: { f1: '' } }, MESSAGES]]);
  });

  it('loads the renderer only when a surface arrives, in a chunk of its own', async () => {
    const source = readFileSync('src/a2ui.js', 'utf8');
    expect(source).not.toMatch(/^import .*@a2ui/m);
    expect(source).toMatch(/import\(\/\* webpackChunkName: "a2ui" \*\/ '\.\/a2ui-render\.js'\)/);
    const agentSource = readFileSync('src/agent.js', 'utf8');
    expect(agentSource).not.toMatch(/^import .*(@a2ui|a2ui-render)/m);
    // (a list with no surface does not load it)
    const list = document.createElement('ul');
    list.innerHTML = agent.conversationItemHTML({ actor: 'https://agent.example/', content: '<p>Done.</p>' }, { agent: 'https://agent.example/' });
    expect(await a2ui.renderSurfaces(list)).toEqual([]);
  });

  it('shows a Text\'s markdown, sanitised as a conversation turn', async () => {
    const { markdownHTML } = await import('../../src/a2ui-render.js');
    const html = await markdownHTML('Some **strong** words and a [link](https://example.org/).\n\n- one\n- two\n\n<script>alert(1)</script><iframe src="https://example.org/"></iframe>');
    expect(html).toContain('<strong>strong</strong>');
    expect(html).toContain('<a href="https://example.org/">link</a>');
    expect(html).toMatch(/<li>one<\/li>/);
    expect(html).not.toMatch(/<script|<iframe|alert\(1\)<\/script>/);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const messages = [
      MESSAGES[0],
      { version: '1.0', updateComponents: { surfaceId: SID, components: [{ id: 'root', component: 'Text', text: 'A **bold** step' }] } }
    ];
    await a2ui.mountSurface(host, messages);
    let strong = null;
    for (let i = 0; i < 50 && !strong; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      strong = host.querySelector('strong');
    }
    expect(strong?.textContent).toBe('bold');
  });

  it('carries the forms the document links with a request and an answer', () => {
    const forms = [{ url: 'https://storage.example/alice/forms/stock.ttl', content: '<#form> a <http://www.w3.org/ns/shacl#NodeShape> .\n' }];
    const attachment = { type: 'Object', mediaType: 'text/turtle', url: forms[0].url, content: forms[0].content };
    const request = agent.createAgentRequest({ prompt: 'Make a stock.', documentURL: 'https://example.org/article', actor: 'https://user.example/#me', published: 't', forms });
    expect(request.object.attachment).toEqual([attachment]);
    expect(agent.createAgentRequest({ prompt: 'Hi', documentURL: 'https://example.org/article', actor: 'https://user.example/#me', published: 't' }).object.attachment).toBeUndefined();
    const event = { surface: SID, event: 'press', data: { button: 'Go' } };
    const answer = agent.createAgentEventRequest({ event, documentURL: 'https://example.org/article', actor: 'https://user.example/#me', published: 't', forms });
    expect(answer.object.attachment).toEqual([{ type: 'Object', mediaType: 'application/json', content: JSON.stringify(event) }, attachment]);
  });

  it('carries an answer back as a Create with the event as its attachment', () => {
    const event = { surface: SID, event: 'submit', data: { f1: 'Deer', form: 'https://storage.example/forms/stock.ttl#form' } };
    const request = agent.createAgentEventRequest({ event, documentURL: 'https://example.org/article', actor: 'https://user.example/#me', published: '2026-11-24T10:00:00Z' });
    expect(request.type).toBe('Create');
    expect(request.actor).toBe('https://user.example/#me');
    expect(request.target).toBe('https://example.org/article');
    expect(request.object).toEqual({ type: 'Note', attachment: [{ type: 'Object', mediaType: 'application/json', content: JSON.stringify(event) }] });
  });
});

describe('a form kept in the user\'s storage', () => {
  const form = { type: 'https://example.org/onto#Stock', label: 'Stock', shape: '<#form> a <http://www.w3.org/ns/shacl#NodeShape> .\n', name: 'stock.ttl' };
  const storage = 'https://storage.example/alice/';

  it('writes the shape into <storage>forms/, private to the user, and answers its address', async () => {
    const put = vi.fn().mockResolvedValue({ status: 201 });
    const privateContainer = vi.fn().mockResolvedValue();
    const privateResource = vi.fn().mockResolvedValue();
    const link = await a2ui.saveFormDefinition({ form, storage, put, privateContainer, privateResource });

    expect(link).toBe('https://storage.example/alice/forms/stock.ttl#form');
    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[0][0]).toBe('https://storage.example/alice/forms/');
    expect(put.mock.calls[0][3]).toBe(null);
    expect(put.mock.calls[0][4]).toEqual({ headers: { 'If-None-Match': '*' } });
    expect(put.mock.calls[1][0]).toBe('https://storage.example/alice/forms/stock.ttl');
    expect(put.mock.calls[1][1]).toBe(form.shape);
    expect(put.mock.calls[1][2]).toBe('text/turtle');
    expect(privateContainer.mock.calls).toEqual([['https://storage.example/alice/forms/']]);
    expect(privateResource.mock.calls).toEqual([['https://storage.example/alice/forms/stock.ttl']]);
  });

  it('keeps a form that is there already, and makes it private (a form kept when forms were public)', async () => {
    const put = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('exists'), { status: 412 }))
      .mockRejectedValueOnce(Object.assign(new Error('exists'), { status: 412 }));
    const privateContainer = vi.fn().mockResolvedValue();
    const privateResource = vi.fn().mockResolvedValue();
    expect(await a2ui.saveFormDefinition({ form, storage, put, privateContainer, privateResource })).toBe('https://storage.example/alice/forms/stock.ttl#form');
    expect(privateContainer).not.toHaveBeenCalled();
    expect(privateResource.mock.calls).toEqual([['https://storage.example/alice/forms/stock.ttl']]);
  });

  it('does not hide a form it could not make private', async () => {
    const put = vi.fn().mockResolvedValue({ status: 201 });
    const privateResource = vi.fn().mockRejectedValue(Object.assign(new Error('no control'), { status: 403 }));
    await expect(a2ui.saveFormDefinition({ form, storage, put, privateContainer: vi.fn(), privateResource })).rejects.toThrow(/no control/);
  });

  it('writes the form with the user\'s own requests: a PUT of the container, then of the shape', async () => {
    // (put as dokieli's Config.Storage.put makes it: the browser's fetch with the user's session)
    const requests = [];
    const fetchMock = vi.fn(async (url, init) => { requests.push({ url, ...init }); return { ok: true, status: 201 }; });
    const put = (url, data, type, links, options = {}) => fetchMock(url, { method: 'PUT', body: data, headers: { 'Content-Type': type, ...options.headers } });
    const link = await a2ui.saveFormDefinition({ form, storage, put, privateContainer: vi.fn(), privateResource: vi.fn() });
    expect(link).toBe('https://storage.example/alice/forms/stock.ttl#form');
    expect(requests.map(r => r.url)).toEqual(['https://storage.example/alice/forms/', 'https://storage.example/alice/forms/stock.ttl']);
    expect(requests[1].body).toBe(form.shape);
    expect(requests[1].headers['Content-Type']).toBe('text/turtle');
    expect(requests[1].headers['If-None-Match']).toBe('*');
  });

  it('refuses without the user\'s storage, and does not hide a write that failed', async () => {
    await expect(a2ui.saveFormDefinition({ form, storage: null, put: vi.fn() })).rejects.toThrow(/no storage/);
    const put = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('exists'), { status: 412 }))
      .mockRejectedValueOnce(Object.assign(new Error('denied'), { status: 403 }));
    await expect(a2ui.saveFormDefinition({ form, storage, put, privateContainer: vi.fn(), privateResource: vi.fn() })).rejects.toThrow(/denied/);
  });
});

describe('the forms a document links', () => {
  it('finds the form documents of the Forms item, each once and without its fragment', () => {
    const root = document.createElement('div');
    root.innerHTML = `<dl id="document-forms"><dt>Forms</dt>
      <dd><a href="https://storage.example/alice/forms/stock.ttl" rel="sh:shapesGraph">stock</a></dd>
      <dd><a href="https://storage.example/alice/forms/stock.ttl#form" rel="sh:shapesGraph">stock again</a></dd>
      <dd><a href="https://storage.example/alice/forms/flow.ttl" rel="http://www.w3.org/ns/shacl#shapesGraph">flow</a></dd>
      <dd><a href="https://example.org/other" rel="dcterms:source">not a form</a></dd></dl>
      <p><a href="https://storage.example/alice/forms/elsewhere.ttl" rel="sh:shapesGraph">not in the item</a></p>`;
    expect(a2ui.formLinks(root)).toEqual(['https://storage.example/alice/forms/stock.ttl', 'https://storage.example/alice/forms/flow.ttl']);
  });

  it('reads them with the user\'s session, leaving out those it cannot read', async () => {
    const turtle = '<#form> a <http://www.w3.org/ns/shacl#NodeShape> .\n';
    const fetch = vi.fn(async (url) => {
      if (url.endsWith('stock.ttl')) return new Response(turtle, { status: 200, headers: { 'Content-Type': 'text/turtle; charset=utf-8' } });
      if (url.endsWith('page.html')) return new Response('<p>no</p>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      if (url.endsWith('gone.ttl')) throw new Error('network');
      return new Response('', { status: 403 });
    });
    const links = ['https://storage.example/alice/forms/stock.ttl', 'https://storage.example/bob/forms/flow.ttl', 'https://storage.example/page.html', 'https://storage.example/gone.ttl'];
    expect(await a2ui.readFormShapes(links, { fetch })).toEqual([{ url: links[0], content: turtle }]);
    expect(fetch.mock.calls[0][1]).toEqual({ method: 'GET', headers: { 'Accept': 'text/turtle' } });
  });
});
