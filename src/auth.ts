import crypto from "node:crypto";
import { CodeChallengeMethod, OAuth2Client, type Credentials, type gaxios } from "google-auth-library";
import http from "http";
import { URL } from "url";
import open from "open";
import {
  errorReason,
  loadConfig,
  saveConfig,
  updateConfig,
  SCOPES,
  REDIRECT_URI,
  shortScopeName,
  type AccountTokens,
} from "./config.js";
import { httpStatus } from "./scopes.js";

export const AUTH_PORT = 3847;
export const START_URL = `http://localhost:${AUTH_PORT}/start`;

export interface OAuthFlowOptions {
  /** Scopes to request; default is the full write list. */
  scopes?: string[];
  /** Never open a browser and never print the authorization URL; serve GET /start instead. */
  noOpen?: boolean;
  /** Print the sign-in URL and read the failed redirect URL from hidden stdin (phone sign-in). */
  paste?: boolean;
  loginHint?: string;
  /** Give up after this many seconds (default 300). */
  timeoutSeconds?: number;
}

export interface PkceSession {
  state: string;
  codeVerifier: string;
  codeChallenge: string;
}

/** Fresh cryptographic state and PKCE (S256) pair for one OAuth authorization flow. */
export function createPkceSession(): PkceSession {
  const state = crypto.randomBytes(32).toString("base64url");
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  return { state, codeVerifier, codeChallenge };
}

