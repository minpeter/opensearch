import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const packageJsonPath = join(import.meta.dirname, "../../package.json");
const EXACT_SEMVER_REGEX =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;

function packageJson(): {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly engines?: Readonly<Record<string, string>>;
  readonly exports?: Readonly<Record<string, unknown>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<
    Record<string, { readonly optional?: boolean }>
  >;
  readonly publishConfig?: Readonly<Record<string, unknown>>;
} {
  return JSON.parse(readFileSync(packageJsonPath, "utf8"));
}

describe("runtime package boundaries", () => {
  it("keeps TLS impersonation optional and Playwright dynamically loaded only", () => {
    const pkg = packageJson();

    expect(pkg.optionalDependencies?.["wreq-js"]).toMatch(EXACT_SEMVER_REGEX);
    expect(pkg.dependencies).not.toHaveProperty("wreq-js");
    expect(pkg.dependencies).not.toHaveProperty("playwright");
    expect(pkg.optionalDependencies).not.toHaveProperty("playwright");
    expect(pkg.peerDependencies?.playwright).toBeDefined();
    expect(pkg.peerDependenciesMeta).toEqual({
      playwright: { optional: true },
    });
  });

  it("declares the package runtime and trusted publishing contract", () => {
    const pkg = packageJson();

    expect(pkg.engines?.node).toBe(">=22");
    expect(pkg.publishConfig?.provenance).toBe(true);
  });

  it("publishes only the root, node, and package metadata subpaths", () => {
    expect(
      Object.keys(packageJson().exports ?? {}).sort((a, b) =>
        a.localeCompare(b)
      )
    ).toEqual([".", "./node", "./package.json"]);
  });

  it("does not expose internal runtime helpers from public entrypoints", async () => {
    const rootApi = await import("../index.ts");
    const nodeApi = await import("../node.ts");

    for (const api of [rootApi, nodeApi]) {
      expect(api).not.toHaveProperty("fetchViaPlaywrightFallback");
      expect(api).not.toHaveProperty("fetchViaTlsImpersonation");
      expect(api).not.toHaveProperty("runAttemptPlan");
    }

    expect(rootApi).not.toHaveProperty("extractMediaMetadata");
    expect(nodeApi).toHaveProperty("extractMediaMetadata");
  });
});
