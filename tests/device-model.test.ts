import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { computeDeviceModel, parseMacProductVersion } from "../src/device.ts";

// The macOS product version comes out of SystemVersion.plist rather than a
// `sw_vers` subprocess, so the parser has to hold up against the real file
// layout as well as the shapes a missing or truncated read can produce.
describe("parseMacProductVersion", () => {
  it("reads the version out of a plist", () => {
    const plist = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<plist>",
      "<dict>",
      "\t<key>ProductName</key>",
      "\t<string>macOS</string>",
      "\t<key>ProductVersion</key>",
      "\t<string>26.5</string>",
      "\t<key>ProductBuildVersion</key>",
      "\t<string>25F74</string>",
      "</dict>",
      "</plist>",
    ].join("\n");
    assert.equal(parseMacProductVersion(plist), "26.5");
  });

  it("does not confuse ProductVersion with the neighbouring keys", () => {
    const plist = "<key>ProductBuildVersion</key><string>25F74</string>";
    assert.equal(parseMacProductVersion(plist), undefined);
  });

  it("returns undefined for an empty or unparseable file", () => {
    assert.equal(parseMacProductVersion(""), undefined);
    assert.equal(parseMacProductVersion("<key>ProductVersion</key><string></string>"), undefined);
    assert.equal(parseMacProductVersion("not a plist at all"), undefined);
  });
});

// Mirror the vendored kimi-code identity formatting (oauth/identity.ts
// deviceModel()) per OS so that the X-Msh-Device-Model header reported by this
// provider stays in lockstep. After the adapter rewire the pure function keys on
// os.type() output ("Darwin"/"Windows_NT"/…) and takes os.arch()-style arch
// tokens ("x64"/"arm64"), and Windows reports the full kernel release — the
// three axes on which the device-model string converges to upstream at the pin.

describe("computeDeviceModel", () => {
  it("macOS: prefers explicit macVersion over release", () => {
    assert.equal(
      computeDeviceModel({
        osType: "Darwin",
        release: "23.6.0",
        arch: "arm64",
        macVersion: "15.4.1",
      }),
      "macOS 15.4.1 arm64",
    );
  });

  it("macOS: falls back to release when macVersion missing", () => {
    assert.equal(
      computeDeviceModel({ osType: "Darwin", release: "23.6.0", arch: "arm64" }),
      "macOS 23.6.0 arm64",
    );
  });

  it("macOS: keeps version when arch is missing", () => {
    assert.equal(
      computeDeviceModel({
        osType: "Darwin",
        release: "23.6.0",
        arch: "",
        macVersion: "15.4.1",
      }),
      "macOS 15.4.1",
    );
  });

  it("Windows: reports the full kernel release (converged to upstream)", () => {
    assert.equal(
      computeDeviceModel({ osType: "Windows_NT", release: "10.0.26100", arch: "x64" }),
      "Windows 10.0.26100 x64",
    );
    assert.equal(
      computeDeviceModel({ osType: "Windows_NT", release: "10.0.19045", arch: "x64" }),
      "Windows 10.0.19045 x64",
    );
  });

  it("Windows: keeps release when arch is missing", () => {
    assert.equal(
      computeDeviceModel({ osType: "Windows_NT", release: "10.0.19045", arch: "" }),
      "Windows 10.0.19045",
    );
  });

  it("Linux: uses the os.type() name verbatim", () => {
    assert.equal(
      computeDeviceModel({ osType: "Linux", release: "6.8.0-generic", arch: "x64" }),
      "Linux 6.8.0-generic x64",
    );
  });

  it("FreeBSD/OpenBSD/SunOS/AIX: os.type() names pass through verbatim", () => {
    assert.equal(
      computeDeviceModel({ osType: "FreeBSD", release: "14.0", arch: "x64" }),
      "FreeBSD 14.0 x64",
    );
    assert.equal(
      computeDeviceModel({ osType: "OpenBSD", release: "7.4", arch: "x64" }),
      "OpenBSD 7.4 x64",
    );
    assert.equal(
      computeDeviceModel({ osType: "SunOS", release: "5.11", arch: "x64" }),
      "SunOS 5.11 x64",
    );
    assert.equal(
      computeDeviceModel({ osType: "AIX", release: "7.3", arch: "ppc64" }),
      "AIX 7.3 ppc64",
    );
  });

  it("arch source is os.arch()-style (x64), not os.machine() (x86_64)", () => {
    // CI-invisible axis: on an ARM Mac both os.arch() and os.machine() yield
    // "arm64", so only an explicit injected x64 case pins that the wire arch
    // token is the os.arch() dialect an Intel/Linux host would emit.
    assert.equal(
      computeDeviceModel({ osType: "Darwin", release: "23.6.0", arch: "x64", macVersion: "14.5" }),
      "macOS 14.5 x64",
    );
    assert.equal(
      computeDeviceModel({ osType: "Linux", release: "6.8.0", arch: "x64" }),
      "Linux 6.8.0 x64",
    );
  });

  it("unknown os.type(): passes through verbatim", () => {
    assert.equal(
      computeDeviceModel({ osType: "Haiku", release: "1.0", arch: "x64" }),
      "Haiku 1.0 x64",
    );
  });

  it("empty release on non-darwin: omits release segment", () => {
    assert.equal(computeDeviceModel({ osType: "Linux", release: "", arch: "x64" }), "Linux x64");
  });

  it("empty arch on non-darwin: keeps release segment", () => {
    assert.equal(
      computeDeviceModel({ osType: "Linux", release: "6.8.0", arch: "" }),
      "Linux 6.8.0",
    );
  });
});

