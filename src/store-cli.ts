import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { spawnSync } from "node:child_process";
import { errorReason, getConfigPath, type Config } from "./config.js";
import { EncryptedStore, DEFAULT_STORE_FILE, STORE_KEY_ENV, storeKeyFile } from "./http/store.js";
import { ALLOWED_REDIRECTS, approveClient, clientHasLiveTokens, expirePendingClients, revokeClient } from "./http/provider.js";

/**
 * npm run store:keygen  -- new key into the Windows User environment (never printed).
 * npm run store:migrate -- copy the Google client and tokens from config.json into the encrypted store.
 * npm run clients:list | clients:approve -- <client_id> | clients:revoke -- <client_id>
 *   -- manage connector clients (DCR registrations). Safe while the server runs: every write is a locked
 *      read-modify-write of the store.
 * npm run clients:connect -- <client> [--family] -- prints that client's connect steps, then approves the
 *   pending client it registers. Like approve, it needs the store and its key, so only the host can.
 * No command prints a key, a token or a secret.
 */

/** The encrypted store file: MULTI_GOOGLE_STORE, else the default. */
const storeFileOf = (env: Record<string, string | undefined> = process.env) => env.MULTI_GOOGLE_STORE || DEFAULT_STORE_FILE;

/** One line per registered client: id, status, name, registration time, live-token flag. Never a secret. */
export function listClients(store: EncryptedStore, now: number = Date.now()): string[] {
  return store.update((s) => {
    expirePendingClients(s, now);
    return Object.values(s.clients)
      .sort((a, b) => (a.client_id_issued_at ?? 0) - (b.client_id_issued_at ?? 0))
      .map((c) => {
        const when = (t?: number) => (t ? new Date(t * 1000).toISOString() : "?");
        const status = c.approved_at ? `approved ${when(c.approved_at)}` : "PENDING";
        const name = typeof c.client_name === "string" ? JSON.stringify(c.client_name.slice(0, 60)) : "(no name)";
        const redirect = (c.redirect_uris ?? []).map((u) => { try { return new URL(String(u)).host; } catch { return "?"; } }).join(",");
        return `${c.client_id}  ${status}  registered ${when(c.client_id_issued_at)}  ${name}  -> ${redirect}${clientHasLiveTokens(s, c.client_id, now) ? "  [live tokens]" : ""}`;
      });
  });
}

/** Runs one clients subcommand against the store. Returns the message to print; throws on a bad id. */
export function clientsCommand(store: EncryptedStore, sub: string, id: string | undefined, now: number = Date.now()): string {
  if (sub === "list") {
    const lines = listClients(store, now);
    return lines.length ? lines.join("\n") : "No registered clients.";
  }
  if (!id) throw new Error(`Usage: npm run clients:${sub} -- <client_id>`);
  if (sub === "approve") {
    if (!store.update((s) => approveClient(s, id, now))) throw new Error(`No client ${id}. List them with: npm run clients:list`);
    return `Approved ${id}. Connect again from Claude.`;
  }
  if (sub === "revoke") {
    if (!store.update((s) => revokeClient(s, id))) throw new Error(`No client ${id}.`);
    return `Revoked ${id} and every code and token issued to it.`;
  }
  throw new Error("Usage: store-cli clients list | approve <client_id> | revoke <client_id>");
}

export const CONNECT_CLIENTS = ["claude-code", "claude-ai", "codex", "cursor", "script"] as const;
export type ConnectClient = (typeof CONNECT_CLIENTS)[number];

/** Syntax sources and dates: deploy/README.md, "Connect a client". */
export function connectSteps(client: ConnectClient, url: string, name: string): string {
  const steps: Record<ConnectClient, string[]> = {
    "claude-code": [
      `claude mcp add --transport http --scope user ${name} ${url}`,
      `claude mcp login ${name}    (no local browser: add --no-browser and paste the redirect URL back)`,
    ],
    "claude-ai": [
      `Open https://claude.ai/customize/connectors -> + Add -> Add custom connector, URL ${url}`,
      `Sign-in: OAuth with automatic registration (DCR), not Claude's OAuth client (CIMD). Add, then Connect.`,
      `No approval needed: claude.ai is approved when it registers. Claude Code cloud sessions get the connector too.`,
    ],
    codex: [`codex mcp add ${name} --url ${url}`, `codex mcp login ${name}    (only if add did not start the sign-in; no local browser: add --no-browser)`],
    cursor: [
      `Add to ~/.cursor/mcp.json: {"mcpServers":{"${name}":{"url":"${url}"}}}`,
      `Desktop: connect it in Cursor's MCP settings. CLI: agent mcp login ${name}`,
      `Cursor web and cloud agents, and releases that redirect to cursor://, are refused by this connector.`,
    ],
    script: [
      `Run as a stdio MCP server (does the OAuth and keeps tokens in ~/.mcp-auth): npx -y mcp-remote@0.21.1 ${url}`,
      `To sign in once and list the tools: npx -y -p mcp-remote@0.21.1 mcp-remote-client ${url}`,
    ],
  };
  const lines = steps[client].map((l, i) => `${i + 1}. ${l}`);
  if (client !== "claude-ai") {
    lines.push(`In the browser, "Awaiting approval" is expected: after "Approved" below, reload that page and sign in with an allowed Google account.`);
  }
  return lines.join("\n");
}

