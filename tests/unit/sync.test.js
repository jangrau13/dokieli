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

import { test, expect, vi, } from 'vitest';
import {
  changesDataBlock,
  disableAutoSave,
  enableAutoSave
} from '../../src/sync.js';
import * as storage from '../../src/storage.js';
import Config from '../../src/config.js';

test('disableAutoSave removes the edit handlers and keeps the autosave preference', async () => {
  const removeEventListener = vi.spyOn(document, 'removeEventListener');
  const updateItem = vi.spyOn(storage, 'updateDeviceStorageItem').mockResolvedValue(undefined);

  // Autosave listens for edits rather than running on an interval
  const indexedDBHandler = vi.fn();
  const httpHandler = vi.fn();
  Config.AutoSave.Items['key'] = {
    IndexedDB: { handler: indexedDBHandler },
    http: { handler: httpHandler },
  };

  await disableAutoSave('key', { method: 'IndexedDB' });
  ['input', 'paste', 'keydown'].forEach(type => {
    expect(removeEventListener).toHaveBeenCalledWith(type, indexedDBHandler);
  });
  expect(Config.AutoSave.Items['key'].IndexedDB.handler).toBeUndefined();

  await disableAutoSave('key', { method: ['http'] });
  ['input', 'paste', 'keydown'].forEach(type => {
    expect(removeEventListener).toHaveBeenCalledWith(type, httpHandler);
  });
  expect(Config.AutoSave.Items['key'].http.handler).toBeUndefined();

  // Leaving edit mode disables the handlers; only the autosave toggle changes the preference
  expect(updateItem).not.toHaveBeenCalled();

  removeEventListener.mockRestore();
});

test('disableAutoSave ignores keys and methods it never enabled', async () => {
  global.clearInterval = vi.fn();
  vi.spyOn(storage, 'updateDeviceStorageItem').mockResolvedValue(undefined);

  await disableAutoSave('never-enabled', { method: 'IndexedDB' });

  Config.AutoSave.Items['partial'] = { IndexedDB: { id: 1 } };
  await disableAutoSave('partial', { method: 'http' });

  expect(global.clearInterval).not.toHaveBeenCalled();
});


test.skip('enableAutoSave sets interval for localStorage and http methods', async () => {
  vi.useFakeTimers();

  // Config.AutoSave.Items['key-1'] = {};

  await enableAutoSave('key-1', { method: 'localStorage' });
  expect(Config.AutoSave.Items['key-1'].localStorage.digestSRI).toBeDefined();

  await enableAutoSave('key-1', { method: 'http' });
  expect(Config.AutoSave.Items['key-1'].http.id).toBeDefined();

  disableAutoSave('key-1', { method: ['localStorage', 'http'] });
  vi.useRealTimers();
});
test('markLocalSnapshotPublished marks the latest snapshot when it already holds the saved content', async () => {
  const { autoSave, markLocalSnapshotPublished } = await import('../../src/sync.js');
  const { getHash } = await import('../../src/util.js');
  const { getDocument } = await import('../../src/doc.js');

  const hash = await getHash(getDocument(null, { ...Config.DOMProcessing, format: true, sanitize: true, normalize: true }));
  Config.AutoSave.Items['https://example.org/doc'] = { IndexedDB: { digestSRI: hash } };

  vi.spyOn(storage, 'getDeviceStorageItem').mockResolvedValue({ items: ['https://example.org/doc#latest', 'https://example.org/doc#older'] });
  const updateItem = vi.spyOn(storage, 'updateDeviceStorageItem').mockResolvedValue(undefined);
  const updateStorage = vi.spyOn(storage, 'updateStorage').mockResolvedValue(undefined);

  await markLocalSnapshotPublished('https://example.org/doc');

  expect(updateStorage).not.toHaveBeenCalled();
  expect(updateItem).toHaveBeenCalledWith('https://example.org/doc#latest', { published: expect.any(String) });

  updateItem.mockClear();
  await autoSave('https://example.org/doc', { method: 'IndexedDB' });
  expect(updateItem).not.toHaveBeenCalled();
});

