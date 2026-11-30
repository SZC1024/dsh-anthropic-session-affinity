/**
 * Core helpers for propagating DSH session IDs into Anthropic Messages
 * `metadata.user_id` across all `anthropic-messages` routes served by `llm-pi-ai`.
 */

export const INTERNAL_USER_ID_HEADER = 'x-dsh-internal-anthropic-user-id'
export const ANTHROPIC_API = 'anthropic-messages'
export const MAX_METADATA_USER_ID_LENGTH = 256

/**
 * Built-in `pi-ai` catalog providers that serve `anthropic-messages` models
 * through `@anthropic-ai/sdk` over `globalThis.fetch`. Limiting catalog-route
 * tagging to this set guarantees we never attach the internal marker header to
 * non-`fetch` transports such as `amazon-bedrock` (`@smithy/node-http-handler`)
 * or `openai-codex` (WebSocket).
 */
export const ANTHROPIC_CAPABLE_CATALOG_PROVIDERS = new Set([
  'anthropic',
  'cloudflare-ai-gateway',
  'fireworks',
  'github-copilot',
  'minimax',
  'minimax-cn',
  'opencode',
  'opencode-go',
  'openrouter',
  'vercel-ai-gateway',
])

/**
 * Built-in providers that may bypass `globalThis.fetch` (SDK HTTP/2 or WebSocket
 * transports). Excluded even when `dsh-settings` is unavailable.
 */
export const NON_FETCH_CATALOG_PROVIDERS = new Set([
  'amazon-bedrock',
  'openai-codex',
  'azure-openai-responses',
  'google-vertex',
])

const textDecoder = new TextDecoder()

/** @param {unknown} value */
export function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Sanitize a session identifier so it is always a safe HTTP header value and
 * satisfies Anthropic's 256-character limit for `metadata.user_id`.
 * @param {unknown} raw
 * @returns {string | undefined}
 */
export function normalizeSessionUserId(raw) {
  if (raw === undefined || raw === null) return undefined
  const cleaned = String(raw).replace(/[\r\n\0]/g, '').trim()
  if (cleaned.length === 0) return undefined
  return cleaned.slice(0, MAX_METADATA_USER_ID_LENGTH)
}

/**
 * Decide whether a `llm-pi-ai` provider route should be tagged for Anthropic
 * Messages `metadata.user_id` injection.
 *
 * - Explicit `api === 'anthropic-messages'` -> tag.
 * - Explicit non-Anthropic `api` -> skip immediately.
 * - `api === undefined` when settings were read -> route is a built-in `pi-ai`
 *   catalog route (all custom routes must declare `api`); tag only if the
 *   catalog provider is known to serve `anthropic-messages` over `fetch`.
 * - Settings unavailable (`settingsKnown === false`) -> exclude non-`fetch`
 *   catalog providers, tag others, and let the fetch layer verify the wire shape.
 *
 * @param {string} provider
 * @param {string | undefined} configuredApi
 * @param {boolean} settingsKnown
 * @returns {boolean}
 */
export function shouldTagProviderRoute(provider, configuredApi, settingsKnown = true) {
  if (configuredApi !== undefined) {
    return configuredApi === ANTHROPIC_API
  }
  if (settingsKnown) {
    return ANTHROPIC_CAPABLE_CATALOG_PROVIDERS.has(provider)
  }
  return !NON_FETCH_CATALOG_PROVIDERS.has(provider)
}

/**
 * Extract `provider -> api | undefined` from a `settings.describe()` snapshot.
 * Returns `null` when the `llm-pi-ai` section is absent so callers can tell
 * "settings unknown" apart from "empty providers".
 * @param {readonly { ns?: string, value?: unknown }[] | undefined} descriptors
 * @returns {Map<string, string | undefined> | null}
 */
