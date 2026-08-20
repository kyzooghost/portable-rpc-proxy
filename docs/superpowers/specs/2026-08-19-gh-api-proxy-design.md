# GitHub CLI API Proxy Worker Design

## Status

Approved design for implementation planning.

## Goal

Add a dedicated Cloudflare Worker that allows GitHub CLI commands to use the GitHub REST and GraphQL APIs from a network that restricts direct access to non-enterprise GitHub accounts.

The Worker is separate from the existing Git-over-HTTPS Worker. Regular Git traffic continues to use the existing fixed-owner Git Worker. GitHub CLI API traffic uses a custom API hostname and a client-supplied PAT.

## Scope

The API Worker supports all GitHub API paths needed by the GitHub CLI, including REST endpoints and `/api/v3/graphql`.

Supported through the local `gh-proxy` wrapper:

| Command | Status |
|---|---|
| `gh api` REST endpoints | Supported |
| `gh api graphql` | Supported |
| `gh pr` | Supported |
| `gh issue` | Supported |
| `gh repo view` | Supported |
| `gh repo create` | Supported |
| `gh auth status`, `gh auth login`, and `gh auth switch` | Not proxied; use the existing local profile and credential-store flow |
| `git clone`, `fetch`, `pull`, and `push` | Continue using the existing Git Worker |

The Worker does not proxy GitHub web pages, SSH, `git://`, Git LFS, submodules, or arbitrary upstream hosts.

## User-facing flow

The API Worker is deployed at a dedicated hostname such as:

```text
https://gh-api-proxy.sandbox-worker.workers.dev
```

GitHub CLI custom-host mode requests paths such as:

```text
https://gh-api-proxy.sandbox-worker.workers.dev/api/v3/user
https://gh-api-proxy.sandbox-worker.workers.dev/api/v3/graphql
```

The Worker maps `/api/v3/<path>` to:

```text
https://api.github.com/<path>
```

The laptop wrapper sets `GH_HOST` to the API Worker hostname and `GH_ENTERPRISE_TOKEN` to a PAT read from the local credential store. The PAT remains client-side and is sent in the HTTPS `Authorization` header. The Worker has no PAT secret binding and does not store or log PATs.

The wrapper is required so the existing direct `gh` profile remains unchanged. A profile-specific wrapper can select the desired PAT without calling the blocked direct GitHub API. `gh-proxy api user` is the authenticated identity check for the proxy path; native `gh auth` commands remain local account-management operations.

## Request handling

The Worker must:

1. Reject non-HTTPS requests with `400 Bad request`.
2. Require the request path to be `/api/v3` or begin with `/api/v3/`.
3. Require a non-empty `Authorization` request header. Missing credentials return `401 Unauthorized` with no upstream request.
4. Allow the standard GitHub API methods: `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, and `OPTIONS`. Other methods return `405 Method not allowed` with an `Allow` header.
5. Construct every upstream URL from the fixed `https://api.github.com` origin. Reject malformed paths, origin changes, unsafe URL forms, and path traversal before forwarding.
6. Preserve the upstream path suffix and request query string.
7. Preserve request bodies as streams for methods that support bodies. Do not buffer request bodies in the Worker.
8. Forward the client `Authorization` header and GitHub API headers such as `Accept`, `Content-Type`, `User-Agent`, `If-None-Match`, `If-Match`, `Range`, and `X-GitHub-Api-Version`.
9. Strip `Host`, cookies, hop-by-hop headers, forwarding metadata, Cloudflare metadata, and enterprise-policy headers before forwarding. Set `Host` to `api.github.com`.
10. Use `redirect: "manual"` for upstream fetches.

The Worker must not accept an upstream host, scheme, or owner from a client request. The API path is the only client-controlled upstream input.

## Redirects and failures

For an upstream redirect, parse and validate the `Location` URL. Only HTTPS redirects to `api.github.com` with the default port are allowed. Rewrite an allowed target back to the API Worker hostname under `/api/v3/`, preserving its query string, status, headers, and streamed body.

Redirects to another host, another scheme, a non-default port, or an unsafe path return a generic `502 Bad gateway` response without a `Location` header.

Preserve valid upstream response statuses, headers, and bodies, including GitHub `401`, `403`, `404`, rate-limit responses, and validation errors. Convert fetch failures and invalid redirect responses to `502 Bad gateway` without exposing credentials or internal exception details.

## Security and trust boundary

The Worker is a trusted intermediary for client PAT-bearing HTTPS requests. Cloudflare can process each PAT in memory while forwarding the request to GitHub. The Worker must not log authorization headers, request bodies, or full upstream URLs that contain sensitive data.

This deployment intentionally routes selected GitHub API requests outside the enterprise network path. The operator has confirmed authorization to use this external proxy for the affected GitHub accounts.

The API Worker relies on the client PAT as its access control. It does not use a separate route token because GitHub CLI custom-host mode cannot add a path token to every request. Requests without an `Authorization` header are rejected to prevent an unauthenticated open proxy.