/** A registration this recent counts, so connecting first and running the command second works too. */
const JUST_REGISTERED_MS = 10 * 60 * 1000;

/**
 * Waits for the one pending loopback client registered just before or after `start` and approves it.
 * With several it approves none, since it cannot tell which one is the caller's.
 */
export async function approveNewClient(
  store: EncryptedStore,
  { now = Date.now, sleep = () => delay(1000), waitMs = 5 * 60 * 1000 }: { now?: () => number; sleep?: () => Promise<unknown>; waitMs?: number } = {}
): Promise<{ text: string; code: number }> {
  const start = now();
  const since = Math.floor((start - JUST_REGISTERED_MS) / 1000);
  do {
    const found = Object.values(store.data.clients).filter(
      (c) => !c.approved_at && (c.client_id_issued_at ?? 0) >= since && !c.redirect_uris.some((u) => ALLOWED_REDIRECTS.includes(String(u)))
    );
    if (found.length === 1) {
      const c = found[0];
      clientsCommand(store, "approve", c.client_id, now());
      return { text: `Approved ${c.client_id} ${JSON.stringify(String(c.client_name ?? "").slice(0, 60))}. Reload the "Awaiting approval" page, or log in again.`, code: 0 };
    }
    if (found.length > 1) {
      return { text: `${found.length} clients are pending, so none was approved. Approve the id on your "Awaiting approval" page:\n${listClients(store, now()).join("\n")}\nnpm run clients:approve -- <client_id>`, code: 1 };
    }
    await sleep();
  } while (now() - start < waitMs);
  return { text: "No client registered. Start the steps above, then run this command again.", code: 1 };
}

/** `clients connect <client> [--family]`: prints the steps, then approves what that client registers. */
export async function connectCommand(
  args: string[],
  env: Record<string, string | undefined> = process.env,
  print: (text: string) => void = console.log
): Promise<number> {
  const family = args.includes("--family");
  const client = args.find((a) => a !== "--family") as ConnectClient;
  if (!CONNECT_CLIENTS.includes(client)) throw new Error(`Usage: npm run clients:connect -- ${CONNECT_CLIENTS.join("|")} [--family]`);
  const base = (env.MULTI_GOOGLE_PUBLIC_BASE_URL ?? "").trim().replace(/\/+$/, "") || "https://<node>.<tailnet>.ts.net";
  const url = `${base}${family ? "/family" : ""}/mcp`;
  print(connectSteps(client, url, family ? "multi-google-family" : "multi-google"));
  if (client === "claude-ai") return 0;
  const file = family ? path.join(os.homedir(), ".config", "multi-google-mcp-family", "store.enc") : storeFileOf(env);
  if (!fs.existsSync(file)) throw new Error(`No connector store at ${file}. Approval runs on the connector's computer.`);
  print("\nWaiting up to 5 minutes for the client to register. Leave this running and do the steps.");
  const { text, code } = await approveNewClient(EncryptedStore.open(file, env));
  print(text);
  return code;
}

/** Copies client id/secret and accounts from a plaintext config into the store. Returns the account names. */
export function migrateConfig(configFile: string, store: EncryptedStore): string[] {
  if (!fs.existsSync(configFile)) throw new Error(`No config at ${configFile}. Run: npm run setup`);
  const cfg = JSON.parse(fs.readFileSync(configFile, "utf-8"));
  const names = Object.keys(cfg.accounts ?? {});
  store.update((s) => {
    s.google.clientId = cfg.clientId ?? "";
    s.google.clientSecret = cfg.clientSecret ?? "";
    s.google.accounts = { ...s.google.accounts, ...(cfg.accounts ?? {}) };
    if (cfg.readOnly === true) s.google.readOnly = true;
  });
  return names;
}

/**
 * After a sign-in: puts that one account into the connector's encrypted store (MULTI_GOOGLE_STORE or the
 * default file), so the connector has the new token too. Done only when the store holds the same OAuth
 * client, since a refresh token works only with its own. Returns what to tell the user, or undefined when
 * there is no store file.
 */
