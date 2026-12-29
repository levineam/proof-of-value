// The record on its own, whatever the contract that may write to it does. All that the record sees
// of a voting contract is the address that calls it, so a call from that address is what any code
// there could do, however bad.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Contract, utils } from "koilib";
import { DAY, FIXTURE_START, people } from "./fixtures.mjs";
import { createHost } from "./host.mjs";
import { createVm, fixtureAddress, recordId, votingId } from "./vm.mjs";

const [nia, leo, maya, eli] = people;
const MAX = 2n ** 64n - 1n;
const soon = FIXTURE_START + 8 * DAY, later = soon + DAY;
const text = (address) => address.toString("base64");
const part = (final_at, amount) => ({ final_at: String(final_at), amount: String(amount) });

function start(options) {
  const { record, advanceTo } = createVm(FIXTURE_START, options);
  const read = (method, args) => record.call(method, args).result;
  return {
    record, advanceTo, read,
    give: (giver, receiver, args, from = votingId) => record.call("give", { giver, receiver, ...args }, [], from),
    // Everything the record says about these people, and all that it stores.
    everything: () => [
      ...[nia, leo, maya, eli].flatMap((owner) => [read("get_totals", { owner }), read("balance_of", { owner }), ...[nia, leo, maya, eli].map((token_id) => read("get_amount", { owner, token_id }))]),
      read("total_supply", {}), record.stored().map(({ key, bytes }) => `${Buffer.from(key).toString("hex")} ${bytes}`),
    ],
  };
}

test("a wallet can read it like any Koinos token, with the wallet's own description of one", async () => {
  const { record, give, advanceTo } = start();
  give(nia, maya, { gives: part(soon, 150_099) });
  give(leo, maya, { gives: part(soon, 300) });
  give(leo, eli, { gives: part(soon, 200) });
  // What koilib and the wallets built on it send and expect, down to the bytes. koilib means to add
  // Google's part of the description itself, but it gets lost, and the protobufjs installed here minds.
  const google = { nested: { protobuf: { nested: { FieldOptions: { fields: {}, extensions: [[1000, 536870911]] } } } } };
  const abi = { ...utils.tokenAbi, koilib_types: { nested: { ...utils.tokenAbi.koilib_types.nested, google } } };
  const provider = { readContract: async ({ entry_point, args }) => ({ result: utils.encodeBase64url(record.run(entry_point, utils.decodeBase64url(args ?? "")).value) }) };
  const { functions: token } = new Contract({ id: utils.encodeBase58(recordId), abi, provider });
  const ask = async (name, args) => (await token[name](args)).result;
  const owner = utils.encodeBase58(maya);
  assert.deepEqual([await ask("name"), await ask("symbol"), await ask("getInfo")], [{ value: "Proof of Value" }, { value: "POV" }, { name: "Proof of Value", symbol: "POV" }]);
  // No decimals are sent as nothing at all, for any token on Koinos. Wallets take that for 0.
  assert.equal(await ask("decimals"), undefined);
  assert.equal((await ask("balanceOf", { owner })).value, "0", "what isn't final isn't there yet");
  advanceTo(soon);
  assert.equal((await ask("balanceOf", { owner })).value, "1503");
  assert.equal((await ask("totalSupply")).value, "1505");
  assert.equal((await ask("balanceOf", { owner: utils.encodeBase58(nia) })).value, "0");
  for (const [name, args] of [["transfer", { from: owner, to: utils.encodeBase58(eli), value: "1", memo: "hi" }], ["approve", { owner, spender: utils.encodeBase58(eli), value: "1" }]]) {
    const { operation: { call_contract: { entry_point, args: encoded } } } = await token[name](args, { onlyOperation: true });
    for (const [signers, caller] of [[[maya, eli, votingId]], [[], votingId]]) {
      assert.throws(() => record.run(entry_point, utils.decodeBase64url(encoded), signers, caller), /POV cannot be transferred/);
    }
  }
});

test("only the voting contract itself can write to it", () => {
  const { record, give, everything } = start();
  give(nia, maya, { gives: part(soon, 500) });
  const before = everything();
  const everyKey = [nia, leo, maya, recordId, votingId, ...["upgrade-1", "upgrade-2", "upgrade-3"].map(fixtureAddress)];
  for (const caller of [undefined, nia, maya, recordId, fixtureAddress("another contract")]) {
    for (const args of [{ gives: part(soon, 1) }, { withdraws: part(soon, 1) }, {}]) {
      assert.throws(() => record.call("give", { giver: nia, receiver: maya, ...args }, everyKey, caller), /only the voting contract can change this record/, "a signature isn't enough, not even with the voting contract's own key");
    }
  }
  assert.deepEqual(everything(), before);
});