test('syncLocalRemoteResource discards unsaved device copies when asked, and keeps them otherwise', async () => {
  const { syncLocalRemoteResource } = await import('../../src/sync.js');
  const { getDocument } = await import('../../src/doc.js');

  const url = 'https://example.org/unsaved';
  const items = {
    [url]: { items: [`${url}#unsaved-2`, `${url}#unsaved-1`, `${url}#saved`, `${url}#unsaved-old`] },
    [`${url}#unsaved-2`]: { id: `${url}#unsaved-2`, content: '<html><body><p>2</p></body></html>', mediaType: 'text/html', updated: '2026-10-22T10:02:00Z' },
    [`${url}#unsaved-1`]: { id: `${url}#unsaved-1`, content: '<html><body><p>1</p></body></html>', mediaType: 'text/html', updated: '2026-10-22T10:01:00Z' },
    [`${url}#saved`]: { id: `${url}#saved`, published: '2026-10-22T10:00:00Z' },
    [`${url}#unsaved-old`]: { id: `${url}#unsaved-old` }
  };
  const previousURL = Config.DocumentURL;
  const previousStorage = Config.Storage;
  Config.DocumentURL = url;
  const remote = getDocument(null, { ...Config.DOMProcessing, format: true, sanitize: true, normalize: true });
  Config.Storage = { get: vi.fn(async () => new Response(remote, { headers: { 'Content-Type': 'text/html' } })) };
  vi.spyOn(storage, 'getDeviceStorageItem').mockImplementation(async key => items[key]);
  const remove = vi.spyOn(storage, 'removeDeviceStorageDocumentFromCollection').mockResolvedValue(undefined);

  try {
    await syncLocalRemoteResource({ discardUnsaved: true });
    expect(remove.mock.calls).toEqual([[url, `${url}#unsaved-2`], [url, `${url}#unsaved-1`]]);

    remove.mockClear();
    delete Config.Resource[url];
    await syncLocalRemoteResource();
    expect(remove).not.toHaveBeenCalled();
  }
  finally {
    Config.DocumentURL = previousURL;
    Config.Storage = previousStorage;
    delete Config.Resource[url];
    vi.restoreAllMocks();
  }
});

test('a device copy the remote already has is marked published, so that it is not taken for a change still to save', async () => {
  const { syncLocalRemoteResource } = await import('../../src/sync.js');
  const { getDocument } = await import('../../src/doc.js');
  const { getHash } = await import('../../src/util.js');

  const url = 'https://example.org/same';
  const previousURL = Config.DocumentURL;
  const previousStorage = Config.Storage;
  Config.DocumentURL = url;
  const remote = getDocument(null, { ...Config.DOMProcessing, format: true, sanitize: true, normalize: true });
  const items = {
    [url]: { items: [`${url}#copy`] },
    [`${url}#copy`]: { id: `${url}#copy`, content: remote, digestSRI: await getHash(remote), mediaType: 'text/html', updated: '2026-12-05T10:00:00Z' }
  };
  Config.Storage = { get: vi.fn(async () => new Response(remote, { headers: { 'Content-Type': 'text/html', 'Last-Modified': 'Fri, 04 Dec 2026 10:00:00 GMT' } })), put: vi.fn() };
  vi.spyOn(storage, 'getDeviceStorageItem').mockImplementation(async key => items[key]);
  const update = vi.spyOn(storage, 'updateDeviceStorageItem').mockResolvedValue(undefined);

  try {
    await syncLocalRemoteResource();
    expect(update).toHaveBeenCalledWith(`${url}#copy`, { published: '2026-12-04T10:00:00.000Z' });
    expect(Config.Storage.put).not.toHaveBeenCalled();

    // (a remote that did not answer with its copy: nothing is taken for saved)
    update.mockClear();
    Config.Storage.get = vi.fn(async () => { throw Object.assign(new Error('Not Found'), { status: 404 }); });
    Config.Resource[url] = { ...Config.Resource[url], data: remote };
    await syncLocalRemoteResource();
    expect(update).not.toHaveBeenCalled();
  }
  finally {
    Config.DocumentURL = previousURL;
    Config.Storage = previousStorage;
    delete Config.Resource[url];
    vi.restoreAllMocks();
  }
});

// The changes a MutationObserver sees while `change` runs
async function mutationsOf(change) {
  const seen = [];
  const observer = new MutationObserver((ms) => seen.push(...ms));
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['type'] });
  change();
  await new Promise((r) => setTimeout(r, 0));
  seen.push(...observer.takeRecords());
  observer.disconnect();
  return seen;
}