The API Worker and Git Worker have separate hostnames, code, deployment configurations, and trust boundaries. A Git route-token rotation must not affect API clients, and API client PAT changes must not affect Git routing.

## Deployment

Add:

- `cloudflare/gh-api-proxy-worker.mjs`
- `cloudflare/gh-api-proxy-worker.test.mjs`
- `wrangler.gh-api-proxy.example.toml`
- `deploy:gh-api-proxy` and `dry-run:gh-api-proxy` package scripts
- README deployment, wrapper, security, and support documentation

The Wrangler configuration uses a dedicated Worker name, `cloudflare/gh-api-proxy-worker.mjs` as the entrypoint, `workers_dev = true`, and no secret bindings.

The deployment must not require a PAT, route token, account credential, or other secret in the repository or Wrangler configuration.

## Testing and acceptance

Unit tests must cover:

- HTTPS enforcement.
- Missing authorization rejection without a fetch call.
- Allowed and rejected methods.
- Mapping `/api/v3/user`, nested REST paths, and `/api/v3/graphql` to the fixed API origin.
- Query-string preservation.
- Authorization and required GitHub header forwarding.
- Cloudflare, enterprise-policy, host, cookie, and hop-by-hop header stripping.
- Streaming POST, PUT, PATCH, and DELETE request bodies.
- Empty-body GET and HEAD requests.
- Allowed redirect rewriting and query preservation.
- Redirect rejection for non-HTTPS, non-`api.github.com`, non-default ports, and unsafe paths.
- Upstream status, response header, response body, and failure preservation.

Local verification must include:

```text
npm test
node --check cloudflare/gh-api-proxy-worker.mjs
npm run dry-run:gh-api-proxy
git diff --check
```

After deployment, run a live unauthenticated check that confirms the Worker returns `401` without forwarding. Run the authenticated smoke test through the local `gh-proxy` wrapper without printing or committing the PAT. Verify at least:

```text
gh-proxy api user
gh-proxy api graphql ...
gh-proxy pr list
gh-proxy issue list
gh-proxy repo view kyzooghost/xrep
```

The live test must not record the PAT in shell history, logs, test output, or repository files.

## Documentation requirements

README documentation must state:

- The API Worker hostname and custom-host setup.
- The wrapper pattern and profile-specific credential-store setup.
- That `GH_ENTERPRISE_TOKEN` is client-side and never a Worker secret.
- The distinction between direct `gh` and `gh-proxy` commands.
- The supported command table and `gh auth` boundary.
- The Cloudflare trust boundary and enterprise-network authorization requirement.
- Workers Free limits and when Workers Paid or a non-Worker deployment is required.
- That the existing Git Worker remains responsible for regular Git operations.

## Grill-plan ledger

### Human-owned decisions

- **Wrapper ownership:** Ship documentation for a per-laptop local `gh-proxy` shell function. Do not add an executable wrapper to the repository. This keeps PAT selection local, avoids installation and PATH behavior, and prevents secrets from entering repository files.
- **PAT source:** The wrapper uses the OS credential store by default, with an optional one-command `GH_ENTERPRISE_TOKEN` override. It must not require a PAT literal in a repository file or committed shell script.
- **Profile selection:** The first wrapper is explicitly `kyzooghost`-only. The other GitHub profile continues using direct `gh`, so a profile cannot be routed through the API Worker by accident.
- **Credential portability:** Document macOS Keychain first, with a generic `GH_ENTERPRISE_TOKEN` override for other platforms. Do not expand the Worker scope for platform-specific credential integrations.
- **Upstream host scope:** Limit the first API Worker to `api.github.com`. Hosts such as `uploads.github.com` and package-specific endpoints remain outside this change.
- **Server-side account restriction:** Accept any non-empty client `Authorization` credential and let GitHub enforce identity and permissions. Do not add per-request identity lookups; the local wrapper is the `kyzooghost` account boundary.
- **Quota control:** Do not add a stateful per-token limiter in the first version. Require authorization, document Workers Free limits, and use Cloudflare rate limiting or Workers Paid if traffic or abuse requires it.

### Agent-owned decisions

- Use a separate `gh-api-proxy` Workers Free deployment on `workers.dev`, following the existing repository deployment pattern. A custom domain is not required for the first version.
- Use `GH_HOST` custom-host mode and map `/api/v3/` to the fixed `api.github.com` origin. Local GitHub CLI 2.97.0 was verified to request this path shape.
- Accept the standard API methods, preserve compatible GitHub request headers, and let GitHub validate authorization and endpoint permissions.

### Deferred implementation decisions

- Exact Worker module structure, shared header constants, path validation helpers, and test fixture shapes belong to implementation and review.
- Exact macOS Keychain and generic environment-variable wrapper snippets belong to documentation implementation.
- Authenticated live smoke-test execution must use a client-local PAT without exposing it to the repository or logs.

### Residual risks

- Some `gh` subcommands may contact non-`api.github.com` hosts. The implementation and authenticated smoke tests must identify and document any such command-specific limitation.
