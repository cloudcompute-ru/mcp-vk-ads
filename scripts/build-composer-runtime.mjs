import { build } from "esbuild";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const result = await build({
  absWorkingDir: root,
  entryPoints: {
    "managed-stdio": "src/managed.ts",
  },
  outdir: "runtime",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  packages: "bundle",
  platform: "node",
  target: "node20",
  format: "esm",
  splitting: false,
  sourcemap: false,
  minify: true,
  legalComments: "inline",
  metafile: true,
  write: false,
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
});
if (result.warnings.length) throw new Error("Resolve build warnings before packaging");
for (const output of Object.values(result.metafile.outputs)) {
  for (const item of output.imports) {
    if (item.external && !isBuiltin(item.path))
      throw new Error(`Unbundled dependency: ${item.path}`);
  }
}

const packages = new Map();
for (const input of Object.keys(result.metafile.inputs).sort()) {
  if (!input.includes("node_modules/")) continue;
  let directory = dirname(resolve(root, input));
  while (!existsSync(join(directory, "package.json"))) {
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`Missing package metadata: ${input}`);
    directory = parent;
  }
  const metadata = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  if (!metadata.name) continue; // Nested module-format markers belong to their parent package.
  const files = readdirSync(directory)
    .filter((name) => /^(licen[cs]e|copying|notice)(\.|$)/i.test(name))
    .sort();
  if (!files.length) throw new Error(`Missing bundled license: ${metadata.name}`);
  packages.set(metadata.name, {
    name: metadata.name,
    version: metadata.version,
    license: metadata.license,
    text: files.map((name) => `${name}\n${readFileSync(join(directory, name), "utf8")}`).join("\n"),
  });
}
const dependencies = [...packages.values()].sort((a, b) => a.name.localeCompare(b.name));
const outputs = new Map(result.outputFiles.map((file) => [basename(file.path), file.contents]));
outputs.set(
  "THIRD_PARTY_LICENSES.txt",
  Buffer.from(
    dependencies.map((p) => `${p.name}@${p.version} (${p.license})\n${p.text}`).join("\n\n"),
  ),
);
const sourcePaths = [
  ...new Set([
    ...Object.keys(result.metafile.inputs).filter((path) => !path.includes("node_modules/")),
    "npm-shrinkwrap.json",
    "package.json",
    "scripts/build-composer-runtime.mjs",
    "composer.json",
  ]),
].sort();
const sources = Object.fromEntries(
  sourcePaths.map((path) => [path, sha256(readFileSync(join(root, path)))]),
);
const manifest = {
  format_version: 1,
  protocol_version: 1,
  node_min_version: "20.0.0",
  source_sha256: sha256(JSON.stringify(sources)),
  files: Object.fromEntries(
    [...outputs].sort(([a], [b]) => a.localeCompare(b)).map(([name, data]) => [name, sha256(data)]),
  ),
  dependencies: dependencies.map(({ name, version, license }) => ({ name, version, license })),
};
outputs.set("managed-runtime.json", Buffer.from(JSON.stringify(manifest, null, 2) + "\n"));
if (!check) mkdirSync(join(root, "runtime"), { recursive: true });
for (const [name, data] of outputs) {
  const path = join(root, "runtime", name);
  if (check) {
    if (!existsSync(path) || !readFileSync(path).equals(Buffer.from(data)))
      throw new Error(`Stale runtime/${name}; run npm run build:composer`);
  } else writeFileSync(path, data);
}
if (check && readdirSync(join(root, "runtime")).some((name) => !outputs.has(name)))
  throw new Error("Unexpected runtime files");
console.log(
  `${check ? "Verified" : "Built"} ${outputs.size} Composer runtime files; no external npm dependencies.`,
);
