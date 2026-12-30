import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { EncryptedStore, storeKeyFile } from "../src/http/store.js";
import { keygen } from "../src/store-cli.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "mgm-key-"));
const key = () => crypto.randomBytes(32).toString("base64");
const deploy = fileURLToPath(new URL("../deploy/systematicchaos/", import.meta.url));
const noPwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "1"]).status === 0 ? false : "pwsh not installed";
const q = (s: string) => `'${s.replaceAll("'", "''")}'`;

/** Fake Windows calls: "protection" is a byte flip, the User variable is a file. BREAK=1 spoils the read-back. */
const fakeOps = `
$flip = { param([byte[]]$b) [byte[]]($b | ForEach-Object { $_ -bxor 0x5A }) }
$ops = @{
  Protect = $flip
  Unprotect = { param([byte[]]$b) if ($env:BREAK) { throw 'fake unprotect failure' }; & $flip $b }
  Lock = { param($p) Add-Content -LiteralPath $env:LOCKS -Value ((Get-Item -LiteralPath $p).Length) }
  GetUserVar = { if (Test-Path -LiteralPath $env:USERVAR) { Get-Content -LiteralPath $env:USERVAR -Raw } }
  SetUserVar = { param($v) Set-Content -LiteralPath $env:USERVAR -Value $v -NoNewline }
  RemoveUserVar = { [System.IO.File]::Delete($env:USERVAR) }
}
`;

function host() {
  const dir = tmp();
  const userVar = path.join(dir, "uservar");
  const keyFile = path.join(dir, "store.key.dpapi");
  const locks = path.join(dir, "locks");
  const made = key();
  const move = (flags = "", env: Record<string, string> = {}) => {
    const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command",
      `$ErrorActionPreference = 'Stop'; ${fakeOps}; & ${q(path.join(deploy, "Move-StoreKey.ps1"))} -KeyFile ${q(keyFile)} -Ops $ops ${flags}`],
      { env: { ...process.env, USERVAR: userVar, LOCKS: locks, ...env }, encoding: "utf8" });
    assert.ok(!(r.stdout + r.stderr).includes(made), "the key was printed");
    return { ok: r.status === 0, out: r.stdout + r.stderr };
  };
  return { dir, userVar, keyFile, locks, made, move, setVar: (v = made) => fs.writeFileSync(userVar, v) };
}

test("move: preview changes nothing; -Execute writes a locked file and removes the variable", { skip: noPwsh }, () => {
  const h = host();
  h.setVar();
  assert.match(h.move().out, /Preview/);
  assert.ok(fs.existsSync(h.userVar) && !fs.existsSync(h.keyFile));
  assert.ok(h.move("-Execute").ok);
  assert.ok(!fs.existsSync(h.userVar));
  assert.ok(!fs.readFileSync(h.keyFile, "utf8").includes(h.made));
  assert.equal(fs.readFileSync(h.locks, "utf8").trim(), "0", "access list set while the file was still empty");
  assert.match(h.move("-Execute").out, /Already moved/);
});

test("move: a failed read-back keeps the variable and removes the file", { skip: noPwsh }, () => {
  const h = host();
  h.setVar();
  const r = h.move("-Execute", { BREAK: "1" });
  assert.ok(!r.ok);
  assert.match(r.out, /Read-back failed/);
  assert.equal(fs.readFileSync(h.userVar, "utf8"), h.made);
  assert.deepEqual(fs.readdirSync(h.dir).filter((f) => f.startsWith("store.key")), []);
});

test("move and undo never overwrite a different key", { skip: noPwsh }, () => {
  const h = host();
  h.setVar();
  assert.ok(h.move("-Execute").ok);
  const other = key();
  h.setVar(other);
  const before = fs.readFileSync(h.keyFile);
  for (const flags of ["-Execute", "-Undo -Execute"]) assert.ok(!h.move(flags).ok);
  assert.equal(fs.readFileSync(h.userVar, "utf8"), other);
  assert.deepEqual(fs.readFileSync(h.keyFile), before);
});