// Plan D5: "device ID lazy, UUID, 0o700/0o600". The file is shared with a real
// kimi-code install, so a mint that diverges from upstream's randomUUID() is
// wire-visible (X-Msh-Device-Id) and can hand the official CLI a malformed id.
// The adapter now resolves the home lazily and delegates the mint to the
// vendored createKimiDeviceId, but device.ts still memoizes the id in a
// module-level slot the first time any header is built — so the mint has to be
// exercised in a subprocess with its own KIMI_CODE_HOME, or an earlier
// in-process getCommonHeaders() (e.g. from headers.test.ts) would have already
// minted into the real ~/.kimi-code and made the 0o700 assertion vacuous.
describe("device id minting (plan D5)", () => {
  const deviceModuleUrl = pathToFileURL(join(import.meta.dirname, "..", "src", "device.ts")).href;

  function mintInFreshHome(): { home: string; deviceId: string } {
    // The home itself must NOT exist yet: mkdirSync's mode is ignored for an
    // existing directory, so pre-creating it would make the 0o700 assertion
    // vacuous. mkdtemp only makes the parent.
    const home = join(mkdtempSync(join(tmpdir(), "kimi-device-id-")), "home");
    const script = `
      const { getKimiProviderHeaders } = await import(${JSON.stringify(deviceModuleUrl)});
      const headers = getKimiProviderHeaders({ identityMode: "kimi-code-compatible" });
      process.stdout.write(headers["X-Msh-Device-Id"] ?? "");
    `;
    const deviceId = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf-8",
      env: { ...process.env, KIMI_CODE_HOME: home },
    });
    return { home, deviceId };
  }

  it("mints a UUID, not a hex blob", () => {
    const { home, deviceId } = mintInFreshHome();
    assert.match(deviceId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(readFileSync(join(home, "device_id"), "utf-8"), deviceId);
  });

  it("creates the home directory 0o700 and the device-id file 0o600", (t) => {
    if (process.platform === "win32") {
      t.skip("POSIX permission bits are not meaningful on win32");
      return;
    }
    const { home } = mintInFreshHome();
    assert.equal(statSync(home).mode & 0o777, 0o700);
    assert.equal(statSync(join(home, "device_id")).mode & 0o777, 0o600);
  });
});
