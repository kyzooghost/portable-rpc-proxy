# RPC Proxy

Minimal JSON-RPC proxy for environments where direct RPC provider subdomain access is blocked. The package gives local CLI tools and scripts one proxy URL while the proxy forwards to an upstream JSON-RPC provider URL configured at deployment time.

## Deployment Paths

- nginx Docker on a local machine, VM, EC2 instance, or any Docker host.
- Cloudflare Worker Free without Docker.
- Cloudflare Containers Paid with the nginx Docker image.

## Security Rules

- Do not commit real RPC provider URLs, API keys, EC2 IPs, Cloudflare account IDs, Worker routes, route tokens, or local `.env` files.
- Use `RPC_UPSTREAM_URL` as the only upstream input. Set it from an uncommitted `.env` file for Docker or from Cloudflare secrets for Worker deployments.
- Store both `RPC_UPSTREAM_URL` and `RPC_PROXY_PATH_TOKEN` as Cloudflare secrets. Do not put either value in Wrangler config.
- The nginx entrypoint rejects unsafe `RPC_UPSTREAM_URL` and `RPC_PROXY_LISTEN_PORT` values before rendering nginx config.
- nginx only accepts root path requests and returns `404` for non-root paths. Client query strings on root requests are appended after any query string already present in `RPC_UPSTREAM_URL`.
- nginx returns `204` for Cloudflare Containers health probes using `Host: ping` or `Host: containerstarthealthcheck` without forwarding to the upstream RPC provider.
- Worker-based routes use `/rpc/<route-token>`. The Worker layer strips forwarding, client-IP metadata, and sensitive client headers before forwarding. nginx clears accidental client `Authorization`, `Proxy-Authorization`, and `Cookie` headers before forwarding upstream.

## Local nginx Docker

Create an uncommitted `.env` from the placeholder template:

```bash
cp .env.example .env
```

Edit `.env` with deployment-specific values. Keep the placeholder shape in committed files:

```dotenv
RPC_UPSTREAM_URL=https://<rpc-provider-host>/<provider-api-path>
RPC_PROXY_LISTEN_PORT=8545
RPC_PROXY_PUBLISHED_PORT=8545
ETH_RPC_URL=http://127.0.0.1:8545
```

Run the local Docker deployment:

```bash
docker compose --env-file .env -f docker-compose.example.yml up --build -d
```

Check the proxy with a JSON-RPC request:

```bash
curl -X POST http://127.0.0.1:8545 \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}'
```

Expected: the upstream provider returns a JSON-RPC response, typically with a hex `result` for `eth_blockNumber`.

## VM or EC2 nginx Docker

Build or copy the same Docker image to the host. Put runtime values in an uncommitted env file on the host:

```dotenv
RPC_UPSTREAM_URL=https://<rpc-provider-host>/<provider-api-path>
RPC_PROXY_LISTEN_PORT=8545
```

Example command shape:

```bash
docker run -d --name rpc-proxy \
  --env-file /path/to/uncommitted-rpc-proxy.env \
  -p 8545:8545 \
  --restart unless-stopped \
  rpc-proxy-nginx:local
```

Restrict inbound access to the published port with a VM firewall or cloud security group. Allowlist only trusted client source IPs, such as office, home, or VPN egress addresses. Do not expose the proxy port broadly.

Set local clients to the VM or EC2 endpoint:

```dotenv
ETH_RPC_URL=http://<vm-host-or-ip>:8545
```

## Cloudflare Worker Free

This path deploys `cloudflare/worker.mjs` and does not use Docker.

For stateless deploys, pass only the upstream URL. The command derives a deterministic Worker name from the upstream URL, generates a fresh route token, uploads both Cloudflare secrets through a temporary secrets file, and prints the client RPC URL:

```bash
make cloudflare-free-deploy RPC_UPSTREAM_URL=https://<rpc-provider-host>/<provider-api-path>
```

Example output:

```dotenv
ETH_RPC_URL=https://rpc-proxy-<8-hex-chars>.<workers-dev-subdomain>.workers.dev/rpc/<generated-route-token>
```

The deploy command tries to read the workers.dev base URL from Wrangler output. If Wrangler output does not include the URL, set this optional fallback once in your shell:

```bash
export CLOUDFLARE_WORKERS_DEV_SUBDOMAIN=<workers-dev-subdomain>
```

Inspect the derived non-secret Worker values without deploying:

```bash
make cloudflare-free-info RPC_UPSTREAM_URL=https://<rpc-provider-host>/<provider-api-path>
```

Delete the Worker derived from the same upstream URL:

