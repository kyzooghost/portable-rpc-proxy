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
