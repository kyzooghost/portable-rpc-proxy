# GitHub CLI API Proxy Worker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add and deploy a separate Cloudflare Worker that lets a local `gh-proxy` shell function route GitHub CLI REST and GraphQL API calls through `api.github.com` using a client-side PAT.

**Architecture:** The new Worker accepts authenticated HTTPS requests under `/api/v3/` on a dedicated `gh-api-proxy` hostname, maps them to the fixed `https://api.github.com` origin, and never stores a PAT. A documented local `gh-proxy` function sets `GH_HOST` and `GH_ENTERPRISE_TOKEN` for the `kyzooghost` profile only; regular `gh` commands, the second profile, and Git transport remain separate.

**Tech Stack:** Cloudflare Workers, Wrangler 4.90.0, standard `Request`/`Response`/`fetch` APIs, Node.js `node:test`, Bash/Zsh shell functions, and macOS Keychain documentation.

**Spec:** `docs/superpowers/specs/2026-08-19-gh-api-proxy-design.md`

## Global Constraints

- Fixed upstream origin: `https://api.github.com`.
- Custom-host API prefix: `/api/v3/`.
- Require a non-empty client `Authorization` header; return `401` without forwarding when it is missing.
- Never store, log, print, or commit PATs.
- Do not use a separate route token for the API Worker.
- Preserve client authorization and compatible GitHub API headers; strip host, cookies, hop-by-hop, forwarding, Cloudflare, and enterprise-policy headers.
- Allow `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, and `OPTIONS` only.
- Keep `gh` wrapper setup local and `kyzooghost`-only; do not add an executable wrapper to the repository.
- Keep the first version limited to `api.github.com`; do not proxy `uploads.github.com`, package hosts, web pages, SSH, `git://`, LFS, or submodules.
- Do not add a stateful rate limiter in the first version.
- Use Workers Free and the existing repository Wrangler deployment pattern unless verification reveals a documented limit that requires a plan change.

---

## File Map

| File | Responsibility |
|---|---|
| `cloudflare/gh-api-proxy-worker.mjs` | Fixed-origin API routing, authorization gate, header policy, streamed request construction, redirect rewriting, and generic failures. |
| `cloudflare/gh-api-proxy-worker.test.mjs` | Deterministic unit tests for route, auth, method, path, header, body, redirect, and failure behavior. |
| `cloudflare/proxy-headers.mjs` | Shared header-name constant for the enterprise policy header; existing proxy behavior must remain unchanged. |
| `wrangler.gh-api-proxy.example.toml` | Dedicated Workers Free entrypoint with no bindings. |
| `package.json` | `deploy:gh-api-proxy` and `dry-run:gh-api-proxy` scripts. |
| `README.md` | API Worker deployment, local `gh-proxy` function, credential-store setup, support table, trust boundary, limits, and smoke tests. |

## Task 1: Add API route, method, and authorization contract

**Files:**
- Create: `cloudflare/gh-api-proxy-worker.mjs`
- Create: `cloudflare/gh-api-proxy-worker.test.mjs`

**Interfaces:**
- Consumes: `Request`, an environment object with no required secrets, and an injectable `fetchImpl`.
- Produces: `validateApiPath(pathname)`, `buildUpstreamUrl(requestUrl)`, and `handleRequest(request, env, fetchImpl = fetch)` exports for later tasks and tests.

- [ ] **Step 1: Write failing route and auth tests.**

Use `node:test` and `assert/strict` fixtures with `https://gh-api-proxy.test.workers.dev/api/v3/user?per_page=10`. Cover:

