// Build ES modules with declarations and a standalone minified module for each entry point.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));

rmSync("dist", { recursive: true, force: true });
execFileSync(join("node_modules", ".bin", "tsc"), ["-p", "tsconfig.build.json"], { stdio: "inherit" });

// The declarations point at the .js files, as the compiled modules do.
for (const file of readdirSync("dist")) {
  if (!file.endsWith(".d.ts")) continue;
  const path = join("dist", file);
  writeFileSync(path, readFileSync(path, "utf8").replace(/(from "\.\/[^"]+)\.ts"/g, '$1.js"'));
}

const single = (entry, outfile, name) =>
  build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    minify: true,
    format: "esm",
    target: "es2022",
    legalComments: "none",
    banner: { js: `/*! ${name} ${version} | MIT License | https://github.com/cabbyhq/cabby-web */` },
    logLevel: "warning",
  });

await single("dist/index.js", "dist/cabby-web.min.js", "@cabby/web");
for (const entry of ["turbo", "msgpack", "protobuf", "long-polling"]) {
  await single(`dist/${entry}.js`, `dist/cabby-web-${entry}.min.js`, `@cabby/web/${entry}`);
}
