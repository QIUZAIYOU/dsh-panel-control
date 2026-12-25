/**
 * Auto-classify smoke test.
 *
 * Drives the real route with a fake LLM service that enforces the same
 * reasoning-effort rule as the installed dsh-llm runtime, so a control the
 * model does not advertise fails before dispatch just like in the app.
 *
 *   node scripts/classify-smoke.mjs
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const STATE = await fs.mkdtemp(path.join(os.tmpdir(), 'dpc-classify-smoke-'));
// The module resolves its state directory (and logs) at import time.
process.env.DPC_STATE_DIR = STATE;
process.env.DPC_NUDGE = 'off';

// The 45-second classify deadline is recorded, never armed: every fake stream
// answers immediately, and a real timer would keep the process alive.
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => ({ __dpcTimer: true, fn, ms, rest, cleared: false });
globalThis.clearTimeout = (handle) => {
  if (handle && handle.__dpcTimer) {
    handle.cleared = true;
    return;
  }
  realClearTimeout(handle);
};

const failures = [];
function check(name, ok, detail) {
  if (ok) console.log('  ok   ' + name);
  else {
    failures.push(name + (detail ? ': ' + detail : ''));
    console.log('  FAIL ' + name + (detail ? ': ' + detail : ''));
  }
}
const wait = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));
const clone = (value) => JSON.parse(JSON.stringify(value));
const show = (value) => JSON.stringify(value).slice(0, 260);

const MODEL = 'deepseek-v4.1-flash-1214';
const LABEL = 'SECRET_LABEL_SHOULD_NOT_LEAK';
const REPLY = JSON.stringify({ groups: [{ name: '归组', ids: ['a', 'b'] }] });
const LOG_FILE = path.join(STATE, 'host.log');

async function readLog() {
  try {
    return await fs.readFile(LOG_FILE, 'utf8');
  } catch {
    return '';
  }
}

async function waitLog(text) {
  const until = Date.now() + 2000;
  while (Date.now() < until) {
    if ((await readLog()).includes(text)) return true;
    await wait(20);
  }
  return false;
}

/** Fake LLM service mirroring the runtime rules the plugin depends on. */
function fakeLlm(options) {
  const calls = [];
  const info = {
    provider: 'cysuo',
    id: MODEL,
    name: MODEL,
    ...(options.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: options.defaultMaxTokens }),
    ...(options.efforts === undefined ? {} : {
      reasoning: {
        efforts: options.efforts.map((id) => ({ id, name: id })),
        ...(options.defaultEffort === undefined ? {} : { defaultEffort: options.defaultEffort }),
      },
    }),
  };
  const llm = {
    calls,
    async prepareCall(config, signal, configure) {
      if (options.prepareFailure) {
        // Like LlmError: failure is available for logging, while the message
        // returned to the caller is the provider's plain explanation.
        const error = new Error(options.prepareFailure.message);
        error.failure = { code: options.prepareFailure.code, message: options.prepareFailure.message };
        throw error;
      }
      const { provider, model, ...controls } = config;
      let proposed = config;
      if (typeof configure === 'function') {
        proposed = { ...configure(clone(controls), clone(info)), provider, model };
      }
      let resolved = proposed;
      if (info.reasoning === undefined) {
        if (proposed.reasoningEffort !== undefined) {
          const message = 'provider "' + provider + '" model "' + model + '" does not support reasoning effort "' + proposed.reasoningEffort + '"';
          const error = new Error(message);
          error.failure = { code: 'UNSUPPORTED_REASONING_EFFORT', message };
          throw error;
        }
      } else {
        const effective = proposed.reasoningEffort ?? info.reasoning.defaultEffort;
        if (effective !== undefined && !info.reasoning.efforts.some((effort) => effort.id === effective)) {
          const message = 'provider "' + provider + '" model "' + model + '" does not support reasoning effort "' + effective + '"';
          const error = new Error(message);
          error.failure = { code: 'UNSUPPORTED_REASONING_EFFORT', message };
          throw error;
        }
        if (effective !== undefined && proposed.reasoningEffort !== effective) {
          resolved = { ...proposed, reasoningEffort: effective };
        }
      }
      const call = { proposed: clone(proposed), config: clone(resolved), dispatched: 0 };
      calls.push(call);
      return Object.freeze({
        config: resolved,
        stream(streamOptions) {
          if (call.dispatched > 0) {
            const message = 'prepared LLM call can only be dispatched once';
            const error = new Error(message);
            error.failure = { code: 'INVALID_PREPARED_CALL', message };
            throw error;
          }
          call.dispatched += 1;
          call.options = clone(streamOptions);
          return (async function* () {
            if (options.reply !== undefined) yield { type: 'text-delta', text: options.reply };
            if (options.terminal) yield { type: 'finish', reason: options.terminal };
            else yield { type: 'finish', reason: { kind: 'stop' } };
          })();
        },
      });
    },
  };
  if (options.legacy) {
    delete llm.prepareCall;
    llm.stream = (streamOptions) => {
      calls.push({ legacy: true, options: clone(streamOptions) });
      return (async function* () {
        yield { type: 'text-delta', text: options.reply === undefined ? REPLY : options.reply };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    };
  }
  return llm;
}

const state = {
  selection: { provider: 'cysuo', model: MODEL, reasoningEffort: 'high' },
  llm: null,
};
const registrations = [];
const effects = [];
const scope = {
  get(key) {
    if (key === 'connection') {
      return {
        fetch: {
          register(options) {
            registrations.push(options);
            return () => {};
          },
          get() {},
        },
      };
    }
    if (key === 'llm') return state.llm;
    if (key === 'agentDefaultModel') return { currentSelection: () => ({ ...state.selection }) };
    return undefined;
  },
};
const ctx = {
  inject(deps, cb) {
    cb(scope);
  },
  effect(factory) {
    const dispose = factory();
    effects.push(dispose);
    return () => {};
  },
  get(key) {
    return scope.get(key);
  },
  on() {},
  logger: { error() {}, warn() {}, info() {} },
};

function envelope(payload) {
  return {
    method: 'POST',
    headers: new Headers({
      host: '127.0.0.1:1234',
      origin: 'http://127.0.0.1:1234',
      'content-type': 'application/json',
    }),
    text: async () => JSON.stringify({
      type: 'client-request',
      rpcId: 'r-smoke',
      method: 'dsh-panel-control/classify',
      payload: { method: 'classify', payload },
    }),
  };
}

const payload = () => ({
  entries: [
    { id: 'a', label: LABEL },
    { id: 'b', label: '另一个条目' },
  ],
  groups: [{ name: '现有分组' }],
  locale: 'zh',
});

try {
  const mod = await import(pathToFileURL(path.join(here, '..', 'index.js')).href);
  mod.apply(ctx);
  const route = registrations[0];
  check('route registered', Boolean(route) && typeof route.fetch === 'function');

  async function classify(body) {
    const response = await route.fetch(envelope(body));
    const result = await response.json();
    return result && result.result;
  }

  console.log('classify-smoke');

  // 1. The reported setup: current model advertises low/medium/high only.
  {
    const llm = fakeLlm({ efforts: ['low', 'medium', 'high'], defaultEffort: 'high', defaultMaxTokens: 32768, reply: REPLY });
    state.llm = llm;
    const result = await classify(payload());
    const call = llm.calls[0] || {};
    check('reasoning model: classification succeeds', result && result.ok === true, show(result));
    check(
      'reasoning model: groups filed correctly',
      JSON.stringify(result && result.value && result.value.groups) === JSON.stringify([{ name: '归组', ids: ['a', 'b'] }]),
      show(result && result.value),
    );
    check('reasoning model: dispatched exactly once', llm.calls.length === 1 && call.dispatched === 1, 'calls=' + llm.calls.length);
    check('reasoning model: picks advertised low effort', call.config && call.config.reasoningEffort === 'low', show(call.config && call.config.reasoningEffort));
    check('reasoning model: raises output budget to 4096', call.config && call.config.maxTokens === 4096, show(call.config && call.config.maxTokens));
    check(
      'reasoning model: success written to host.log',
      await waitLog('classify: 1 groups over 2/2 entries (cysuo/' + MODEL + ')'),
    );
  }

  // 2. A model that explicitly supports off keeps the cheap fast path.
  {
    const llm = fakeLlm({ efforts: ['off', 'high'], defaultEffort: 'high', defaultMaxTokens: 32768, reply: REPLY });
    state.llm = llm;
    const result = await classify(payload());
    const call = llm.calls[0] || {};
    check('off-capable model: succeeds', result && result.ok === true, show(result));
    check(
      'off-capable model: sends off with 700 tokens',
      call.config && call.config.reasoningEffort === 'off' && call.config.maxTokens === 700,
      show(call.config && { reasoningEffort: call.config.reasoningEffort, maxTokens: call.config.maxTokens }),
    );
  }

  // 3. Non-reasoning model: no reasoning control at all.
  {
    const llm = fakeLlm({ defaultMaxTokens: 4096, reply: REPLY });
    state.llm = llm;
    const result = await classify(payload());
    const call = llm.calls[0] || {};
    check('plain model: succeeds', result && result.ok === true, show(result));
    check('plain model: omits reasoningEffort', Boolean(call.config) && !('reasoningEffort' in call.config), show(call.config));
    check('plain model: keeps 700 tokens', call.config && call.config.maxTokens === 700, show(call.config && call.config.maxTokens));
  }

  // 4. Reasoning model with no cheap advertised tier: defer to runtime default.
  {
    const llm = fakeLlm({ efforts: ['medium', 'high'], defaultEffort: 'medium', defaultMaxTokens: 32768, reply: REPLY });
    state.llm = llm;
    const result = await classify(payload());
    const call = llm.calls[0] || {};
    check('medium-only model: succeeds', result && result.ok === true, show(result));
    check(
      'medium-only model: leaves effort to runtime default',
      call.proposed && call.proposed.reasoningEffort === undefined && call.config.reasoningEffort === 'medium',
      show({ proposed: call.proposed && call.proposed.reasoningEffort, resolved: call.config && call.config.reasoningEffort }),
    );
    check('medium-only model: still raises output budget', call.config && call.config.maxTokens === 4096, show(call.config && call.config.maxTokens));
  }

  // 5. Provider failure arrives as a terminal finish chunk, not a throw.
  {
    const llm = fakeLlm({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      defaultMaxTokens: 32768,
      reply: '{"groups":[',
      terminal: { kind: 'error', failure: { code: 'RATE_LIMIT_SMOKE', status: 429, message: 'SMOKE_RATE_LIMIT_MESSAGE slow down' } },
    });
    state.llm = llm;
    const result = await classify(payload());
    const message = result && result.error && result.error.message ? result.error.message : '';
    check('terminal error: refusal stays model-failed', result && result.ok === false && result.error.code === 'model-failed', show(result));
    check(
      'terminal error: message carries code, status and detail',
      message.includes('RATE_LIMIT_SMOKE/429') && message.includes('SMOKE_RATE_LIMIT_MESSAGE'),
      message,
    );
    check(
      'terminal error: host.log records the real cause',
      await waitLog('classify: failed (RATE_LIMIT_SMOKE/429):') && await waitLog('SMOKE_RATE_LIMIT_MESSAGE'),
    );
  }

  // 6. Preparation rejects before dispatch.
  {
    const llm = fakeLlm({
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      prepareFailure: { code: 'MISSING_CREDENTIAL_SMOKE', message: 'SMOKE_CREDENTIAL_MESSAGE no key for model' },
    });
    state.llm = llm;
    const result = await classify(payload());
    const message = result && result.error && result.error.message ? result.error.message : '';
    check('prepareCall rejection: model-failed', result && result.ok === false && result.error.code === 'model-failed', show(result));
    check('prepareCall rejection: caller gets the friendly message', message === 'SMOKE_CREDENTIAL_MESSAGE no key for model', message);
    check(
      'prepareCall rejection: host.log records code and detail',
      await waitLog('classify: failed (MISSING_CREDENTIAL_SMOKE): SMOKE_CREDENTIAL_MESSAGE no key for model'),
    );
  }

  // 7. Older runtime without prepareCall: keep the previous request shape.
  {
    const llm = fakeLlm({ legacy: true, reply: REPLY });
    state.llm = llm;
    const result = await classify(payload());
    const options = llm.calls[0] && llm.calls[0].options;
    check('legacy runtime: succeeds through llm.stream', result && result.ok === true, show(result));
    check(
      'legacy runtime: keeps off hint with 700 tokens',
      options && options.reasoningEffort === 'off' && options.maxTokens === 700,
      show(options && { reasoningEffort: options.reasoningEffort, maxTokens: options.maxTokens }),
    );
  }

  // 8. Model answers prose instead of usable JSON.
  {
    const llm = fakeLlm({ efforts: ['low', 'medium', 'high'], defaultEffort: 'high', defaultMaxTokens: 32768, reply: 'I could not decide.' });
    state.llm = llm;
    const result = await classify(payload());
    check('malformed answer: unparsable-answer', result && result.ok === false && result.error.code === 'unparsable-answer', show(result));
    check('malformed answer: host.log records unusable answer', await waitLog('classify: unusable answer (text-delta+finish,'));
  }

  // Privacy: neither failures nor successes may copy entries or the prompt into logs.
  {
    const log = await readLog();
    check('host.log never contains entry labels', !log.includes(LABEL));
    check('host.log never contains prompt text', !log.includes('You are filing the entry list'));
  }
} finally {
  await fs.rm(STATE, { recursive: true, force: true }).catch(() => {});
}

if (failures.length) {
  console.log('classify-smoke: ' + failures.length + ' failure(s)');
  process.exitCode = 1;
} else {
  console.log('classify-smoke: all checks passed');
}
