# Git-over-HTTPS Worker Design

## Goal

Add a dedicated Cloudflare Worker route that proxies Git-over-HTTPS traffic for repositories under `github.com/kyzooghost/`.

The route lets Git clients use their normal GitHub HTTPS URLs while a global Git URL rewrite sends the network request through the Worker:

```text
Git client -> Worker HTTPS route -> https://github.com/kyzooghost/<repository-path>
```

The first version supports Git transport only. It does not proxy the GitHub API or provide a general-purpose TCP relay.

## Supported operations

The implementation supports:

- `git clone`, `git fetch`, `git pull`, and `git push` over HTTPS.
- Public and private repositories, when Git supplies valid GitHub credentials through a PAT or existing credential helper.
- `gh repo clone` when the repository is supplied as an explicit HTTPS URL and the Git URL rewrite is configured.
- Git smart HTTP query parameters such as `service=git-upload-pack` and `service=git-receive-pack`.

The implementation does not support:

- `gh auth login`.
- `gh pr`, `gh issue`, `gh repo view`, `gh api`, or `gh repo create`.
- GitHub API requests to `api.github.com`.
- SSH remotes, `git://` remotes, or arbitrary TCP traffic.
- Git LFS and submodules as an initial acceptance target. They require separate compatibility testing and are not guaranteed by this version.

## Client configuration

The Worker route contains the access token because Git CLI clients cannot reliably attach a custom authentication header:

```text
https://<worker-host>/git/<path-token>/<repository-path>
```

The recommended global rewrite is:

```bash
git config --global \
  url."https://<worker-host>/git/<path-token>/".insteadOf \
  "https://github.com/kyzooghost/"
```

After this setting, the user continues to run commands against the original HTTPS URL:

```bash
gh repo clone https://github.com/kyzooghost/<repository>.git
```

The path token is a client credential. It must remain uncommitted and must not appear in logs or test output.

The first version uses one shared path token for all `kyzooghost/*` repositories. Possession of the token grants Git transport access to the fixed owner scope. Rotating the token therefore revokes all clients together. Per-repository tokens are deferred because they would require separate client rewrites, secret management, and deployment coordination.

## Architecture

Add a dedicated Worker rather than extending the existing X proxy or RPC proxy. Git requires different authentication and body-handling rules from the RPC proxy, and a fixed GitHub owner prevents the Worker from becoming an open proxy.

The Worker accepts a path with this shape:

```text
/git/<path-token>/<repository-path>
```

It validates the token, extracts the repository path, and constructs this fixed upstream URL:

```text
https://github.com/kyzooghost/<repository-path>
```

The client cannot select the upstream hostname or repository owner.

## Repository components

### `cloudflare/git-proxy-worker.mjs`

Implement the Worker request handler with these responsibilities:

1. Read `GIT_PROXY_PATH_TOKEN` from the Worker secret environment.
2. Return `500` if the secret is missing.
3. Validate the `/git/<token>/` path prefix.
4. Return `404` for an invalid path or token.
5. Return `405` for methods other than `GET`, `HEAD`, and `POST`.
6. Preserve the client query string.
7. Build the fixed GitHub upstream URL.
8. Forward Git request bodies as streams.
9. Forward required Git headers while removing proxy metadata.
10. Rewrite safe GitHub redirects back through the Worker.
11. Preserve valid upstream status codes, headers, and response bodies.
12. Return generic `502` text for upstream connection failures.

### `cloudflare/git-proxy-worker.test.mjs`

Add unit tests for routing, authentication headers, body streaming, query preservation, redirect handling, method validation, upstream failures, and secret-leak prevention.

### `wrangler.git-proxy.example.toml`

Add a Workers configuration with:

```toml
name = "git-proxy"
main = "cloudflare/git-proxy-worker.mjs"
compatibility_date = "2026-05-11"
workers_dev = true

[secrets]
required = ["GIT_PROXY_PATH_TOKEN"]
```

The token must not appear in this file.

### Package and documentation updates

Add these package scripts:

```text
deploy:git-proxy
dry-run:git-proxy
```

Update `.env.example` with a placeholder for `GIT_PROXY_PATH_TOKEN`. Update `README.md` with deployment, URL rewrite, `gh repo clone`, smoke-test, and limitation instructions.

## Request and header behavior

Allowed methods are `GET`, `HEAD`, and `POST`. Git request bodies must be streamed with `request.body` and `duplex: "half"`; the Worker must not buffer complete push payloads.

Preserve these client headers when present:

- `Authorization`
- `Git-Protocol`
- `Accept`
- `Content-Type`
- `User-Agent`

Set `Host: github.com` for the upstream request.

Remove the following classes of headers before forwarding:

- Cloudflare-injected metadata.
- `Host`, `Connection`, and other hop-by-hop headers.
- `Content-Length`, allowing the runtime to recalculate it.
- `Cookie` and `Proxy-Authorization`.
- Client forwarding headers such as `Forwarded` and `X-Forwarded-*`.
- Any future Worker route-token header.