```bash
make cloudflare-free-delete RPC_UPSTREAM_URL=https://<rpc-provider-host>/<provider-api-path>
```

Workers can also be deleted manually in the Cloudflare dashboard under Workers & Pages. The Make target is the repeatable path because it derives the same Worker name from the same upstream URL.

The manual secrets-file flow remains available. For the first manual deploy, put both Cloudflare secrets in an uncommitted `.env.cloudflare.free` file:

```dotenv
RPC_UPSTREAM_URL=https://<rpc-provider-host>/<provider-api-path>
RPC_PROXY_PATH_TOKEN=<long-random-route-token>
```

Generate a route token for `RPC_PROXY_PATH_TOKEN`:

```bash
make rpc-proxy-path-token
```

Deploy once with the secrets file so both secrets are uploaded with the Worker version:

```bash
npx wrangler deploy --config wrangler.free.example.toml --secrets-file .env.cloudflare.free
```

The Wrangler config declares both secrets as required. Later deploys can use `npm run deploy:worker:free` after those secrets are configured. `wrangler secret put` is also valid for rotating an existing secret, but Cloudflare documents that it creates and deploys a new Worker version immediately.

Set local clients to the Worker route:

```dotenv
ETH_RPC_URL=https://<worker-domain>/rpc/<route-token>
```

The Worker validates the path token, appends any client query string to the configured upstream URL, forwards matching requests, preserves upstream status and body, returns generic `502` text for upstream fetch failures, and strips hop-by-hop, forwarding, client-IP metadata, and sensitive client headers.

Cloudflare documents Workers Free with a 100,000 requests per day limit and 10 ms CPU time per request. Cloudflare also documents that network wait time for `fetch()` calls does not count toward CPU time.

## Git-over-HTTPS Worker

This path deploys `cloudflare/git-proxy-worker.mjs` as a Workers Free HTTPS proxy for Git smart HTTP traffic under the fixed `github.com/kyzooghost/*` owner scope. It does not use Docker.

Create an uncommitted `.env.cloudflare.git` secrets file:

```dotenv
GIT_PROXY_PATH_TOKEN=<long-random-route-token>
```

Replace the placeholder with a deployment-specific value locally, and keep the file uncommitted.

Deploy the Worker with the secrets file:

```bash
npx wrangler deploy \
  --config wrangler.git-proxy.example.toml \
  --secrets-file .env.cloudflare.git
```

Routine code deployments preserve the existing `GIT_PROXY_PATH_TOKEN`. Rotate the secret only as an explicit operation; rotation revokes all clients, which must then update their Git URL rewrite.

The path token must contain at least 32 ASCII characters from this URL-safe alphabet: `A-Z`, `a-z`, `0-9`, `_`, and `-`. The Worker rejects `%`, `?`, `#`, whitespace, dots, and other values so route matching and rewritten paths remain safe. `<long-random-route-token>` is a documentation-only placeholder, and `example-token` is also documentation-only and invalid for deployment.

Configure Git to rewrite the original GitHub HTTPS owner URL through the Worker:

```bash
git config --global \
  url."https://git-proxy.example.workers.dev/git/<long-random-route-token>/".insteadOf \
  "https://github.com/kyzooghost/"
```

The path token belongs in the Git rewrite URL and should be treated as a credential. Do not put it in a repository file or in a PAT URL. For private repositories, make credentials available to the rewritten proxy hostname through an existing Git credential helper or PAT configuration. Do not assume a credential saved only for `github.com` is reused after rewriting. The client sends the PAT as the HTTPS `Authorization` header.

PATs remain client-side. Because the Worker terminates client HTTPS, Cloudflare is a trusted intermediary and can process client PATs in memory. The Worker does not store or log PATs, and the PAT is not a Worker secret, environment variable, repository file, or URL component.

The initial deployment targets Workers Free. See the [current Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/) documentation because these limits can change. The current Workers Free limits are 100,000 requests per day, 10 ms CPU time per request, 128 MB memory, and a 100 MB request body. HTTP requests have no hard wall-time limit while the client remains connected, but runtime updates can still interrupt requests; network wait does not count toward CPU time. Move to Workers Paid when the Free quota, resource, or operational limits are exceeded. Use a non-Worker or TCP passthrough deployment when end-to-end TLS or unsupported transports are required.

Supported and unsupported operations:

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

