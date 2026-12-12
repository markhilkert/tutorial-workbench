import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";

const html = new URL("./fixtures/demo.html", import.meta.url);
const entry = new URL("./fixtures/demo.ts", import.meta.url);
const rustHtml = new URL("./fixtures/rust.html", import.meta.url);
const rustEntry = new URL("./fixtures/rust.ts", import.meta.url);
const authorExampleHtml = new URL("../examples/rust-playground/index.html", import.meta.url);
const authorExampleEntry = new URL("../examples/rust-playground/main.ts", import.meta.url);
const pagecraftExampleHtml = new URL("../examples/pagecraft/index.html", import.meta.url);
const pagecraftExampleEntry = new URL("../examples/pagecraft/main.ts", import.meta.url);
const pagecraftWasm = new URL("../src/modules/pagecraft/pagecraft.wasm", import.meta.url);
const pagecraftSessionHtml = new URL("./fixtures/pagecraft-session.html", import.meta.url);
const pagecraftSessionEntry = new URL("./fixtures/pagecraft-session.ts", import.meta.url);
const runtimeOwnershipHtml = new URL("./fixtures/runtime-ownership.html", import.meta.url);
const runtimeOwnershipEntry = new URL("./fixtures/runtime-ownership.ts", import.meta.url);
const testPort = Number(process.env.TUTORIAL_TEST_PORT ?? "4173");

createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    if (pathname === "/health") {
      response.writeHead(200).end("ok");
      return;
    }
    if (pathname === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(await readFile(html));
      return;
    }
    if (pathname === "/rust.html") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(await readFile(rustHtml));
      return;
    }
    if (pathname === "/author-example.html") {
      const content = await readFile(authorExampleHtml);
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(content);
      return;
    }
    if (pathname === "/pagecraft-example.html") {
      const content = await readFile(pagecraftExampleHtml);
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(content);
      return;
    }
    if (pathname === "/pagecraft-session.html") {
      const content = await readFile(pagecraftSessionHtml);
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(content);
      return;
    }
    if (pathname === "/runtime-ownership.html") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(await readFile(runtimeOwnershipHtml));
      return;
    }
    if (pathname === "/pagecraft.wasm") {
      const content = await readFile(pagecraftWasm);
      response.writeHead(200, { "content-type": "application/wasm" });
      response.end(content);
      return;
    }
    if (pathname === "/demo.js") {
      const result = await build({
        entryPoints: [entry.pathname],
        bundle: true,
        write: false,
        format: "iife",
        platform: "browser",
        sourcemap: false,
      });
      response.writeHead(200, {
        "content-type": "text/javascript; charset=utf-8",
      });
      response.end(result.outputFiles[0].contents);
      return;
    }
    if (pathname === "/rust.js") {
      const result = await build({
        entryPoints: [rustEntry.pathname],
        bundle: true,
        write: false,
        format: "iife",
        platform: "browser",
        sourcemap: false,
      });
      response.writeHead(200, {
        "content-type": "text/javascript; charset=utf-8",
      });
      response.end(result.outputFiles[0].contents);
      return;
    }
    if (pathname === "/author-example.js") {
      const result = await build({
        entryPoints: [authorExampleEntry.pathname],
        bundle: true,
        write: false,
        format: "iife",
        platform: "browser",
        sourcemap: false,
      });
      response.writeHead(200, {
        "content-type": "text/javascript; charset=utf-8",
      });
      response.end(result.outputFiles[0].contents);
      return;
    }
    if (pathname === "/pagecraft-example.js") {
      const result = await build({
        entryPoints: [pagecraftExampleEntry.pathname],
        bundle: true,
        write: false,
        format: "iife",
        platform: "browser",
        sourcemap: false,
        loader: { ".wasm": "base64" },
      });
      response.writeHead(200, {
        "content-type": "text/javascript; charset=utf-8",
      });
      response.end(result.outputFiles[0].contents);
      return;
    }
    if (pathname === "/pagecraft-session.js") {
      const result = await build({
        entryPoints: [pagecraftSessionEntry.pathname],
        bundle: true,
        write: false,
        format: "iife",
        platform: "browser",
        sourcemap: false,
      });
      response.writeHead(200, {
        "content-type": "text/javascript; charset=utf-8" });
      response.end(result.outputFiles[0].contents);
      return;
    }
    if (pathname === "/runtime-ownership.js") {
      const result = await build({
        entryPoints: [runtimeOwnershipEntry.pathname],
        bundle: true,
        write: false,
        format: "iife",
        platform: "browser",
        sourcemap: false,
      });
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      response.end(result.outputFiles[0].contents);
      return;
    }
    response.writeHead(404).end("not found");
  } catch (error) {
    response.writeHead(500).end(String(error));
  }
}).listen(testPort, "127.0.0.1");
