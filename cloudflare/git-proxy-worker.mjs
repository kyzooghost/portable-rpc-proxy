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

function getRequiredEnv(env, key) {
  const value = env?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function expectedRoutePrefix(pathToken) {
  return `${ROUTE.prefix}${pathToken}/`;
}

function notFoundResponse() {
  return new Response("Not found", { status: 404 });
}

export function buildUpstreamUrl(requestUrl, repositoryPath) {
  return `${UPSTREAM.origin}${UPSTREAM.ownerPrefix}${repositoryPath}${requestUrl.search}`;
}

export async function handleRequest(request, env, fetchImpl = fetch) {
  const pathToken = getRequiredEnv(env, ENV_KEYS.pathToken);
  if (!pathToken) {
    return new Response("Proxy path token is not configured", { status: 500 });
  }

  if (!ALLOWED_METHODS.has(request.method)) {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: ALLOW_HEADER },
    });
  }

  const requestUrl = new URL(request.url);
  const routePrefix = expectedRoutePrefix(pathToken);
  if (!requestUrl.pathname.startsWith(routePrefix)) {
    return notFoundResponse();
  }

  const repositoryPath = requestUrl.pathname.slice(routePrefix.length);
  if (repositoryPath.length === 0) {
    return notFoundResponse();
  }

  const upstreamUrl = buildUpstreamUrl(requestUrl, repositoryPath);
  return fetchImpl(new Request(upstreamUrl, request));
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
