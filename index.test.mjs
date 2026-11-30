import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, name } from './index.js'
import { INTERNAL_USER_ID_HEADER, MAX_METADATA_USER_ID_LENGTH } from './affinity.js'

const pkgDir = dirname(fileURLToPath(import.meta.url))

function createMockCtx({ providers = {}, withSettings = true } = {}) {
  let currentProviders = providers
  const events = new Map()
  const cleanups = []

  const settingsService = {
    describe() {
      return [
        {
          ns: 'llm-pi-ai',
          value: { providers: currentProviders },
        },
      ]
    },
  }

  const makeScopedCtx = () => {
    const scoped = {
      logger: { debug() {}, warn() {}, info() {}, error() {} },
      settings: withSettings ? settingsService : undefined,
      get(serviceName) {
        if (serviceName === 'settings' && withSettings) return settingsService
        return undefined
      },
      inject(deps, callback) {
        if (deps.includes('settings') && !withSettings) return
        callback(makeScopedCtx())
      },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') cleanups.push(dispose)
        return () => {
          if (typeof dispose === 'function') dispose()
        }
      },
      on(eventName, listener) {
        if (!events.has(eventName)) events.set(eventName, new Set())
        events.get(eventName).add(listener)
        const off = () => { events.get(eventName)?.delete(listener) }
        cleanups.push(off)
        return off
      },
    }
    return scoped
  }

  return {
    ctx: makeScopedCtx(),
    setProviders(nextProviders) {
      currentProviders = nextProviders
    },
    emit(eventName, ...args) {
      for (const listener of events.get(eventName) ?? []) {
        listener(...args)
      }
    },
    runRequestHeaders(request, initialHeaders = new Headers()) {
      const listeners = [...(events.get('llm-pi-ai/request-headers') ?? [])]
      let index = 0
      const next = () => {
        if (index >= listeners.length) return initialHeaders
        const fn = listeners[index++]
        return fn(request, initialHeaders, next)
      }
      return next()
    },
    disposeAll() {
      for (const cleanup of cleanups.splice(0).reverse()) {
        cleanup()
      }
    },
  }
}

test('plugin exports standard name and apply', () => {
  assert.equal(name, 'anthropic-session-affinity')
  assert.equal(typeof apply, 'function')
})

test('injects metadata.user_id for any custom anthropic-messages provider and strips internal header', async () => {
  const originalFetch = globalThis.fetch
  const captured = []
  const mockFetch = async (input, init) => {
    captured.push({ input, init })
    return new Response('{}', { status: 200 })
  }
  globalThis.fetch = mockFetch

  const harness = createMockCtx({
    providers: {
      'router-anthropic': { api: 'anthropic-messages' },
      'backup-claude': { api: 'anthropic-messages' },
      'router-openai': { api: 'openai-responses' },
    },
  })

  try {
    apply(harness.ctx)

    // 1. Custom Anthropic route #1 with query string & stale content-length
    const headers1 = harness.runRequestHeaders({
      provider: 'router-anthropic',
      model: 'claude-opus-5-5',
      baseURL: 'https://router.example.com/',
      sessionId: 'session-abc-123',
    })
    assert.equal(headers1.get(INTERNAL_USER_ID_HEADER), 'session-abc-123')
    headers1.set('anthropic-version', '2023-06-01')
    headers1.set('content-type', 'application/json')
    headers1.set('content-length', '42')

    await globalThis.fetch('https://router.example.com/v1/messages?beta=true', {
      method: 'POST',
      headers: headers1,
      body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 1024, messages: [] }),
    })

    assert.equal(captured.length, 1)
    const sentHeaders1 = new Headers(captured[0].init.headers)
    assert.equal(sentHeaders1.has(INTERNAL_USER_ID_HEADER), false)
    assert.equal(sentHeaders1.has('content-length'), false)
    assert.equal(sentHeaders1.get('anthropic-version'), '2023-06-01')
    assert.deepEqual(JSON.parse(captured[0].init.body).metadata, { user_id: 'session-abc-123' })
    // Caller's original Headers object was not mutated in place
    assert.equal(headers1.get(INTERNAL_USER_ID_HEADER), 'session-abc-123')

    // 2. Arbitrary second custom Anthropic route with /messages path (no /v1)
    const headers2 = harness.runRequestHeaders({
      provider: 'backup-claude',
      model: 'claude-fable-5-2',
      baseURL: 'https://other-gateway.example/anthropic',
      sessionId: 'session-def-456',
    })
    headers2.set('anthropic-version', '2023-06-01')

    await globalThis.fetch('https://other-gateway.example/anthropic/messages', {
      method: 'POST',
      headers: headers2,
      body: JSON.stringify({ model: 'claude-fable-5-2', metadata: { trace: 'keep-me' } }),
    })

    assert.equal(captured.length, 2)
    assert.deepEqual(JSON.parse(captured[1].init.body).metadata, {
      trace: 'keep-me',
      user_id: 'session-def-456',
    })

    // 3. Explicit non-Anthropic provider is skipped at request-headers stage
    const headers3 = harness.runRequestHeaders({
      provider: 'router-openai',
      model: 'gpt-6.2-sol',
      baseURL: 'https://router.example.com/v1',
      sessionId: 'session-openai-789',
    })
    assert.equal(headers3.has(INTERNAL_USER_ID_HEADER), false)
  } finally {
    harness.disposeAll()
    assert.equal(globalThis.fetch, mockFetch)
    globalThis.fetch = originalFetch
  }
})

