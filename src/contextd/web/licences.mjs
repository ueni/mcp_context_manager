import { readFileSync, readdirSync, writeFileSync } from "node:fs";
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const allowed = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "OFL-1.1",
  "ISC",
]);
const groups = new Map();
for (const [path, metadata] of Object.entries(lock.packages)) {
  if (!path || metadata.dev) continue;
  if (!allowed.has(metadata.license))
    throw new Error(`Unsupported runtime licence: ${path} ${metadata.license}`);
  const files = readdirSync(path)
    .filter((name) => /^(licen[cs]e|notice|copying)/i.test(name))
    .sort();
  // client-only is an empty marker module; its npm tarball declares MIT but omits the licence file.
  if (!files.length && path !== "node_modules/client-only")
    throw new Error(`Missing licence: ${path}`);
  const text = files.length
    ? files.map((file) => readFileSync(`${path}/${file}`, "utf8")).join("\n")
    : readFileSync("node_modules/react/LICENSE", "utf8");
  const packages = groups.get(text) ?? [];
  packages.push(`${path} ${metadata.version} (${metadata.license})`);
  groups.set(text, packages);
}
writeFileSync(
  "dist/THIRD-PARTY.txt",
  [...groups]
    .map(([text, packages]) => `${packages.join("\n")}\n\n${text}`)
    .join("\n\n"),
);
