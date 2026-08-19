# Git-over-HTTPS Worker Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Workers Free HTTP proxy for Git HTTPS traffic to `github.com/kyzooghost/*`, with explicit support boundaries for Git and GitHub CLI operations.

**Architecture:** Create a dedicated Worker at `/git/{path-token}/{repository-path}`. The Worker validates one shared path token, maps every valid request to the fixed upstream `https://github.com/kyzooghost/{repository-path}`, streams Git request bodies, forwards Git authentication, and rewrites only safe GitHub redirects back through the Worker. Keep the existing RPC and X proxy Workers unchanged.

**Tech Stack:** Cloudflare Workers module syntax, JavaScript modules, Wrangler `4.90.0`, Node’s built-in test runner, and existing `cloudflare/proxy-headers.mjs` constants.

**Spec:** `docs/superpowers/specs/2026-08-19-git-over-https-worker-design.md`

## Global Constraints

- Use one shared `GIT_PROXY_PATH_TOKEN` for all `kyzooghost/*` repositories; rotate it only through an explicit secret update.
- Keep GitHub PATs on clients and forward them in `Authorization`; never store or log PATs in the Worker.
- Accept Cloudflare as a trusted intermediary for private Git requests.
- Target Workers Free for the initial deployment and smoke test.
- Do not proxy `api.github.com`, arbitrary hosts, arbitrary owners, SSH, `git://`, Git LFS, or submodules in this change.
- Allow only `GET`, `HEAD`, and `POST` requests.
- Preserve Git query strings, including `service=git-upload-pack` and `service=git-receive-pack`.
- Stream request bodies with `request.body` and `duplex: "half"`; do not buffer complete pushes.
- Do not log path tokens, authorization headers, request bodies, or full upstream URLs.
- Keep the existing RPC and X proxy behavior unchanged.
- Do not add a dependency; pin no new direct dependencies.
- Run `npm test`, `npm run dry-run:git-proxy`, `node --check cloudflare/git-proxy-worker.mjs`, and `git diff --check` before handoff.

## File Map

- Create `cloudflare/git-proxy-worker.mjs`: routing, fixed upstream URL construction, header sanitization, streaming request construction, redirect rewriting, and Worker error responses.
- Create `cloudflare/git-proxy-worker.test.mjs`: unit tests for the public Worker handler and its request/response behavior.
- Create `wrangler.git-proxy.example.toml`: Workers Free deployment configuration with the required token secret.
- Modify `package.json`: add `deploy:git-proxy` and `dry-run:git-proxy` scripts.
- Modify `.env.example`: add the placeholder name `GIT_PROXY_PATH_TOKEN` without a real value.
- Modify `README.md`: document deployment, token rotation, Git URL rewriting, private credential setup, smoke tests, limits, and the explicit support matrix.

## Interfaces

The Worker module must export these testable functions:

```js
export function buildUpstreamUrl(requestUrl, repositoryPath);
export function buildForwardHeaders(requestHeaders);
export function buildUpstreamRequest(request, upstreamUrl);
export function rewriteRedirectResponse(response, request, pathToken);
export async function handleRequest(request, env, fetchImpl = fetch);
```

Use the existing default export shape:

```js
export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
```

The test suite must inject `fetchImpl` instead of making live GitHub requests.

### Task 1: Add route and configuration contract tests

**Files:**
- Create: `cloudflare/git-proxy-worker.test.mjs`
- Create: `cloudflare/git-proxy-worker.mjs`

**Interfaces:**
- Consumes: `Request`, `Response`, and an environment object containing `GIT_PROXY_PATH_TOKEN`.
- Produces: `handleRequest(request, env, fetchImpl)` with `404` for invalid routes, `500` for missing configuration, `405` for unsupported methods, and a fixed `github.com/kyzooghost` upstream URL for valid routes.

- [ ] **Step 1: Write the failing test helpers and route tests.**

Create deterministic helpers and tests named `returns 500 when the path token secret is missing`, `returns 404 for an invalid route without forwarding`, `returns 404 for a wrong token without forwarding`, `returns 404 when the repository path is empty`, `maps a valid path to the fixed GitHub owner and preserves the query`, and `returns 405 with the allowed methods for unsupported methods`.

Use these fixtures:

```js
const PATH_TOKEN = "test-token";
const ENV = Object.freeze({ GIT_PROXY_PATH_TOKEN: PATH_TOKEN });
const request = new Request("https://git-proxy.test.workers.dev/git/test-token/repo.git?service=git-upload-pack");
```

