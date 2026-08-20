# Final review fix report

## Status

All four final-review findings were addressed in commit `3dbbd76` (`fix: harden GitHub API proxy review findings`). Existing Git, RPC, and X Worker behavior was not changed.

## Findings and changes

### 1. Raw API path validation at the handler boundary

The handler now inspects the raw URL string path before constructing a `URL`. `extractRawPath` isolates the path before query or fragment data, and `hasSafeRawPath` applies the existing fail-closed API path validator. `buildUpstreamUrl` applies the same early check when called with a URL string. Unsafe literal dot segments, encoded dot segments, percent escapes, backslashes, controls, and invalid API prefixes therefore stop before forwarding when the raw URL form is available.

Changed files and lines:

- `cloudflare/gh-api-proxy-worker.mjs:59-87` - raw-path extraction and early safety check, including the platform canonicalization comment.
- `cloudflare/gh-api-proxy-worker.mjs:128-131` - raw check in `buildUpstreamUrl` for string inputs.
- `cloudflare/gh-api-proxy-worker.mjs:250-253` - raw check at the start of `handleRequest`.
- `cloudflare/gh-api-proxy-worker.test.mjs:256-276` - deterministic handler-boundary tests for literal and encoded dot paths using a raw URL-bearing request object; each asserts `404` and no upstream call.

Residual limitation: standard Fetch `Request` construction can canonicalize literal or percent-encoded dot segments before the Worker receives `request.url`. The Worker cannot recover those original octets from the canonicalized value. The new raw-string guard and tests cover the earliest boundary where the runtime exposes the raw form. The fixed `https://api.github.com` origin construction remains enforced after canonicalization, so no client-controlled host or scheme can be forwarded.

### 2. PUT, PATCH, and DELETE streamed-body coverage

The body test now runs explicitly for `POST`, `PUT`, `PATCH`, and `DELETE`. Each case asserts method, preserved authorization and content-type headers, and exact streamed payload bytes. Existing GET and HEAD bodyless assertions remain unchanged.

Changed file and lines:

- `cloudflare/gh-api-proxy-worker.test.mjs:133-165` - streamed body and header assertions for all four body-capable methods.

### 3. Git Worker README contradiction

The Git Worker section still states that it does not proxy `api.github.com`, but now links directly to the separate GitHub CLI API Worker section instead of saying API support is outside the change.

Changed file and line:

- `README.md:201` - link to `#github-cli-api-worker` while preserving Git Worker boundaries.

### 4. Redirect fragment reflection

Rewritten client `Location` values now clear the upstream fragment while preserving the target path, query, response status, response headers, and streamed body.

Changed files and lines:

- `cloudflare/gh-api-proxy-worker.mjs:235-240` - set the rewritten Worker URL hash to an empty value.
- `cloudflare/gh-api-proxy-worker.test.mjs:352-375` - redirect regression includes an upstream fragment and asserts the client `Location` has no fragment.

## Verification

The focused test was run once after adding the new tests and before implementation. It failed only on the new raw-path and fragment assertions: `22` passed, `2` failed, `0` skipped.

The amended focused API Worker test then passed:

```text
node --test cloudflare/gh-api-proxy-worker.test.mjs
24 passed, 0 failed, 0 skipped
```

Full repository test suite:

```text
npm test
88 passed, 0 failed, 0 skipped, 5 suites
```

Worker syntax check:

```text
node --check cloudflare/gh-api-proxy-worker.mjs
exit=0; no output
```

Wrangler dry-run:

```text
npm run dry-run:gh-api-proxy
exit=0
Total Upload: 9.50 KiB / gzip: 2.59 KiB
No bindings found.
--dry-run: exiting now.
```

Whitespace check:

```text
git diff --check
exit=0; no output
```

No credentials, tokens, authorization values, logs, or sensitive response bodies were printed or added.

## Concerns

- Raw dot-segment octets that the platform canonicalizes before exposing `Request.url` cannot be distinguished from an originally valid path. This limitation is documented above; fixed-origin routing remains fail-closed for upstream authority and scheme.
- Authenticated live `gh-proxy` smoke tests remain a user-side task when the local wrapper and credential store are available. No credential was present or needed for this fix wave.