export function extractPiAiProviderApis(descriptors) {
  if (!Array.isArray(descriptors)) return null
  const entry = descriptors.find(item => item?.ns === 'llm-pi-ai')
  if (!entry) return null
  const result = new Map()
  const providers = isPlainObject(entry.value) && isPlainObject(entry.value.providers)
    ? entry.value.providers
    : undefined
  if (!providers) return result
  for (const [provider, profile] of Object.entries(providers)) {
    const api = isPlainObject(profile) && typeof profile.api === 'string' && profile.api.length > 0
      ? profile.api
      : undefined
    result.set(provider, api)
  }
  return result
}

/** @param {unknown} input */
function isRequestLike(input) {
  return typeof Request !== 'undefined' && input instanceof Request
}

/**
 * Fast, allocation-free check for our internal marker header in any `HeadersInit`.
 * @param {HeadersInit | undefined} rawHeaders
 * @returns {boolean}
 */
function rawHeadersHasMarker(rawHeaders) {
  if (!rawHeaders) return false
  if (rawHeaders instanceof Headers) return rawHeaders.has(INTERNAL_USER_ID_HEADER)
  if (Array.isArray(rawHeaders)) {
    for (const pair of rawHeaders) {
      if (Array.isArray(pair) && typeof pair[0] === 'string'
        && pair[0].toLowerCase() === INTERNAL_USER_ID_HEADER) {
        return true
      }
    }
    return false
  }
  if (typeof rawHeaders === 'object') {
    for (const key of Object.keys(rawHeaders)) {
      if (key.toLowerCase() === INTERNAL_USER_ID_HEADER) return true
    }
  }
  return false
}

/**
 * Verify that an outbound HTTP request targets the Anthropic Messages endpoint.
 * Matches `/messages`, `/v1/messages`, `/anthropic/v1/messages`, etc., while
 * excluding `/v1/messages/count_tokens`, `/v1/messages/batches`, and non-Anthropic
 * protocols.
 *
 * @param {string} method
 * @param {string} url
 * @param {Headers} headers
 * @returns {boolean}
 */
export function isAnthropicMessagesRequest(method, url, headers) {
  if (method.toUpperCase() !== 'POST') return false
  if (!headers.has('anthropic-version')) return false
  try {
    const parsed = new URL(url, 'http://localhost')
    const pathname = parsed.pathname.replace(/\/+$/, '')
    return pathname === '/messages' || pathname.endsWith('/messages')
  } catch {
    return false
  }
}

/**
 * Decode a JSON body payload if it is a string or binary buffer view.
 * @param {unknown} body
 * @returns {string | undefined}
 */
function decodeBodyText(body) {
  if (typeof body === 'string') return body
  if (body instanceof ArrayBuffer) return textDecoder.decode(new Uint8Array(body))
  if (ArrayBuffer.isView(body)) {
    return textDecoder.decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
  }
  return undefined
}

/**
 * Inject `metadata.user_id` into a serialized Anthropic Messages JSON body when
 * absent or blank. Returns `undefined` when no change is needed or the body is
 * not a plain JSON object.
 *
 * @param {string} bodyText
 * @param {string} userId
 * @returns {string | undefined}
 */
export function injectMetadataUserIdIntoJson(bodyText, userId) {
  let parsed
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    return undefined
  }
  if (!isPlainObject(parsed)) return undefined

  const existingMetadata = parsed.metadata
  if (existingMetadata !== undefined && existingMetadata !== null && !isPlainObject(existingMetadata)) {
    return undefined
  }
  const existingUserId = isPlainObject(existingMetadata) ? existingMetadata.user_id : undefined
  if (typeof existingUserId === 'string' && existingUserId.trim().length > 0) {
    return undefined
  }

  parsed.metadata = {
    ...(isPlainObject(existingMetadata) ? existingMetadata : {}),
    user_id: userId,
  }
  return JSON.stringify(parsed)
}

