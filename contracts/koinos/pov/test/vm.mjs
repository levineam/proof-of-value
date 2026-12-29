// Runs the compiled contracts in Koinos's MockVM.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { utils } from "koilib";
import protobuf from "protobufjs";
import { fixtureAddress, settings } from "../settings.mjs";
import { createOpenSocial } from "./open-social.mjs";

const require = createRequire(import.meta.url);
const { MockVM } = require("@koinos/mock-vm");
const { KoinosError } = require("@koinos/mock-vm/src/errors.js");
const metadata = require("@koinos/mock-vm/src/constants.js");
const { koinos: { chain } } = require("@koinos/proto-js");
const { fixMockStorageOrdering } = require("../upstream/mock-vm-storage.cjs");
const schemas = { record: "soulbound", voting: "pov" }, names = Object.keys(schemas);
const roots = Object.fromEntries(names.map((name) => [name, protobuf.parse(readFileSync(new URL(`../${name}/assembly/proto/${schemas[name]}.proto`, import.meta.url), "utf8"), { keepCase: true }).root]));
// The three things Koinos asks an account to authorize: a call, a transaction and an upload.
export const CALL = 0, TRANSACTION = 1, UPLOAD = 2;

export const digest = (bytes) => createHash("sha256").update(bytes).digest();
export { fixtureAddress };
const hex = (bytes) => Buffer.from(bytes).toString("hex");

// Both contracts as build.mjs compiled them, for version 1 of Open Social and for version 2. The record is the
// same in both.
export const [v1, v2] = ["v1", "v2"].map((version) => ({
  settings: settings[version],
  contracts: Object.fromEntries([["record", "record"], ["voting", `voting-${version}`]].map(([name, file]) => {
    const read = (end, encoding) => readFileSync(new URL(`../build/${file}${end}`, import.meta.url), encoding);
    return [name, { id: fixtureAddress(name), wasm: read(".wasm"), abi: read(".abi.json", "utf8") }];
  })),
}));
export const [recordId, votingId] = names.map(fixtureAddress);

function decode(type, bytes) {
  return type.toObject(type.decode(bytes), { longs: String, bytes: String, defaults: true });
}