Assert that valid forwarding produces exactly `https://github.com/kyzooghost/repo.git?service=git-upload-pack`, wrong paths do not call `fetchImpl`, missing configuration returns `500`, and unsupported methods return `405` with `Allow: GET, HEAD, POST`.

- [ ] **Step 2: Run the new test file and confirm it fails.**

Run:

```bash
node --test cloudflare/git-proxy-worker.test.mjs
```

Expected result: FAIL because `cloudflare/git-proxy-worker.mjs` does not yet export `handleRequest`.

- [ ] **Step 3: Implement the minimal route contract.**

Define these constants and functions:

```js
const ENV_KEYS = Object.freeze({ pathToken: "GIT_PROXY_PATH_TOKEN" });
const ROUTE = Object.freeze({ prefix: "/git/" });
const UPSTREAM = Object.freeze({ origin: "https://github.com", ownerPrefix: "/kyzooghost/" });
const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST"]);

function getRequiredEnv(env, key) {
  const value = env?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function expectedRoutePrefix(pathToken) {
  return `${ROUTE.prefix}${pathToken}/`;
}

export function buildUpstreamUrl(requestUrl, repositoryPath) {
  return `${UPSTREAM.origin}${UPSTREAM.ownerPrefix}${repositoryPath}${requestUrl.search}`;
}
```

`handleRequest` must check the secret, method, exact route prefix, and non-empty repository path before calling `fetchImpl(new Request(...))`. Use a generic `Not found` body for invalid routes and `Proxy path token is not configured` for missing configuration.

- [ ] **Step 4: Run the route tests and confirm they pass.**

Run `node --test cloudflare/git-proxy-worker.test.mjs`. Expected result: all route tests PASS.

- [ ] **Step 5: Commit the route contract.**

```bash
git add cloudflare/git-proxy-worker.mjs cloudflare/git-proxy-worker.test.mjs
git commit -m "feat: add Git proxy route contract"
```

### Task 2: Add streamed bodies and safe Git headers

**Files:**
- Modify: `cloudflare/git-proxy-worker.mjs`
- Modify: `cloudflare/git-proxy-worker.test.mjs`
- Read: `cloudflare/proxy-headers.mjs`

**Interfaces:**
- Consumes: the route contract from Task 1 and existing `HEADER_NAMES` constants.
- Produces: `buildForwardHeaders(requestHeaders)` and `buildUpstreamRequest(request, upstreamUrl)` that preserve Git authentication and stream request bodies.

- [ ] **Step 1: Add failing header and body tests.**

Add tests named `forwards Git authentication and protocol headers while stripping proxy metadata`, `streams a POST body without buffering it in the handler`, and `does not add a body to GET or HEAD requests`.

The header test must send `authorization`, `git-protocol`, `accept`, `content-type`, `cookie`, `host`, `x-forwarded-for`, `cf-ray`, and `proxy-authorization`. Assert that `authorization`, `git-protocol`, `accept`, and `content-type` survive, `host` becomes `github.com`, and the cookie, forwarding, Cloudflare, and proxy-authorization headers are absent.

The POST test must capture the upstream `Request` and assert `await upstreamRequest.text()` equals `git-upload-pack-request`. The GET and HEAD tests must assert `upstreamRequest.body === null`.

- [ ] **Step 2: Run only the header/body tests and confirm they fail.**

Run:

```bash
node --test --test-name-pattern="headers and bodies" cloudflare/git-proxy-worker.test.mjs
```

Expected result: FAIL because the route currently does not copy headers or request bodies.

- [ ] **Step 3: Implement header filtering and streamed request construction.**

Define one immutable strip list using `HEADER_NAMES` from `cloudflare/proxy-headers.mjs`. Include Cloudflare metadata, forwarding headers, hop-by-hop headers, `host`, `content-length`, `cookie`, and `proxy-authorization`, but do not include `authorization` or `git-protocol`.

Implement:

```js
export function buildForwardHeaders(requestHeaders) {
  const headers = new Headers(requestHeaders);
  for (const name of REQUEST_HEADERS_TO_STRIP) {
    headers.delete(name);
  }
  headers.set("host", "github.com");
  return headers;
}

export function buildUpstreamRequest(request, upstreamUrl) {
  const init = {
    method: request.method,
    headers: buildForwardHeaders(request.headers),
    redirect: "manual",
  };

  if (request.method !== "GET" && request.method !== "HEAD" && request.body !== null) {
    init.body = request.body;
    init.duplex = "half";
  }

  return new Request(upstreamUrl, init);
}
```

