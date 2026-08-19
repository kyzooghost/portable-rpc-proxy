import assert from "node:assert/strict";
import test from "node:test";

import {
  buildUpstreamUrl,
  handleRequest,
  rewriteRedirectResponse,
  validateRepositoryPath,
} from "./git-proxy-worker.mjs";

const PATH_TOKEN = "test-route-token-0123456789abcdef";
const ENV = Object.freeze({ GIT_PROXY_PATH_TOKEN: PATH_TOKEN });
const REQUEST_URL =
  `https://git-proxy.test.workers.dev/git/${PATH_TOKEN}/repo.git?service=git-upload-pack`;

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

test("rejects non-HTTPS requests before forwarding", async () => {
  let fetchCalled = false;
  const response = await handleRequest(
    createRequest(
      `http://git-proxy.test.workers.dev/git/${PATH_TOKEN}/repo.git`,
      { method: "POST", body: "git-upload-pack-request" },
    ),
    ENV,
    async () => {
      fetchCalled = true;
      return new Response("unexpected");
    },
  );

  assert.equal(response.status, 400);
  assert.equal(await response.text(), "Bad request");
  assert.equal(fetchCalled, false);
});

test("rejects path tokens outside the URL-safe alphabet", async () => {
  const invalidTokens = [
    "a",
    "short-token",
    "example-token",
    "bad%token",
    "bad?token",
    "bad#token",
    "bad token",
    ".",
    "..",
    "bad.token",
  ];

  for (const invalidToken of invalidTokens) {
    let fetchCalled = false;
    const response = await handleRequest(createRequest(), { GIT_PROXY_PATH_TOKEN: invalidToken }, async () => {
      fetchCalled = true;
      return new Response("unexpected");
    });

    assert.equal(response.status, 500, invalidToken);
    assert.equal(await response.text(), "Proxy path token is invalid", invalidToken);
    assert.equal(fetchCalled, false, invalidToken);
  }
});

test("returns 500 when the path token is empty", async () => {
  let fetchCalled = false;
  const response = await handleRequest(
    createRequest(),
    { GIT_PROXY_PATH_TOKEN: "" },
    async () => {
      fetchCalled = true;
      return new Response("unexpected");
    },
  );

  assert.equal(response.status, 500);
  assert.equal(await response.text(), "Proxy path token is not configured");
  assert.equal(fetchCalled, false);
});

