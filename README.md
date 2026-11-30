# Anthropic session affinity

Automatically populates `metadata.user_id` with the active DeepSeek Harness `sessionId` on every Anthropic Messages request sent through `@deepseek-ai/dsh-llm-pi-ai`.

## Install

A plain-JavaScript DSH bundle with no build step and no runtime dependencies.

From a Git repository, in **Plugins → Add plugin**:

```
github:<owner>/<repo>
```

Pin a full commit to keep reinstalls reproducible:

```
github:<owner>/<repo>#<40-character-commit-sha>
```

From a local checkout, enter the absolute directory path. The installed copy is a link, so later edits take effect when the plugin reloads.

Requires DSH `^0.2.3-alpha.2` (`engines.dsh`); installation on another version is refused until that range is widened.

Updating a Git-installed copy means uninstall and install again: DSH lists versions only for registry packages, so a Git copy has no update button.

## Why

`@deepseek-ai/dsh-llm-pi-ai` forwards `sessionId` to `pi-ai`, but the Anthropic Messages adapter does not populate `metadata.user_id` and `sendSessionAffinityHeaders` is withheld for custom routes. Without a per-session identifier in the outbound request, upstream gateways and multi-account routers cannot pin a conversation to a consistent backend, causing repeated prompt-cache misses.

## How it works

1. Subscribes to the official `llm-pi-ai/request-headers` waterfall event to read each request's exact `sessionId` (main sessions, subagents, compaction, and title generation remain isolated).
2. Inspects live `llm-pi-ai` settings so only routes configured with `api: anthropic-messages` and built-in `pi-ai` catalog providers that serve `anthropic-messages` over `fetch` are tagged; non-Anthropic and non-`fetch` transports (such as `amazon-bedrock` and `openai-codex`) are skipped.
3. Tags candidate requests with an internal process-local header (`x-dsh-internal-anthropic-user-id`).
4. A thin, reversible `globalThis.fetch` wrapper strips that internal header before any network I/O and, for `POST .../messages` requests carrying `anthropic-version`, injects `metadata.user_id` (capped at 256 characters) into the JSON body if absent.

## Guarantees and limitations

- Never sends the internal marker header over the network, including on non-`fetch` catalog transports and in-flight requests during plugin disable/reload.
- Never overwrites an existing non-empty `metadata.user_id`.
- Leaves non-Anthropic requests and non-`/messages` endpoints (such as `/v1/messages/count_tokens` or `/v1/models`) untouched.
- Does not alter session logs or thinking prefix digests.
- Disabling or uninstalling the plugin stops body rewriting immediately and restores the original `globalThis.fetch` once any tagged in-flight request drains.
- **OIDC federation caveat:** If Anthropic workload identity federation already initialized its cached SDK client before this plugin was enabled via HMR, restart DSH so the cached client adopts the wrapped `fetch`.
