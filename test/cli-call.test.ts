import { test } from "node:test";
import assert from "node:assert/strict";
import { runCall } from "../src/cli-call.js";
import { allTools } from "../src/server.js";

test("call refuses every send, share and delete operation", async () => {
  const names = allTools.filter((t) => t.access === "send_share_delete").map((t) => t.name);
  assert.ok(names.includes("gmail_send") && names.includes("drive_trash"));
  for (const name of names) {
    const r = await runCall([name, "{}"]);
    assert.equal(r.code, 1, name);
    assert.match(r.text, /google_send_share_delete/, name);
  }
});

test("call lists operations, shows a schema and rejects an unknown name", async () => {
  const list = await runCall([]);
  assert.equal(list.code, 0);
  assert.ok(list.text.split("\n").includes("drive_download"));

  const schema = await runCall(["drive_download"]);
  assert.ok(JSON.parse(schema.text).properties.destination_path);

  assert.equal((await runCall(["no_such_operation"])).code, 2);
});
