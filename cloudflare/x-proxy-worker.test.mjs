import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "./x-proxy-worker.mjs";

function makeRequest(path, { method = "GET", headers = {}, body } = {}) {
  const url = `https://x-proxy.test.workers.dev${path}`;
  const init = { method, headers: new Headers(headers) };
  if (body) {
    init.body = body;
  }
  return new Request(url, init);
}

function mockFetch(expectedUpstream) {
  return async (request) => {
    if (expectedUpstream) {
      assert.equal(request.url, expectedUpstream);
    }
    return new Response("ok", { status: 200, headers: { "x-test": "passed" } });
  };
}

describe("x-proxy routing", () => {
  it("routes /x/ to x.com", async () => {
    const req = makeRequest("/x/aixbt_agent");
    const fetchFn = mockFetch("https://x.com/aixbt_agent");
    const resp = await handleRequest(req, {}, fetchFn);
    assert.equal(resp.status, 200);
  });

  it("routes /api/ to api.x.com", async () => {
    const req = makeRequest("/api/graphql/abc123/UserTweetsAndReplies?variables={}");
    const fetchFn = mockFetch(
      "https://api.x.com/graphql/abc123/UserTweetsAndReplies?variables={}",
    );
    const resp = await handleRequest(req, {}, fetchFn);
    assert.equal(resp.status, 200);
  });

  it("routes /cdn/ to allowed CDN host", async () => {
    const req = makeRequest("/cdn/abs.twimg.com/responsive-web/client-web/main.abc123.js");
    const fetchFn = mockFetch(
      "https://abs.twimg.com/responsive-web/client-web/main.abc123.js",
    );
    const resp = await handleRequest(req, {}, fetchFn);
    assert.equal(resp.status, 200);
  });

  it("rejects /cdn/ for non-allowlisted host", async () => {
    const req = makeRequest("/cdn/evil.com/steal-cookies");
    const resp = await handleRequest(req, {}, mockFetch());
    assert.equal(resp.status, 403);
  });

  it("rejects /cdn/ without subpath", async () => {
    const req = makeRequest("/cdn/abs.twimg.com");
    const resp = await handleRequest(req, {}, mockFetch());
    assert.equal(resp.status, 400);
  });

  it("returns 404 for unknown routes", async () => {
    const req = makeRequest("/unknown/path");
    const resp = await handleRequest(req, {}, mockFetch());
    assert.equal(resp.status, 404);
  });

  it("preserves query string", async () => {
    const req = makeRequest("/x/handle?ref=search");
    const fetchFn = mockFetch("https://x.com/handle?ref=search");
    const resp = await handleRequest(req, {}, fetchFn);
    assert.equal(resp.status, 200);
  });
});

