# Final candidate: ACP acceptance boundaries

## Live production model through the official binary (not a product-mode turn)

On the installed AGY **1.5.26**, ACP listed eight models including exactly `claude-sonnet-5-5`. An initial wrong camel-case method returned method-not-found and made no inference request. With `session/set_config_option`, the effective slot was verified as `claude-sonnet-5-5`. In a new disposable ACP session, `initialize → session/new → session/set_config_option → session/prompt → session/close` completed with `end_turn`. Exactly one live inference was attempted. The sanitized usage record has 10,938 input tokens and eight output tokens; it does not contain a response text marker, so an exact text-match assertion is not claimed. Hydrogen, new accounts and paid BYOK were not used.

This proves that the current account's Sonnet ACP inference works. It does **not** prove a round trip through any agy2dsh product mode.

## Real binary plus loopback mock (not a live model)

Prior controlled experiments using the same AGY binary exercised initialize, create, prompt, load, streamed text and function-response round-trip against a deterministic local Gemini endpoint. In that fixture, a native read failed but the result returned to the model; a custom alias was not advertised in the catalogue. Treat custom-model registry selection as unresolved on this version. These are protocol observations, not model performance or real-provider permission/artifact evidence.

A follow-up verified the exact product ref independently and checked actual CLI groups, diagnostic version pin, and emitted bootstrap config, without making additional inference. Its product-mode turn was deliberately skipped: DSH Native and Preview write AGY overlays, and there was no already authenticated disposable profile. It did not mount the product with that loopback fixture. Production auth, profile or conversation files were not copied or relinked to bypass this constraint.

## Product release gates

- The offline suite independently covers native and DSH adapter logic, DSH checkpoint rotation with rollback, strict permission/plan approval, scoped Standard tools, provider identity, host action guards and three filesystem edit configurations.
- The packaged settings entry accepts no caller-provided executable, shell arguments, OAuth URL, account configuration path, or provider secret. Official-host admin opt-in and a suitable local terminal are separate from the browser control. Production OAuth, installation and update were not performed as live acceptance tests.
- To finish live product-mode acceptance without contaminating the working account, use an existing independently authenticated test profile or have the operator sign in to a new disposable profile. Run one Sonnet turn through each product mode, verify that DSH Native offers the stock and custom definitions as configured, then run separate planned probes for resumption/cancel, real plan approvals, and a cross-provider summary with a verified original primary-model route. Do not infer those results from the bare ACP success.
- Phone Remote/Local and performance benchmarks remain out of scope. Frozen E2 is unchanged.
