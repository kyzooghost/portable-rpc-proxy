import assert from "node:assert/strict";
import test from "node:test";

import {
  buildUpstreamUrl,
  handleRequest,
  rewriteRedirectResponse,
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

for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
  test(`forwards a streamed ${method} request body and headers unchanged`, async () => {
    const payload = JSON.stringify({ method, value: "request-body" });
    let forwardedRequest;
    const response = await handleRequest(
      createRequest("/api/v3/graphql", {
        method,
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
    assert.equal(forwardedRequest.method, method);
    assert.equal(
      forwardedRequest.headers.get("authorization"),
      "token test-pat",
    );
    assert.equal(
      forwardedRequest.headers.get("content-type"),
      "application/json",
    );
    assert.equal(await forwardedRequest.text(), payload);
  });
}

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

test("rejects unsafe raw API paths before URL canonicalization", async () => {
  for (const path of ["/api/v3/./user", "/api/v3/../admin", "/api/v3/%2e/user"]) {
    let fetchCalled = false;
    const response = await handleRequest(
      {
        url: `${REQUEST_ORIGIN}${path}`,
        method: "GET",
        headers: new Headers({ authorization: "token test-pat" }),
        body: null,
      },
      {},
      async () => {
        fetchCalled = true;
        return new Response("unexpected");
      },
    );

    assert.equal(response.status, 404, path);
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

test("rewrites an allowed API redirect back through the Worker", async () => {
  const response = await handleRequest(
    createRequest("/api/v3/user", { headers: { authorization: "token test-pat" } }),
    {},
    async () =>
      new Response("redirect body", {
        status: 307,
        statusText: "Temporary redirect",
        headers: {
          location: "https://api.github.com/user?next=2#upstream-fragment",
          "x-upstream": "kept",
        },
      }),
  );

  assert.equal(response.status, 307);
  assert.equal(response.statusText, "Temporary redirect");
  assert.equal(
    response.headers.get("location"),
    `${REQUEST_ORIGIN}/api/v3/user?next=2`,
  );
  assert.equal(response.headers.get("location").includes("#"), false);
  assert.equal(response.headers.get("x-upstream"), "kept");
  assert.equal(await response.text(), "redirect body");
});

test("rejects unsafe API redirects with a generic 502", async () => {
  for (const location of [
    "https://github.com/kyzooghost/xrep",
    "http://api.github.com/user",
    "https://api.github.com:444/user",
    "https://api.github.com/../admin",
    "https://api.github.com/..\\admin",
  ]) {
    const response = await handleRequest(
      createRequest("/api/v3/user", {
        headers: { authorization: "token test-pat" },
      }),
      {},
      async () => new Response(null, { status: 302, headers: { location } }),
    );

    assert.equal(response.status, 502, location);
    assert.equal(await response.text(), "Bad gateway", location);
    assert.equal(response.headers.has("location"), false, location);
  }
});

test("returns a generic 502 when the upstream fetch throws", async () => {
  const response = await handleRequest(
    createRequest("/api/v3/user", { headers: { authorization: "token test-pat" } }),
    {},
    async () => {
      throw new Error("upstream failure details");
    },
  );

  assert.equal(response.status, 502);
  assert.equal(await response.text(), "Bad gateway");
});

test("preserves a valid upstream response status, headers, and body", async () => {
  const response = await handleRequest(
    createRequest("/api/v3/user", { headers: { authorization: "token test-pat" } }),
    {},
    async () =>
      new Response("forbidden", {
        status: 403,
        headers: { "x-rate-limit-remaining": "0" },
      }),
  );

  assert.equal(response.status, 403);
  assert.equal(response.headers.get("x-rate-limit-remaining"), "0");
  assert.equal(await response.text(), "forbidden");
});

test("returns unchanged non-redirect responses and redirects without a location", () => {
  const request = createRequest("/api/v3/user", {
    headers: { authorization: "token test-pat" },
  });
  const regular = new Response("ok", { status: 200 });
  const noLocation = new Response("redirect", { status: 302 });

  assert.equal(rewriteRedirectResponse(regular, request), regular);
  assert.equal(rewriteRedirectResponse(noLocation, request), noLocation);
});
