import { describe, expect, it } from "vitest";
import { DEV_HTTPS_CERT_VAR, DEV_HTTPS_KEY_VAR, devServerOptions } from "../src/routing/local-https.js";

/**
 * Opted into by two variables**.
 *
 * Driven through the one function `vite.config.ts` spreads into `server`, with the filesystem
 * replaced by a map — so what is asserted is exactly what Vite is handed.
 *
 * Assertions spell the host and the variable names out rather than import them: the host is in
 * Fathom's registered redirect URI and the hosts-file line, the names are in `apps/api/README.md`,
 * and a rename that reaches neither should fail here.
 */

const FILES: Record<string, string> = {
  "/certs/cert.pem": "-----BEGIN CERTIFICATE-----\ncert\n-----END CERTIFICATE-----\n",
  "/certs/key.pem": "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----\n",
};

function readFile(path: string): string {
  const contents = FILES[path];
  if (contents === undefined) {
    throw new Error(`ENOENT: no such file or directory, open '${path}'`);
  }
  return contents;
}

describe("the dev server without the variables", () => {
  it("serves plain HTTP on Vite's default host, as before", () => {
    const options = devServerOptions({}, readFile);

    expect(options.https).toBeUndefined();
    expect(options.host).toBeUndefined();
    expect(options.strictPort).toBeUndefined();
  });

  it("reads a blank variable as unset", () => {
    const options = devServerOptions({ [DEV_HTTPS_CERT_VAR]: "", [DEV_HTTPS_KEY_VAR]: "  " }, readFile);

    expect(options.https).toBeUndefined();
  });

  it("still allows the local name", () => {
    expect(devServerOptions({}, readFile).allowedHosts).toEqual(["local.moat8.test"]);
  });
});

describe("the dev server with both variables", () => {
  const env = { [DEV_HTTPS_CERT_VAR]: "/certs/cert.pem", [DEV_HTTPS_KEY_VAR]: "/certs/key.pem" };

  it("serves HTTPS with the certificate and key those files hold", () => {
    const options = devServerOptions(env, readFile);

    expect(options.https).toEqual({ cert: FILES["/certs/cert.pem"], key: FILES["/certs/key.pem"] });
  });

  it("listens on the address the hosts-file line maps the name to", () => {
    expect(devServerOptions(env, readFile).host).toBe("127.0.0.1");
  });

  it("refuses to drift off the port the redirect URI names", () => {
    expect(devServerOptions(env, readFile).strictPort).toBe(true);
  });

  it("allows the local name", () => {
    expect(devServerOptions(env, readFile).allowedHosts).toEqual(["local.moat8.test"]);
  });

  it("names the variable whose file cannot be read", () => {
    expect(() => devServerOptions({ ...env, [DEV_HTTPS_KEY_VAR]: "/certs/missing.pem" }, readFile)).toThrow(
      /MOAT8_DEV_HTTPS_KEY.*\/certs\/missing\.pem.*ENOENT/,
    );
  });
});

describe("the dev server with one variable of the two", () => {
  it("refuses a certificate without a key, naming the missing one", () => {
    expect(() => devServerOptions({ [DEV_HTTPS_CERT_VAR]: "/certs/cert.pem" }, readFile)).toThrow(
      /MOAT8_DEV_HTTPS_KEY/,
    );
  });

  it("refuses a key without a certificate, naming the missing one", () => {
    expect(() => devServerOptions({ [DEV_HTTPS_KEY_VAR]: "/certs/key.pem" }, readFile)).toThrow(
      /MOAT8_DEV_HTTPS_CERT/,
    );
  });
});
