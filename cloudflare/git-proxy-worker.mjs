import { HEADER_NAMES } from "./proxy-headers.mjs";

const ENV_KEYS = Object.freeze({
  pathToken: "GIT_PROXY_PATH_TOKEN",
});

const ROUTE = Object.freeze({
  prefix: "/git/",
});

const UPSTREAM = Object.freeze({
  origin: "https://github.com",
  ownerPrefix: "/kyzooghost/",
});

const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST"]);
const ALLOW_HEADER = "GET, HEAD, POST";
const PATH_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,}$/;
const REPOSITORY_PATH_UNSAFE_CHARACTERS = /[%\\?#\u0000-\u001F\u007F]/;

const RESPONSE_TEXT = Object.freeze({
  badRequest: "Bad request",
  invalidPathToken: "Proxy path token is invalid",
  missingPathToken: "Proxy path token is not configured",
});

const REQUEST_HEADERS_TO_STRIP = Object.freeze([
  HEADER_NAMES.cdnLoop,
  HEADER_NAMES.cfConnectingO2o,
  HEADER_NAMES.cfConnectingIp,
  HEADER_NAMES.cfConnectingIpv6,
  HEADER_NAMES.cfContainerTargetPort,
  HEADER_NAMES.cfEwVia,
  HEADER_NAMES.cfIpCountry,
  HEADER_NAMES.cfPseudoIpv4,
  HEADER_NAMES.cfRay,
  HEADER_NAMES.cfVisitor,
  HEADER_NAMES.cfWorker,
  HEADER_NAMES.connection,
  HEADER_NAMES.contentLength,
  HEADER_NAMES.cookie,
  HEADER_NAMES.forwarded,
  HEADER_NAMES.host,
  HEADER_NAMES.keepAlive,
  HEADER_NAMES.proxyAuthenticate,
  HEADER_NAMES.proxyAuthorization,
  HEADER_NAMES.te,
  HEADER_NAMES.trailer,
  HEADER_NAMES.transferEncoding,
  HEADER_NAMES.trueClientIp,
  HEADER_NAMES.upgrade,
  HEADER_NAMES.via,
  HEADER_NAMES.xClientIp,
  HEADER_NAMES.xClusterClientIp,
  HEADER_NAMES.xForwardedFor,
  HEADER_NAMES.xForwardedHost,
  HEADER_NAMES.xForwardedPort,
  HEADER_NAMES.xForwardedProto,
  HEADER_NAMES.xForwardedServer,
  HEADER_NAMES.xRealIp,
]);

function getRequiredEnv(env, key) {
  const value = env?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function expectedRoutePrefix(pathToken) {
  return `${ROUTE.prefix}${pathToken}/`;
}

/**
 * Return a repository path that cannot change the fixed upstream owner scope.
 *
 * Request URL pathnames retain percent escapes for reserved characters. Reject
 * all escapes instead of relying on an upstream's decoding and normalization.
 */
export function validateRepositoryPath(repositoryPath) {
  if (typeof repositoryPath !== "string" || repositoryPath.length === 0) {
    return undefined;
  }

  if (REPOSITORY_PATH_UNSAFE_CHARACTERS.test(repositoryPath)) {
    return undefined;
  }

  const segments = repositoryPath.split("/");
  const hasTrailingSlash = segments.at(-1) === "";
  if (hasTrailingSlash) {
    segments.pop();
  }

  if (
    segments.length === 0 ||
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    return undefined;
  }

  return `${segments.join("/")}${hasTrailingSlash ? "/" : ""}`;
}

function notFoundResponse() {
  return new Response("Not found", { status: 404 });
}

export function buildUpstreamUrl(requestUrl, repositoryPath) {
  const canonicalPath = validateRepositoryPath(repositoryPath);
  if (!canonicalPath) {
    return undefined;
  }

  const upstreamUrl = new URL(
    `${UPSTREAM.ownerPrefix}${canonicalPath}`,
    UPSTREAM.origin,
  );
  if (!upstreamUrl.pathname.startsWith(UPSTREAM.ownerPrefix)) {
    return undefined;
  }

  upstreamUrl.search = requestUrl.search;
  return upstreamUrl.toString();
}

export function buildForwardHeaders(requestHeaders) {
  const headers = new Headers(requestHeaders);
  const connectionHeader = headers.get(HEADER_NAMES.connection);

  for (const name of REQUEST_HEADERS_TO_STRIP) {
    headers.delete(name);
  }

  for (const headerName of connectionHeader?.split(",") ?? []) {
    const strippedHeaderName = headerName.trim().toLowerCase();

    if (strippedHeaderName.length > 0) {
      headers.delete(strippedHeaderName);
    }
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

export function rewriteRedirectResponse(response, request, pathToken) {
  if (response.status < 300 || response.status >= 400) {
    return response;
  }

  const location = response.headers.get("location");
  if (!location) {
    return response;
  }

  let target;
  try {
    target = new URL(location, UPSTREAM.origin);
  } catch {
    return new Response("Bad gateway", { status: 502 });
  }

  const repositoryPath = target.pathname.slice(UPSTREAM.ownerPrefix.length);
  const canonicalPath = validateRepositoryPath(repositoryPath);
  if (
    target.protocol !== "https:" ||
    target.hostname !== "github.com" ||
    target.port !== "" ||
    !target.pathname.startsWith(UPSTREAM.ownerPrefix) ||
    !canonicalPath
  ) {
    return new Response("Bad gateway", { status: 502 });
  }

  const workerUrl = new URL(request.url);
  workerUrl.protocol = "https:";
  workerUrl.pathname = `${expectedRoutePrefix(pathToken)}${canonicalPath}`;
  workerUrl.search = target.search;

  const headers = new Headers(response.headers);
  headers.set("location", workerUrl.toString());
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function handleRequest(request, env, fetchImpl = fetch) {
  const requestUrl = new URL(request.url);
  if (requestUrl.protocol !== "https:") {
    return new Response(RESPONSE_TEXT.badRequest, { status: 400 });
  }

  const configuredPathToken = getRequiredEnv(env, ENV_KEYS.pathToken);
  if (!configuredPathToken) {
    return new Response(RESPONSE_TEXT.missingPathToken, { status: 500 });
  }

  if (!PATH_TOKEN_PATTERN.test(configuredPathToken)) {
    return new Response(RESPONSE_TEXT.invalidPathToken, { status: 500 });
  }

  const pathToken = configuredPathToken;

  if (!ALLOWED_METHODS.has(request.method)) {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: ALLOW_HEADER },
    });
  }

  const routePrefix = expectedRoutePrefix(pathToken);
  if (!requestUrl.pathname.startsWith(routePrefix)) {
    return notFoundResponse();
  }

  const repositoryPath = requestUrl.pathname.slice(routePrefix.length);
  if (!validateRepositoryPath(repositoryPath)) {
    return notFoundResponse();
  }

  const upstreamUrl = buildUpstreamUrl(requestUrl, repositoryPath);
  if (!upstreamUrl) {
    return notFoundResponse();
  }
  try {
    const upstreamResponse = await fetchImpl(
      buildUpstreamRequest(request, upstreamUrl),
    );
    return rewriteRedirectResponse(upstreamResponse, request, pathToken);
  } catch {
    return new Response("Bad gateway", { status: 502 });
  }
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