The Worker does not proxy `api.github.com`. Use the separate [GitHub CLI API Worker](#github-cli-api-worker) for supported REST and GraphQL API traffic. SSH remotes, `git://`, Git LFS, and submodules are not supported initially.

After deployment and rewrite configuration, run smoke tests with the original GitHub HTTPS URLs:

```bash
git ls-remote https://github.com/kyzooghost/example-repository.git
gh repo clone https://github.com/kyzooghost/example-repository.git
```

Both commands use the original URL shown above; the global rewrite sends the requests through the Worker.

## GitHub CLI API Worker

This path deploys `cloudflare/gh-api-proxy-worker.mjs` as a separate Cloudflare Worker for GitHub REST and GraphQL API traffic. The fixed Worker hostname is:

```text
https://gh-api-proxy.sandbox-worker.workers.dev
```

Deploy the API Worker with no PAT, route token, or Worker secret:

```sh
npm run deploy:gh-api-proxy
```

The Worker accepts GitHub CLI custom-host requests under `/api/v3/` and maps them only to `https://api.github.com`. Every request must include a client-supplied `Authorization` header. PATs stay on the client, are not stored or logged by the Worker, and are never configured as Worker secrets. Cloudflare is a trusted intermediary for these PAT-bearing HTTPS requests. This deployment intentionally routes authorized GitHub API requests outside the enterprise network path.

### Local `gh-proxy` setup

On macOS, save the `kyzooghost` PAT in Keychain once. The prompt reads the PAT without putting it in shell history:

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

Define this local-only shell function in your shell startup file:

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

The function is `kyzooghost`-only. Direct `gh` remains unchanged for the other profile, and direct commands do not use this Worker. The `GH_ENTERPRISE_TOKEN` environment override is temporary, must stay client-side, and must not be committed. Native `gh auth login` and `gh auth switch` manage local GitHub CLI profiles; they are not routed by this wrapper.

Use the wrapper for API-backed commands:

```sh
gh-proxy api user
gh-proxy api graphql -f query='query { viewer { login } }'
gh-proxy pr list -R kyzooghost/xrep
gh-proxy issue list -R kyzooghost/xrep
gh-proxy repo view kyzooghost/xrep
```

Supported command boundaries for the API Worker are:

| Command | Status |
|---|---|
| `gh-proxy api` REST endpoints | Supported |
| `gh-proxy api graphql` | Supported |
| `gh-proxy pr` | Supported |
| `gh-proxy issue` | Supported |
| `gh-proxy repo view` | Supported |
| `gh-proxy repo create` | Supported; do not run automatically because it creates external GitHub state |
| Direct `gh`, `gh auth login`, `gh auth switch` | Not routed by this wrapper |

The `gh repo create` command is supported through the API Worker when invoked as `gh-proxy repo create`; do not run it in automated smoke tests because it creates external GitHub state.

Regular Git clone, fetch, pull, and push continue using the existing Git-over-HTTPS Worker.

The API Worker supports only `api.github.com` REST and GraphQL traffic. It does not proxy `uploads.github.com`, package hosts, GitHub web pages, SSH, `git://`, Git LFS, or submodules. It also does not route arbitrary direct `gh` commands or native account-management commands.

The initial deployment uses Workers Free. See the [current Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/) documentation because these limits can change. The current Workers Free limits are 100,000 requests per day, 10 ms CPU time per request, 128 MB memory, and a 100 MB request body. HTTP requests have no hard wall-time limit while the client remains connected, but runtime updates can still interrupt requests; network wait for `fetch()` does not count toward CPU time.

Any valid PAT can consume the Worker quota. The initial deployment has no stateful per-token limiter. Use Workers Paid or add Cloudflare rate limiting if quota, abuse, or per-token controls require escalation. Use a non-Worker or TCP passthrough deployment when end-to-end TLS or unsupported transports are required.

## Cloudflare Containers Paid

This path runs the nginx Docker image behind `cloudflare/container-worker.mjs` and a Container binding. It requires Workers Paid and Docker running locally because Wrangler builds and pushes the container image during deploy.

For the first deploy, put both Cloudflare secrets in an uncommitted `.env.cloudflare.containers` file:

```dotenv
RPC_UPSTREAM_URL=https://<rpc-provider-host>/<provider-api-path>
RPC_PROXY_PATH_TOKEN=<long-random-route-token>
```

Deploy once with the secrets file so both secrets are uploaded with the Worker version:

```bash
npx wrangler deploy --config wrangler.containers.example.toml --secrets-file .env.cloudflare.containers
```

The Wrangler config declares both secrets as required. Later deploys can use `npm run deploy:containers` after those secrets are configured. `wrangler secret put` is also valid for rotating an existing secret, but Cloudflare documents that it creates and deploys a new Worker version immediately.

Set local clients to the Containers-backed Worker route:

```dotenv
ETH_RPC_URL=https://<worker-domain>/rpc/<route-token>
```

The Containers Worker validates `/rpc/<route-token>`, strips client-IP, forwarding, Cloudflare container routing, and sensitive client headers, then forwards the request to nginx at `/` with any client query string preserved.

## Verification

Run the full local verification suite before deploying or committing changes:

```bash
npm test
node --check cloudflare/container-worker.mjs
bash scripts/test-derive-upstream.sh
bash scripts/test-entrypoint.sh
docker build -t rpc-proxy-nginx:local .
bash scripts/test-nginx-routing.sh
```

Run Docker negative checks for unsafe config input:

```bash
unsafe_url_output="$(mktemp)"
unsafe_upstream='https://rpc-provider.invalid/v2/key?auth=$http_authorization'
if docker run --rm --add-host rpc-provider.invalid:127.0.0.1 -e "RPC_UPSTREAM_URL=$unsafe_upstream" rpc-proxy-nginx:local nginx -t >"$unsafe_url_output" 2>&1; then
  printf 'expected unsafe RPC_UPSTREAM_URL to fail\n' >&2
  exit 1
fi
grep -F 'RPC_UPSTREAM_URL contains characters that are unsafe for nginx configuration' "$unsafe_url_output"
rm -f "$unsafe_url_output"

invalid_upstream_port_output="$(mktemp)"
invalid_port_upstream='https://rpc-provider.invalid:99999/v2/key?api_key=placeholder'
if docker run --rm -e "RPC_UPSTREAM_URL=$invalid_port_upstream" rpc-proxy-nginx:local nginx -t >"$invalid_upstream_port_output" 2>&1; then
  printf 'expected invalid RPC_UPSTREAM_URL port to fail\n' >&2
  exit 1
fi
grep -F 'RPC_UPSTREAM_URL port must be a number from 1 to 65535' "$invalid_upstream_port_output"
if grep -F -q '/v2/key' "$invalid_upstream_port_output" || grep -F -q 'placeholder' "$invalid_upstream_port_output"; then
  printf 'invalid upstream port error leaked URL path or query\n' >&2
  exit 1
fi
rm -f "$invalid_upstream_port_output"

unsafe_port_output="$(mktemp)"
safe_upstream='https://rpc-provider.invalid/v2/key'
if docker run --rm --add-host rpc-provider.invalid:127.0.0.1 -e "RPC_UPSTREAM_URL=$safe_upstream" -e 'RPC_PROXY_LISTEN_PORT=8545; error_log /dev/stdout info' rpc-proxy-nginx:local nginx -t >"$unsafe_port_output" 2>&1; then
  printf 'expected unsafe RPC_PROXY_LISTEN_PORT to fail\n' >&2
  exit 1
fi
grep -F 'RPC_PROXY_LISTEN_PORT must be a number from 1 to 65535' "$unsafe_port_output"
rm -f "$unsafe_port_output"
```

Validate Cloudflare bundles without deploying:

```bash
npm run dry-run:worker:free
npm run dry-run:containers
```

Scan committed files for accidental concrete RPC values or route tokens. This snippet builds the regex in parts so `README.md` can be included in the scan target without matching the scan command itself:

```bash
secret_pattern='RPC_UPSTREAM_URL=https:'
secret_pattern="${secret_pattern}//"
secret_pattern="${secret_pattern}[^<]|RPC_PROXY_PATH_TOKEN"
secret_pattern="${secret_pattern}=[^<]|/v2/[A-Za-z0-9_-]{10,}"
rg -n "$secret_pattern" \
  .env.example Dockerfile Makefile docker docker-compose.example.yml cloudflare scripts \
  wrangler.free.example.toml wrangler.containers.example.toml package.json README.md
```

Expected: no matches for real provider hosts, concrete upstream URLs, provider API keys, Cloudflare routes, or route tokens. Placeholder-only values such as `<rpc-provider-host>` and reserved test hosts such as `rpc-provider.invalid` are acceptable if a future scan pattern catches them intentionally.

Check whitespace before committing:

```bash
git diff --check
```

## References

- Cloudflare Workers pricing: https://developers.cloudflare.com/workers/platform/pricing/
- Cloudflare Workers limits: https://developers.cloudflare.com/workers/platform/limits/
- Cloudflare Containers getting started: https://developers.cloudflare.com/containers/get-started/
- Cloudflare Containers interface: https://developers.cloudflare.com/containers/container-class/
- Cloudflare Containers env vars and secrets: https://developers.cloudflare.com/containers/examples/env-vars-and-secrets/
