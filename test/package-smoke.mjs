// Loads every entry point of an installed got-api-engine, as ESM and CommonJS,
// and sends one request. Usage (from a project that has it installed):
//   node package-smoke.mjs
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(pathToFileURL(join(process.cwd(), "package.json")));
const server = http.createServer((_req, res) => res.setHeader("content-type", "application/json").end('{"ok":true}'));
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

for (const entry of ["", "/next", "/node", "/redis", "/testing", "/codegen"]) {
  const id = `got-api-engine${entry}`;
  const cjs = require(id);
  const esm = await import(pathToFileURL(require.resolve(id).replace(/\.cjs$/, ".mjs")).href);
  assert.deepEqual(
    Object.keys(cjs)
      .filter((k) => k !== "default")
      .sort(),
    Object.keys(esm)
      .filter((k) => k !== "default")
      .sort(),
    id,
  );
  if (entry !== "") continue;
  for (const { createEngine } of [cjs, esm]) {
    const api = createEngine({ baseUrl, defaultAuth: false });
    const r = await api.get("/");
    assert.deepEqual(r.ok && r.data, { ok: true });
    await api.dispose();
  }
}
server.close();
console.log(`got-api-engine loads and works on Node ${process.version}`);