```js
test("returns 400 for non-HTTPS requests before forwarding", async () => {
  let fetchCalled = false;
  const response = await handleRequest(
    new Request("http://gh-api-proxy.test.workers.dev/api/v3/user", {
      headers: { authorization: "token test-pat" },
    }),
    {},
    async () => {
      fetchCalled = true;
      return new Response("unexpected");
    },
  );

  assert.equal(response.status, 400);
  assert.equal(await response.text(), "Bad request");
  assert.equal(fetchCalled, false);
});

test("returns 401 without authorization and does not forward", async () => {
  let fetchCalled = false;
  const response = await handleRequest(
    new Request("https://gh-api-proxy.test.workers.dev/api/v3/user"),
    {},
    async () => {
      fetchCalled = true;
      return new Response("unexpected");
    },
  );

  assert.equal(response.status, 401);
  assert.equal(await response.text(), "Unauthorized");
  assert.equal(fetchCalled, false);
});

test("maps /api/v3/user to api.github.com and preserves the query", async () => {
  let forwardedRequest;
  const response = await handleRequest(
    new Request("https://gh-api-proxy.test.workers.dev/api/v3/user?per_page=10", {
      headers: { authorization: "token test-pat" },
    }),
    {},
    async (request) => {
      forwardedRequest = request;
      return new Response("ok");
    },
  );

  assert.equal(response.status, 200);
  assert.equal(forwardedRequest.url, "https://api.github.com/user?per_page=10");
});
```

Add tests for `/api/v3/graphql`, `/api/v3/repos/kyzooghost/xrep/issues`, paths outside `/api/v3`, and `TRACE`. Assert `405` has `Allow: GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS`.

- [ ] **Step 2: Run the route tests and confirm the expected failure.**

Run: `node --test cloudflare/gh-api-proxy-worker.test.mjs`

Expected: FAIL because the Worker module does not exist or does not export `handleRequest`.

- [ ] **Step 3: Implement the minimal fixed-origin route contract.**

Define and export these interfaces:

```js
const API_PATH_PREFIX = "/api/v3";
const UPSTREAM_ORIGIN = "https://api.github.com";
const ALLOWED_METHODS = new Set([
  "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS",
]);
const ALLOW_HEADER = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS";

export function validateApiPath(pathname) {}
export function buildUpstreamUrl(requestUrl) {}
export async function handleRequest(request, env, fetchImpl = fetch) {}
```

`validateApiPath` must accept `/api/v3` and safe `/api/v3/...` paths. Reject double-leading slashes, backslashes, ASCII controls, percent-encoded path escapes, empty internal segments, and exact `.` or `..` segments. Query strings remain separate.

`buildUpstreamUrl` must map `/api/v3` to `/`, map `/api/v3/` followed by a validated endpoint path to that endpoint path, build from `UPSTREAM_ORIGIN`, assert the origin remains exactly `https://api.github.com`, and copy the incoming query.

`handleRequest` must reject non-HTTPS requests, require non-empty `Authorization`, reject unsupported methods, return `404` for invalid paths, build the fixed upstream URL, and call an injectable `fetchImpl` with the request built by Task 2.

- [ ] **Step 4: Run the route tests and confirm they pass.**

Run: `node --test cloudflare/gh-api-proxy-worker.test.mjs`

Expected: PASS for HTTPS, authorization, method, path, GraphQL, nested REST, fixed-origin, and query tests.

- [ ] **Step 5: Commit the route contract.**

```sh
git add cloudflare/gh-api-proxy-worker.mjs cloudflare/gh-api-proxy-worker.test.mjs
git commit -m "feat: add GitHub API proxy route contract"
```

## Task 2: Add API header policy and streamed request bodies

**Files:**
- Modify: `cloudflare/proxy-headers.mjs`
- Modify: `cloudflare/gh-api-proxy-worker.mjs`
- Modify: `cloudflare/gh-api-proxy-worker.test.mjs`

**Interfaces:**
- Consumes: `handleRequest` and `buildUpstreamUrl` from Task 1.
- Produces: `buildForwardHeaders(requestHeaders)` and `buildUpstreamRequest(request, upstreamUrl)` exports used by the handler and tests.

- [ ] **Step 1: Add failing header and body tests.**

Send `authorization`, `accept`, `content-type`, `user-agent`, `x-github-api-version`, `cookie`, `host`, `cf-ray`, `sec-github-allowed-enterprise`, `connection: keep-alive, x-remove-me`, and `x-remove-me` headers. Assert that authorization and GitHub API headers remain, `host` becomes `api.github.com`, and cookie, host input, Cloudflare, enterprise-policy, connection, and connection-nominated headers disappear.

