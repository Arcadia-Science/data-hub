"use strict";
// Loaded into every test server before Next.js (`node --require`, see
// global-setup.ts). It answers `GET /__test/idle` once the server has no
// `after()` work left, which `waitForServerIdle` in helpers.ts waits for.
// With `?mark=<id>` it also writes a line with that ID to stderr before it
// answers, so a reader of the log knows where the earlier lines end.
//
// Next.js hands the promise of each request's `after()` work to `waitUntil` of
// this global when the host sets one. It is the hook a serverless platform
// uses to keep a function alive: see `after` in the Next.js docs.
const http = require("node:http");

const pending = new Set();

globalThis[Symbol.for("@next/request-context")] = {
  get: () => ({
    waitUntil(work) {
      const settled = Promise.resolve(work).then(
        () => pending.delete(settled),
        () => pending.delete(settled)
      );
      pending.add(settled);
    },
  }),
};

async function whenIdle() {
  while (pending.size > 0) {
    await Promise.all(pending);
  }
}

const { emit } = http.Server.prototype;
http.Server.prototype.emit = function (event, ...args) {
  const [req, res] = args;
  if (event === "request" && req.url.startsWith("/__test/idle")) {
    const mark = new URL(req.url, "http://localhost").searchParams.get("mark");
    whenIdle().then(() => {
      if (mark) {
        process.stderr.write(`[test-mark] ${mark}\n`);
      }
      res.end("idle");
    });
    return true;
  }
  return emit.call(this, event, ...args);
};
