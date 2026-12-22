import { describe, expect, it } from "vitest";
import {
  hostKeyFileOf,
  hostKeyLabelOf,
  lockDownBlock,
  suggestedLine,
} from "../src/dashboard/bastion.js";

/**
 * **What the database form builds for a bastion**  — the
 * `authorized_keys` line from the typed database host and port, the optional `sshd_config` block, the
 * file a host key is checked against, and how a Connection's page tells a tunnelled route. Expected
 * values are the spec's text, typed out.
 */

const KEY = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAACAQC0 moat8-data-vault@moat8.example";

describe("the bastion's lines", () => {
  it("suggests the spec's line for a named database host", () => {
    expect(suggestedLine(KEY, "db.internal.example", 5432)).toBe(
      `restrict,port-forwarding,permitopen="db.internal.example:5432",command="/bin/false" ${KEY}`,
    );
  });

  it("writes an IPv6 database host in brackets, as OpenSSH reads it", () => {
    expect(suggestedLine(KEY, "2001:db8::10", 5432)).toBe(
      `restrict,port-forwarding,permitopen="[2001:db8::10]:5432",command="/bin/false" ${KEY}`,
    );
  });

  it("keeps the typed host verbatim — permitopen is an exact string match", () => {
    expect(suggestedLine(KEY, "DB.Internal.Example", 6432)).toContain('permitopen="DB.Internal.Example:6432"');
  });

  it("builds the lock-down block for the bastion's user and the database", () => {
    expect(lockDownBlock("moat8", "db.internal.example", 5432)).toBe(
      [
        "Match User moat8",
        "    AllowTcpForwarding local",
        "    PermitOpen db.internal.example:5432",
        "    PermitTTY no",
        "    ForceCommand /bin/false",
        "    ClientAliveInterval 15",
        "    ClientAliveCountMax 3",
      ].join("\n"),
    );
    expect(lockDownBlock("moat8", "2001:db8::10", 5432)).toContain("    PermitOpen [2001:db8::10]:5432");
  });

  it("names the file a host key is checked against, after its type", () => {
    expect(hostKeyFileOf("ssh-ed25519")).toBe("/etc/ssh/ssh_host_ed25519_key.pub");
    expect(hostKeyFileOf("ecdsa-sha2-nistp256")).toBe("/etc/ssh/ssh_host_ecdsa_key.pub");
    expect(hostKeyFileOf("ssh-rsa")).toBe("/etc/ssh/ssh_host_rsa_key.pub");
    expect(hostKeyLabelOf("ssh-ed25519")).toBe("ED25519");
    expect(hostKeyLabelOf("ecdsa-sha2-nistp384")).toBe("ECDSA");
    expect(hostKeyLabelOf("ssh-rsa")).toBe("RSA");
  });

  it("falls back to a glob and the type itself for a key type it does not know", () => {
    expect(hostKeyFileOf("sk-ssh-ed25519@openssh.com")).toBe("/etc/ssh/ssh_host_*_key.pub");
    expect(hostKeyLabelOf("sk-ssh-ed25519@openssh.com")).toBe("sk-ssh-ed25519@openssh.com");
  });
});