/**
 * Extract the URL string from a Fetch `input` argument.
 * @param {RequestInfo | URL} input
 * @returns {string}
 */
function urlStringOf(input) {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  if (isRequestLike(input)) return input.url
  return String(input)
}

/**
 * Create a Fetch wrapper that strips {@link INTERNAL_USER_ID_HEADER} from every
 * tagged request and, while active, injects `metadata.user_id` into Anthropic
 * Messages JSON request bodies.
 *
 * Even after deactivation (`!isActive()`), the wrapper still strips the internal
 * marker header (without rewriting the body) so in-flight requests tagged just
 * before disable/HMR unload can never leak the internal header over the wire.
 *
 * @param {typeof globalThis.fetch} baseFetch
 * @param {() => boolean} isActive
 * @param {{ debug?: (...args: unknown[]) => void } | undefined} logger
 * @param {(() => void) | undefined} onMarkerConsumed
 * @returns {typeof globalThis.fetch}
 */
export function createAnthropicAffinityFetch(baseFetch, isActive, logger, onMarkerConsumed) {
  return function anthropicAffinityFetch(input, init) {
    const initHasMarker = rawHeadersHasMarker(init?.headers)
    const requestHasMarker = !initHasMarker && isRequestLike(input) && input.headers.has(INTERNAL_USER_ID_HEADER)
    if (!initHasMarker && !requestHasMarker) {
      return baseFetch.call(this, input, init)
    }

    const active = isActive()

    // Standard path used by `@anthropic-ai/sdk`: `fetch(urlString, init)`.
    if (initHasMarker) {
      const headers = new Headers(init.headers)
      const sessionUserId = normalizeSessionUserId(headers.get(INTERNAL_USER_ID_HEADER))
      headers.delete(INTERNAL_USER_ID_HEADER)
      onMarkerConsumed?.()

      const method = init.method ?? (isRequestLike(input) ? input.method : 'GET')
      const url = urlStringOf(input)
      let nextBody = init.body
      let bodyUpdated = false

      if (active && sessionUserId && isAnthropicMessagesRequest(method, url, headers)
        && init.body !== undefined && init.body !== null) {
        const bodyText = decodeBodyText(init.body)
        if (bodyText !== undefined) {
          const rewritten = injectMetadataUserIdIntoJson(bodyText, sessionUserId)
          if (rewritten !== undefined) {
            nextBody = rewritten
            bodyUpdated = true
            headers.delete('content-length')
          }
        }
      }

      const nextInit = bodyUpdated
        ? { ...init, headers, body: nextBody }
        : { ...init, headers }
      return baseFetch.call(this, input, nextInit)
    }

    // Fallback path when middleware passes a pre-built `Request` instance.
    return (async () => {
      const req = /** @type {Request} */ (input)
      const headers = new Headers(init?.headers ?? req.headers)
      const sessionUserId = normalizeSessionUserId(headers.get(INTERNAL_USER_ID_HEADER))
      headers.delete(INTERNAL_USER_ID_HEADER)
      onMarkerConsumed?.()

      const method = init?.method ?? req.method ?? 'GET'
      const url = req.url

      if (active && sessionUserId && isAnthropicMessagesRequest(method, url, headers)) {
        try {
          const bodyText = init?.body !== undefined && init?.body !== null
            ? decodeBodyText(init.body)
            : await req.clone().text()
          if (bodyText !== undefined) {
            const rewritten = injectMetadataUserIdIntoJson(bodyText, sessionUserId)
            if (rewritten !== undefined) {
              headers.delete('content-length')
              const nextReq = new Request(req, { ...init, headers, body: rewritten })
              return baseFetch.call(this, nextReq)
            }
          }
        } catch (error) {
          logger?.debug?.('anthropic-session-affinity: skipped Request body rewrite:', error)
        }
      }

      const nextReq = new Request(req, { ...init, headers })
      return baseFetch.call(this, nextReq)
    })()
  }
}