describe("x-proxy headers", () => {
  it("forwards Cookie and Authorization headers", async () => {
    const req = makeRequest("/api/graphql/q/Op", {
      headers: {
        cookie: "auth_token=abc; ct0=xyz",
        authorization: "Bearer AAAA",
        "x-csrf-token": "xyz",
        "x-twitter-auth-type": "OAuth2Session",
      },
    });
    let capturedHeaders;
    const fetchFn = async (request) => {
      capturedHeaders = Object.fromEntries(request.headers.entries());
      return new Response("ok");
    };
    await handleRequest(req, {}, fetchFn);
    assert.equal(capturedHeaders["cookie"], "auth_token=abc; ct0=xyz");
    assert.equal(capturedHeaders["authorization"], "Bearer AAAA");
    assert.equal(capturedHeaders["x-csrf-token"], "xyz");
    assert.equal(capturedHeaders["x-twitter-auth-type"], "OAuth2Session");
  });

  it("strips CF-injected headers", async () => {
    const req = makeRequest("/x/handle", {
      headers: {
        "cf-connecting-ip": "1.2.3.4",
        "cf-ray": "abc123",
        "cf-ipcountry": "AU",
        "cf-visitor": '{"scheme":"https"}',
        "user-agent": "Mozilla/5.0",
      },
    });
    let capturedHeaders;
    const fetchFn = async (request) => {
      capturedHeaders = Object.fromEntries(request.headers.entries());
      return new Response("ok");
    };
    await handleRequest(req, {}, fetchFn);
    assert.equal(capturedHeaders["cf-connecting-ip"], undefined);
    assert.equal(capturedHeaders["cf-ray"], undefined);
    assert.equal(capturedHeaders["cf-ipcountry"], undefined);
    assert.equal(capturedHeaders["cf-visitor"], undefined);
    assert.equal(capturedHeaders["user-agent"], "Mozilla/5.0");
  });

  it("sets Host to upstream hostname", async () => {
    const req = makeRequest("/api/graphql/q/Op", {
      headers: { host: "x-proxy.test.workers.dev" },
    });
    let capturedHeaders;
    const fetchFn = async (request) => {
      capturedHeaders = Object.fromEntries(request.headers.entries());
      return new Response("ok");
    };
    await handleRequest(req, {}, fetchFn);
    assert.equal(capturedHeaders["host"], "api.x.com");
  });

  it("strips x-proxy-token before forwarding", async () => {
    const req = makeRequest("/x/handle", {
      headers: { "x-proxy-token": "secret123" },
    });
    let capturedHeaders;
    const fetchFn = async (request) => {
      capturedHeaders = Object.fromEntries(request.headers.entries());
      return new Response("ok");
    };
    await handleRequest(req, { X_PROXY_TOKEN: "secret123" }, fetchFn);
    assert.equal(capturedHeaders["x-proxy-token"], undefined);
  });
});

describe("x-proxy auth", () => {
  it("allows requests when no token configured", async () => {
    const req = makeRequest("/x/handle");
    const resp = await handleRequest(req, {}, mockFetch());
    assert.equal(resp.status, 200);
  });

  it("rejects requests with wrong token", async () => {
    const req = makeRequest("/x/handle", {
      headers: { "x-proxy-token": "wrong" },
    });
    const resp = await handleRequest(req, { X_PROXY_TOKEN: "correct" }, mockFetch());
    assert.equal(resp.status, 401);
  });

  it("rejects requests with missing token", async () => {
    const req = makeRequest("/x/handle");
    const resp = await handleRequest(req, { X_PROXY_TOKEN: "correct" }, mockFetch());
    assert.equal(resp.status, 401);
  });

  it("allows requests with correct token", async () => {
    const req = makeRequest("/x/handle", {
      headers: { "x-proxy-token": "correct" },
    });
    const resp = await handleRequest(
      req,
      { X_PROXY_TOKEN: "correct" },
      mockFetch("https://x.com/handle"),
    );
    assert.equal(resp.status, 200);
  });
});

describe("x-proxy methods", () => {
  it("forwards POST body for GraphQL", async () => {
    const body = JSON.stringify({ variables: "{}", features: "{}" });
    const req = makeRequest("/api/graphql/q/UserTweetsAndReplies", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    let capturedMethod;
    let capturedBody;
    const fetchFn = async (request) => {
      capturedMethod = request.method;
      capturedBody = await request.text();
      return new Response("ok");
    };
    await handleRequest(req, {}, fetchFn);
    assert.equal(capturedMethod, "POST");
    assert.equal(capturedBody, body);
  });

  it("does not forward body for GET", async () => {
    const req = makeRequest("/x/handle", { method: "GET" });
    let capturedBody;
    const fetchFn = async (request) => {
      capturedBody = request.body;
      return new Response("ok");
    };
    await handleRequest(req, {}, fetchFn);
    assert.equal(capturedBody, null);
  });
});

describe("x-proxy error handling", () => {
  it("returns 502 when upstream fetch throws", async () => {
    const req = makeRequest("/x/handle");
    const fetchFn = async () => {
      throw new Error("network error");
    };
    const resp = await handleRequest(req, {}, fetchFn);
    assert.equal(resp.status, 502);
  });
});
