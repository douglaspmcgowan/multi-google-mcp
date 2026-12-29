/** Loaded into the server process by as-a-user.test.ts: every Google request goes to the test's fake Google instead. */
import { OAuth2Client } from "google-auth-library";

const Gaxios: any = (new OAuth2Client().transporter as any).constructor;
const original = Gaxios.prototype._defaultAdapter;
Gaxios.prototype._defaultAdapter = function (config: any) {
  const toFake = (url: string | URL, init: any) => {
    const u = new URL(String(url));
    const headers = new Headers(init?.headers);
    headers.set("x-fake-host", u.host);
    return fetch(`${process.env.FAKE_GOOGLE}${u.pathname}${u.search}`, { method: init?.method, body: init?.body, signal: init?.signal, headers });
  };
  return original.call(this, { ...config, fetchImplementation: toFake });
};
