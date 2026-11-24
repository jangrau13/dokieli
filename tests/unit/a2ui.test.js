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
// form kept in the user's own storage, and the request that carries an answer back.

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
    a2ui.mountSurface(host, MESSAGES, { onEvent: (event) => events.push(event) });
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
    a2ui.renderSurfaces(list, { onEvent: (event, messages) => seen.push([event, messages]) });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(list.querySelector('a2ui-surface')).not.toBeNull();
    expect(a2ui.renderSurfaces(list, { onEvent: (event, messages) => seen.push([event, messages]) })).toHaveLength(0);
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

  it('writes the shape into <storage>forms/, public, and answers its address', async () => {
    const put = vi.fn().mockResolvedValue({ status: 201 });
    const setPublic = vi.fn().mockResolvedValue();
    const link = await a2ui.saveFormDefinition({ form, storage, put, setPublic });

    expect(link).toBe('https://storage.example/alice/forms/stock.ttl#form');
    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[0][0]).toBe('https://storage.example/alice/forms/');
    expect(put.mock.calls[0][3]).toBe(null);
    expect(put.mock.calls[0][4]).toEqual({ headers: { 'If-None-Match': '*' } });
    expect(put.mock.calls[1][0]).toBe('https://storage.example/alice/forms/stock.ttl');
    expect(put.mock.calls[1][1]).toBe(form.shape);
    expect(put.mock.calls[1][2]).toBe('text/turtle');
    expect(setPublic.mock.calls).toEqual([['https://storage.example/alice/forms/', true], ['https://storage.example/alice/forms/stock.ttl', true]]);
  });

  it('keeps a form that is there already', async () => {
    const put = vi.fn()
      .mockResolvedValueOnce({ status: 201 })
      .mockRejectedValueOnce(Object.assign(new Error('exists'), { status: 412 }));
    const setPublic = vi.fn().mockResolvedValue();
    expect(await a2ui.saveFormDefinition({ form, storage, put, setPublic })).toBe('https://storage.example/alice/forms/stock.ttl#form');
    expect(setPublic).toHaveBeenCalledTimes(1);
  });

  it('writes the form with the user\'s own requests: a PUT of the container, then of the shape', async () => {
    // (put as dokieli's Config.Storage.put makes it: the browser's fetch with the user's session)
    const requests = [];
    const fetchMock = vi.fn(async (url, init) => { requests.push({ url, ...init }); return { ok: true, status: 201 }; });
    const put = (url, data, type, links, options = {}) => fetchMock(url, { method: 'PUT', body: data, headers: { 'Content-Type': type, ...options.headers } });
    const link = await a2ui.saveFormDefinition({ form, storage, put, setPublic: vi.fn() });
    expect(link).toBe('https://storage.example/alice/forms/stock.ttl#form');
    expect(requests.map(r => r.url)).toEqual(['https://storage.example/alice/forms/', 'https://storage.example/alice/forms/stock.ttl']);
    expect(requests[1].body).toBe(form.shape);
    expect(requests[1].headers['Content-Type']).toBe('text/turtle');
    expect(requests[1].headers['If-None-Match']).toBe('*');
  });

  it('refuses without the user\'s storage, and does not hide a write that failed', async () => {
    await expect(a2ui.saveFormDefinition({ form, storage: null, put: vi.fn(), setPublic: vi.fn() })).rejects.toThrow(/no storage/);
    const put = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('exists'), { status: 412 }))
      .mockRejectedValueOnce(Object.assign(new Error('denied'), { status: 403 }));
    await expect(a2ui.saveFormDefinition({ form, storage, put, setPublic: vi.fn() })).rejects.toThrow(/denied/);
  });
});