test('handles built-in catalog routes without explicit api and skips non-Anthropic endpoints', async () => {
  const originalFetch = globalThis.fetch
  const captured = []
  globalThis.fetch = async (input, init) => {
    captured.push({ input, init })
    return new Response('{}', { status: 200 })
  }

  const harness = createMockCtx({
    providers: {
      anthropic: {},
      'opencode-go': {},
    },
  })

  try {
    apply(harness.ctx)

    // Catalog Anthropic route -> injects metadata.user_id
    const anthropicHeaders = harness.runRequestHeaders({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      baseURL: 'https://api.anthropic.com',
      sessionId: 'session-catalog-1',
    })
    anthropicHeaders.set('anthropic-version', '2023-06-01')
    await globalThis.fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: anthropicHeaders,
      body: JSON.stringify({ model: 'claude-opus-5-5' }),
    })
    assert.deepEqual(JSON.parse(captured[0].init.body).metadata, { user_id: 'session-catalog-1' })

    // Mixed catalog route hitting OpenAI completions -> strips internal header, leaves body untouched
    const mixedHeaders = harness.runRequestHeaders({
      provider: 'opencode-go',
      model: 'gpt-6.2',
      baseURL: 'https://opencode.ai/zen/go/v1',
      sessionId: 'session-catalog-2',
    })
    const originalBody = JSON.stringify({ model: 'gpt-6.2', messages: [] })
    await globalThis.fetch('https://opencode.ai/zen/go/v1/chat/completions', {
      method: 'POST',
      headers: mixedHeaders,
      body: originalBody,
    })
    assert.equal(new Headers(captured[1].init.headers).has(INTERNAL_USER_ID_HEADER), false)
    assert.equal(captured[1].init.body, originalBody)

    // Non-/messages Anthropic endpoint (count_tokens) -> strips internal header, leaves body untouched
    const countHeaders = harness.runRequestHeaders({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      baseURL: 'https://api.anthropic.com',
      sessionId: 'session-catalog-3',
    })
    countHeaders.set('anthropic-version', '2023-06-01')
    const countBody = JSON.stringify({ model: 'claude-opus-5-5', messages: [] })
    await globalThis.fetch('https://api.anthropic.com/v1/messages/count_tokens', {
      method: 'POST',
      headers: countHeaders,
      body: countBody,
    })
    assert.equal(new Headers(captured[2].init.headers).has(INTERNAL_USER_ID_HEADER), false)
    assert.equal(captured[2].init.body, countBody)
  } finally {
    harness.disposeAll()
    globalThis.fetch = originalFetch
  }
})

