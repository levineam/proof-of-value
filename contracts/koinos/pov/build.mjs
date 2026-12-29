// Compiles POV's two contracts for the tests: the record once, and the voting contract once for each version of
// Open Social. The accounts built into them are made up (settings.mjs), so none of this is for a network.
// Everything it writes goes into build/, which git ignores.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import protobuf from "protobufjs";
import { networkSource, settings } from "./settings.mjs";
import { assertKoinosWasm, KOINOS_DISABLED_FEATURES } from "./upstream/wasm-compat.mjs";

// The compiler's handler prints its own source before it says why something failed.
process.removeAllListeners("uncaughtException");

const here = import.meta.dirname, upstream = join(here, "upstream"), out = join(here, "build"), tools = join(here, "node_modules"), bin = (name) => join(tools, ".bin", name);

// Compiles the contract whose complete source is in this folder.
export async function compile(folder) {
  await promisify(execFile)(process.execPath, [
    join(tools, "assemblyscript/bin/asc.js"), "assembly/index.ts", "--outFile", "contract.wasm", "--optimizeLevel", "3", "--shrinkLevel", "1",
    "--use", "abort=", "--use", "BUILD_FOR_TESTING=0", "--exportStart", "_start", "--disable", KOINOS_DISABLED_FEATURES.join(","),
  ], { cwd: folder, maxBuffer: 2 ** 26 });
  const wasm = readFileSync(join(folder, "contract.wasm"));
  assertKoinosWasm(wasm, folder);
  return wasm;
}

// Both generators name what they make after the schema's file and look for it under its package, so each schema
// has the name of its package. Everything a contract needs is copied into one folder, and generated there.
const osp = (name) => join(upstream, `${name}.proto`), soulbound = join(here, "record/assembly/proto/soulbound.proto");
const parts = {
  record: { contract: "record", source: "Soulbound.ts", schema: "soulbound", helpers: ["util.ts"], schemas: [], events: { "soulbound.amount_event": "amount_event" } },
  "voting-v1": { contract: "voting", version: "v1", helpers: ["util.ts", "actor.ts"], schemas: [osp("identity"), osp("publications"), soulbound] },
  "voting-v2": { contract: "voting", version: "v2", helpers: ["util.ts"], schemas: [osp("osp_core"), soulbound] },
};
const voting = { source: "Pov.ts", schema: "pov", events: { "pov.voted": "vote", "pov.flagged": "flag", "pov.account_stopped": "account_stopped_event" } };

async function build(name) {
  const { contract, version = "v1", source, schema, helpers, schemas, events } = { ...voting, ...parts[name] };
  const folder = join(out, name), assembly = join(folder, "assembly"), proto = `assembly/proto/${schema}.proto`;
  const copy = (from, to) => { copyFileSync(from, join(assembly, to)); return `assembly/${to}`; };
  for (const inside of ["common", "proto"]) mkdirSync(join(assembly, inside), { recursive: true });
  copy(join(here, contract, "assembly", source), source);
  copy(join(here, contract, proto), `proto/${schema}.proto`);
  copy(join(here, "common/upgrade.ts"), "common/upgrade.ts");
  if (contract === "voting") copy(join(here, `voting/open-social/${version}.ts`), "common/open-social.ts");
  for (const file of helpers) copy(join(upstream, file), `common/${file}`);
  const others = schemas.map((path) => copy(path, `proto/${path.split("/").at(-1)}`));
  writeFileSync(join(assembly, "network.ts"), networkSource(contract, settings[version]));

  for (const [generator, target, ...files] of [["as-proto-gen", ".", proto, ...others], ["koinos-as-gen", "assembly", proto]]) {
    const plugin = join(out, generator);
    writeFileSync(plugin, `#!/bin/sh\nexec "${process.execPath}" "${join(upstream, "protoc-plugin.mjs")}" "${bin(generator)}"\n`, { mode: 0o755 });
    execFileSync(bin("protoc"), ["-I.", `-I${join(here, "../spike")}`, `--plugin=protoc-gen-as=${plugin}`, `--as_out=${target}`, ...files], {
      // Without this the generator leaves out the entry point that Koinos asks about new versions, and says nothing.
      cwd: folder, stdio: "inherit", env: { ...process.env, GENERATE_AUTHORIZE_ENTRY_POINT: "1" },
    });
  }

  const dispatch = readFileSync(join(assembly, "index.ts"), "utf8");
  function entryPoint(method) {
    const expected = createHash("sha256").update(method).digest().readUInt32BE();
    if (Number(dispatch.match(new RegExp(`case (0x[0-9a-f]+): \\{[^}]*c\\.${method}\\(args\\)`))?.[1]) !== expected) throw new Error(`${name} has no entry point for ${method}`);
    return expected;
  }
  const { root: types } = protobuf.parse(readFileSync(join(folder, proto), "utf8"), { keepCase: true, alternateCommentMode: true });
  const methods = Object.fromEntries(types.lookup(schema).nestedArray.filter((type) => type.name.endsWith("_arguments")).map((type) => {
    const method = type.name.slice(0, -"_arguments".length), readOnly = /@read-only (true|false)$/.exec(type.comment)?.[1];
    if (!readOnly) throw new Error(`${method} doesn't say whether it is read-only`);
    types.lookupType(`${schema}.${method}_result`);
    return [method, { entry_point: entryPoint(method), argument: `${schema}.${method}_arguments`, return: `${schema}.${method}_result`, read_only: readOnly === "true" }];
  }));
  // Koinos calls this one itself, so it isn't in the ABI.
  entryPoint("authorize");
  const abi = { methods, events: Object.fromEntries(Object.entries(events).map(([event, type]) => [event, { type: `${schema}.${type}` }])), koilib_types: types.toJSON() };
  writeFileSync(join(out, `${name}.abi.json`), JSON.stringify(abi, null, 2) + "\n");
  writeFileSync(join(out, `${name}.wasm`), await compile(folder));
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out);
  for (const name of Object.keys(parts)) {
    await build(name);
    console.log(`${name}.wasm ${createHash("sha256").update(readFileSync(join(out, `${name}.wasm`))).digest("hex")}`);
  }
}