test("whatever the voting contract asks for, final POV stays, and what was given keeps its moment", () => {
  const { give, advanceTo, read, everything } = start();
  give(nia, maya, { gives: part(FIXTURE_START + DAY, 10_050) });
  advanceTo(FIXTURE_START + DAY);
  give(nia, maya, { gives: part(soon, 700) });
  give(leo, maya, { gives: part(soon, 300) });
  const before = everything(), refused = (run, message) => {
    assert.throws(run, message);
    assert.deepEqual(everything(), before, "and nothing changed");
  };
  const gone = FIXTURE_START + DAY, none = /that much is not waiting for that moment/;
  // Take away what is final, all or a little, or take it away from someone else.
  for (const amount of [1, 50, 10_050]) refused(() => give(nia, maya, { withdraws: part(gone, amount) }), none);
  refused(() => give(nia, maya, { withdraws: part(gone, 10_050), gives: part(later, 10_050) }), none);
  refused(() => give(nia, maya, { withdraws: part(0, 1) }), none);
  refused(() => give(nia, maya, { withdraws: part(soon, 10_750) }), none);
  // Withdraw what someone else gave, or more than there is.
  refused(() => give(nia, maya, { withdraws: part(soon, 701) }), none);
  refused(() => give(eli, maya, { withdraws: part(soon, 1) }), none);
  refused(() => give(maya, nia, { withdraws: part(soon, 700) }), none);
  refused(() => give(nia, maya, { withdraws: part(soon, MAX) }), none);
  refused(() => give(nia, maya, { withdraws: part(later, 1) }), none);
  // Make something final right away, in the past, or in years.
  for (const at of [0, gone, FIXTURE_START, FIXTURE_START + 32 * DAY + 1, MAX]) refused(() => give(nia, maya, { gives: part(at, 1) }), /this has to become final within the next 31 days/);
  // Run a sum over, so that it starts again from zero.
  for (const giver of [nia, eli]) refused(() => give(giver, maya, { gives: part(soon, MAX) }), /amount too large/);
  refused(() => give(eli, maya, { gives: part(later, MAX - 11_049n) }), /amount too large/);
  // Nobody and half an address.
  for (const [giver, receiver] of [[nia, undefined], [undefined, maya], [nia, maya.subarray(1)]]) refused(() => give(giver, receiver, { gives: part(soon, 1) }), /(giver|receiver) (is required|must be a 25-byte address)/);

  advanceTo(soon);
  assert.deepEqual([read("get_totals", { owner: maya }), read("balance_of", { owner: maya })], [{ given: "11050", pending: [], decimals: 2 }, { value: "110" }]);
  // Now that is out of reach too.
  const final = everything();
  assert.throws(() => give(nia, maya, { withdraws: part(soon, 1) }), none);
  assert.deepEqual(everything(), final);
});

test("a voting contract that asks for anything at random still can't touch what is final", () => {
  let seed = 9;
  const draw = (limit) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed * limit / 2 ** 32); };
  const everyone = [nia, leo, maya, eli], { give, advanceTo, read } = start(), count = { done: 0, refused: 0 };
  const final = () => new Map(everyone.flatMap((owner) => [
    [`${text(owner)} given`, BigInt(read("get_totals", { owner }).given)], [`${text(owner)} holds`, BigInt(read("balance_of", { owner }).value)],
    ...everyone.map((token_id) => [`${text(owner)} ${text(token_id)}`, BigInt(read("get_amount", { owner, token_id }).amount)]),
  ]));
  let now = FIXTURE_START, before = final();
  for (let step = 0; step < 500; step++) {
    const [giver, receiver] = [everyone[draw(4)], everyone[draw(4)]], { pending: waiting } = read("get_totals", { owner: receiver });
    // Mostly moments that exist, or used to. Amounts from nothing to a little more than there is.
    const moment = () => draw(3) && waiting.length ? waiting[draw(waiting.length)].final_at : now + (draw(12) - 3) * DAY;
    const amount = () => [0, 1, draw(300), draw(100_000), Number(waiting[0]?.amount ?? 7) + draw(3) - 1][draw(5)];
    try {
      give(giver, receiver, { ...(draw(3) && { gives: part(moment(), amount()) }), ...(draw(2) && { withdraws: part(moment(), amount()) }) });
      count.done++;
    } catch { count.refused++; }
    assert.deepEqual(final(), before, "nothing it asks for changes what is final now");
    const supply = read("total_supply", {}).value;
    assert.equal(everyone.reduce((all, owner) => all + BigInt(read("balance_of", { owner }).value), 0n), BigInt(supply));
    if (draw(4)) continue;
    // Time passes. Now some of it is final, exactly as was announced.
    const expected = everyone.map((owner) => {
      const { given, pending: waiting } = read("get_totals", { owner }), next = now + draw(2) * DAY + draw(DAY);
      return { owner, given, waiting, next };
    });
    now = Math.max(...expected.map(({ next }) => next));
    advanceTo(now);
    for (const { owner, given, waiting } of expected) {
      const due = waiting.filter(({ final_at }) => Number(final_at) <= now);
      assert.deepEqual(read("get_totals", { owner }), { given: String(due.reduce((all, { amount }) => all + BigInt(amount), BigInt(given))), pending: waiting.slice(due.length), decimals: 2 });
    }
    const after = final();
    for (const [key, amount] of after) assert.ok(amount >= before.get(key), "a total never goes down");
    before = after;
  }
  assert.ok(count.done > 120 && count.refused > 120 && [...before.values()].some((amount) => amount > 100_000n), JSON.stringify(count));
});