Add a POST test that reads the forwarded request body and asserts the exact JSON payload. Add GET and HEAD tests that assert `forwardedRequest.body === null`.

- [ ] **Step 2: Run the focused tests and confirm they fail.**

Run: `node --test --test-name-pattern="headers|body|GET|HEAD" cloudflare/gh-api-proxy-worker.test.mjs`

Expected: FAIL because the forwarding helpers and enterprise-policy header constant are not implemented.

- [ ] **Step 3: Add the shared enterprise-policy header constant.**

Add this entry to `HEADER_NAMES` in `cloudflare/proxy-headers.mjs` without changing existing `PROXY_STRIPPED_REQUEST_HEADERS` behavior:

```js
secGithubAllowedEnterprise: "sec-github-allowed-enterprise",
```

- [ ] **Step 4: Implement forwarding headers and request construction.**

Define an immutable `REQUEST_HEADERS_TO_STRIP` list containing host, cookie, connection, content-length, proxy-authentication, forwarding, Cloudflare metadata, enterprise-policy metadata, and hop-by-hop names. Do not include `authorization`, `accept`, `content-type`, `user-agent`, `if-none-match`, `if-match`, `range`, or `x-github-api-version`.

Implement:

```js
export function buildForwardHeaders(requestHeaders) {}
export function buildUpstreamRequest(request, upstreamUrl) {}
```

`buildForwardHeaders` must copy request headers, capture the incoming `Connection` value, delete the fixed strip list, delete each comma-separated connection-nominated header, and set `host` to `api.github.com`.

`buildUpstreamRequest` must preserve method and headers, set `redirect: "manual"`, and pass `request.body` plus `duplex: "half"` for non-`GET`/`HEAD` requests with a body. It must not add a body to `GET` or `HEAD`.

Update `handleRequest` to call `fetchImpl(buildUpstreamRequest(request, upstreamUrl))`.

- [ ] **Step 5: Run the focused tests and confirm they pass.**

Run: `node --test --test-name-pattern="headers|body|GET|HEAD" cloudflare/gh-api-proxy-worker.test.mjs`

Expected: PASS for header forwarding, metadata stripping, connection-token stripping, streamed POST bodies, and bodyless GET/HEAD requests.

- [ ] **Step 6: Commit the header and body behavior.**

```sh
git add cloudflare/proxy-headers.mjs cloudflare/gh-api-proxy-worker.mjs cloudflare/gh-api-proxy-worker.test.mjs
git commit -m "feat: stream GitHub API requests safely"
```

## Task 3: Add redirect rewriting and failure handling

**Files:**
- Modify: `cloudflare/gh-api-proxy-worker.mjs`
- Modify: `cloudflare/gh-api-proxy-worker.test.mjs`

**Interfaces:**
- Consumes: `buildUpstreamRequest`, `buildUpstreamUrl`, and `handleRequest` from Tasks 1 and 2.
- Produces: `rewriteRedirectResponse(response, request)` used by the handler and tests.

- [ ] **Step 1: Add failing redirect and failure tests.**

Add an allowed redirect test for `https://api.github.com/user?next=2` and assert it becomes `https://gh-api-proxy.test.workers.dev/api/v3/user?next=2` with the original status. Add rejection tests for `https://github.com/kyzooghost/xrep`, `http://api.github.com/user`, `https://api.github.com:444/user`, and `https://api.github.com/../admin`; each must return `502 Bad gateway` without `Location`.

Add tests that a thrown fetch returns exactly `502` and `Bad gateway`, and that a valid upstream `403` preserves status, headers, and body.

- [ ] **Step 2: Run the focused redirect tests and confirm they fail.**

Run: `node --test --test-name-pattern="redirect|502|upstream response" cloudflare/gh-api-proxy-worker.test.mjs`

Expected: FAIL because redirect rewriting and generic failure handling are not implemented.

- [ ] **Step 3: Implement redirect validation and rewriting.**

Implement:

```js
export function rewriteRedirectResponse(response, request) {}
```