Update `handleRequest` to call `buildUpstreamRequest` for valid routes.

- [ ] **Step 4: Run the full Worker test file and confirm it passes.**

Run `node --test cloudflare/git-proxy-worker.test.mjs`. Expected result: all route, header, and body tests PASS.

- [ ] **Step 5: Commit streamed Git request handling.**

```bash
git add cloudflare/git-proxy-worker.mjs cloudflare/git-proxy-worker.test.mjs
git commit -m "feat: stream Git requests through the proxy"
```

### Task 3: Add redirect rewriting and upstream failure handling

**Files:**
- Modify: `cloudflare/git-proxy-worker.mjs`
- Modify: `cloudflare/git-proxy-worker.test.mjs`

**Interfaces:**
- Consumes: `buildUpstreamRequest` and the fixed-owner route from Tasks 1–2.
- Produces: `rewriteRedirectResponse(response, request, pathToken)` and final `handleRequest` error behavior.

- [ ] **Step 1: Add failing redirect and error tests.**

Add tests named `rewrites an allowed GitHub redirect back through the Worker`, `fails closed for a redirect outside the fixed owner scope`, `returns a generic 502 when the upstream fetch throws`, and `preserves a valid upstream response status, headers, and body`.

Use these response fixtures:

```js
new Response(null, {
  status: 301,
  headers: { location: "https://github.com/kyzooghost/repo.git/" },
});

new Response(null, {
  status: 302,
  headers: { location: "https://api.github.com/repos/kyzooghost/repo" },
});
```

Assert that the first location becomes `https://git-proxy.test.workers.dev/git/test-token/repo.git/`, the second returns `502` without a `Location` header, thrown fetches return exactly `Bad gateway`, and a normal `401` response preserves its status, `WWW-Authenticate` header, and body.

- [ ] **Step 2: Run the redirect/failure tests and confirm they fail.**

Run:

```bash
node --test --test-name-pattern="redirects and failures" cloudflare/git-proxy-worker.test.mjs
```

Expected result: FAIL because redirects and thrown upstream fetches are not yet handled according to the contract.

- [ ] **Step 3: Implement safe redirect rewriting.**

Use `new URL(location, "https://github.com")` to resolve relative locations. Accept only `https://github.com` locations whose pathname starts with `/kyzooghost/`. Map the suffix back to the incoming Worker origin and `/git/${pathToken}/`, preserving the query string.

Implement the exported helper with this shape:

```js
export function rewriteRedirectResponse(response, request, pathToken) {
  if (response.status < 300 || response.status >= 400) {
    return response;
  }

  const location = response.headers.get("location");
  if (!location) {
    return response;
  }

  const target = new URL(location, "https://github.com");
  if (target.protocol !== "https:" || target.hostname !== "github.com" || !target.pathname.startsWith("/kyzooghost/")) {
    return new Response("Bad gateway", { status: 502 });
  }

  const workerUrl = new URL(request.url);
  workerUrl.pathname = `/git/${pathToken}${target.pathname.slice("/kyzooghost".length)}`;
  workerUrl.search = target.search;

  const headers = new Headers(response.headers);
  headers.set("location", workerUrl.toString());
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
```

- [ ] **Step 4: Implement generic upstream failure handling.**

Wrap upstream request construction and `fetchImpl` in `try/catch`. Return exactly `new Response("Bad gateway", { status: 502 })` from the catch block. Do not include the caught error in the response or logs.

- [ ] **Step 5: Run the complete Worker tests and confirm they pass.**

Run `node --test cloudflare/git-proxy-worker.test.mjs`. Expected result: all Worker tests PASS.

- [ ] **Step 6: Commit redirect and failure behavior.**

```bash
git add cloudflare/git-proxy-worker.mjs cloudflare/git-proxy-worker.test.mjs
git commit -m "feat: handle Git proxy redirects and failures"
```

### Task 4: Add Wrangler configuration and deployment scripts

**Files:**
- Create: `wrangler.git-proxy.example.toml`
- Modify: `package.json`
- Modify: `.env.example`

