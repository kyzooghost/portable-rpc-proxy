import { HEADER_NAMES } from "./proxy-headers.mjs";

const API_PATH_PREFIX = "/api/v3";
const UPSTREAM_ORIGIN = "https://api.github.com";

const ALLOWED_METHODS = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);
const ALLOW_HEADER = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS";
const UNSAFE_PATH_CHARACTERS = /[%\\?#\u0000-\u001F\u007F]/;
const UNSAFE_REDIRECT_PATH_SEGMENTS = /(?:^|\/)\.{1,2}(?:\/|$)/;
const REQUEST_HEADERS_TO_STRIP = Object.freeze([
  HEADER_NAMES.host,
  HEADER_NAMES.cookie,
  HEADER_NAMES.connection,
  HEADER_NAMES.contentLength,
  HEADER_NAMES.proxyAuthenticate,
  HEADER_NAMES.proxyAuthorization,
  HEADER_NAMES.forwarded,
  HEADER_NAMES.cdnLoop,
  HEADER_NAMES.cfConnectingIp,
  HEADER_NAMES.cfConnectingO2o,
  HEADER_NAMES.cfConnectingIpv6,
  HEADER_NAMES.cfContainerTargetPort,
  HEADER_NAMES.cfEwVia,
  HEADER_NAMES.cfIpCountry,
  HEADER_NAMES.cfPseudoIpv4,
  HEADER_NAMES.cfRay,
  HEADER_NAMES.cfVisitor,
  HEADER_NAMES.cfWorker,
  HEADER_NAMES.secGithubAllowedEnterprise,
  HEADER_NAMES.keepAlive,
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

function notFoundResponse() {
  return new Response("Not found", { status: 404 });
}

function extractRawPath(requestUrl) {
  if (typeof requestUrl !== "string") {
    return undefined;
  }

  const schemeEnd = requestUrl.indexOf("://");
  if (schemeEnd <= 0) {
    return undefined;
  }

  const pathStart = requestUrl.indexOf("/", schemeEnd + 3);
  if (pathStart === -1) {
    return "/";
  }

  const suffix = requestUrl.slice(pathStart);
  const queryOrFragmentStart = suffix.search(/[?#]/);
  return queryOrFragmentStart === -1
    ? suffix
    : suffix.slice(0, queryOrFragmentStart);
}

// Inspect URL text before URL parsing where the runtime exposes it. Fetch
// Request.url may already be canonicalized by the platform before this code
// runs, so the fixed upstream origin remains the final safety boundary.
function hasSafeRawPath(requestUrl) {
  const rawPath = extractRawPath(requestUrl);
  return rawPath === undefined || validateApiPath(rawPath) !== undefined;
}

/**
 * Validate the custom-host API pathname without allowing URL normalization to
 * change the fixed upstream endpoint.
 */
export function validateApiPath(pathname) {
  if (typeof pathname !== "string" || pathname.length === 0) {
    return undefined;
  }

  if (
    UNSAFE_PATH_CHARACTERS.test(pathname) ||
    !(
      pathname === API_PATH_PREFIX ||
      pathname.startsWith(`${API_PATH_PREFIX}/`)
    )
  ) {
    return undefined;
  }

  const suffix = pathname.slice(API_PATH_PREFIX.length);
  if (suffix === "") {
    return pathname;
  }

  const segments = suffix.split("/");
  if (
    segments.some(
      (segment, index) =>
        (segment.length === 0 && index !== 0 && index !== segments.length - 1) ||
        segment === "." ||
        segment === "..",
    )
  ) {
    return undefined;
  }

  return pathname;
}

export function buildUpstreamUrl(requestUrl) {
  if (!(requestUrl instanceof URL) && !hasSafeRawPath(requestUrl)) {
    return undefined;
  }

  let url;
  try {
    url = requestUrl instanceof URL ? requestUrl : new URL(requestUrl);
  } catch {
    return undefined;
  }

  const validPath = validateApiPath(url.pathname);
  if (!validPath) {
    return undefined;
  }

  const endpointPath = validPath.slice(API_PATH_PREFIX.length) || "/";
  let upstreamUrl;
  try {
    upstreamUrl = new URL(`${UPSTREAM_ORIGIN}${endpointPath}`);
  } catch {
    return undefined;
  }

  if (upstreamUrl.origin !== UPSTREAM_ORIGIN) {
    return undefined;
  }

  upstreamUrl.search = url.search;
  return upstreamUrl.toString();
}

export function buildForwardHeaders(requestHeaders) {
  const forwardedHeaders = new Headers(requestHeaders);
  const connectionHeader = forwardedHeaders.get(HEADER_NAMES.connection);

  for (const headerName of REQUEST_HEADERS_TO_STRIP) {
    forwardedHeaders.delete(headerName);
  }

  for (const headerName of connectionHeader?.split(",") ?? []) {
    const strippedHeaderName = headerName.trim().toLowerCase();

    if (strippedHeaderName.length > 0) {
      forwardedHeaders.delete(strippedHeaderName);
    }
  }

  forwardedHeaders.set(HEADER_NAMES.host, "api.github.com");
  return forwardedHeaders;
}

export function buildUpstreamRequest(request, upstreamUrl) {
  const init = {
    method: request.method,
    headers: buildForwardHeaders(request.headers),
    redirect: "manual",
  };

  if (
    request.method !== "GET" &&
    request.method !== "HEAD" &&
    request.body !== null
  ) {
    init.body = request.body;
    init.duplex = "half";
  }

  return new Request(upstreamUrl, init);
}

export function rewriteRedirectResponse(response, request) {
  if (response.status < 300 || response.status >= 400) {
    return response;
  }

  const location = response.headers.get("location");
  if (!location) {
    return response;
  }

  const rawPath = location.split(/[?#]/, 1)[0];
  if (
    UNSAFE_PATH_CHARACTERS.test(rawPath) ||
    UNSAFE_REDIRECT_PATH_SEGMENTS.test(rawPath)
  ) {
    return new Response("Bad gateway", { status: 502 });
  }

  let target;
  try {
    target = new URL(location, UPSTREAM_ORIGIN);
  } catch {
    return new Response("Bad gateway", { status: 502 });
  }

  const workerPath = `${API_PATH_PREFIX}${target.pathname}`;
  if (
    target.protocol !== "https:" ||
    target.hostname !== "api.github.com" ||
    target.port !== "" ||
    !validateApiPath(workerPath)
  ) {
    return new Response("Bad gateway", { status: 502 });
  }

  const workerUrl = new URL(request.url);
  workerUrl.protocol = "https:";
  workerUrl.pathname = workerPath;
  workerUrl.search = target.search;
  workerUrl.hash = "";

  const headers = new Headers(response.headers);
  headers.set("location", workerUrl.toString());
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function handleRequest(request, env, fetchImpl = fetch) {
  if (!hasSafeRawPath(request.url)) {
    return notFoundResponse();
  }

  let requestUrl;
  try {
    requestUrl = new URL(request.url);
  } catch {
    return new Response("Bad request", { status: 400 });
  }

  if (requestUrl.protocol !== "https:") {
    return new Response("Bad request", { status: 400 });
  }

  const authorization = request.headers.get("authorization");
  if (!authorization || authorization.trim().length === 0) {
    return new Response("Unauthorized", { status: 401 });
  }

  if (!ALLOWED_METHODS.has(request.method)) {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: ALLOW_HEADER },
    });
  }

  const upstreamUrl = buildUpstreamUrl(requestUrl);
  if (!upstreamUrl) {
    return notFoundResponse();
  }

  try {
    const upstreamResponse = await fetchImpl(
      buildUpstreamRequest(request, upstreamUrl),
    );
    return rewriteRedirectResponse(upstreamResponse, request);
  } catch {
    return new Response("Bad gateway", { status: 502 });
  }
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
