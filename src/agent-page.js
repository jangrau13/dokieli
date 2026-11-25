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

// The agent in the author's browser: when the document's agent offers codemode's configuration for the document (its
// Link rel https://w3id.org/codemode#configuration), a request runs here instead of in the agent's inbox. codemode
// (from the agent's /codemode/codemode.js) opens the configuration with the author's sign-in for the Semantic MCPs it
// marks; pi's agent loop asks the model (Config.Agent.Model: an OpenAI-compatible server, Ollama on the author's
// machine by default) and runs its scripts in codemode. Each request opens codemode afresh (the actions change the
// stored document); the conversation goes on from the earlier requests about the document while the page is open.
// The document's changes come in afterwards as remote changes.

import Config from './config.js';

const CONFIGURATION = 'https://w3id.org/codemode#configuration';
const MODEL_KEY = 'DO.Config.Agent.Model';
// The most scripts a request runs before it is stopped
const MAX_SCRIPTS = 30;

// The conversations of this page's lifetime, by document
const conversations = new Map();
// codemode's browser build, by the agent's origin
const builds = new Map();

// The model: what the author set (localStorage), else the default
export function agentModel() {
  try {
    const set = JSON.parse(localStorage.getItem(MODEL_KEY) || 'null');
    if (set?.baseUrl && set?.model) return { apiKey: 'ollama', ...set };
  }
  catch { /* the default */ }
  return Config.Agent.Model;
}

// The targets of a Link header with a relation
function linkTargets(header, rel) {
  return (header || '').split(/,(?=\s*<)/).flatMap((part) => {
    const m = /^\s*<([^>]*)>(.*)$/.exec(part);
    if (!m) return [];
    const rels = /;\s*rel="?([^";]+)"?/.exec(m[2])?.[1]?.split(/\s+/) || [];
    return rels.includes(rel) ? [m[1]] : [];
  });
}

// codemode's configuration for the document, as the agent offers it; null when it offers none
export async function codemodeConfiguration(agent, documentURL) {
  const url = new URL(agent);
  url.hash = '';
  url.searchParams.set('document', documentURL);
  try {
    const response = await fetch(url.href, { method: 'HEAD' });
    const target = linkTargets(response.headers.get('link'), CONFIGURATION)[0];
    return target ? new URL(target, url).href : null;
  }
  catch {
    return null;
  }
}

function codemodeBuild(agent) {
  const origin = new URL(agent).origin;
  if (!builds.has(origin)) builds.set(origin, import(/* webpackIgnore: true */ `${origin}/codemode/codemode.js`));
  return builds.get(origin);
}

// The author's request as the model reads it (the words the agent's own runs use)
function userText({ prompt, context, documentURL, title }) {
  const quote = (s) => `"${s.replace(/\s+/g, ' ').trim()}"`;
  const where = `on the page ${title ? `${quote(title)} ` : ''}(${documentURL})`;
  const selectors = context?.selector || [];
  const exact = selectors.map((s) => s.exact).find(Boolean);
  const part = selectors.map((s) => (s.type === 'FragmentSelector' ? s.value : undefined)).find(Boolean);
  return [
    `The user asks you, ${where}:`,
    prompt || '(no text)',
    ...(exact ? [`They selected the text ${quote(exact)}${part ? ` (in the part ${documentURL}#${part})` : ''}.`] : []),
  ].join('\n');
}

// The text of an assistant message
const textOf = (message) => (message?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('').trim();

// Runs the request here; the agent's reply (text), or throws. `onProgress` hears what the agent is doing: thinking,
// running its nth script, or writing its reply (with the text so far)
export async function runAgentInPage({ prompt, context, agent, configuration, documentURL, title, onProgress }) {
  const { open, codemodeAgent } = await codemodeBuild(agent);
  const login = (input, init) => Config.Session.authFetch(new Request(input, init));
  const controller = new AbortController();
  const opened = await open(configuration, { login, signal: controller.signal });
  try {
    const pi = codemodeAgent(opened, agentModel(), { signal: controller.signal, messages: conversations.get(documentURL) || [] });
    let scripts = 0;
    let text = '';
    pi.subscribe((event) => {
      if (event.type === 'message_start' && event.message?.role === 'assistant') {
        text = '';
        onProgress?.({ state: 'thinking' });
      }
      else if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
        text += event.assistantMessageEvent.delta;
        onProgress?.({ state: 'writing', text });
      }
      else if (event.type === 'tool_execution_start') {
        scripts += 1;
        onProgress?.({ state: 'working', step: scripts });
        if (scripts > MAX_SCRIPTS) pi.abort();
      }
    });
    await pi.prompt(userText({ prompt, context, documentURL, title }));
    conversations.set(documentURL, pi.state.messages);
    if (pi.state.errorMessage) throw new Error(pi.state.errorMessage);
    const last = [...pi.state.messages].reverse().find((m) => m.role === 'assistant');
    return textOf(last);
  }
  finally {
    controller.abort();
    await opened.close();
  }
}