**Interfaces:**
- Consumes: `cloudflare/git-proxy-worker.mjs` and the `GIT_PROXY_PATH_TOKEN` secret.
- Produces: repeatable `npm run deploy:git-proxy` and `npm run dry-run:git-proxy` commands.

- [ ] **Step 1: Create the Wrangler configuration.**

Create `wrangler.git-proxy.example.toml` with:

```toml
name = "git-proxy"
main = "cloudflare/git-proxy-worker.mjs"
compatibility_date = "2026-05-11"
workers_dev = true

[secrets]
required = ["GIT_PROXY_PATH_TOKEN"]

# First deploy can upload the secret with:
# npx wrangler deploy --config wrangler.git-proxy.example.toml --secrets-file .env.cloudflare.git
```

Do not add a token, account ID, route, or PAT to the file.

- [ ] **Step 2: Add package scripts.**

Add these entries to `package.json` alongside the existing Worker scripts:

```json
"deploy:git-proxy": "wrangler deploy --config wrangler.git-proxy.example.toml",
"dry-run:git-proxy": "wrangler deploy --dry-run --config wrangler.git-proxy.example.toml"
```

- [ ] **Step 3: Add the secret name placeholder to `.env.example`.**

Add:

```dotenv
GIT_PROXY_PATH_TOKEN=example-token
```

Keep the placeholder only; `.env.cloudflare.git` remains uncommitted and is already covered by the repository’s `.env.*` ignore rule.

- [ ] **Step 4: Validate the deployment bundle.**

Run:

```bash
npm run dry-run:git-proxy
node --check cloudflare/git-proxy-worker.mjs
```

Expected result: Wrangler reports a successful dry run and Node reports no syntax errors.

- [ ] **Step 5: Commit deployment configuration.**

```bash
git add wrangler.git-proxy.example.toml package.json .env.example
git commit -m "feat: add Git proxy Worker deployment config"
```

### Task 5: Document deployment, credentials, limits, and support boundaries

**Files:**
- Modify: `README.md`

**Interfaces:**
- Consumes: the deployed Worker host and stable path token from Task 4.
- Produces: user-facing setup instructions and the exact support boundary required for the PR.

- [ ] **Step 1: Add a Git-over-HTTPS Worker section.**

Document the uncommitted secrets file:

```dotenv
GIT_PROXY_PATH_TOKEN=example-token
```

Document deployment:

```bash
npx wrangler deploy \
  --config wrangler.git-proxy.example.toml \
  --secrets-file .env.cloudflare.git
```

State that routine code deployments preserve the existing token and explicit secret rotation revokes all clients.

- [ ] **Step 2: Document Git URL rewriting and private credentials.**

Use this exact rewrite shape:

```bash
git config --global \
  url."https://git-proxy.example.workers.dev/git/test-token/".insteadOf \
  "https://github.com/kyzooghost/"
```

Explain that the token belongs in the Git rewrite URL, not in a repository file or PAT URL. Explain that private-repository credentials must be available for the rewritten proxy hostname and that the client sends the PAT as `Authorization`.

- [ ] **Step 3: Document supported and unsupported commands.**

Include this table in the README and provide the same table to the PR description:

| Operation | Status |
|---|---|
| `git clone`, `fetch`, `pull` over HTTPS | Supported |
| `git push` over HTTPS | Supported |
| `gh repo clone` with explicit HTTPS URL | Supported |
| `gh auth login` | Not supported |
| `gh pr` | Not supported |
| `gh issue` | Not supported |
| `gh repo view` | Not supported |
| `gh api` | Not supported |
| `gh repo create` | Not supported |
| SSH remotes, `git://`, Git LFS, submodules | Not supported initially |

State that GitHub API support would require a separate API proxy and is outside this change.

- [ ] **Step 4: Document Workers Free limits and the trust boundary.**

State that the initial deployment targets Workers Free and link to the current Cloudflare limits documentation. Explain that request volume, CPU, memory, request-body size, and long-running operations can limit large or high-volume Git traffic. Explain that Cloudflare processes client PATs in memory because the Worker terminates client HTTPS, but the Worker does not store or log them.

- [ ] **Step 5: Document post-deployment smoke tests.**

Document:

```bash
git ls-remote https://github.com/kyzooghost/example-repository.git
gh repo clone https://github.com/kyzooghost/example-repository.git
```

State that both commands use the original GitHub HTTPS URL after the global rewrite. Do not include a real repository name, token, Worker host, or PAT.

