import assert from "node:assert/strict";
import test from "node:test";

import {
  buildUpstreamUrl,
  handleRequest,
  validateApiPath,
} from "./gh-api-proxy-worker.mjs";

const REQUEST_ORIGIN = "https://gh-api-proxy.test.workers.dev";

function createRequest(path = "/api/v3/user?per_page=10", init = {}) {
  return new Request(`${REQUEST_ORIGIN}${path}`, init);
}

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
    new Request(`${REQUEST_ORIGIN}/api/v3/user`),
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

test("rejects an empty authorization header and does not forward", async () => {
  let fetchCalled = false;
  const response = await handleRequest(
    createRequest("/api/v3/user", { headers: { authorization: "   " } }),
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
    createRequest("/api/v3/user?per_page=10", {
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

test("forwards GitHub headers and strips proxy metadata", async () => {
  let forwardedRequest;
  const response = await handleRequest(
    createRequest("/api/v3/user", {
      headers: {
        authorization: "token test-pat",
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "gh",
        "x-github-api-version": "2022-11-28",
        cookie: "session=client-secret",
        host: "client.example",
        "cf-ray": "test-ray",
        "sec-github-allowed-enterprise": "enterprise.example",
        connection: "keep-alive, x-remove-me",
        "x-remove-me": "strip-me",
      },
    }),
    {},
    async (request) => {
      forwardedRequest = request;
      return new Response("ok");
    },
  );

  assert.equal(response.status, 200);
  assert.equal(forwardedRequest.headers.get("authorization"), "token test-pat");
  assert.equal(
    forwardedRequest.headers.get("accept"),
    "application/vnd.github+json",
  );
  assert.equal(forwardedRequest.headers.get("content-type"), "application/json");
  assert.equal(forwardedRequest.headers.get("user-agent"), "gh");
  assert.equal(
    forwardedRequest.headers.get("x-github-api-version"),
    "2022-11-28",
  );
  assert.equal(forwardedRequest.headers.get("host"), "api.github.com");
  for (const headerName of [
    "cookie",
    "cf-ray",
    "sec-github-allowed-enterprise",
    "connection",
    "x-remove-me",
  ]) {
    assert.equal(forwardedRequest.headers.has(headerName), false, headerName);
  }
});

test("forwards a POST request body without changing its JSON payload", async () => {
  const payload = JSON.stringify({ query: "query { viewer { login } }" });
  let forwardedRequest;
  const response = await handleRequest(
    createRequest("/api/v3/graphql", {
      method: "POST",
      headers: {
        authorization: "token test-pat",
        "content-type": "application/json",
      },
      body: payload,
    }),
    {},
    async (request) => {
      forwardedRequest = request;
      return new Response("ok");
    },
  );

  assert.equal(response.status, 200);
  assert.equal(await forwardedRequest.text(), payload);
});

for (const method of ["GET", "HEAD"]) {
  test(`does not add a request body for ${method}`, async () => {
    let forwardedRequest;
    const response = await handleRequest(
      createRequest("/api/v3/user", {
        method,
        headers: { authorization: "token test-pat" },
      }),
      {},
      async (request) => {
        forwardedRequest = request;
        return new Response("ok");
      },
    );

    assert.equal(response.status, 200);
    assert.equal(forwardedRequest.body, null);
  });
}

test("maps GraphQL and nested REST paths to the fixed origin", async () => {
  for (const [path, expectedPath] of [
    ["/api/v3/graphql", "/graphql"],
    ["/api/v3/repos/kyzooghost/xrep/issues", "/repos/kyzooghost/xrep/issues"],
  ]) {
    let forwardedRequest;
    const response = await handleRequest(
      createRequest(path, { headers: { authorization: "token test-pat" } }),
      {},
      async (request) => {
        forwardedRequest = request;
        return new Response("ok");
      },
    );

    assert.equal(response.status, 200, path);
    assert.equal(forwardedRequest.url, `https://api.github.com${expectedPath}`, path);
  }
});

test("maps the API prefix without a suffix to the upstream root", () => {
  assert.equal(
    buildUpstreamUrl(new URL(`${REQUEST_ORIGIN}/api/v3?foo=bar`)),
    "https://api.github.com/?foo=bar",
  );
});

test("returns 404 for paths outside /api/v3 without forwarding", async () => {
  let fetchCalled = false;
  const response = await handleRequest(
    createRequest("/api/v2/user", { headers: { authorization: "token test-pat" } }),
    {},
    async () => {
      fetchCalled = true;
      return new Response("unexpected");
    },
  );

  assert.equal(response.status, 404);
  assert.equal(await response.text(), "Not found");
  assert.equal(fetchCalled, false);
});

test("returns 404 for unsafe API paths without forwarding", async () => {
  const invalidPaths = [
    "/api/v3//user",
    "/api/v3/user//issues",
    "/api/v3/user%2Fissues",
    "/api/v3/user%252Fissues",
    "/api/v3/user%00issues",
  ];

  for (const path of invalidPaths) {
    let fetchCalled = false;
    const response = await handleRequest(
      createRequest(path, { headers: { authorization: "token test-pat" } }),
      {},
      async () => {
        fetchCalled = true;
        return new Response("unexpected");
      },
    );

    assert.equal(response.status, 404, path);
    assert.equal(await response.text(), "Not found", path);
    assert.equal(fetchCalled, false, path);
  }
});

test("accepts only safe API pathnames", () => {
  for (const pathname of [
    "/api/v3",
    "/api/v3/",
    "/api/v3/user",
    "/api/v3/user/",
    "/api/v3/repos/kyzooghost/xrep/issues",
  ]) {
    assert.equal(validateApiPath(pathname), pathname, pathname);
  }

  for (const pathname of [
    "api/v3/user",
    "/api/v3//user",
    "/api/v3/user//issues",
    "/api/v3/user\\issues",
    "/api/v3/user%2Fissues",
    "/api/v3/user%252Fissues",
    "/api/v3/user\u0000issues",
    "/api/v3/user\u001fissues",
    "/api/v3/user/./issues",
    "/api/v3/user/../admin",
    "/api/v3//",
  ]) {
    assert.equal(validateApiPath(pathname), undefined, pathname);
  }
});

test("returns 405 with the standard API methods for TRACE", async () => {
  let fetchCalled = false;
  const response = await handleRequest(
    {
      url: `${REQUEST_ORIGIN}/api/v3/user`,
      method: "TRACE",
      headers: new Headers({ authorization: "token test-pat" }),
      body: null,
    },
    {},
    async () => {
      fetchCalled = true;
      return new Response("unexpected");
    },
  );

  assert.equal(response.status, 405);
  assert.equal(await response.text(), "Method not allowed");
  assert.equal(
    response.headers.get("allow"),
    "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
  );
  assert.equal(fetchCalled, false);
});

test("allows every standard API method", async () => {
  for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    let fetchCalled = false;
    const response = await handleRequest(
      createRequest("/api/v3/user", {
        method,
        headers: { authorization: "token test-pat" },
      }),
      {},
      async (request) => {
        fetchCalled = true;
        assert.equal(request.method, method);
        return new Response("ok");
      },
    );

    assert.equal(response.status, 200, method);
    assert.equal(fetchCalled, true, method);
  }
});