// Koinos's own mock of its virtual machine. It runs one contract, so each gets one of its own, and
// this passes calls between them the way Koinos does. It keeps one queue of answers for calls to
// other contracts and doesn't look at which contract was called, so fill it only when a call arrives.
function createMockVm(contracts, { chainId, openSocial }) {
  let changes, events, time, signed;
  const machines = new Map(contracts.map(({ id, wasm }) => [hex(id), createMachine(id, wasm)]));

  function createMachine(id, wasm) {
    let module = new WebAssembly.Module(wasm);
    const vm = new MockVM(true), { db } = vm;
    fixMockStorageOrdering(vm);
    const put = (key, value, type) => db.putObject(metadata.METADATA_SPACE, key, type ? type.encode(type.fromObject(value)).finish() : value);
    // MockVM copies everything it has stored before and after each call, to undo one that is refused.
    // This remembers what a call changed instead, in both contracts: together they do all or nothing.
    const { putObject, removeObject } = db;
    const change = (space, key, run) => {
      const before = db.getObject(space, key)?.value;
      changes?.push(() => before === undefined ? removeObject.call(db, space, key) : putObject(space, key, before));
      return run();
    };
    db.putObject = (space, key, value) => change(space, key, () => putObject(space, key, value));
    db.removeObject = (space, key) => change(space, key, () => removeObject.call(db, space, key));
    db.commitTransaction = db.rollbackTransaction = () => {};
    // MockVM compares keys as text to find a neighbour. Koinos compares bytes, and looks at the very
    // next key only: if that one is from another space, there is none (koinos-state-db).
    const neighbour = (space, key, step) => {
      const keyOf = ({ system, zone, id }) => chain.database_key.encode({ space: { ...(system && { system }), ...(zone?.length && { zone }), ...(id && { id }) }, key }).finish();
      const from = keyOf(space), keys = [...db.db.keys()];
      const at = step > 0 ? keys.findIndex((other) => Buffer.compare(other, from) > 0) : keys.findLastIndex((other) => Buffer.compare(other, from) < 0);
      if (at < 0) return null;
      const next = chain.database_key.decode(keys[at]);
      return Buffer.from(keyOf(next.space)).equals(Buffer.from(from)) ? chain.database_object.create({ exists: true, value: db.db.get(keys[at]), key: next.key }) : null;
    };
    db.getNextObject = (space, key) => neighbour(space, key, 1);
    db.getPrevObject = (space, key) => neighbour(space, key, -1);
    put(metadata.CONTRACT_ID_KEY, id);
    put(metadata.CHAIN_ID_KEY, chainId);
    // If another contract calls, the one that is called asks this about whoever should have signed.
    // Nobody here is a contract that lets others act for it.
    put(metadata.CONTRACT_METADATA_KEY, {}, chain.contract_metadata_object);

    const invokeSystemCall = vm.invokeSystemCall.bind(vm);
    vm.invokeSystemCall = (callId, returnPtr, returnLength, argsPtr, argsLength, writtenPtr) => {
      const input = new Uint8Array(vm.memory.buffer).slice(argsPtr, argsPtr + argsLength);
      if (callId === chain.system_call_id.event) events.push({ source: id, ...chain.event_arguments.decode(input) });
      if (callId === chain.system_call_id.call) {
        const { contract_id, entry_point, args } = chain.call_arguments.decode(input), called = machines.get(hex(contract_id));
        let object;
        try {
          object = called ? called.run(entry_point, args, id) : openSocial.answer(contract_id, entry_point, args, time);
        } catch (error) {
          // A contract that reverts undoes everything. One that fails only tells whoever called it.
          if (!(error instanceof KoinosError) || error.code > 0) throw error;
          const said = chain.error_data.encode({ message: error.message }).finish();
          new Uint8Array(vm.memory.buffer).set(said, returnPtr);
          new DataView(vm.memory.buffer).setUint32(writtenPtr, said.length, true);
          return error.code;
        }
        put(metadata.CALL_CONTRACT_RESULTS_KEY, { values: [{ bytes_value: chain.exit_arguments.encode({ code: 0, res: { object } }).finish() }] }, chain.list_type);
      }
      return invokeSystemCall(callId, returnPtr, returnLength, argsPtr, argsLength, writtenPtr);
    };

    return {
      // Each object it keeps: the space it is in, its key, and how many bytes it takes.
      stored: () => [...db.db].map(([key, value]) => ({ ...chain.database_key.decode(key), bytes: value.length })).filter(({ space }) => !space.system),
      replace(next) { module = new WebAssembly.Module(next); },
      run(entryPoint, args, caller) {
        for (const key of [metadata.EVENTS_KEY, metadata.CONTRACT_RESULT_KEY, metadata.ERROR_MESSAGE_KEY]) db.removeObject(metadata.METADATA_SPACE, key);
        put(metadata.HEAD_INFO_KEY, { head_block_time: String(time) }, chain.head_info);
        put(metadata.AUTHORITY_KEY, { values: signed.map((signer) => ({ bytes_value: signer, bool_value: true, int32_value: 0 })) }, chain.list_type);
        put(metadata.CALLER_KEY, caller ? { caller, caller_privilege: 1 } : {}, chain.caller_data);
        put(metadata.ENTRY_POINT_KEY, { int32_value: entryPoint | 0 }, chain.value_type);
        put(metadata.CONTRACT_ARGUMENTS_KEY, args);
        // Each call gets fresh WASM memory.
        const instance = new WebAssembly.Instance(module, { env: vm.getImports() });
        vm.setInstance(instance);
        try {
          instance.exports._start();
        } catch (error) {
          if (!(error instanceof KoinosError) || error.code !== 0) throw error;
          // Proto3 encodes an all-default result as empty bytes, which System.exit omits.
          return db.getObject(metadata.METADATA_SPACE, metadata.CONTRACT_RESULT_KEY)?.value ?? new Uint8Array(0);
        }
        throw new Error("Contract returned without System.exit");
      },
    };
  }

  return {
    stored: (id) => machines.get(hex(id)).stored(),
    replace: (id, wasm) => machines.get(hex(id)).replace(wasm),
    invoke(id, entryPoint, args, signers, now, caller) {
      [changes, events, time, signed] = [[], [], now, signers];
      try {
        return { value: machines.get(hex(id)).run(entryPoint, args, caller), events };
      } catch (error) {
        while (changes.length) changes.pop()();
        throw error;
      }
    },
  };
}

