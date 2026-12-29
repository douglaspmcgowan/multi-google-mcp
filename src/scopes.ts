import path from "node:path";
import { DEFAULT_CONFIG_FILE, READONLY_CONFIG_FILE, getConfigPath, hasConfigBackend, loadConfig } from "./config.js";

const PREFIX = "https://www.googleapis.com/auth/";

/** The config a sign-in has to write: where it is and whether its grants are read-only. */
export interface ConfigTarget {
  configPath: string;
  readOnly: boolean;
}

function currentTarget(): ConfigTarget {
  let readOnly = false;
  try {
    readOnly = loadConfig().readOnly === true;
  } catch {
    // An unreadable config is reported by the call itself.
  }
  // The connector's sign-ins are in its store; a sign-in on the normal file of the same kind is copied there (setup.ts, finishSignIn).
  if (hasConfigBackend()) return { configPath: readOnly ? READONLY_CONFIG_FILE : DEFAULT_CONFIG_FILE, readOnly };
  return { configPath: getConfigPath(), readOnly };
}

/** One word or path as PowerShell reads it: bare when plain, else single-quoted. */
const ps = (v: string) => (/^\w[\w.-]*$/.test(v) ? v : `'${v.replace(/'/g, "''")}'`);

/**
 * The one command that signs one account in again and overwrites its stored token. It runs from any
 * directory and writes the config the server reads: `--read-only` and `--config` appear only when
 * that config is read-only or is not the file the command would use anyway. Never carries a secret.
 */
export function reauthCommand(account: string, where: ConfigTarget = currentTarget()): string {
  const same = (a: string, b: string) => path.resolve(a) === path.resolve(b);
  const flags = [
    // setup refuses --read-only against the normal config.json; a read-only config there already selects the scopes
    where.readOnly && !same(where.configPath, DEFAULT_CONFIG_FILE) ? "--read-only" : "",
    same(where.configPath, where.readOnly ? READONLY_CONFIG_FILE : DEFAULT_CONFIG_FILE) ? "" : `--config ${ps(where.configPath)}`,
  ].filter(Boolean);
  return [`cd "$env:USERPROFILE\\multi-google-mcp"; npm run add-account -- --account ${ps(account)}`, ...flags].join(" ");
}

/** The HTTP status an error carries, if any. */
export function httpStatus(error: unknown): number | undefined {
  const e = error as { status?: unknown; code?: unknown; response?: { status?: unknown } } | undefined;
  return [e?.status, e?.response?.status, e?.code].map(Number).find((n) => n >= 100 && n < 600);
}

/**
 * True when Google's answer means this account has to sign in again: it would not renew the saved
 * token (invalid_grant, which includes a Workspace re-sign-in demand), there is no refresh token to
 * renew it with, or it still answers 401 to a renewed one. A wrong OAuth client (invalid_client) is
 * not cured by signing in.
 */
export function needsSignIn(error: unknown): boolean {
  const message = (error as { message?: string } | undefined)?.message ?? String(error);
  if (/invalid_client/.test(message)) return false;
  return /invalid_grant|Token has been expired|No refresh token is set|No access, refresh token/i.test(message) || httpStatus(error) === 401;
}

/** What a caller is told when `needsSignIn` holds: the account, what Google did, the one step, no restart. */
export function signInMessage(account: string, where?: ConfigTarget): string {
  return (
    `Google refused to renew the sign-in for account "${account}". ` +
    `Run this in PowerShell on the computer that runs the multi-google server, then repeat the request; no restart is needed:\n\n${reauthCommand(account, where)}`
  );
}

export class ScopeError extends Error {
  constructor(account: string, needed: string[]) {
    const names = needed.map((s) => s.replace(PREFIX, "")).join(" or ");
    super(
      `Re-auth needed: account "${account}" was authorized before scope ${names} was added. ` +
        `Run this in PowerShell on the computer that runs the multi-google server: ${reauthCommand(account)}  Then repeat the request; no restart is needed. ` +
        "The Google Cloud project must also have the matching API enabled."
    );
    this.name = "ScopeError";
  }
}

/** Scopes the stored refresh token was granted, or undefined when the config does not say. */
export function grantedScopes(account: string): string[] | undefined {
  const tokens = loadConfig().accounts[account];
  if (!tokens || typeof tokens.scope !== "string" || tokens.scope.trim() === "") return undefined;
  return tokens.scope.trim().split(/\s+/);
}

export type ScopeLookup = (account: string) => string[] | undefined;

/**
 * Throws ScopeError unless the account's token carries at least one of
 * `anyOf`. A token that records no scopes is let through; Google's own 403
 * is then translated by `translateScopeError`.
 */
export function requireScope(account: string, anyOf: string[], lookup: ScopeLookup = grantedScopes): void {
  const granted = lookup(account);
  if (!granted) return;
  if (anyOf.some((scope) => granted.includes(scope))) return;
  throw new ScopeError(account, anyOf);
}

/** Rewrites Google's "insufficient authentication scopes" 403 into the re-auth message. */
export function translateScopeError(error: unknown, account: string, anyOf: string[]): unknown {
  const message = (error as { message?: string })?.message ?? String(error);
  if (/insufficient authentication scopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficientPermissions/i.test(message)) {
    return new ScopeError(account, anyOf);
  }
  return error;
}

export async function withScope<T>(
  account: string,
  anyOf: string[],
  lookup: ScopeLookup,
  run: () => Promise<T>
): Promise<T> {
  requireScope(account, anyOf, lookup);
  try {
    return await run();
  } catch (error) {
    throw translateScopeError(error, account, anyOf);
  }
}

export const SCOPE = {
  drive: `${PREFIX}drive`,
  driveReadonly: `${PREFIX}drive.readonly`,
  gmailModify: `${PREFIX}gmail.modify`,
  gmailReadonly: `${PREFIX}gmail.readonly`,
  calendar: `${PREFIX}calendar`,
  calendarReadonly: `${PREFIX}calendar.readonly`,
  tasks: `${PREFIX}tasks`,
  tasksReadonly: `${PREFIX}tasks.readonly`,
  formsBody: `${PREFIX}forms.body`,
  formsBodyReadonly: `${PREFIX}forms.body.readonly`,
  formsResponses: `${PREFIX}forms.responses.readonly`,
  chatSpaces: `${PREFIX}chat.spaces`,
  chatSpacesReadonly: `${PREFIX}chat.spaces.readonly`,
  chatMessages: `${PREFIX}chat.messages`,
  chatMessagesCreate: `${PREFIX}chat.messages.create`,
  chatMemberships: `${PREFIX}chat.memberships`,
  chatMembershipsReadonly: `${PREFIX}chat.memberships.readonly`,
  chatDelete: `${PREFIX}chat.delete`,
  chatReadState: `${PREFIX}chat.users.readstate`,
  chatReadStateReadonly: `${PREFIX}chat.users.readstate.readonly`,
  chatSpaceSettings: `${PREFIX}chat.users.spacesettings`,
  meetingsSpaceReadonly: `${PREFIX}meetings.space.readonly`,
  directoryReadonly: `${PREFIX}directory.readonly`,
} as const;