test("what someone waits for has at most 31 moments, and none further away than 31 days", () => {
  // The small host refuses an answer that is larger than the contract has room for, as Koinos does.
  for (const engine of [undefined, createHost]) {
    const { give, read, advanceTo, record } = start({ engine });
    for (let i = 1; i <= 31; i++) give(nia, maya, { gives: part(FIXTURE_START + i * DAY, i) });
    assert.throws(() => give(nia, maya, { gives: part(FIXTURE_START + 1.5 * DAY, 1) }), /too many moments to wait for/);
    assert.throws(() => give(leo, eli, { gives: part(FIXTURE_START + 1.5 * DAY, 1) }), /too many moments to wait for/, "the limit is for everyone together");
    give(leo, eli, { gives: part(FIXTURE_START + 2 * DAY, 1) });
    assert.deepEqual(read("get_totals", { owner: maya }).pending, Array.from({ length: 31 }, (_, i) => part(FIXTURE_START + (i + 1) * DAY, i + 1)));
    // The longest list there is, with the biggest numbers.
    const most = (MAX - 1n) / 31n;
    for (let i = 1; i <= 31; i++) give(nia, eli, { gives: part(FIXTURE_START + i * DAY, most) });
    assert.deepEqual(read("get_amount", { owner: eli, token_id: nia }).pending, Array.from({ length: 31 }, (_, i) => part(FIXTURE_START + (i + 1) * DAY, most)));
    assert.equal(Math.max(...record.stored().map(({ bytes }) => bytes)), 31 * 19);
    advanceTo(FIXTURE_START + 31 * DAY);
    assert.deepEqual([read("get_totals", { owner: maya }).given, read("balance_of", { owner: maya }).value, read("get_totals", { owner: eli }).given], ["496", "4", String(31n * most + 1n)]);
  }
});

test("someone who takes everything back leaves nothing behind", () => {
  const { give, read, record, advanceTo } = start(), empty = record.stored();
  give(nia, maya, { gives: part(soon, 500) });
  give(nia, maya, { withdraws: part(soon, 200), gives: part(later, 100) });
  assert.deepEqual(read("get_amount", { owner: maya, token_id: nia }), { amount: "0", pending: [part(soon, 300), part(later, 100)], decimals: 2 });
  give(nia, maya, { withdraws: part(soon, 300) });
  assert.deepEqual(read("get_totals", { owner: maya }).pending, [part(later, 100)]);
  const { events } = give(nia, maya, { withdraws: part(later, 100) });
  assert.deepEqual(events.map(({ name, data }) => [name, data]), [["soulbound.amount_event", { token_id: text(nia), owner: text(maya), amount: "0", pending: [] }]]);
  // Only the supply is left, with the moments that others may be waiting for.
  assert.deepEqual([record.stored().length - empty.length, read("get_amounts_by_owner", { owner: maya, limit: 10 }).values, read("get_amounts_by_token", { token_id: nia, limit: 10 }).values], [1, [], []]);
  advanceTo(later);
  assert.equal(read("total_supply", {}).value, "0");
});