test('preserves existing metadata.user_id, handles Uint8Array/Request inputs, truncates >256 chars, and refreshes cache on config update', async () => {
  const originalFetch = globalThis.fetch
  const captured = []
  globalThis.fetch = async (input, init) => {
    captured.push({ input, init })
    return new Response('{}', { status: 200 })
  }

  const harness = createMockCtx({
    providers: {
      dynamic: { api: 'openai-completions' },
    },
  })

  try {
    apply(harness.ctx)

    // Initially non-Anthropic -> skipped
    const hBefore = harness.runRequestHeaders({
      provider: 'dynamic',
      model: 'claude-opus-5-5',
      baseURL: 'https://gw.example/v1',
      sessionId: 'sess-dyn',
    })
    assert.equal(hBefore.has(INTERNAL_USER_ID_HEADER), false)

    // Config updates to anthropic-messages -> cache invalidates and tags immediately
    harness.setProviders({ dynamic: { api: 'anthropic-messages' } })
    harness.emit('settings/document-updated', 'llm-pi-ai', 2)

    const longSession = 's'.repeat(300) + '\r\n'
    const hAfter = harness.runRequestHeaders({
      provider: 'dynamic',
      model: 'claude-opus-5-5',
      baseURL: 'https://gw.example/v1',
      sessionId: longSession,
    })
    assert.equal(hAfter.get(INTERNAL_USER_ID_HEADER)?.length, MAX_METADATA_USER_ID_LENGTH)

    // Existing metadata.user_id is preserved
    hAfter.set('anthropic-version', '2023-06-01')
    const existingBody = JSON.stringify({ model: 'claude-opus-5-5', metadata: { user_id: 'already-set' } })
    await globalThis.fetch('https://gw.example/v1/messages', {
      method: 'POST',
      headers: hAfter,
      body: existingBody,
    })
    assert.equal(JSON.parse(captured[0].init.body).metadata.user_id, 'already-set')

    // Uint8Array body works
    const bytes = new TextEncoder().encode(JSON.stringify({ model: 'claude-opus-5-5' }))
    await globalThis.fetch('https://gw.example/v1/messages', {
      method: 'POST',
      headers: hAfter,
      body: bytes,
    })
    assert.equal(JSON.parse(captured[1].init.body).metadata.user_id.length, MAX_METADATA_USER_ID_LENGTH)

    // Request object input works
    const req = new Request('https://gw.example/v1/messages', {
      method: 'POST',
      headers: {
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        [INTERNAL_USER_ID_HEADER]: 'sess-from-request',
      },
      body: JSON.stringify({ model: 'claude-opus-5-5' }),
    })
    await globalThis.fetch(req)
    assert.equal(captured[2].input instanceof Request, true)
    assert.equal(captured[2].input.headers.has(INTERNAL_USER_ID_HEADER), false)
    assert.deepEqual(JSON.parse(await captured[2].input.text()).metadata, { user_id: 'sess-from-request' })
  } finally {
    harness.disposeAll()
    globalThis.fetch = originalFetch
  }
})

test('skips non-fetch and non-Anthropic catalog providers (amazon-bedrock, openai-codex, openai) with or without settings', () => {
  const originalFetch = globalThis.fetch
  const mockFetch = async () => new Response('{}', { status: 200 })
  globalThis.fetch = mockFetch

  // With settings: catalog providers without explicit api only tag Anthropic-capable catalog providers
  const withSettings = createMockCtx({
    providers: {
      'amazon-bedrock': {},
      'openai-codex': {},
      openai: {},
      anthropic: {},
    },
  })
  try {
    apply(withSettings.ctx)
    for (const provider of ['amazon-bedrock', 'openai-codex', 'openai']) {
      const h = withSettings.runRequestHeaders({
        provider,
        model: 'some-model',
        baseURL: 'https://example.com',
        sessionId: 'sess-skip-catalog',
      })
      assert.equal(h.has(INTERNAL_USER_ID_HEADER), false, `${provider} must not be tagged`)
    }
    const anthropicH = withSettings.runRequestHeaders({
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      baseURL: 'https://api.anthropic.com',
      sessionId: 'sess-allow-catalog',
    })
    assert.equal(anthropicH.get(INTERNAL_USER_ID_HEADER), 'sess-allow-catalog')
  } finally {
    withSettings.disposeAll()
  }

  // Without settings: non-fetch providers are still excluded
  const withoutSettings = createMockCtx({ withSettings: false })
  try {
    apply(withoutSettings.ctx)
    for (const provider of ['amazon-bedrock', 'openai-codex']) {
      const h = withoutSettings.runRequestHeaders({
        provider,
        model: 'some-model',
        baseURL: 'https://example.com',
        sessionId: 'sess-skip-nofetch',
      })
      assert.equal(h.has(INTERNAL_USER_ID_HEADER), false, `${provider} must not be tagged without settings`)
    }
  } finally {
    withoutSettings.disposeAll()
    globalThis.fetch = originalFetch
  }
})