test('a data block added, changed or removed by a script is a change of the document\'s data; other changes are not', async () => {
  let block;
  expect((await mutationsOf(() => {
    block = document.createElement('script');
    block.type = 'text/turtle';
    block.textContent = '<#k7f> a <#q8z> .';
    document.head.appendChild(block);
  })).some(changesDataBlock)).toBe(true);
  expect((await mutationsOf(() => { block.textContent = '<#k7f> a <#w2m> .'; })).some(changesDataBlock)).toBe(true);
  expect((await mutationsOf(() => { block.firstChild.data = '<#k7f> a <#q8z> .'; })).some(changesDataBlock)).toBe(true);
  expect((await mutationsOf(() => { block.remove(); })).some(changesDataBlock)).toBe(true);

  expect((await mutationsOf(() => {
    const section = document.createElement('section');
    section.innerHTML = '<script type="application/ld+json">{"@id": "#k7f"}</script>';
    document.body.appendChild(section);
  })).some(changesDataBlock)).toBe(true);

  expect((await mutationsOf(() => {
    const p = document.createElement('p');
    p.textContent = 'k7f';
    document.body.appendChild(p);
    p.textContent = 'q8z';
  })).some(changesDataBlock)).toBe(false);
  expect((await mutationsOf(() => {
    const code = document.createElement('script');
    code.textContent = 'void 0';
    document.head.appendChild(code);
  })).some(changesDataBlock)).toBe(false);
});

test('autosave watches the data blocks while it is on, and stops when it is off', async () => {
  vi.spyOn(storage, 'updateDeviceStorageItem').mockResolvedValue(undefined);
  await enableAutoSave('data-key', { method: 'IndexedDB' });
  const observer = Config.AutoSave.Items['data-key'].IndexedDB.observer;
  expect(observer).toBeInstanceOf(MutationObserver);
  const disconnect = vi.spyOn(observer, 'disconnect');
  await disableAutoSave('data-key', { method: 'IndexedDB' });
  expect(disconnect).toHaveBeenCalled();
  expect(Config.AutoSave.Items['data-key'].IndexedDB.observer).toBeUndefined();
});

test('a script that waits for its change of the data to be saved has it saved at once, without waiting for the pause', async () => {
  vi.spyOn(storage, 'updateDeviceStorageItem').mockResolvedValue(undefined);
  // (remote autosave off: the save ends with the device's copy)
  vi.spyOn(storage, 'getDeviceStorageItem').mockResolvedValue({ autoSave: false });
  await enableAutoSave('now-key', { method: 'IndexedDB' });
  const block = document.createElement('script');
  block.type = 'text/turtle';
  block.textContent = '<#k7f> a <#q8z> .';
  document.head.appendChild(block);
  const waits = [];
  document.dispatchEvent(new CustomEvent('page-data-changed', { detail: { waitUntil: (p) => waits.push(p) } }));
  expect(waits).toHaveLength(1);
  await expect(waits[0]).resolves.toBeUndefined();

  const remove = vi.spyOn(document, 'removeEventListener');
  await disableAutoSave('now-key', { method: 'IndexedDB' });
  expect(remove).toHaveBeenCalledWith('page-data-changed', expect.any(Function));
  expect(Config.AutoSave.Items['now-key'].IndexedDB.saveNow).toBeUndefined();
  block.remove();
  vi.restoreAllMocks();
});

test('a save the remote does not have fails with dokieli\'s words of why', async () => {
  vi.spyOn(storage, 'updateDeviceStorageItem').mockResolvedValue(undefined);
  const items = { 'why-key': { autoSave: false, items: ['why-key#1'] }, 'why-key#1': { id: 'why-key#1' } };
  vi.spyOn(storage, 'getDeviceStorageItem').mockImplementation(async (k) => items[k] ?? items['why-key']);
  const previousURL = Config.DocumentURL;
  Config.DocumentURL = 'why-key';
  await enableAutoSave('why-key', { method: 'IndexedDB' });
  const waits = [];
  document.dispatchEvent(new CustomEvent('page-data-changed', { detail: { waitUntil: (p) => waits.push(p) } }));
  await expect(waits[0]).rejects.toThrow('Changes will be saved only locally because autosave is disabled.');
  items['why-key#1'].published = '2026-12-02T10:00:00Z';
  const again = [];
  document.dispatchEvent(new CustomEvent('page-data-changed', { detail: { waitUntil: (p) => again.push(p) } }));
  await expect(again[0]).resolves.toBeUndefined();
  await disableAutoSave('why-key', { method: 'IndexedDB' });
  Config.DocumentURL = previousURL;
  vi.restoreAllMocks();
});