test("undo: preview changes nothing; -Execute restores the variable and deletes the file; missing file is refused", { skip: noPwsh }, () => {
  const h = host();
  const none = h.move("-Execute");
  assert.ok(!none.ok);
  assert.match(none.out, /Nothing to move/);
  assert.match(h.move("-Undo -Execute").out, /Nothing to restore from/);
  h.setVar();
  h.move("-Execute");
  assert.match(h.move("-Undo").out, /Preview/);
  assert.ok(fs.existsSync(h.keyFile) && !fs.existsSync(h.userVar));
  assert.ok(h.move("-Undo -Execute").ok);
  assert.equal(fs.readFileSync(h.userVar, "utf8"), h.made);
  assert.ok(!fs.existsSync(h.keyFile));
});

// Runs the real Start-Connector.ps1. tailscale is a shell stub, so this one is skipped on Windows.
const noStart = noPwsh || (process.platform === "win32" ? "uses a shell stub for tailscale" : false);
test("start script: node gets the key from the file, else from the variable", { skip: noStart }, () => {
  const h = host();
  h.setVar();
  h.move("-Execute");
  const bin = path.join(h.dir, "bin");
  fs.mkdirSync(path.join(h.dir, "repo", "dist"), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "tailscale"), "#!/bin/sh\nenv | grep -c '^MULTI_GOOGLE_STORE_KEY=' >> \"$TS_SAW\"\nexit 0\n", { mode: 0o755 });
  const seen = path.join(h.dir, "seen");
  fs.writeFileSync(path.join(h.dir, "repo", "dist", "index.js"), `require("fs").writeFileSync(process.env.SEEN, process.env.MULTI_GOOGLE_STORE_KEY ?? "none");`);
  const start = (env: Record<string, string>) => {
    fs.rmSync(seen, { force: true });
    const base: NodeJS.ProcessEnv = { ...process.env };
    delete base.MULTI_GOOGLE_STORE_KEY;
    spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command",
      `function Get-NetTCPConnection {}; ${fakeOps}; & ${q(path.join(deploy, "Start-Connector.ps1"))} -RepoPath ${q(path.join(h.dir, "repo"))} -StoreKeyOps $ops`],
      { env: { ...base, PATH: `${bin}${path.delimiter}${process.env.PATH}`, USERPROFILE: h.dir,
          MULTI_GOOGLE_STORE: path.join(h.dir, "store.enc"), SEEN: seen, TS_SAW: path.join(h.dir, "ts"), ...env }, encoding: "utf8" });
    const log = fs.readFileSync(path.join(h.dir, ".config", "multi-google-mcp", "connector.log"), "utf8");
    assert.ok(!log.includes(h.made));
    return fs.readFileSync(seen, "utf8");
  };
  assert.equal(start({}), h.made, "file present, variable absent");
  assert.match(fs.readFileSync(path.join(h.dir, "ts"), "utf8"), /^0\n/);
  const fallback = key();
  assert.equal(start({ MULTI_GOOGLE_STORE_KEY: fallback, BREAK: "1" }), fallback, "unreadable file");
  fs.rmSync(h.keyFile);
  assert.equal(start({ MULTI_GOOGLE_STORE_KEY: fallback }), fallback, "no file");
  assert.equal(start({}), "none", "no file, no variable");
});

test("store CLI and server open with the key file when the variable is absent; keygen leaves a moved key alone", () => {
  const file = path.join(tmp(), "store.enc");
  const made = key();
  const asked: string[] = [];
  const read = (f: string) => { asked.push(f); return made; };
  EncryptedStore.open(file, {}, read).save();
  assert.deepEqual(asked, [storeKeyFile(file)]);
  EncryptedStore.open(file, { MULTI_GOOGLE_STORE_KEY: made }, () => assert.fail("the variable wins"));
  assert.throws(() => EncryptedStore.open(file, {}, () => undefined), /not set/);

  fs.writeFileSync(storeKeyFile(file), "x");
  const lines: string[] = [];
  const log = console.log;
  console.log = (m: string) => void lines.push(m);
  try { keygen(true, file); } finally { console.log = log; }
  assert.match(lines.join(), /Move-StoreKey\.ps1 -Undo/);
});