For 3xx responses with a `Location`, parse against `https://api.github.com`, require HTTPS, hostname `api.github.com`, empty port, and a safe API path. Rewrite the target to the Worker hostname under `/api/v3/`, preserving query, status, status text, all response headers, and the streamed body. Return `502 Bad gateway` without `Location` for invalid redirects. Preserve non-redirect responses and redirects without a location unchanged.

Update `handleRequest` to retain `redirect: "manual"`, call `rewriteRedirectResponse`, and catch request construction, fetch, and rewrite errors without exposing exception details.

- [ ] **Step 4: Run the focused redirect tests and confirm they pass.**

Run: `node --test --test-name-pattern="redirect|502|upstream response" cloudflare/gh-api-proxy-worker.test.mjs`

Expected: PASS for allowed redirect rewriting, query preservation, invalid redirect rejection, generic `502`, and upstream status/header/body preservation.

- [ ] **Step 5: Commit redirect and failure handling.**

```sh
git add cloudflare/gh-api-proxy-worker.mjs cloudflare/gh-api-proxy-worker.test.mjs
git commit -m "feat: handle GitHub API redirects and failures"
```

## Task 4: Add Wrangler deployment configuration and scripts

**Files:**
- Create: `wrangler.gh-api-proxy.example.toml`
- Modify: `package.json`

**Interfaces:**
- Consumes: `cloudflare/gh-api-proxy-worker.mjs`.
- Produces: repeatable `npm run deploy:gh-api-proxy` and `npm run dry-run:gh-api-proxy` commands with no bindings.

- [ ] **Step 1: Add the Wrangler configuration.**

Create `wrangler.gh-api-proxy.example.toml` with:

```toml
name = "gh-api-proxy"
main = "cloudflare/gh-api-proxy-worker.mjs"
compatibility_date = "2026-05-11"
workers_dev = true
```

Do not add a `[secrets]` block, PAT value, route token, account ID, route, or credential binding.

- [ ] **Step 2: Add package scripts.**

Add these entries to `package.json` without changing existing scripts:

```json
"deploy:gh-api-proxy": "wrangler deploy --config wrangler.gh-api-proxy.example.toml",
"dry-run:gh-api-proxy": "wrangler deploy --dry-run --config wrangler.gh-api-proxy.example.toml"
```

- [ ] **Step 3: Run configuration checks.**

Run:

```sh
node --check cloudflare/gh-api-proxy-worker.mjs
npm run dry-run:gh-api-proxy
git diff --check
```

Expected: syntax passes, Wrangler reports the API Worker entrypoint with no bindings, and the diff has no whitespace errors.

- [ ] **Step 4: Commit deployment configuration.**

```sh
git add wrangler.gh-api-proxy.example.toml package.json
git commit -m "feat: add GitHub API proxy deployment config"
```

## Task 5: Document local `gh-proxy` setup and support boundaries

**Files:**
- Modify: `README.md`

**Interfaces:**
- Consumes: `gh-api-proxy.sandbox-worker.workers.dev` and the existing Git Worker setup.
- Produces: a copyable local shell function and explicit documentation for API commands, credentials, limits, and unsupported hosts.

- [ ] **Step 1: Add the API Worker deployment section.**

Document:

```sh
npm run deploy:gh-api-proxy
```

State that the deployment has no PAT or Worker secret, requires client `Authorization`, trusts Cloudflare as an intermediary, and intentionally routes authorized requests outside the enterprise network path.

- [ ] **Step 2: Add macOS Keychain setup and the local wrapper.**

Document this one-time Keychain setup without putting the PAT in shell history:

```sh
read -r -s -p "GitHub PAT: " GH_PAT
printf '\n'
security add-generic-password \
  -a "$USER" \
  -s "gh-api-proxy/kyzooghost" \
  -w "$GH_PAT" \
  -U
unset GH_PAT
```

Document this local-only wrapper:

```sh
gh-proxy() {
  local pat="${GH_ENTERPRISE_TOKEN:-}"
  local exit_code

  if [ -z "$pat" ]; then
    pat="$(security find-generic-password \
      -a "$USER" \
      -s "gh-api-proxy/kyzooghost" \
      -w)" || return 1
  fi

  GH_HOST="gh-api-proxy.sandbox-worker.workers.dev" \
  GH_ENTERPRISE_TOKEN="$pat" \
  gh "$@"
  exit_code=$?
  unset pat
  return "$exit_code"
}
```

