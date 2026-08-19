import assert from "node:assert/strict";
import test from "node:test";

import { handleRequest } from "./git-proxy-worker.mjs";

const PATH_TOKEN = "test-token";
const ENV = Object.freeze({ GIT_PROXY_PATH_TOKEN: PATH_TOKEN });
const REQUEST_URL =
  "https://git-proxy.test.workers.dev/git/test-token/repo.git?service=git-upload-pack";

function createRequest(url = REQUEST_URL, init = {}) {
  return new Request(url, init);
}

test("returns 500 when the path token secret is missing", async () => {
  let fetchCalled = false;
  const response = await handleRequest(createRequest(), {}, async () => {
    fetchCalled = true;
    return new Response("unexpected");
  });

  assert.equal(response.status, 500);
  assert.equal(await response.text(), "Proxy path token is not configured");
  assert.equal(fetchCalled, false);
});

test("returns 404 for an invalid route without forwarding", async () => {
  let fetchCalled = false;
  const response = await handleRequest(
    createRequest("https://git-proxy.test.workers.dev/not-git/test-token/repo.git"),
    ENV,
    async () => {
      fetchCalled = true;
      return new Response("unexpected");
    },
  );

  assert.equal(response.status, 404);
  assert.equal(await response.text(), "Not found");
  assert.equal(fetchCalled, false);
});

test("returns 404 for a wrong token without forwarding", async () => {
  let fetchCalled = false;
  const response = await handleRequest(
    createRequest(
      "https://git-proxy.test.workers.dev/git/wrong-token/repo.git",
    ),
    ENV,
    async () => {
      fetchCalled = true;
      return new Response("unexpected");
    },
  );

  assert.equal(response.status, 404);
  assert.equal(await response.text(), "Not found");
  assert.equal(fetchCalled, false);
});

test("returns 404 when the repository path is empty", async () => {
  let fetchCalled = false;
  const response = await handleRequest(
    createRequest("https://git-proxy.test.workers.dev/git/test-token/"),
    ENV,
    async () => {
      fetchCalled = true;
      return new Response("unexpected");
    },
  );

  assert.equal(response.status, 404);
  assert.equal(await response.text(), "Not found");
  assert.equal(fetchCalled, false);
});

test("maps a valid path to the fixed GitHub owner and preserves the query", async () => {
  let forwardedRequest;
  const response = await handleRequest(createRequest(), ENV, async (request) => {
    forwardedRequest = request;
    return new Response("upstream response");
  });

  assert.equal(response.status, 200);
  assert.equal(
    forwardedRequest.url,
    "https://github.com/kyzooghost/repo.git?service=git-upload-pack",
  );
});

test("returns 405 with the allowed methods for unsupported methods", async () => {
  let fetchCalled = false;
  const response = await handleRequest(
    createRequest(REQUEST_URL, { method: "PUT" }),
    ENV,
    async () => {
      fetchCalled = true;
      return new Response("unexpected");
    },
  );

  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET, HEAD, POST");
  assert.equal(fetchCalled, false);
});

test("forwards Git authentication and protocol headers while stripping proxy metadata", async () => {
  const request = createRequest(REQUEST_URL, {
    headers: {
      authorization: "Basic git-credentials",
      "git-protocol": "version=2",
      accept: "application/x-git-upload-pack-advertisement",
      "content-type": "application/x-git-upload-pack-request",
      cookie: "session=secret",
      host: "client.example",
      "x-forwarded-for": "198.51.100.10",
      "cf-ray": "ray-id",
      "proxy-authorization": "Basic proxy-secret",
    },
  });
  let upstreamRequest;

  const response = await handleRequest(request, ENV, async (requestToForward) => {
    upstreamRequest = requestToForward;
    return new Response("upstream response");
  });

  assert.equal(response.status, 200);
  assert.equal(upstreamRequest.headers.get("authorization"), "Basic git-credentials");
  assert.equal(upstreamRequest.headers.get("git-protocol"), "version=2");
  assert.equal(
    upstreamRequest.headers.get("accept"),
    "application/x-git-upload-pack-advertisement",
  );
  assert.equal(
    upstreamRequest.headers.get("content-type"),
    "application/x-git-upload-pack-request",
  );
  assert.equal(upstreamRequest.headers.get("host"), "github.com");
  assert.equal(upstreamRequest.headers.has("cookie"), false);
  assert.equal(upstreamRequest.headers.has("x-forwarded-for"), false);
  assert.equal(upstreamRequest.headers.has("cf-ray"), false);
  assert.equal(upstreamRequest.headers.has("proxy-authorization"), false);
});

test("streams a POST body without buffering it in the handler", async () => {
  const request = createRequest(REQUEST_URL, {
    method: "POST",
    body: "git-upload-pack-request",
  });
  let upstreamRequest;

  const response = await handleRequest(request, ENV, async (requestToForward) => {
    upstreamRequest = requestToForward;
    return new Response("upstream response");
  });

  assert.equal(response.status, 200);
  assert.equal(await upstreamRequest.text(), "git-upload-pack-request");
});

test("does not add a body to GET or HEAD requests", async () => {
  for (const method of ["GET", "HEAD"]) {
    const request = createRequest(REQUEST_URL, { method });
    let upstreamRequest;

    const response = await handleRequest(request, ENV, async (requestToForward) => {
      upstreamRequest = requestToForward;
      return new Response("upstream response");
    });

    assert.equal(response.status, 200);
    assert.equal(upstreamRequest.body, null, `${method} must not have a body`);
  }
});