export function syncAccountToStore(config: Config, account: string, env: Record<string, string | undefined> = process.env): string | undefined {
  const file = storeFileOf(env);
  if (!fs.existsSync(file)) return undefined;
  const migrate = "Run: npm run store:migrate";
  try {
    const store = EncryptedStore.open(file, env);
    // A read-only store takes read-only sign-ins only, and the other way round.
    const readOnly = store.data.google.readOnly === true;
    if (readOnly !== (config.readOnly === true)) {
      return `The connector's encrypted store (${file}) is ${readOnly ? "read-only and this sign-in is not" : "not read-only and this sign-in is"}, so "${account}" was not copied and the connector keeps its own sign-in.`;
    }
    if (store.data.google.clientId !== config.clientId) {
      return `The connector's encrypted store (${file}) holds a different OAuth client, so "${account}" was not copied and the connector still has the old sign-in. ${migrate}`;
    }
    store.update((s) => void (s.google.accounts = { ...s.google.accounts, [account]: config.accounts[account] }));
    return `The connector's encrypted store (${file}) now has account "${account}" too.`;
  } catch (e) {
    return `The connector's encrypted store (${file}) could not be opened (${errorReason(e)}), so the connector still has the old sign-in. ${migrate}`;
  }
}

/** The OAuth client the connector's store holds, or undefined when there is no store or no client in it. */
export function storeClient(env: Record<string, string | undefined> = process.env): Pick<Config, "clientId" | "clientSecret"> | undefined {
  const file = storeFileOf(env);
  if (!fs.existsSync(file)) return undefined;
  const { clientId, clientSecret } = EncryptedStore.open(file, env).data.google;
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

export function keygen(force: boolean, storeFile: string = storeFileOf()): void {
  // The connector prefers the key file, so a new variable beside it would be ignored and confuse the CLI.
  if (fs.existsSync(storeKeyFile(storeFile))) {
    console.log(`The store key is in ${storeKeyFile(storeFile)}. To replace it, first undo the move (deploy/README.md, Store key: Move-StoreKey.ps1 -Undo -Execute).`);
    return;
  }
  const key = crypto.randomBytes(32).toString("base64");
  if (process.platform !== "win32") {
    console.log(
      `Linux/macOS: generate a key and keep it in your secret manager or service environment, never in the repo:\n` +
        `  export ${STORE_KEY_ENV}="$(openssl rand -base64 32)"\n` +
        `Losing the key makes the store unreadable; re-run npm run store:migrate with the new key.`
    );
    return;
  }
  // Check presence through the registry value names only; the value is never read.
  const check = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Item 'HKCU:\\Environment').GetValueNames() -contains '${STORE_KEY_ENV}'`], { encoding: "utf8" });
  if (check.status !== 0) throw new Error("pwsh (PowerShell 7) is required for store:keygen on Windows");
  if (check.stdout.trim() === "True" && !force) {
    console.log(`${STORE_KEY_ENV} already exists in the User environment. A new key orphans the current store; pass --force to replace it, then re-run store:migrate.`);
    return;
  }
  // The key goes over stdin, never on a command line.
  const set = spawnSync(
    "pwsh",
    ["-NoProfile", "-NonInteractive", "-Command", `$k = [Console]::In.ReadLine(); [Environment]::SetEnvironmentVariable('${STORE_KEY_ENV}', $k, 'User')`],
    { input: key + "\n", encoding: "utf8", stdio: ["pipe", "ignore", "inherit"] }
  );
  if (set.status !== 0) throw new Error("Writing the key to the User environment failed");
  console.log(`${STORE_KEY_ENV} written to the Windows User environment. Open a new terminal, then run: npm run store:migrate`);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "keygen") return keygen(rest.includes("--force"));
  if (cmd === "migrate") {
    const file = storeFileOf();
    const names = migrateConfig(getConfigPath(), EncryptedStore.open(file));
    console.log(`Migrated ${names.length} account(s) (${names.join(", ")}) and the OAuth client into ${file}. config.json is unchanged; the stdio server keeps using it.`);
    return;
  }
  if (cmd === "clients" && rest[0] === "connect") {
    process.exitCode = await connectCommand(rest.slice(1));
    return;
  }
  if (cmd === "clients") {
    const file = storeFileOf();
    console.log(clientsCommand(EncryptedStore.open(file), rest[0] ?? "", rest[1]));
    return;
  }
  console.log("Usage: store-cli keygen [--force] | migrate | clients list|approve|revoke [client_id] | clients connect <client> [--family]");
  process.exitCode = 2;
}

if (process.argv[1] && /store-cli\.(ts|js)$/.test(process.argv[1])) {
  main().catch((e: any) => {
    console.error(e?.message ?? String(e));
    process.exit(1);
  });
}