// POV's contracts on one chain, with a clock that only moves when it is told to. `call` goes through
// the generated ABI entry point, signed by one account, several or none. What isn't under `record`
// is about the voting contract, which is the one that people use.
export function createVm(startTime, { build = v1, engine = createMockVm } = {}) {
  const { chainId, identity, publications, core } = build.settings, bytes = (address) => address && utils.decodeBase58(address);
  const openSocial = createOpenSocial({ identity: bytes(identity), publications: bytes(publications), core: bytes(core) });
  const machine = engine(Object.values(build.contracts), { chainId: utils.decodeBase64url(chainId), openSocial });
  let now = BigInt(startTime);

  function contract(name) {
    const { id } = build.contracts[name], root = roots[name];
    const run = (entryPoint, args, signers = [], caller) => machine.invoke(id, entryPoint, args, Array.isArray(signers) ? signers : [signers], now, caller);
    // A call as it stands in a transaction: an entry point and bytes.
    function encode(method, args) {
      const input = root.lookupType(`${schemas[name]}.${method}_arguments`);
      return [digest(method).readUInt32BE(), input.encode(input.fromObject(args)).finish()];
    }
    return {
      id, run, encode,
      // `caller` is another contract that makes this call. Without one it comes from outside.
      call(method, args, signers, caller) {
        const { value, events } = run(...encode(method, args), signers, caller);
        return { result: decode(root.lookupType(`${schemas[name]}.${method}_result`), value), events: events.map(readEvent) };
      },
      // What Koinos asks a contract that authorizes its own uploads.
      authorizes(type, signers) {
        const { value } = run(digest("authorize").readUInt32BE(), chain.authorize_arguments.encode({ type }).finish(), signers);
        return chain.authorize_result.decode(value).value;
      },
      stored: () => machine.stored(id),
      replace: (wasm) => machine.replace(id, wasm),
    };
  }
  // Each contract's ABI says what its events are.
  const eventsOf = Object.fromEntries(Object.entries(build.contracts).map(([name, { abi }]) => [name, JSON.parse(abi).events]));
  function readEvent({ source, name, data, impacted }) {
    const from = names.find((name) => hex(build.contracts[name].id) === hex(source));
    return { from, name, impacted: impacted.map((account) => Buffer.from(account).toString("base64")), data: decode(roots[from].lookupType(eventsOf[from][name].type), data) };
  }

  return {
    ...contract("voting"),
    record: contract("record"),
    openSocial,
    advanceTo(time) {
      const next = BigInt(time);
      if (next < now || next > 2n ** 64n - 1n) throw new RangeError("Invalid fixture time");
      now = next;
    },
  };
}

// Koinos's rule for a new version of a contract (koinos-chain, apply_upload_contract_operation and
// check_authority). The contract decides if its last upload said so. Otherwise its own key does.
export function uploadRule(contract) {
  let contractDecides = false;
  return ({ wasm, authorizes_upload_contract = false }, signers) => {
    const allowed = contractDecides ? contract.authorizes(UPLOAD, signers) : signers.some((signer) => Buffer.from(contract.id).equals(signer));
    if (!allowed) throw new Error("the account has not authorized the upload");
    contract.replace(wasm);
    contractDecides = authorizes_upload_contract;
  };
}