test("the lists come in pages, from either side and in either direction", () => {
  const { give, read, advanceTo } = start();
  const crowd = Array.from({ length: 23 }, (_, i) => fixtureAddress(`crowd-${i}`)), sorted = crowd.toSorted(Buffer.compare).map(text);
  // Neighbours on both sides, so that a list has to stop where it ends.
  for (const [giver, receiver] of [...crowd.map((giver) => [giver, maya]), ...crowd.map((receiver) => [maya, receiver]), [nia, leo], [leo, nia], [nia, eli], [eli, nia]]) give(giver, receiver, { gives: part(soon, 150) });
  for (const [i, giver] of crowd.entries()) give(giver, maya, { gives: part(later, i) });
  advanceTo(soon);
  for (const [method, of, key] of [["get_amounts_by_owner", "owner", "token_id"], ["get_amounts_by_token", "token_id", "owner"]]) {
    for (const [limit, descending] of [[1, false], [5, true], [7, false], [23, false], [50, true]]) {
      const found = [];
      for (;;) {
        const { values, decimals } = read(method, { [of]: maya, limit, descending, ...(found.length && { start: Buffer.from(found.at(-1)[key], "base64") }) });
        assert.equal(decimals, 2);
        assert.ok(values.length <= limit);
        found.push(...values);
        assert.ok(found.length <= crowd.length, "the list runs on into someone else's");
        if (values.length < limit) break;
      }
      assert.deepEqual(found.map((entry) => entry[key]), descending ? sorted.toReversed() : sorted);
      assert.ok(found.every(({ amount }) => amount === "150"));
      if (of === "owner") assert.deepEqual(new Map(found.map((entry) => [entry.token_id, entry.pending])), new Map(crowd.map((giver, i) => [text(giver), String(i)])));
    }
    // A page can also begin at someone who isn't in the list.
    const middle = fixtureAddress("nobody"), after = sorted.filter((address) => Buffer.compare(Buffer.from(address, "base64"), middle) > 0);
    assert.deepEqual(read(method, { [of]: maya, start: middle, limit: 50 }).values.map((entry) => entry[key]), after);
    for (const limit of [0, -1, 51]) assert.throws(() => read(method, { [of]: maya, limit }), /limit must be between 1 and 50/);
    assert.throws(() => read(method, { [of]: maya, start: maya.subarray(1), limit: 5 }), /start/);
    assert.throws(() => read(method, { limit: 5 }), /owner|token id/);
    assert.deepEqual(read(method, { [of]: fixtureAddress("nobody"), limit: 50 }).values, []);
  }
});

test("a full page has fifty names, and reads nothing twice", () => {
  const { give, read } = start(), crowd = Array.from({ length: 51 }, (_, i) => fixtureAddress(`crowd-${i}`));
  for (const who of crowd) { give(who, maya, { gives: part(soon, 1) }); give(maya, who, { gives: part(soon, 1) }); }
  // Counts how often the contract asks the chain for something it stored (303 to 305).
  const { Instance } = WebAssembly;
  let asked;
  WebAssembly.Instance = class extends Instance {
    constructor(module, { env: { invoke_system_call: invoke } }) {
      super(module, { env: { invoke_system_call: (call, ...rest) => { asked += call >= 303 && call <= 305; return invoke(call, ...rest); } } });
    }
  };
  try {
    // Finding a row brings along what is in it. The other list is found by names alone, so there it
    // takes one more for each amount.
    for (const [method, of, each] of [["get_amounts_by_owner", "owner", 1], ["get_amounts_by_token", "token_id", 2]]) for (const descending of [false, true]) {
      asked = 0;
      assert.equal(read(method, { [of]: maya, limit: 50, descending }).values.length, 50);
      assert.equal(asked, 50 * each, method);
    }
  } finally {
    WebAssembly.Instance = Instance;
  }
});

test("its own events are enough to rebuild it", () => {
  const { give, read, advanceTo } = start(), amounts = new Map();
  for (const [giver, receiver, args] of [
    [nia, maya, { gives: part(soon, 700) }], [leo, maya, { gives: part(later, 900) }], [nia, maya, { withdraws: part(soon, 650), gives: part(later, 650) }], [nia, eli, { gives: part(soon, 40) }],
  ]) for (const { data } of give(giver, receiver, args).events) amounts.set(`${data.owner} ${data.token_id}`, data);
  for (const now of [FIXTURE_START, soon, later]) {
    advanceTo(now);
    for (const owner of [maya, eli]) {
      const theirs = [...amounts.values()].filter((data) => data.owner === text(owner)), final = theirs.flatMap(({ amount, pending }) => [amount, ...pending.filter(({ final_at }) => Number(final_at) <= now).map(({ amount }) => amount)]);
      assert.equal(read("get_totals", { owner }).given, String(final.reduce((all, amount) => all + Number(amount), 0)));
    }
  }
  assert.equal(read("balance_of", { owner: maya }).value, "16");
});
