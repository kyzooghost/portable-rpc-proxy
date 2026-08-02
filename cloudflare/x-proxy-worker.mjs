/**
 * Cloudflare Worker: transparent x.com proxy.
 *
 * Routes:
 *   /x/<path>   -> https://x.com/<path>
 *   /api/<path> -> https://api.x.com/<path>
 *   /cdn/<host>/<path> -> https://<host>/<path>  (allowlisted CDN hosts only)
 *
 * Forwards ALL client headers (Cookie, Authorization, x-csrf-token, etc.)
 * except Cloudflare-injected metadata. Rewrites Host to upstream hostname.
 *
 * Optional auth: if X_PROXY_TOKEN secret is set, requests must include
 * a matching X-Proxy-Token header.
 */

const CF_STRIPPED_HEADERS = Object.freeze([
  "cf-connecting-ip",
  "cf-connecting-ipv6",
  "cf-ipcountry",
  "cf-pseudo-ipv4",
  "cf-ray",
  "cf-visitor",
]);

const BODYLESS_METHODS = new Set(["GET", "HEAD"]);

const CDN_ALLOWED_HOSTS = Object.freeze([
  "abs.twimg.com",
  "pbs.twimg.com",
  "video.twimg.com",
  "ton.twimg.com",
  "api.twimg.com",
]);

function isCdnHostAllowed(host) {
  return CDN_ALLOWED_HOSTS.some(
    (allowed) => host === allowed || host.endsWith(`.${allowed}`),
  );
}

function buildUpstreamHeaders(request, upstreamHostname) {
  const headers = new Headers(request.headers);

  headers.set("host", upstreamHostname);

  for (const name of CF_STRIPPED_HEADERS) {
    headers.delete(name);
  }

  // Remove the proxy token header so upstream never sees it.
  headers.delete("x-proxy-token");

  return headers;
}

function buildUpstreamInit(request, headers) {
  const init = {
    method: request.method,
    headers,
    redirect: "manual",
  };

  if (!BODYLESS_METHODS.has(request.method)) {
    init.body = request.body;
    init.duplex = "half";
  }

  return init;
}

export async function handleRequest(request, env, fetchImpl = fetch) {
  // Optional token auth.
  const requiredToken = env?.X_PROXY_TOKEN;
  if (requiredToken) {
    const clientToken = request.headers.get("x-proxy-token");
    if (clientToken !== requiredToken) {
      return new Response("Unauthorized", { status: 401 });
    }
  }

  const url = new URL(request.url);
  const pathname = url.pathname;
  let upstream;

  if (pathname.startsWith("/x/")) {
    // /x/handle -> https://x.com/handle
    upstream = `https://x.com${pathname.slice(2)}${url.search}`;
  } else if (pathname === "/x" || pathname === "/x?") {
    upstream = `https://x.com/${url.search}`;
  } else if (pathname.startsWith("/api/")) {
    // /api/graphql/... -> https://api.x.com/graphql/...
    upstream = `https://api.x.com${pathname.slice(4)}${url.search}`;
  } else if (pathname.startsWith("/cdn/")) {
    // /cdn/abs.twimg.com/responsive-web/... -> https://abs.twimg.com/responsive-web/...
    const rest = pathname.slice(5); // strip "/cdn/"
    const slashIdx = rest.indexOf("/");
    if (slashIdx < 0) {
      return new Response("Bad CDN path", { status: 400 });
    }
    const cdnHost = rest.slice(0, slashIdx);
    const cdnPath = rest.slice(slashIdx);
    if (!isCdnHostAllowed(cdnHost)) {
      return new Response("CDN host not allowed", { status: 403 });
    }
    upstream = `https://${cdnHost}${cdnPath}${url.search}`;
  } else {
    return new Response("Not found", { status: 404 });
  }

  const upstreamUrl = new URL(upstream);
  const headers = buildUpstreamHeaders(request, upstreamUrl.hostname);
  const init = buildUpstreamInit(request, headers);

  try {
    return await fetchImpl(new Request(upstream, init));
  } catch {
    return new Response("Bad gateway", { status: 502 });
  }
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
