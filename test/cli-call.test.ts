import { test } from "node:test";
import assert from "node:assert/strict";
import { runCall } from "../src/cli-call.js";

test("call lists operations, shows a schema and rejects an unknown name", async () => {
  const list = await runCall([]);
  assert.equal(list.code, 0);
  assert.ok(list.text.split("\n").includes("drive_download"));

  const schema = await runCall(["drive_download"]);
  assert.ok(JSON.parse(schema.text).properties.destination_path);

  assert.equal((await runCall(["no_such_operation"])).code, 2);
});
