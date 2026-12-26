// What is built into the two contracts: the chain, Open Social's contracts, POV's own two, the two founders and
// the three upgrade keys. Changing any of it later takes a new version of the contract.
//
// These are all made up, for the tests. Their keys come from public labels, so anyone can sign for them. A
// build for a network needs real accounts in their place.
import { createHash } from "node:crypto";
import { Signer, utils } from "koilib";

const account = (label) => Signer.fromSeed(createHash("sha256").update(`pov/test/${label}`).digest("hex")).getAddress();
// The 25 bytes of the made-up account with this label.
export const fixtureAddress = (label) => Buffer.from(utils.decodeBase58(account(label)));

const shared = {
  chainId: utils.encodeBase64url(Buffer.from("a chain that only exists for tests")),
  contracts: { record: account("record"), voting: account("voting") },
  founders: [account("nia"), account("leo")],
  upgradeKeys: ["upgrade-1", "upgrade-2", "upgrade-3"].map(account),
};
// Open Social is two contracts today, identity and publications. The proposed version 2 is one: core.
export const settings = {
  v1: { ...shared, openSocial: "v1", identity: account("open-social/identity"), publications: account("open-social/publications") },
  v2: { ...shared, openSocial: "v2", core: account("open-social/core") },
};

const bytes = (value) => `bytes([${[...value].join(", ")}])`;
const constant = (name, value, note) => `// ${note}\nexport const ${name}: Uint8Array = ${bytes(value)};\n`;
const one = (name, value, note) => constant(name, utils.decodeBase58(value), `${note}, ${value}`);
const list = (name, values) => `export const ${name}: Uint8Array[] = [${values.map((value) => `\n  ${bytes(utils.decodeBase58(value))}, // ${value}`).join("")}\n];\n`;

// The file network.ts of each contract.
export function networkSource(contract, { chainId, identity, publications, core, contracts: { record, voting }, founders, upgradeKeys }) {
  return `// Written by build.mjs. Don't edit.
function bytes(data: StaticArray<u8>): Uint8Array {
  const out = new Uint8Array(data.length);
  memory.copy(out.dataStart, changetype<usize>(data), data.length);
  return out;
}
${(contract === "record" ? [one("VOTING", voting, "The only contract that can write here")] : [
    constant("CHAIN", utils.decodeBase64url(chainId), `Chain ${chainId}`),
    ...(core ? [one("CORE", core, "Open Social's contract")] : [one("IDENTITY", identity, "Open Social's identity contract"), one("PUBLICATIONS", publications, "Open Social's publications contract")]),
    one("RECORD", record, "Who gave whom how much POV"), list("FOUNDERS", founders),
  ]).join("")}${list("UPGRADE_KEYS", upgradeKeys)}`;
}