function timingSafeEqualString(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function redactSecrets(message: string, secrets: string[]): string {
  let out = message;
  for (const s of secrets) {
    if (!s) continue;
    out = out.split(s).join("[redacted]");
    const enc = encodeURIComponent(s);
    if (enc !== s) out = out.split(enc).join("[redacted]");
  }
  return out;
}

/**
 * How long one Google request may take. Without a limit an unanswered call hangs
 * the MCP request for good. `streamBodyMs` applies when the request body is a
 * stream (uploads).
 */
export const requestTimeouts = { ms: 60_000, streamBodyMs: 30 * 60_000 };

const isStream = (v: unknown) => typeof (v as { pipe?: unknown } | undefined)?.pipe === "function";

/**
 * Ends every request this client makes (token refresh included) when Google does
 * not answer in time. The timer stops once the request resolves, so a streamed
 * download that has started is never cut.
 */
function limitRequestTime(client: OAuth2Client): void {
  client.transporter.defaults.adapter = async (opts, next) => {
    const ms = isStream(opts.data) || isStream(opts.body) ? requestTimeouts.streamBodyMs : requestTimeouts.ms;
    const abort = new AbortController();
    const timer = setTimeout(
      () => abort.abort(new Error(`Google did not answer within ${Math.round(ms / 1000)} s. A change may still have been applied; check before repeating it.`)),
      ms
    );
    opts.signal = opts.signal ? AbortSignal.any([opts.signal, abort.signal]) : abort.signal;
    try {
      return await next(opts);
    } catch (error) {
      // The fetch reports only "aborted"; say why.
      throw abort.signal.aborted ? abort.signal.reason : error;
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createOAuth2Client(clientId: string, clientSecret: string) {
  return new OAuth2Client(clientId, clientSecret, REDIRECT_URI);
}

interface Renewal {
  tokens: Credentials;
  res: gaxios.GaxiosResponse | null;
}

/** Renewals in flight, one per refresh token, shared by every client in this process. */
const renewals = new Map<string, Promise<Renewal>>();

/**
 * One account's client. It repeats a call Google refused (401, or 403) after renewing the token,
 * even when the stored expiry says the token is still good; it makes one renewal request however
 * many calls need one at once; and a stream upload it cannot repeat ends with a message to run it again.
 */
class AccountClient extends OAuth2Client {
  constructor(clientId: string, clientSecret: string, private readonly account: string) {
    super({ clientId, clientSecret, redirectUri: REDIRECT_URI, forceRefreshOnFailure: true });
  }

  protected override refreshToken(refreshToken?: string | null): Promise<Renewal> {
    if (!refreshToken) return super.refreshToken(refreshToken);
    let renewal = renewals.get(refreshToken);
    if (!renewal) {
      renewal = super.refreshToken(refreshToken).finally(() => renewals.delete(refreshToken));
      renewals.set(refreshToken, renewal);
    }
    return renewal.then(({ tokens, res }) => ({ tokens: { ...tokens }, res }));
  }

  protected override async requestAsync<T>(opts: gaxios.GaxiosOptions, reAuthRetried = false): Promise<gaxios.GaxiosResponse<T>> {
    if (reAuthRetried || !isStream(opts.data)) return super.requestAsync<T>(opts, reAuthRetried);
    try {
      return await super.requestAsync<T>(opts, true); // true: never resend a stream that was already read
    } catch (error) {
      if (httpStatus(error) !== 401 || !this.credentials.refresh_token) throw error;
      await this.refreshAccessToken(); // saved by the "tokens" listener
      throw new Error(`The sign-in for account "${this.account}" had expired and was renewed. Nothing was uploaded. Run it again.`);
    }
  }
}

/**
 * Saves a renewed token into its own account, and only while that account still holds the
 * refresh token the renewal used: a sign-in made meanwhile is never overwritten. A failed save is
 * reported on stderr and the call goes on with the renewed token it has.
 */
function saveRenewedTokens(account: string, refreshToken: string | null | undefined, renewed: Credentials): void {
  try {
    updateConfig((config) => {
      const stored = config.accounts[account];
      if (stored && stored.refresh_token === refreshToken) config.accounts[account] = { ...stored, ...renewed } as AccountTokens;
    });
  } catch (error) {
    console.error(`multi-google: could not save the renewed sign-in for account "${account}" (${errorReason(error)}); the call goes on, and the next one renews again.`);
  }
}

export function getAuthenticatedClient(accountName: string) {
  const config = loadConfig();
  if (!config.clientId || !config.clientSecret) {
    throw new Error("Google OAuth credentials not configured. Run: npm run setup");
  }
  const tokens = config.accounts[accountName];
  if (!tokens) {
    throw new Error(
      `Account "${accountName}" not found. Available: ${Object.keys(config.accounts).join(", ") || "none"}`
    );
  }
  const client = new AccountClient(config.clientId, config.clientSecret, accountName);
  client.setCredentials(tokens);
  limitRequestTime(client);
  client.on("tokens", (renewed) => saveRenewedTokens(accountName, tokens.refresh_token, renewed));
  return client;
}

/**
 * The Google authorization URL. Offline access with a forced consent screen so
 * a refresh token comes back; include_granted_scopes is deliberately absent, so
 * a read-only grant never inherits scopes an earlier consent gave. Pure.
 */
export function buildAuthUrl(
  client: Pick<OAuth2Client, "generateAuthUrl">,
  opts: { scopes: string[]; loginHint?: string; state?: string; codeChallenge?: string }
): string {
  return client.generateAuthUrl({
    access_type: "offline",
    scope: opts.scopes,
    prompt: "consent", // force consent to always get refresh_token
    ...(opts.loginHint ? { login_hint: opts.loginHint } : {}),
    ...(opts.state ? { state: opts.state } : {}),
    ...(opts.codeChallenge
      ? { code_challenge: opts.codeChallenge, code_challenge_method: CodeChallengeMethod.S256 }
      : {}),
  });
}

/**
 * Validates a redirect URL from Google against REDIRECT_URI and the expected
 * state (timing-safe), then returns the authorization code. Never echoes the
 * pasted URL, state, or code in error messages. Pure.
 */
export function parseOAuthCallback(input: string, expectedState: string): string {
  const raw = input.trim();
  if (!raw) {
    throw new Error("No callback URL provided.");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid callback URL. Paste the full redirect address starting with ${REDIRECT_URI}`);
  }
  const expected = new URL(REDIRECT_URI);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
    throw new Error(`Callback URL does not match ${REDIRECT_URI}.`);
  }
  const state = url.searchParams.get("state");
  if (!state || !expectedState || !timingSafeEqualString(state, expectedState)) {
    throw new Error("OAuth state mismatch or missing state. Refusing authorization code.");
  }
  const error = url.searchParams.get("error");
  if (error) {
    const safeError = /^[a-z0-9_.-]{1,64}$/i.test(error) ? error : "unknown";
    throw new Error(`OAuth error: ${safeError}`);
  }
  const code = url.searchParams.get("code");
  if (!code || !code.trim()) {
    throw new Error("No authorization code received.");
  }
  return code;
}

async function exchangeAuthCode(opts: {
  client: Pick<OAuth2Client, "getToken">;
  code: string;
  codeVerifier: string;
  callbackUrl: string;
}): Promise<AccountTokens> {
  try {
    const { tokens } = await opts.client.getToken({
      code: opts.code,
      codeVerifier: opts.codeVerifier,
      redirect_uri: REDIRECT_URI,
    });
    return tokens as AccountTokens;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecrets(msg, [opts.callbackUrl, opts.code, opts.codeVerifier]));
  }
}

/**
 * Verifies callbackUrl against expectedState and exchanges its one-time code
 * using the PKCE codeVerifier. Redacts callbackUrl, code, and verifier from errors.
 */
export async function exchangeCallbackUrl(opts: {
  client: Pick<OAuth2Client, "getToken">;
  callbackUrl: string;
  expectedState: string;
  codeVerifier: string;
}): Promise<AccountTokens> {
  const code = parseOAuthCallback(opts.callbackUrl, opts.expectedState);
  return exchangeAuthCode({
    client: opts.client,
    code,
    codeVerifier: opts.codeVerifier,
    callbackUrl: opts.callbackUrl,
  });
}

export interface SecretReadStream extends NodeJS.ReadableStream {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
}

/**
 * Reads one line from input without echoing it to output (raw mode on a TTY,
 * quiet line read on a pipe). Never logs or includes the received value in errors.
 */
export function readSecretLine(opts: {
  prompt: string;
  input?: SecretReadStream;
  output?: { write: (chunk: string) => unknown };
  signal?: AbortSignal;
}): Promise<string> {
  const input: SecretReadStream = opts.input ?? process.stdin;
  const output = opts.output ?? process.stderr;
  const useRaw = Boolean(input.isTTY && typeof input.setRawMode === "function");

  if (opts.signal?.aborted) {
    const reason = opts.signal.reason;
    return Promise.reject(reason instanceof Error ? reason : new Error("Cancelled."));
  }

  output.write(opts.prompt);

  return new Promise((resolve, reject) => {
    let buf = "";
    let settled = false;

    const cleanup = () => {
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.removeListener("error", onError);
      opts.signal?.removeEventListener("abort", onAbort);
      if (useRaw) {
        try {
          input.setRawMode?.(false);
        } catch {
          /* stream already closed */
        }
      }
      input.pause?.();
    };

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (useRaw) output.write("\n");
      if (err) reject(err);
      else resolve(buf);
    };

    const onAbort = () => {
      const reason = opts.signal?.reason;
      finish(reason instanceof Error ? reason : new Error("Cancelled."));
    };

    const onError = (err: Error) => finish(err);
    const onEnd = () => finish();

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (!useRaw) {
        const nl = text.search(/[\r\n]/);
        if (nl !== -1) {
          buf += text.slice(0, nl);
          finish();
        } else {
          buf += text;
        }
        return;
      }
      // Strip CSI escape sequences (including bracketed paste markers) in raw mode.
      const cleaned = text.replace(/\x1b\[[0-9;?]*[A-Za-z~]/g, "");
      for (const ch of cleaned) {
        if (ch === "\r" || ch === "\n") {
          finish();
          return;
        }
        if (ch === "\u0003") {
          finish(new Error("Cancelled."));
          return;
        }
        if (ch === "\u0004") {
          if (!buf) finish(new Error("Cancelled."));
          else finish();
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          buf = buf.slice(0, -1);
          continue;
        }
        if (ch >= " ") {
          buf += ch;
        }
      }
    };

    if (useRaw) {
      input.setRawMode?.(true);
    }
    input.on("data", onData);
    input.on("end", onEnd);
    input.on("error", onError);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    input.resume?.();
  });
}

export interface AuthRoute {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

/**
 * Routes the pre-callback requests. With noOpen, GET /start redirects to the
 * authorization URL, so an agent-driven browser can be pointed at a fixed
 * localhost address and the URL itself never reaches the terminal. Pure.
 * Returns undefined for /callback, which the flow handles itself.
 */
export function routeAuthRequest(pathname: string, authUrl: string, noOpen: boolean): AuthRoute | undefined {
  if (pathname === "/callback") return undefined;
  if (noOpen && pathname === "/start") return { status: 302, headers: { Location: authUrl } };
  return { status: 404, body: "Not found" };
}

/** What the CLI says when the callback server is listening. With noOpen it never contains the URL. */
export function announceFlowStart(opts: {
  authUrl: string;
  noOpen: boolean;
  log: (line: string) => void;
  opener: (url: string) => unknown;
}): void {
  if (opts.noOpen) {
    opts.log(`\n  Visit ${START_URL}\n`);
    return;
  }
  opts.log(`\n  Opening browser for Google sign-in...\n`);
  opts.log(`  If the browser doesn't open, visit this URL:\n`);
  opts.log(`  ${opts.authUrl}\n`);
  opts.opener(opts.authUrl);
}

/** Short names of the scopes Google reports a token as granted. */
export function grantedShortNames(scope: string | undefined | null): string[] {
  return (scope ?? "").trim().split(/\s+/).filter(Boolean).map(shortScopeName);
}

async function runPasteOAuthFlow(
  accountLabel: string,
  client: OAuth2Client,
  authUrl: string,
  pkce: PkceSession,
  timeoutSeconds: number
): Promise<string[]> {
  console.log(`\n  Open this URL on your phone (or another device) to sign in:\n`);
  console.log(`  ${authUrl}\n`);
  console.log(`  After signing in, the browser will fail to open ${REDIRECT_URI}.`);
  console.log(`  Copy that full address from the browser's address bar.`);
  console.log(`  Never paste it into chat, a command line, or a logged transcript.\n`);

  const abort = new AbortController();
  const timer = setTimeout(
    () => abort.abort(new Error(`OAuth flow timed out after ${timeoutSeconds} seconds`)),
    timeoutSeconds * 1000
  );
  try {
    const callbackUrl = await readSecretLine({
      prompt: "  Paste the failed redirect URL (input hidden), then press Enter: ",
      signal: abort.signal,
    });
    const tokens = await exchangeCallbackUrl({
      client,
      callbackUrl,
      expectedState: pkce.state,
      codeVerifier: pkce.codeVerifier,
    });
    const current = loadConfig();
    current.accounts[accountLabel] = tokens;
    saveConfig(current);
    return grantedShortNames(tokens.scope);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs the OAuth flow with state + PKCE (S256): either opens a local browser
 * (or serves /start) and catches the localhost callback, or in paste mode prints
 * the sign-in URL and reads the failed redirect URL from hidden stdin without
 * binding any port. Resolves with the short names of the scopes actually granted.
 */
export async function runOAuthFlow(accountLabel: string, options: OAuthFlowOptions = {}): Promise<string[]> {
  const config = loadConfig();
  const client = createOAuth2Client(config.clientId, config.clientSecret);
  const noOpen = options.noOpen === true;
  const paste = options.paste === true;
  const timeoutSeconds = options.timeoutSeconds ?? 300;

  if (paste && noOpen) {
    throw new Error("--paste cannot be combined with --no-open (a phone cannot reach http://localhost:3847/start).");
  }

  const pkce = createPkceSession();
  const authUrl = buildAuthUrl(client, {
    scopes: options.scopes ?? SCOPES,
    loginHint: options.loginHint,
    state: pkce.state,
    codeChallenge: pkce.codeChallenge,
  });

  if (paste) {
    return runPasteOAuthFlow(accountLabel, client, authUrl, pkce, timeoutSeconds);
  }

  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url!, `http://localhost:${AUTH_PORT}`);
        const route = routeAuthRequest(url.pathname, authUrl, noOpen);
        if (route) {
          res.writeHead(route.status, route.headers);
          res.end(route.body);
          return;
        }

        const callbackUrl = url.toString();
        let code: string;
        try {
          code = parseOAuthCallback(callbackUrl, pkce.state);
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Invalid callback";
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end(msg);
          server.close();
          reject(err);
          return;
        }

        const tokens = await exchangeAuthCode({
          client,
          code,
          codeVerifier: pkce.codeVerifier,
          callbackUrl,
        });
        const current = loadConfig();
        current.accounts[accountLabel] = tokens;
        saveConfig(current);

        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`
          <html><body style="font-family: system-ui; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0;">
            <div style="text-align: center;">
              <h1>Account "${accountLabel}" connected</h1>
              <p>You can close this tab and return to your terminal.</p>
            </div>
          </body></html>
        `);

        server.close();
        resolve(grantedShortNames(tokens.scope));
      } catch (err) {
        res.writeHead(500);
        res.end("Internal error");
        server.close();
        reject(err);
      }
    });

    server.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        reject(
          new Error(
            `Port ${AUTH_PORT} is already in use. Close whatever is using it and try again.\n` +
            `  To find it: lsof -i :${AUTH_PORT}`
          )
        );
      } else {
        reject(err);
      }
    });

    server.listen(AUTH_PORT, () => {
      announceFlowStart({ authUrl, noOpen, log: (l) => console.log(l), opener: open });
    });

    const timer = setTimeout(() => {
      server.close();
      reject(new Error(`OAuth flow timed out after ${timeoutSeconds} seconds`));
    }, timeoutSeconds * 1000);
    server.on("close", () => clearTimeout(timer));
  });
}
