---
description: "Resolve Buddy gateway model limits and stream chat completions."
kind: "package-reference"
---

# @deepseek-ai/dsh-llm-buddy-account

## Summary

The `buddy-account` provider uses the signed-in account to discover models and stream chat completions. The gateway owns upstream credentials.

## Model limits

The adapter reads `GET /v1/models` on the first catalog or exact-model lookup. It reuses the result for the current credential for `modelsMaxAgeMs` (five minutes by default). A transport failure can reuse an older catalog for that credential. Signing out revokes the credential.

The adapter maps positive safe integers from `context_window` to `context.contextWindow` and from `max_tokens` to `maxOutputTokens`. The output ceiling leaves the caller's request defaults unchanged.

## Model Experience

### Model selection

#### What the model sees

Chat requests carry the selected ID. Discovery metadata stays out of the prompt.

#### Token effect

The compaction engine checks the target context window before switching models.

#### KV Cache effect

Discovery adds no prompt tokens. Compaction can replace the retained history.

## Known Limitations and Deferred Work

The gateway must advertise the target context window for switch-time compaction. An unlisted model retains its ID for existing conversations and has no inferred capacity.
