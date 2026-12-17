import { build } from "esbuild"
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { join, resolve } from "node:path"

if (process.platform === "win32" && process.arch === "x64") {
  if (!process.env.SystemRoot) throw new Error("SystemRoot is required to build the Windows verifier.")
  await mkdir("dist", { recursive: true })
  const csc = join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe")
  execFileSync(csc, ["/nologo", "/optimize+", "/platform:x64", "/target:exe", `/out:${resolve("dist/predictions-verifier.exe")}`, resolve("src/preferences-windows.cs")], { stdio: "inherit" })
}

const pkg = JSON.parse(await readFile("package.json", "utf8"))
// Lowest contract minor that provides every Psychoscript API and UI prop the Desktop part uses: the highest "Since"
// note among them is 1.15 (Composer ghost text, App.Announce, Server.RpcAsync, System.OpenPath). Derivation and the
// list: docs/superpowers/specs/2026-12-17-desktop-v2.6-port-design.md, "Verification results".
const contract = "1.15"
await build({ entryPoints: ["src/index.ts", "src/tui.ts", "src/rpc.ts", "src/pilot.ts"], outdir: "dist", bundle: true, format: "esm", platform: "node", target: "es2023", packages: "external", sourcemap: true })
await rm("dist/gui", { recursive: true, force: true })
await mkdir("dist/gui", { recursive: true })
await build({
  entryPoints: ["src/gui.ts"],
  outfile: "dist/gui/init.js",
  bundle: true,
  format: "cjs",
  platform: "neutral",
  mainFields: ["module", "main"],
  target: "es2022",
  external: ["@opencode/plugin", "@opencode/ui", "@rune/signal"],
  plugins: [
    {
      name: "package-version",
      setup(buildPlugin) {
        buildPlugin.onLoad({ filter: /package\.json$/ }, () => ({
          contents: JSON.stringify({ version: pkg.version }),
          loader: "json",
        }))
      },
    },
  ],
  footer: { js: "module.exports = module.exports.default;" },
})
await writeFile("dist/gui/plugin.toml", [
  "#:schema ../../node_modules/opencode-gui-types/gui-experimental/plugin.schema.json",
  'id = "opencode-predictions"',
  'name = "Predictions"',
  `version = ${JSON.stringify(pkg.version)}`,
  `contract = ${JSON.stringify(contract)}`,
  'capabilities = ["server-write"]',
  `description = ${JSON.stringify(pkg.description)}`,
  "",
].join("\n"))
await chmod("dist/pilot.js", 0o755)
