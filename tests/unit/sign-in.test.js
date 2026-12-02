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

import { test, expect, vi } from 'vitest';
import Config from '../../src/config.js';
import '../../src/auth.js';

// A script that asks for the user's sign-in (page-sign-in) is given the session's fetch while someone is signed in
test('a script on the page is given the sign-in while someone is signed in, and nothing otherwise', async () => {
  const ask = () => {
    let given;
    document.dispatchEvent(new CustomEvent('page-sign-in', { detail: { use: (f) => { given = f; } } }));
    return given;
  };
  const previous = Config['Session'];
  try {
    Config['Session'] = { isActive: false, authFetch: vi.fn() };
    expect(ask()).toBeUndefined();
    const authFetch = vi.fn(async () => new Response('k7f'));
    Config['Session'] = { isActive: true, authFetch };
    const f = ask();
    expect(await (await f('https://example.org/q8z', { method: 'POST', body: 'w2m' })).text()).toBe('k7f');
    const request = authFetch.mock.calls[0][0];
    expect([request.url, request.method]).toEqual(['https://example.org/q8z', 'POST']);
  }
  finally {
    Config['Session'] = previous;
  }
});
