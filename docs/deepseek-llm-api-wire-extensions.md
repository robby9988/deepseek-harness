# Official DeepSeek request extension hooks

English | [中文](deepseek-llm-api-wire-extensions.zh.md)

This reference describes the additive request hooks available to provider plugins through [`DeepSeekLlmApiExtensionRegistry`](../packages/llm/deepseek-llm-api-extensions/README.md). [`llm-deepseek`](../packages/llm/llm-deepseek/README.md) applies registered contributions to official DeepSeek Messages requests. The provider-neutral LLM interface and `llm-pi-ai` use their own extension contracts.

## Request headers

The adapter sends its application `user-agent` on provider HTTP requests. Authentication headers belong to the selected credential provider. A contributor can register an additional `x-deepseek-harness-` header; the registry does not create any header value by itself.

Header names must use the prefix followed by hyphen-separated lowercase ASCII letters and digits. Registration rejects malformed names, duplicates, and reserved names. Header providers receive the request's optional Session id and purpose. Values must contain visible ASCII characters, with spaces and tabs allowed only between them. A throwing provider or invalid value is omitted from that request, with the first omission logged. The credential provider's header takes precedence over a registered header of the same name.

## Body-extension transaction

The adapter serializes the complete base body, including the exact `messages`, before it asks registered providers to prepare fields. A provider receives that immutable body, the request cancellation signal, and optional `sessionId` and auxiliary-call `purpose`. Returning `undefined` omits that provider's field for the request.

Prepared JSON values are detached from provider-owned state, merged as top-level siblings of the base fields, and serialized in the same HTTP body. A contributor whose preparation fails is omitted from that request, with only its first failure logged, while the other fields are still sent; a field that collides with a base field prevents the request. If the merged body fails to serialize, the adapter sends the base body without extension fields and skips acceptance. A composition without registered contributors sends the unextended base body.

After the configured endpoint returns HTTP 2xx, the adapter runs the prepared `accept()` transaction before reading the SSE response body. Transport failures and non-2xx responses do not accept any contribution. An acceptance failure is logged and does not fail the model request. Acceptance records endpoint-level HTTP success; it does not assert that an SSE stream completed or that the endpoint persisted an extension.

## Contributor ownership

Each contributor owns its field semantics, independent field version, and receiver contract. The registry owns registration and lifecycle. JSON member order has no protocol meaning. Contributions remain outside `messages`, system prompts, and tool schemas, so they do not alter the model-visible prefix.

The current shipped composition has no Session-log or package-inventory contributor. Migration behavior and the retained historical Session data are documented in the [standalone feature removal guide](upgrade-guide/v0.2.3-alpha.3/standalone-feature-removal/guide.md).
