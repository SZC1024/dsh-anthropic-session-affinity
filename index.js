import {
  INTERNAL_USER_ID_HEADER,
  createAnthropicAffinityFetch,
  extractPiAiProviderApis,
  normalizeSessionUserId,
  shouldTagProviderRoute,
} from './affinity.js'

export const name = 'anthropic-session-affinity'

const UNLOAD_DRAIN_GRACE_MS = 5000

/**
 * Inject the active DSH session ID into `metadata.user_id` for all outbound
 * `anthropic-messages` requests sent through `@deepseek-ai/dsh-llm-pi-ai`.
 *
 * Uses the official `llm-pi-ai/request-headers` waterfall to capture each
 * call's exact `sessionId` and pairs it with a minimal, reversible `fetch`
 * wrapper that strips the process-local marker header before I/O and writes
 * `metadata.user_id` into the JSON body when absent.
 */
export function apply(ctx) {
  let settingsService = ctx.get('settings')
  /** @type {Map<string, string | undefined> | null} */
  let providerApiCache = null
  let cacheLoaded = false
  let pendingTagged = 0

  const invalidateCache = () => {
    providerApiCache = null
    cacheLoaded = false
  }

  ctx.inject(['settings'], (child) => {
    child.effect(() => {
      settingsService = child.settings
      invalidateCache()
      const offDoc = child.on('settings/document-updated', (ns) => {
        if (ns === 'llm-pi-ai') invalidateCache()
      })
      const offVolatile = child.on('loader/volatile-update', () => {
        invalidateCache()
      })
      return () => {
        offDoc()
        offVolatile()
        settingsService = undefined
        invalidateCache()
      }
    })
  })

  /**
   * Look up a route's explicitly configured `api` from live `llm-pi-ai`
   * settings and whether settings were readable.
   * @param {string} provider
   * @returns {{ api: string | undefined, settingsKnown: boolean }}
   */
  const resolveProviderRoute = (provider) => {
    if (!cacheLoaded && settingsService !== undefined) {
      try {
        providerApiCache = extractPiAiProviderApis(settingsService.describe())
        cacheLoaded = true
      } catch (error) {
        ctx.logger?.debug?.('anthropic-session-affinity: failed to inspect llm-pi-ai settings:', error)
        return { api: undefined, settingsKnown: false }
      }
    }
    if (providerApiCache === null) {
      return { api: undefined, settingsKnown: false }
    }
    return { api: providerApiCache.get(provider), settingsKnown: true }
  }

  ctx.effect(() => {
    let active = true
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let restoreTimer
    const previousFetch = globalThis.fetch
    if (typeof previousFetch !== 'function') {
      ctx.logger?.warn?.('anthropic-session-affinity: globalThis.fetch is unavailable; plugin inactive')
      return () => {}
    }

    const restoreNow = () => {
      if (restoreTimer !== undefined) {
        clearTimeout(restoreTimer)
        restoreTimer = undefined
      }
      if (globalThis.fetch === wrappedFetch) {
        globalThis.fetch = previousFetch
      }
    }

    const wrappedFetch = createAnthropicAffinityFetch(
      previousFetch,
      () => active,
      ctx.logger,
      () => {
        if (pendingTagged > 0) pendingTagged -= 1
        if (!active && pendingTagged === 0) restoreNow()
      },
    )
    globalThis.fetch = wrappedFetch

    return () => {
      active = false
      // If requests tagged just before unload have not reached fetch yet, keep
      // the wrapper installed briefly in strip-only mode so the internal header
      // can never leak onto the network.
      if (pendingTagged === 0) {
        restoreNow()
      } else {
        restoreTimer = setTimeout(restoreNow, UNLOAD_DRAIN_GRACE_MS)
        restoreTimer.unref?.()
      }
    }
  })

  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    try {
      const userId = normalizeSessionUserId(request?.sessionId)
      if (userId !== undefined) {
        const { api, settingsKnown } = resolveProviderRoute(request.provider)
        if (shouldTagProviderRoute(request.provider, api, settingsKnown)) {
          headers.set(INTERNAL_USER_ID_HEADER, userId)
          pendingTagged += 1
        }
      }
    } catch (error) {
      ctx.logger?.debug?.('anthropic-session-affinity: skipped header tagging:', error)
    }
    return next()
  })
}