- [ ] **Step 6: Run documentation checks and commit.**

Run:

```bash
git diff --check
rg -n "GIT_PROXY_PATH_TOKEN|api.github.com|gh repo clone|Not supported" README.md .env.example wrangler.git-proxy.example.toml package.json
```

Expected result: the new deployment and support-boundary text is present and no whitespace errors occur.

Commit:

```bash
git add README.md
git commit -m "docs: document Git proxy Worker usage"
```

### Task 6: Run full verification and prepare the pull request handoff

**Files:**
- Read: `docs/superpowers/specs/2026-08-19-git-over-https-worker-design.md`
- Read: `README.md`
- Read: `cloudflare/git-proxy-worker.mjs`
- Read: `cloudflare/git-proxy-worker.test.mjs`

**Interfaces:**
- Consumes: all implementation and documentation changes from Tasks 1–5.
- Produces: a clean branch with passing local checks and a PR description containing the explicit support matrix.

- [ ] **Step 1: Run the complete test suite.**

Run:

```bash
npm test
```

Expected result: all existing tests and Git proxy tests PASS with zero failures.

- [ ] **Step 2: Validate syntax and the Wrangler bundle.**

Run:

```bash
node --check cloudflare/git-proxy-worker.mjs
npm run dry-run:git-proxy
```

Expected result: no syntax error and a successful Wrangler dry run.

- [ ] **Step 3: Check the complete diff for secrets and whitespace.**

Run:

```bash
git diff --check
rg --pcre2 -n "GIT_PROXY_PATH_TOKEN=(?!example-token$)|Authorization:[[:space:]]*(Bearer|Basic|ghp_|github_pat_)" \
  .env.example README.md cloudflare wrangler.git-proxy.example.toml package.json
```

Expected result: no non-example path token or credential value appears in committed files. Fixed-owner URLs and \`example-repository\` documentation fixtures are intentional.

- [ ] **Step 4: Confirm the branch is clean and review the support table.**

Run:

```bash
git status --short
git log --oneline --decorate -8
```

Confirm that the working tree is clean and that the PR description repeats the exact support table from Task 5.

- [ ] **Step 5: Prepare the PR description.**

Use this structure:

```markdown
## Summary

- Add a dedicated Git-over-HTTPS Worker for `github.com/kyzooghost/*`.
- Preserve client Git authentication while keeping PATs out of Cloudflare secrets.
- Add deployment, smoke-test, limits, and support-boundary documentation.

## Support boundary

| Operation | Status |
|---|---|
| `git clone`, `fetch`, `pull` over HTTPS | Supported |
| `git push` over HTTPS | Supported |
| `gh repo clone` with explicit HTTPS URL | Supported |
| `gh auth login` | Not supported |
| `gh pr` | Not supported |
| `gh issue` | Not supported |
| `gh repo view` | Not supported |
| `gh api` | Not supported |
| `gh repo create` | Not supported |
| SSH remotes, `git://`, Git LFS, submodules | Not supported initially |

## Verification

- `npm test`
- `node --check cloudflare/git-proxy-worker.mjs`
- `npm run dry-run:git-proxy`
- `git diff --check`

## Security notes

- `GIT_PROXY_PATH_TOKEN` is the only Worker secret.
- GitHub PATs remain client-side and are forwarded in `Authorization` over HTTPS.
- Cloudflare is an accepted trusted intermediary for private Git requests.
- The Worker accepts only the fixed `github.com/kyzooghost` upstream scope.
```

## Self-review checklist

### Spec coverage

- Fixed owner and host: Tasks 1 and 3.
- Shared path token and explicit rotation: Tasks 4 and 5.
- Private PAT forwarding without Cloudflare storage: Tasks 2 and 5.
- Git methods, query strings, streaming bodies, and header filtering: Task 2.
- Safe redirects and generic failures: Task 3.
- Workers Free deployment: Task 4.
- Local and post-deployment verification: Tasks 4–6.
- Supported/unsupported command table in README and PR: Tasks 5–6.
- Existing RPC and X proxy behavior unchanged: all tasks modify only the files listed in the File Map.

### Plan checks

- No task uses `TODO`, `TBD`, or an undefined implementation step.
- Every exported function used by a later task is defined in the Interfaces section or its producing task.
- Every code change has a failing-test step before implementation and a focused passing-test step after implementation.
- Every task ends with a targeted verification command and a focused commit.