The Worker must not log the path token, authorization headers, request bodies, or full upstream URLs.

## Redirect behavior

Use manual upstream redirect handling. Rewrite only redirects that target `github.com` and a path under `/kyzooghost/` back to the equivalent Worker path, preserving the query string.

Do not follow or expose redirects to `api.github.com`, another owner, another host, or an arbitrary scheme. Return a generic `502` response for an unsupported upstream redirect so the client cannot bypass the proxy.

## Error behavior

| Condition | Response |
|---|---:|
| Missing `GIT_PROXY_PATH_TOKEN` | `500` |
| Invalid route or token | `404` |
| Unsupported method | `405` with an `Allow` header |
| Upstream connection or fetch failure | `502` with generic text |
| Valid upstream response | Preserve upstream status, headers, and body |

Error responses must not include secrets, authorization data, request bodies, or full upstream URLs.

## Deployment

Create an uncommitted secrets file:

```dotenv
GIT_PROXY_PATH_TOKEN=<long-random-route-token>
```

Deploy with:

```bash
npx wrangler deploy \
  --config wrangler.git-proxy.example.toml \
  --secrets-file .env.cloudflare.git
```

Validate the bundle without deployment:

```bash
npm run dry-run:git-proxy
```

The deployment documentation must warn that the token is embedded in the Git rewrite URL and should be treated as a credential.

The first deployment targets Workers Free for trial use. Documentation must state the applicable request-count, CPU, memory, request-body, and duration limits, and explain when Workers Paid or a non-Worker deployment is required.

Normal code deployments preserve the existing `GIT_PROXY_PATH_TOKEN`. Token rotation is an explicit operation that revokes all clients and requires them to update their Git URL rewrite. Deployment instructions must not generate a new token implicitly during routine Worker updates.

## Verification

Run these local checks:

```bash
npm test
npm run dry-run:git-proxy
node --check cloudflare/git-proxy-worker.mjs
git diff --check
```

After deployment, configure the rewrite and run:

```bash
git config --global \
  url."https://<worker-host>/git/<path-token>/".insteadOf \
  "https://github.com/kyzooghost/"

git ls-remote https://github.com/kyzooghost/<repository>.git
gh repo clone https://github.com/kyzooghost/<repository>.git
```

Private repository tests must use credentials supplied through an existing Git credential helper or PAT configuration for the rewritten proxy hostname. The documentation must not assume that a credential stored only for `github.com` will be reused after URL rewriting. The Worker does not implement GitHub OAuth.

The client sends the GitHub PAT in the HTTPS `Authorization` header. The PAT is not stored as a Cloudflare secret, Worker environment variable, repository file, or URL component. The Worker forwards the header to GitHub and must not log it. Because the Worker terminates client HTTPS at Cloudflare, Cloudflare remains part of the trust boundary and can technically process the PAT in transit. Users who cannot accept that trust boundary must use a TLS/TCP passthrough design instead of this Worker.

## PR documentation

The pull request description must include this support table:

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

The PR description must also state that GitHub API commands require a separate API proxy, which is outside this change.

## Non-goals

- Do not add an inbound TCP listener to the Worker.
- Do not proxy arbitrary hosts or repository owners.
- Do not proxy `api.github.com` in this change.
- Do not modify the existing RPC or X proxy behavior.
- Do not add GitHub OAuth or API credential management.
- Do not claim compatibility with Git LFS or submodules without separate tests.

## Grill ledger

### Human-owned decisions

- Use one shared path token for all `kyzooghost/*` repositories in the first version.
- Support private repositories by forwarding Git authentication headers; GitHub OAuth remains outside the Worker.
- Keep GitHub PATs on clients and send them in the HTTPS `Authorization` header; do not store PATs in Cloudflare.
- Accept Cloudflare as a trusted intermediary for private Git requests; the Worker may process client PATs in memory but must not persist or log them.
- Target Workers Free for the initial deployment and smoke test.
- Preserve the path token across routine deployments; rotate it only through an explicit secret update.
- Configure private Git credentials for the rewritten proxy hostname rather than relying on a GitHub-only credential entry.

### Agent-owned decisions

- Keep the upstream host and repository owner fixed in code to prevent open-proxy behavior.
- Use the existing `workers_dev = true` convention for the initial trial host unless deployment requirements require a custom domain.
- Fail closed on unsupported redirects rather than exposing a direct GitHub bypass.

### Deferred implementation decisions

- Exact path parsing, URL encoding, and redirect-rewrite helper structure.
- Unit-test fixture names and mock-fetch implementation.

### Residual risks

- A leaked shared token grants access to every repository in the fixed owner scope until rotation.
- Private repository access depends on the client credential helper or PAT being associated correctly with the rewritten proxy URL.
- Cloudflare is in the trust boundary for client-sent PATs because the Worker terminates client HTTPS.
- Workers Free limits may reject high-volume usage or large Git pushes; upgrade or change deployment path if trial traffic exceeds those limits.