State that the function is `kyzooghost`-only, direct `gh` remains unchanged for the other profile, and the `GH_ENTERPRISE_TOKEN` override is temporary and must not be committed.

- [ ] **Step 3: Add command examples and support boundaries.**

Document:

```sh
gh-proxy api user
gh-proxy api graphql -f query='query { viewer { login } }'
gh-proxy pr list -R kyzooghost/xrep
gh-proxy issue list -R kyzooghost/xrep
gh-proxy repo view kyzooghost/xrep
```

State that `gh repo create` is supported through the API Worker but must not be an automated smoke test because it creates external state. State that native `gh auth login`, `gh auth switch`, and direct `gh` commands are not routed by this wrapper. State that `uploads.github.com`, package hosts, web pages, SSH, `git://`, LFS, and submodules remain unsupported.

- [ ] **Step 4: Document limits and security.**

Reuse the existing README limits style and link the current Cloudflare Workers limits page. Include the current Free quota, CPU, memory, body, and runtime caveats. Explain that any valid PAT can consume the Worker quota, no stateful per-token limiter exists initially, and Workers Paid or Cloudflare rate limiting may be required later.

- [ ] **Step 5: Run documentation checks and commit.**

Run:

```sh
rg -n "gh-api-proxy|GH_HOST|GH_ENTERPRISE_TOKEN|gh-proxy|api.github.com|uploads.github.com|Not supported" README.md
git diff --check
```

Expected: the section contains the hostname, wrapper, credential boundary, command table, host boundary, and limits; no PAT or route token appears.

```sh
git add README.md
git commit -m "docs: document GitHub CLI API proxy usage"
```

## Task 6: Run full verification, deploy, and perform safe smoke tests

**Files:**
- No source files should change in this task unless a verification failure identifies a required correction.

**Interfaces:**
- Consumes: all committed Worker, test, configuration, and documentation changes from Tasks 1-5.
- Produces: a deployed `gh-api-proxy` Worker, verification evidence, and a clean worktree.

- [ ] **Step 1: Run the complete local verification suite.**

Run:

```sh
npm test
node --check cloudflare/gh-api-proxy-worker.mjs
npm run dry-run:gh-api-proxy
git diff --check
git status --short
```

Expected: all tests pass, syntax and Wrangler dry-run pass with no bindings, the diff check passes, and the worktree is clean.

- [ ] **Step 2: Deploy the API Worker.**

Run:

```sh
npx wrangler deploy --config wrangler.gh-api-proxy.example.toml
```

Record only the Worker hostname and Wrangler version output. Do not print PATs, shell variables, credential-store values, or request authorization headers.

- [ ] **Step 3: Run the unauthenticated live check.**

Run:

```sh
curl -sS -o /tmp/gh-api-proxy-unauthenticated-body \
  -w '%{http_code}\n' \
  https://gh-api-proxy.sandbox-worker.workers.dev/api/v3/user
```

Expected: `401`, with no upstream request from the Worker. Do not print the response body if it could contain upstream details.

- [ ] **Step 4: Run authenticated smoke tests without exposing the PAT.**

On the laptop with the local `gh-proxy` function and credential store, run:

```sh
gh-proxy api user
gh-proxy api graphql -f query='query { viewer { login } }'
gh-proxy pr list -R kyzooghost/xrep
gh-proxy issue list -R kyzooghost/xrep
gh-proxy repo view kyzooghost/xrep
```

Expected: each command reaches the proxy host and returns the GitHub result for the selected profile. Do not run `gh-proxy repo create` automatically because it mutates GitHub state; test it only when the user supplies an explicit target and confirms the external write.

- [ ] **Step 5: Confirm scope boundaries and clean state.**

Run:

```sh
git status --short
git log -5 --oneline
```

Confirm the Git Worker files and behavior remain unchanged except for the shared enterprise-policy header constant. Record any `gh` command that contacts a non-`api.github.com` host as an explicit limitation rather than silently expanding the allowlist.
