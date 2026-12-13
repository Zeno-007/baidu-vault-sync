const fs = require("node:fs");
const assert = require("node:assert/strict");
const manifest = require("./manifest.json");
const versions = require("./versions.json");
const pkg = require("./package.json");

assert.equal(pkg.version, manifest.version);
assert.equal(pkg.name, manifest.id);
assert.equal(versions[manifest.version], manifest.minAppVersion);
assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
if (process.env.GITHUB_REF_TYPE === "tag") {
  assert.equal(
    process.env.GITHUB_REF_NAME,
    manifest.version,
    "Release tag must match manifest",
  );
}

// The directory distributes only the runtime assets. Keep the dependency notice in the bundle.
const license = fs.readFileSync("THIRD-PARTY-NOTICES.txt", "utf8");
require("esbuild").buildSync({
  entryPoints: ["src/main.js"],
  outfile: "main.js",
  format: "cjs",
  platform: "browser",
  external: ["obsidian"],
  bundle: true,
  banner: { js: "/*! Third-party notices\n" + license + "\n*/" },
});
