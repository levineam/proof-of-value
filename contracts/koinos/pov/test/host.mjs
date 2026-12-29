// A second, smaller host for the compiled contracts. Unlike MockVM, it can run accounts that have a contract of
// their own, which Koinos asks in the middle of a vote. It answers only the system calls that POV makes, and
// contract.test.mjs compares its answers with MockVM's.
import protobuf from "protobufjs";

const { root } = protobuf.parse(`syntax = "proto3";
  message head { uint64 head_block_time = 2; }
  message head_result { head value = 1; }
  message bytes_result { bytes value = 1; }
  message bool_result { bool value = 1; }
  message input { uint32 entry_point = 1; bytes arguments = 2; }
  message input_result { input value = 1; }
  message caller { bytes caller = 1; uint32 caller_privilege = 2; }
  message caller_result { caller value = 1; }
  message authority { uint32 type = 1; bytes account = 2; bytes data = 3; }
  message space { bool system = 1; bytes zone = 2; uint32 id = 3; }
  message object { space space = 1; bytes key = 2; bytes obj = 3; }
  message stored { bool exists = 1; bytes value = 2; bytes key = 3; }
  message stored_result { stored value = 1; }
  message call { bytes contract_id = 1; uint32 entry_point = 2; bytes args = 3; }
  message event { string name = 1; bytes data = 2; repeated bytes impacted = 3; }
  message error { string message = 1; }
  message metadata_arguments { bytes contract_id = 1; }
  message metadata { bytes hash = 1; bool system = 2; bool authorizes_call_contract = 3; }
  message metadata_result { metadata value = 1; }
  message outcome { bytes object = 1; error error = 2; }
  message exit { int32 code = 1; outcome res = 2; }
`, { keepCase: true });
const read = (name, bytes) => root.lookupType(name).decode(bytes);
const write = (name, value) => root.lookupType(name).encode(root.lookupType(name).fromObject(value)).finish();
const hex = (bytes) => Array.from(bytes ?? [], (byte) => byte.toString(16).padStart(2, "0")).join("");
const bytesOf = (text) => Uint8Array.from(text.match(/../g) ?? [], (byte) => parseInt(byte, 16));

export class ContractError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}
// How a contract ends. It isn't an error, and without a stack trace it is a lot faster.
class Exit {}

export function createHost(contracts, { chainId, openSocial }) {
  const wallets = new Map();
  const modules = new Map(contracts.map(({ id, wasm }) => [hex(id), new WebAssembly.Module(wasm)]));
  let store = new Map();
  return {
    // An account with a contract of its own. `code(entryPoint, args, call)` stands in for its WASM.
    wallet(id, code) { wallets.set(hex(id), code); },
    stored: (id) => [...store].filter(([place]) => place.startsWith(hex(id))).map(([place, value]) => ({ place, bytes: value.length })),
    replace(id, wasm) { modules.set(hex(id), new WebAssembly.Module(wasm)); },
    // Everything a call does, in every contract it reaches, is kept only if it succeeds. `signers`
    // are the accounts whose signatures are on the transaction.
    invoke(id, entryPoint, args, signers, now, caller) {
      const draft = new Map(store), events = [], signed = signers.map(hex);

      function run(id, entryPoint, args, caller) {
        let result = new Uint8Array(0), memory;
        // A contract reaches only what it stored itself.
        function placeOf({ zone, id: space }) {
          if (hex(zone) !== hex(id)) throw new Error("A contract can only use its own storage");
          return `${hex(zone)}/${space}/`;
        }
        // Koinos puts a shorter key first, whatever is in it, and then goes by the bytes.
        function neighbour(bytes, step) {
          const { space, key } = read("object", bytes), place = placeOf(space), from = hex(key);
          const compare = (a, b) => step * (a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
          let found;
          for (const name of draft.keys()) {
            if (!name.startsWith(place)) continue;
            const other = name.slice(place.length);
            if (compare(other, from) > 0 && (found === undefined || compare(other, found) < 0)) found = other;
          }
          return found !== undefined && write("stored_result", { value: { exists: true, value: draft.get(place + found), key: bytesOf(found) } });
        }
        const systemCalls = {
          1: () => write("head_result", { value: { head_block_time: String(now) } }),
          12: () => write("bytes_result", { value: chainId }),
          // Which accounts have a contract that decides who may act for them.
          112: (bytes) => { const { contract_id } = read("metadata_arguments", bytes); return wallets.has(hex(contract_id)) ? write("metadata_result", { value: { hash: new Uint8Array([1]), authorizes_call_contract: true } }) : new Uint8Array(0); },
          301: (bytes) => { const { space, key, obj } = read("object", bytes); draft.set(placeOf(space) + hex(key), obj); },
          302: (bytes) => { const { space, key } = read("object", bytes); draft.delete(placeOf(space) + hex(key)); },
          303: (bytes) => {
            const { space, key } = read("object", bytes), value = draft.get(placeOf(space) + hex(key));
            return value && write("stored_result", { value: { exists: true, value, key } });
          },
          304: (bytes) => neighbour(bytes, 1),
          305: (bytes) => neighbour(bytes, -1),
          402: (bytes) => { const { name, data, impacted } = read("event", bytes); events.push({ source: id, name, data, impacted }); },
          601: (bytes) => {
            const { contract_id, entry_point, args: input } = read("call", bytes);
            return write("bytes_result", { value: modules.has(hex(contract_id)) ? run(contract_id, entry_point, input, id) : openSocial.answer(contract_id, entry_point, input, now) });
          },
          602: (bytes) => {
            const { code, res } = read("exit", bytes);
            if (code) throw new ContractError(res?.error?.message ?? "The contract refused", code);
            if (res?.object) result = res.object;
            throw new Exit();
          },
          603: () => write("input_result", { value: { entry_point: entryPoint, arguments: args } }),
          604: () => write("bytes_result", { value: id }),
          605: () => write("caller_result", { value: caller ? { caller, caller_privilege: 1 } : {} }),
          // koinos-chain, thunk::_check_authority: an account whose contract says so decides by itself, in an
          // ordinary contract call. Otherwise a signature is needed.
          606: (bytes) => { const { account } = read("authority", bytes), code = wallets.get(hex(account)); return write("bool_result", { value: code ? code("authorize", undefined, (to, entry, input, from) => run(to, entry, input, from)) : signed.includes(hex(account)) }); },
        };
        const instance = new WebAssembly.Instance(modules.get(hex(id)), { env: {
          invoke_system_call(call, output, size, input, length, written) {
            if (!Object.hasOwn(systemCalls, call)) throw new Error(`System call ${call} isn't available here`);
            let answer, code = 0;
            try {
              // A copy, because the contract reuses this memory.
              answer = systemCalls[call](new Uint8Array(memory.buffer).slice(input, input + length)) || new Uint8Array(0);
            } catch (error) {
              // A called contract that reverts undoes everything. One that fails only tells its caller.
              if (call !== 601 || !(error instanceof ContractError) || error.code > 0) throw error;
              [answer, code] = [write("error", { message: error.message }), error.code];
            }
            if (answer.length > size) throw new Error("The answer is larger than the contract's buffer");
            new Uint8Array(memory.buffer).set(answer, output);
            new DataView(memory.buffer).setUint32(written, answer.length, true);
            return code;
          },
        } });
        memory = instance.exports.memory;
        try {
          instance.exports._start();
        } catch (error) {
          if (error instanceof Exit) return result;
          throw error;
        }
        throw new Error("The contract returned without finishing");
      }

      const value = run(id, entryPoint, args, caller);
      store = draft;
      return { value, events };
    },
  };
}