test('strips internal header without rewriting body for in-flight requests tagged before unload/HMR', async () => {
  const originalFetch = globalThis.fetch
  const captured = []
  const mockFetch = async (input, init) => {
    captured.push({ input, init })
    return new Response('{}', { status: 200 })
  }
  globalThis.fetch = mockFetch

  const harness = createMockCtx({
    providers: { 'router-anthropic': { api: 'anthropic-messages' } },
  })
  try {
    apply(harness.ctx)

    // Request gets tagged synchronously in llm-pi-ai/request-headers
    const headers = harness.runRequestHeaders({
      provider: 'router-anthropic',
      model: 'claude-opus-5-5',
      baseURL: 'https://gw.example',
      sessionId: 'sess-inflight',
    })
    headers.set('anthropic-version', '2023-06-01')

    // Plugin unloads BEFORE the SDK reaches fetch()
    harness.disposeAll()
    // Wrapper remains installed in strip-only mode until the tagged call drains
    assert.notEqual(globalThis.fetch, mockFetch)

    const rawBody = JSON.stringify({ model: 'claude-opus-5-5' })
    await globalThis.fetch('https://gw.example/v1/messages', {
      method: 'POST',
      headers,
      body: rawBody,
    })

    // Internal header stripped, body NOT rewritten, and fetch now restored
    assert.equal(new Headers(captured[0].init.headers).has(INTERNAL_USER_ID_HEADER), false)
    assert.equal(captured[0].init.body, rawBody)
    assert.equal(globalThis.fetch, mockFetch)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('works without settings service and strips internal header cleanly when another wrapper sits above globalThis.fetch on unload', async () => {
  const originalFetch = globalThis.fetch
  const captured = []
  globalThis.fetch = async (input, init) => {
    captured.push({ input, init })
    return new Response('{}', { status: 200 })
  }

  const harness = createMockCtx({ withSettings: false })
  try {
    apply(harness.ctx)
    const pluginWrapped = globalThis.fetch
    // Another plugin wraps globalThis.fetch on top of ours
    const outerWrapper = (input, init) => pluginWrapped(input, init)
    globalThis.fetch = outerWrapper

    const headers = harness.runRequestHeaders({
      provider: 'any-anthropic',
      model: 'claude-opus-5-5',
      baseURL: 'https://gw.example',
      sessionId: 'sess-no-settings',
    })
    headers.set('anthropic-version', '2023-06-01')
    await globalThis.fetch('https://gw.example/v1/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'claude-opus-5-5' }),
    })
    assert.deepEqual(JSON.parse(captured[0].init.body).metadata, { user_id: 'sess-no-settings' })

    // Disposing does not clobber outerWrapper; wrapper enters strip-only mode (no body rewrite, no header leak)
    harness.disposeAll()
    assert.equal(globalThis.fetch, outerWrapper)

    const rawBody = JSON.stringify({ model: 'claude-opus-5-5' })
    await globalThis.fetch('https://gw.example/v1/messages', {
      method: 'POST',
      headers: { 'anthropic-version': '2023-06-01', [INTERNAL_USER_ID_HEADER]: 'should-be-stripped' },
      body: rawBody,
    })
    assert.equal(new Headers(captured[1].init.headers).has(INTERNAL_USER_ID_HEADER), false)
    assert.equal(captured[1].init.body, rawBody)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('bundle manifest, locales, patch, and icon satisfy DSH packaging constraints', () => {
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@local/dsh-anthropic-session-affinity')
  // Wide enough for both the 0.2.2 release line and the 0.2.3 prereleases,
  // because every API this plugin uses exists, unchanged, in both.
  assert.equal(pkg.engines?.dsh, '>=0.2.2-rc.5 <0.3.0')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.equal(pkg.exports['./icon'], './icon.svg')

  for (const rel of ['index.js', 'affinity.js', 'cordis.patch.yml', 'icon.svg', 'README.md']) {
    assert.equal(pkg.files.includes(rel), true, `files must include ${rel}`)
    assert.ok(statSync(join(pkgDir, rel)).size > 0, `${rel} must exist and be non-empty`)
  }

  const en = JSON.parse(readFileSync(join(pkgDir, 'locale/en.json'), 'utf8'))
  const zh = JSON.parse(readFileSync(join(pkgDir, 'locale/zh.json'), 'utf8'))
  assert.ok(en.meta.title.length > 0 && en.meta.description.length > 0)
  assert.ok(zh.meta.title.length > 0 && zh.meta.description.length > 0)
  assert.equal(en.meta.detail, undefined)
  assert.equal(zh.meta.detail, undefined)

  const iconPath = join(pkgDir, 'icon.svg')
  const iconSize = statSync(iconPath).size
  assert.ok(iconSize > 0 && iconSize <= 256 * 1024)
  const icon = readFileSync(iconPath, 'utf8')
  assert.match(icon, /viewBox="0 0 36 36"/)
  assert.doesNotMatch(icon, /<(script|style|text|image|foreignObject)\b/i)
  assert.doesNotMatch(icon, /\son[a-z]+\s*=/i)
})