test("returns 404 for an invalid route without forwarding", async () => {
  let fetchCalled = false;
  const response = await handleRequest(
    createRequest(`https://git-proxy.test.workers.dev/not-git/${PATH_TOKEN}/repo.git`),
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
      "https://git-proxy.test.workers.dev/git/wrong-route-token-0123456789abcdef/repo.git",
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
    createRequest(`https://git-proxy.test.workers.dev/git/${PATH_TOKEN}/`),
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

test("rejects encoded traversal, backslashes, double encoding, and malformed paths", async () => {
  const invalidPaths = [
    "..%2frobots.txt",
    "%2e%2e%2frobots.txt",
    "repo.git%2f..%2frobots.txt",
    "%5c..%5crobots.txt",
    "repo.git/%252e%252e%252frobots.txt",
    "repo.git/%255c..%255crobots.txt",
    "repo.git/%",
    "repo.git/%2",
    "repo.git/%ZZ",
    "repo.git//info/refs",
  ];

  for (const repositoryPath of invalidPaths) {
    let fetchCalled = false;
    const response = await handleRequest(
      createRequest(
        `https://git-proxy.test.workers.dev/git/${PATH_TOKEN}/${repositoryPath}`,
      ),
      ENV,
      async () => {
        fetchCalled = true;
        return new Response("unexpected");
      },
    );

    assert.equal(response.status, 404, repositoryPath);
    assert.equal(await response.text(), "Not found", repositoryPath);
    assert.equal(fetchCalled, false, repositoryPath);
  }
});

test("rejects literal traversal and preserves only safe repository paths", () => {
  for (const repositoryPath of [
    "../robots.txt",
    "repo.git/../robots.txt",
    "repo.git/./info/refs",
    "repo.git//info/refs",
    "repo.git\\info\\refs",
    "repo.git?service=git-upload-pack",
    "repo.git#fragment",
  ]) {
    assert.equal(validateRepositoryPath(repositoryPath), undefined, repositoryPath);
    assert.equal(
      buildUpstreamUrl(new URL(REQUEST_URL), repositoryPath),
      undefined,
      repositoryPath,
    );
  }

  assert.equal(validateRepositoryPath("repo.git/info/refs"), "repo.git/info/refs");
  assert.equal(validateRepositoryPath("repo.git/info/refs/"), "repo.git/info/refs/");
  assert.equal(
    buildUpstreamUrl(new URL(REQUEST_URL), "repo.git/info/refs"),
    "https://github.com/kyzooghost/repo.git/info/refs?service=git-upload-pack",
  );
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

test("rewrites an allowed GitHub redirect back through the Worker", async () => {
  const response = await handleRequest(createRequest(), ENV, async () => {
    return new Response(null, {
      status: 301,
      headers: {
        location: "https://github.com/kyzooghost/repo.git/?ref=redirect&attempt=2",
      },
    });
  });

  assert.equal(response.status, 301);
  assert.equal(
    response.headers.get("location"),
    `https://git-proxy.test.workers.dev/git/${PATH_TOKEN}/repo.git/?ref=redirect&attempt=2`,
  );
});

test("rewrites redirect locations to HTTPS for an HTTP-origin request", async () => {
  const response = rewriteRedirectResponse(
    new Response(null, {
      status: 302,
      headers: { location: "https://github.com/kyzooghost/repo.git/?ref=redirect" },
    }),
    createRequest(`http://git-proxy.test.workers.dev/git/${PATH_TOKEN}/repo.git`),
    PATH_TOKEN,
  );

  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get("location"),
    `https://git-proxy.test.workers.dev/git/${PATH_TOKEN}/repo.git/?ref=redirect`,
  );
});

test("fails closed for a redirect outside the fixed owner scope", async () => {
  const response = await handleRequest(createRequest(), ENV, async () => {
    return new Response(null, {
      status: 302,
      headers: { location: "https://api.github.com/repos/kyzooghost/repo" },
    });
  });

  assert.equal(response.status, 502);
  assert.equal(response.headers.has("location"), false);
  assert.equal(await response.text(), "Bad gateway");
});

test("fails closed for an in-scope redirect with encoded traversal", () => {
  const response = rewriteRedirectResponse(
    new Response(null, {
      status: 302,
      headers: {
        location: "https://github.com/kyzooghost/..%2frobots.txt",
      },
    }),
    createRequest(),
    PATH_TOKEN,
  );

  assert.equal(response.status, 502);
  assert.equal(response.headers.has("location"), false);
});

test("fails closed for a redirect to a non-default GitHub port", async () => {
  const response = await handleRequest(createRequest(), ENV, async () => {
    return new Response(null, {
      status: 302,
      headers: { location: "https://github.com:444/kyzooghost/repo.git" },
    });
  });

  assert.equal(response.status, 502);
  assert.equal(response.headers.has("location"), false);
  assert.equal(await response.text(), "Bad gateway");
});

test("returns a generic 502 when the upstream fetch throws", async () => {
  const response = await handleRequest(createRequest(), ENV, async () => {
    throw new Error("upstream failure details");
  });

  assert.equal(response.status, 502);
  assert.equal(await response.text(), "Bad gateway");
});

test("preserves a valid upstream response status, headers, and body", async () => {
  const response = await handleRequest(createRequest(), ENV, async () => {
    return new Response("authentication required", {
      status: 401,
      headers: { "WWW-Authenticate": 'Basic realm="GitHub"' },
    });
  });

  assert.equal(response.status, 401);
  assert.equal(
    response.headers.get("www-authenticate"),
    'Basic realm="GitHub"',
  );
  assert.equal(await response.text(), "authentication required");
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
      "user-agent": "git/2.45.0",
      connection: "x-remove, x-cloud-meta",
      "x-remove": "remove-me",
      "x-cloud-meta": "remove-me",
      cookie: "session=secret",
      host: "client.example",
      "x-forwarded-for": "198.51.100.10",
      "cf-ray": "ray-id",
      "cdn-loop": "cloudflare; subrequest=1",
      "cf-ew-via": "edge-worker",
      "cf-worker": "worker-name",
      "cf-connecting-o2o": "true",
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
  assert.equal(upstreamRequest.headers.get("user-agent"), "git/2.45.0");
  assert.equal(upstreamRequest.headers.get("host"), "github.com");
  assert.equal(upstreamRequest.headers.has("connection"), false);
  assert.equal(upstreamRequest.headers.has("x-remove"), false);
  assert.equal(upstreamRequest.headers.has("x-cloud-meta"), false);
  assert.equal(upstreamRequest.headers.has("cookie"), false);
  assert.equal(upstreamRequest.headers.has("x-forwarded-for"), false);
  assert.equal(upstreamRequest.headers.has("cf-ray"), false);
  assert.equal(upstreamRequest.headers.has("cdn-loop"), false);
  assert.equal(upstreamRequest.headers.has("cf-ew-via"), false);
  assert.equal(upstreamRequest.headers.has("cf-worker"), false);
  assert.equal(upstreamRequest.headers.has("cf-connecting-o2o"), false);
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
