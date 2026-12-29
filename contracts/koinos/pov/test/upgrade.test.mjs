// What a new version of a contract does to votes that are still waiting, to how many votes everyone has, to
// flags, and to a founder who is replaced. Each case compiles a changed copy of the voting contract and uploads
// it the way Koinos would.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { utils } from "koilib";
import { compile } from "../build.mjs";
import { networkSource } from "../settings.mjs";
import { createFixture, DAY, FIXTURE_START, inUse, people, votesAbout } from "./fixtures.mjs";
import { createHost } from "./host.mjs";
import { digest, fixtureAddress, uploadRule, v1, v2, votingId } from "./vm.mjs";

const [nia, leo, maya, eli] = people, newFounder = fixtureAddress("new-founder"), keys = ["upgrade-1", "upgrade-2"].map(fixtureAddress);
const BACK = true;
const built = join(import.meta.dirname, "../build"), folder = mkdtempSync(join(built, "changed-"));
after(() => rmSync(folder, { recursive: true }));

// The voting contract with some of its text swapped for other text, or with other settings.
async function changed(edits, settings = v1.settings) {
  const copy = mkdtempSync(join(folder, "voting-")), assembly = join(copy, "assembly"), path = join(assembly, "Pov.ts");
  cpSync(join(built, `voting-${settings.openSocial}`), copy, { recursive: true });
  writeFileSync(join(assembly, "network.ts"), networkSource("voting", settings));
  for (const [before, after, file] of edits) {
    const target = file ? join(assembly, file) : path;
    const source = readFileSync(target, "utf8");
    const count = before instanceof RegExp ? [...source.matchAll(before)].length : source.split(before).length - 1;
    assert.equal(count, 1, `the contract no longer has the text this case changes: ${before}`);
    writeFileSync(target, source.replace(before, () => after));
  }
  return compile(copy);
}
// Both contracts as they are after the deployment: from then on, two of the three upgrade keys decide.
function upgradable(vm, build = v1) {
  return Object.fromEntries(Object.entries({ record: vm.record, voting: vm }).map(([name, contract]) => {
    const upload = uploadRule(contract);
    upload({ wasm: build.contracts[name].wasm, authorizes_upload_contract: true }, [contract.id]);
    return [name, (wasm) => upload({ wasm, authorizes_upload_contract: true }, keys)];
  }));
}

const at = (n) => FIXTURE_START + (n - 1) * DAY, day = (vm, n) => vm.advanceTo(at(n));
const item = (author, index = 0) => ({ author, post_id: digest(`${index}/${author.toString("hex")}`), version: digest(`revision/${index}`) });
const items = (author, count) => Array.from({ length: count }, (_, i) => item(author, i));
function vote(vm, voter, post, take_back) {
  vm.openSocial.register(voter);
  return vm.call("vote", { voter, ...post, take_back }, voter).events;
}
function flag(vm, flagger, account, take_back) {
  vm.openSocial.register(flagger);
  return vm.call("flag", { flagger, account, take_back }, flagger).events;
}
// The same, but says "ok", or why it was refused.
const NONE = "you have no votes ready", tries = (...args) => { const answer = said(() => vote(...args)); return typeof answer === "string" ? answer : "ok"; };
// `since` is when the key of this account was stolen. 0 lets it vote again.
const stop = (vm, account, since, signers = keys) => vm.call("stop_account", { account, since }, signers).events;
// Anyone can send this, about any votes.
const takeBackStolen = (vm, votes) => vm.call("take_back_stolen", { votes: votes.map(([voter, { author, post_id }]) => Buffer.concat([author, voter, post_id])) }, []);
const voterOf = (vm, account) => vm.call("get_voter", { account }).result, isFounder = (vm, account) => voterOf(vm, account).founder;
// How many votes an account has, and how many of them are in use.
const counts = (vm, account) => { const voter = voterOf(vm, account); return [Number(voter.earned), inUse(voter)]; };
const totals = (vm, owner) => vm.record.call("get_totals", { owner }).result, balance = (vm, owner) => Number(vm.record.call("balance_of", { owner }).result.value);
const given = (vm, owner) => totals(vm, owner).pending.reduce((sum, { amount }) => sum + Number(amount) / 100, 0);
// Whom an account has flagged, and who has flagged it.
const flags = (vm, account) => ["get_flagged", "get_flagged_by"].map((method) => vm.call(method, { account, limit: 50 }).result.accounts);
const said = (run) => { try { return run(); } catch (error) { return error.message; } };
// Everything both contracts say about some accounts.
const everything = (vm, accounts) => [vm.call("get_calendar", {}).result, ...accounts.map((account) => [voterOf(vm, account), votesAbout(vm, account), totals(vm, account), flags(vm, account)])];
function random(seed) {
  return (limit) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed * limit / 2 ** 32); };
}
// The same community twice. Something happens to the first one, and nothing to the other.
function twice(...fixture) {
  const both = [0, 1].map(() => createFixture(...fixture)), inBoth = (run) => both.map(run);
  return { both, cast: (...args) => inBoth((vm) => vote(vm, ...args)), mark: (...args) => inBoth((vm) => flag(vm, ...args)), to: (n) => inBoth((vm) => day(vm, n)), same: (show) => assert.deepEqual(...inBoth(show)) };
}
// The voting contract with other founders. The first ones are Nia and Leo.
const made = {}, withFounders = (founders, { settings } = v1) => made[[settings.openSocial, ...founders]] ??= changed([], { ...settings, founders: founders.map((founder) => utils.encodeBase58(founder)) });

// Everything about votes that anyone can ask of the voting contract, but for setting it up.
const everyMethod = (vm, voter, author) => [
  ["a vote", () => vote(vm, voter, item(author, 3))], ["a take-back", () => vote(vm, voter, item(author, 1), BACK)],
  ["a stop", () => stop(vm, voter, FIXTURE_START)], ["a stolen vote", () => takeBackStolen(vm, [[voter, item(author, 1)]])],
  ["an account", () => voterOf(vm, voter)], ["one vote", () => vm.call("get_vote", { voter, ...item(author, 1) })], ["the calendar", () => vm.call("get_calendar", {})],
];

test("a new version that counts days differently refuses every vote and keeps the flags, and the right one carries on as if nothing had happened", async () => {
  const [author, friend, member] = ["author", "friend", "member"].map(fixtureAddress), everyone = [nia, leo, author, friend, member], posts = [...items(author, 4), item(friend)];
  await Promise.all([4, 15].map(async (open) => {
    const wasm = await changed([["OPEN: u64 = 8;", `OPEN: u64 = ${open};`]]), { both: [upgraded, untouched], cast, mark, to, same } = twice(posts, { voters: [member], earned: 3 }), upload = upgradable(upgraded).voting;
    cast(nia, posts[0]);
    cast(member, posts[4]);
    to(5);
    for (const voter of [nia, member]) cast(voter, posts[1]);
    cast(leo, posts[2]);
    for (const account of [author, nia]) mark(member, account);
    const before = everyone.map((account) => totals(upgraded, account));
    upload(wasm);
    for (const n of [5, 8]) {
      to(n);
      for (const voter of [nia, member]) for (const [asked, ask] of everyMethod(upgraded, voter, author)) assert.throws(ask, /the votes here were counted by other rules/, `${open} days, on day ${n}: ${asked}`);
    }
    assert.deepEqual(everyone.map((account) => totals(upgraded, account)), before);
    // None of the rules go by flags, so they don't depend on how votes are counted.
    mark(member, nia, BACK);
    mark(nia, friend);
    assert.deepEqual(flags(upgraded, friend), [[], [nia.toString("base64")]]);
    // The record doesn't need voting for anything to become final.
    to(9);
    assert.deepEqual([author, friend].map((account) => balance(upgraded, account)), [1, 1]);
    upload(v1.contracts.voting.wasm);
    same((vm) => everything(vm, everyone));
    cast(member, posts[1], BACK);
    cast(nia, posts[2]);
    assert.throws(() => vote(upgraded, nia, posts[0], BACK), /your vote on this post is final/);
    for (let n = 9; n <= 18; n++) { to(n); same((vm) => everything(vm, everyone)); }
    assert.deepEqual([balance(untouched, author), counts(untouched, member), flags(untouched, member)[0]], [4, [3, 0], [author.toString("base64")]]);
  }));
});

test("votes that an earlier version kept in another way are refused by every method", async () => {
  // Earlier votes were kept in another shape, with config.open (8) at protobuf field 6 (tag 48).
  const earlier = await changed([
    [/if \(message\.open != 0\) \{\n\s+writer\.uint32\(\d+\);/g, "if (message.open != 0) {\n        writer.uint32(48);", "proto/pov.ts"],
    [/case \d+:\n\s+message\.open = reader\.uint64\(\);/g, "case 6:\n            message.open = reader.uint64();", "proto/pov.ts"],
  ]);
  const build = { ...v1, contracts: { ...v1.contracts, voting: { ...v1.contracts.voting, wasm: earlier } } }, vm = createFixture(items(maya, 4), { build, voters: [eli], earned: 3 });
  for (const post of items(maya, 3)) vote(vm, eli, post);
  upgradable(vm, build).voting(v1.contracts.voting.wasm);
  for (const voter of [nia, eli]) for (const [asked, ask] of everyMethod(vm, voter, maya)) assert.throws(ask, /the votes here were counted by other rules/, asked);
  assert.throws(() => vm.call("initialize", { day: DAY }, votingId), /already initialized/);
});

test("an improved version takes over while votes are waiting, and nobody can tell", async () => {
  const wasm = await changed([[`"no vote to take back"`, `"you haven't voted on this post"`]]);
  const everyone = [nia, leo, maya, eli, fixtureAddress("member")], posts = everyone.flatMap((author) => items(author, 3)), { both, to, same } = twice(posts, { voters: everyone.slice(2), earned: 2 }), upload = upgradable(both[0]), draw = random(7);
  const cast = [], count = { accepted: 0, refused: 0, without: 0, across: 0, new: 0, flags: 0 };
  for (let n = 1; n <= 30; n++) {
    to(n);
    // With votes from eight different days on their way.
    if (n === 15) upload.voting(wasm);
    if (n === 16) upload.record(v1.contracts.record.wasm);
    for (let step = 0; step < 25; step++) {
      // Half of the time someone takes one of the last forty votes back, or gives it again.
      const old = draw(2) ? cast.at(-1 - draw(40)) : undefined, [voter, post] = [old?.voter ?? everyone[draw(5)], old?.post ?? posts[draw(15)]];
      const back = old ? !old.back : !draw(4), what = draw(20), votes = what > 2;
      const run = (vm) => votes ? vote(vm, voter, post, back) : what ? flag(vm, voter, post.author, back) : stop(vm, voter, back ? 0 : at(n));
      const [one, other] = both.map((vm) => said(() => run(vm))), isNew = one === "you haven't voted on this post";
      assert.deepEqual(isNew ? "no vote to take back" : one, other);
      count[isNew ? "new" : one === NONE ? "without" : typeof one === "string" ? "refused" : votes || !what ? "accepted" : "flags"]++;
      if (typeof one === "string" || !votes) continue;
      cast.push({ voter, post, back, n });
      if (old?.n < 15 && n >= 15) count.across++;
    }
    same((vm) => everything(vm, everyone));
  }
  assert.ok(count.accepted > 60 && count.refused > 40 && count.without > 10 && count.across > 5 && count.new > 5 && count.flags > 15, JSON.stringify(count));
});

for (const build of [v1, v2]) {
  test(`${build.settings.openSocial}: whoever steals a founder's key gets nothing out of it, and a new version puts someone else in the founder's place`, async () => {
    const [member, helper, friend] = ["member", "helper", "friend"].map(fixtureAddress), posts = items(maya, 5), theirs = items(friend, 5), everyone = [leo, maya, eli, member, helper, friend];
    const { both: [robbed, untouched], cast, to, same } = twice([...posts, ...theirs, item(helper)], { build, voters: [member, eli], earned: 2 }), upload = upgradable(robbed, build).voting;
    for (const voter of [nia, leo, member]) cast(voter, posts[0]);
    // On day 6 somebody steals Nia's key. They give to a friend and to a helper, who could vote with that in a
    // week. Everyone else carries on.
    to(6);
    const stolen = [...theirs, item(helper)].map((post) => [nia, post]);
    for (const one of stolen) vote(robbed, ...one);
    cast(leo, posts[1]);
    assert.deepEqual([friend, helper].map((account) => given(robbed, account)), [5, 1]);
    // Two days later, two of the upgrade keys stop it and put the new version in place.
    to(8);
    stop(robbed, nia, at(6));
    upload(await withFounders([newFounder, leo], build));
    // Whoever sends this can name every vote there is.
    takeBackStolen(robbed, [...stolen, ...[nia, leo, member].flatMap((voter) => posts.map((post) => [voter, post]))]);
    same((vm) => everything(vm, everyone));
    // Nia's key can't even take back what she gave before. The new founder does what she did.
    for (const [post, back] of [[posts[4]], [posts[0], BACK]]) assert.throws(() => vote(robbed, nia, post, back), /this account was stopped/);
    for (const [vm, founder] of [[robbed, newFounder], [untouched, nia]]) vote(vm, founder, posts[4]);
    cast(eli, posts[4]);
    cast(member, posts[0], BACK);
    for (let n = 8; n <= 16; n++) { to(n); same((vm) => everyone.map((account) => [voterOf(vm, account), totals(vm, account)])); }
    assert.deepEqual([maya, friend, helper].map((account) => balance(robbed, account)), [5, 0, 0]);
    // Once Nia has her account back, it's one like any other. She hasn't earned anything, so she has no votes.
    stop(robbed, nia, 0);
    assert.deepEqual([isFounder(robbed, nia), tries(robbed, nia, posts[2])], [false, NONE]);
  });
}

test("an account that was stopped stays stopped in every later version, until the keys let it vote again", async () => {
  const posts = items(maya, 4), vm = createFixture(posts, { voters: [eli], earned: 2 }), upload = upgradable(vm).voting;
  for (const who of [nia, eli]) vote(vm, who, posts[0]);
  day(vm, 2);
  for (const who of [nia, eli]) stop(vm, who, at(2));
  // Also in one that names him as a founder, or her again.
  for (const [founders, wasm] of [[[newFounder, eli], await withFounders([newFounder, eli])], [[nia, leo], v1.contracts.voting.wasm]]) {
    upload(wasm);
    for (const who of [nia, eli]) assert.deepEqual([isFounder(vm, who), tries(vm, who, posts[1])], [founders.includes(who), "this account was stopped"]);
  }
  for (const who of [nia, eli]) stop(vm, who, 0);
  // Neither what they gave before nor what they give now was stolen.
  assert.deepEqual([...posts.slice(1, 3).map((post) => tries(vm, eli, post)), ...posts.slice(1).map((post) => tries(vm, nia, post))], ["ok", NONE, "ok", "ok", "ok"]);
  takeBackStolen(vm, posts.flatMap((post) => [[nia, post], [eli, post]]));
  assert.equal(given(vm, maya), 6);
});

test("both founders can be replaced, one after the other, and what they did before stays", async () => {
  const [another, member] = ["another founder", "member"].map(fixtureAddress), posts = items(maya, 2), voters = [nia, leo, member], vm = createFixture(posts, { voters: [member], earned: 1 }), upload = upgradable(vm).voting;
  for (const voter of voters) vote(vm, voter, posts[0]);
  day(vm, 3);
  upload(await withFounders([newFounder, leo]));
  day(vm, 4);
  upload(await withFounders([newFounder, another]));
  assert.deepEqual([...voters, newFounder, another].map((account) => isFounder(vm, account)), [false, false, false, true, true]);
  assert.deepEqual([...voters, newFounder, another].map((account) => tries(vm, account, posts[1])), [NONE, NONE, NONE, "ok", "ok"]);
  day(vm, 12);
  assert.equal(balance(vm, maya), 5);
});

test("a vote is free if a founder cast it, and that doesn't change when they stop being one or a member becomes one", async () => {
  const posts = items(maya, 40), later = items(maya, 60).slice(40), vm = createFixture([...posts, ...later, ...items(nia, 2)], { voters: [eli], earned: 2 }), upload = upgradable(vm).voting;
  // Nia votes a lot as a founder, and earns 2 POV herself.
  for (const post of posts.slice(0, 30)) vote(vm, nia, post);
  for (const post of items(nia, 2)) vote(vm, leo, post);
  day(vm, 9);
  for (const post of posts.slice(30)) vote(vm, nia, post);
  // Then somebody else takes her place. She starts with everything she has earned.
  upload(await withFounders([newFounder, leo]));
  assert.deepEqual([isFounder(vm, nia), counts(vm, nia)], [false, [2, 0]]);
  // Taking back a free vote gives her none, and giving it again takes one of hers.
  assert.deepEqual([tries(vm, nia, posts[30], BACK), counts(vm, nia)], ["ok", [2, 0]]);
  assert.deepEqual([tries(vm, nia, posts[30]), counts(vm, nia)], ["ok", [2, 1]]);
  assert.deepEqual([tries(vm, nia, later[0]), tries(vm, nia, later[1]), tries(vm, nia, posts[31], BACK), tries(vm, nia, posts[31]), counts(vm, nia)], ["ok", NONE, "ok", NONE, [2, 2]]);
  assert.deepEqual([tries(vm, newFounder, later[0]), counts(vm, newFounder)], ["ok", [0, 0]]);

  // Both of Eli's votes are in use when he becomes a founder. That stays so until he takes them back.
  for (const post of later.slice(2, 4)) vote(vm, eli, post);
  upload(await withFounders([newFounder, eli]));
  assert.deepEqual([isFounder(vm, eli), counts(vm, eli)], [true, [2, 2]]);
  assert.deepEqual([tries(vm, eli, later[2], BACK), tries(vm, eli, later[2]), counts(vm, eli)], ["ok", "ok", [2, 1]], "the new one is free");
  assert.deepEqual([tries(vm, eli, later[3], BACK), counts(vm, eli)], ["ok", [2, 0]]);
  for (const post of later.slice(3, 10)) vote(vm, eli, post);
  // And when he stops, he has his two votes, and not one more for the free ones.
  upload(await withFounders([newFounder, leo]));
  assert.deepEqual([tries(vm, eli, later[3], BACK), counts(vm, eli)], ["ok", [2, 0]]);
  assert.deepEqual([later[10], later[11], later[12]].map((post) => tries(vm, eli, post)), ["ok", "ok", NONE]);
});

test("a founder who only retires needs nothing but the new version, and can still be stopped later if their key turns out to have been stolen", async () => {
  const posts = items(maya, 2), theirs = posts.map((post) => [nia, post]), vm = createFixture(posts);
  vote(vm, nia, posts[0]);
  day(vm, 2);
  vote(vm, nia, posts[1]);
  upgradable(vm).voting(await withFounders([newFounder, leo]));
  takeBackStolen(vm, theirs);
  assert.equal(given(vm, maya), 2);
  day(vm, 3);
  stop(vm, nia, at(2));
  takeBackStolen(vm, theirs);
  assert.equal(given(vm, maya), 1);
});

for (const build of [v1, v2]) {
  test(`${build.settings.openSocial}: after months of random votes, thefts, new founders and accounts that vote in the middle of their own vote, everyone's votes are counted right`, async () => {
    const members = Array.from({ length: 7 }, (_, i) => fixtureAddress(`month-${i}`)), everyone = [nia, leo, newFounder, eli, ...members], posts = everyone.flatMap((author) => items(author, 6));
    const versions = await Promise.all([[newFounder, leo], [newFounder, eli]].map(async (founders) => [founders, await withFounders(founders, build)]));
    const count = { cast: 0, without: 0, back: 0, stops: 0, takenBack: 0, inTheMiddle: 0 };
    for (const seed of [1, 2, 3]) {
      let founders = [nia, leo], host;
      const vm = createFixture(posts, { build, voters: [eli, ...members], earned: 2, engine: (...args) => host = createHost(...args) }), upload = upgradable(vm, build).voting, draw = random(seed), pick = (list) => list[draw(list.length)];
      const text = (account) => account.toString("base64"), now = () => Number(vm.call("get_calendar", {}).result.now), standing = new Map(), stopped = new Set(), had = new Map();
      // Which votes stand, going by the events alone, and which of them were free.
      const follow = (events) => { for (const { name, data: { voter, author, post_id, final_at, taken_back } } of events) {
        if (name !== "pov.voted") continue;
        if (taken_back) standing.delete(`${author} ${voter} ${post_id}`);
        else standing.set(`${author} ${voter} ${post_id}`, { voter, final_at, free: founders.map(text).includes(voter) });
      } };
      // Four of them have a contract of their own. Now and then it votes as well while Koinos asks it about a vote.
      for (const account of members.slice(0, 4)) {
        let deep = 0;
        host.wallet(account, (_, __, call) => {
          if (deep < 3 && draw(2)) {
            deep++;
            if (typeof said(() => call(votingId, ...vm.encode("vote", { voter: account, ...pick(posts), take_back: !draw(4) }), account)) !== "string") count.inTheMiddle++;
            deep--;
          }
          return true;
        });
      }
      for (let n = 1; n <= 60; n++) {
        if (n === 20 || n === 40) { const [next, wasm] = versions[n / 20 - 1]; upload(wasm); founders = next; }
        for (let step = 0; step < 12; step++) {
          vm.advanceTo(at(n) + step * DAY / 12);
          const what = draw(100);
          if (what < 88) {
            const answer = said(() => vote(vm, draw(3) ? pick(everyone) : pick(founders), pick(posts), !draw(5)));
            if (typeof answer !== "string") { follow(answer); count.cast++; } else if (answer === NONE) count.without++;
          } else if (what < 93) {
            // A stolen key, or the time of that theft again, when they know more. Sometimes it's a founder's.
            const account = stopped.size && draw(2) ? pick([...stopped]) : pick(everyone);
            stop(vm, account, at(Math.max(1, n - draw(9))));
            stopped.add(account);
            count.stops++;
          } else if (what < 97) for (const account of [...stopped].slice(0, 2)) { stop(vm, account, 0); stopped.delete(account); }
          else {
            const { events } = vm.call("take_back_stolen", { votes: [...standing.keys()].map((key) => Buffer.concat(key.split(" ").map((part) => Buffer.from(part, "base64")))) });
            count.takenBack += events.filter(({ name }) => name === "pov.voted").length;
            follow(events);
          }
        }
        for (const account of everyone) {
          const [earned, used] = counts(vm, account), when = `seed ${seed}, day ${n}`;
          // Each vote that isn't final, and wasn't free, is in use until it is.
          assert.deepEqual(voterOf(vm, account).open.flatMap(({ final_at, votes }) => Array(Number(votes)).fill(final_at)), [...standing.values()].filter(({ voter, final_at, free }) => !free && voter === text(account) && Number(final_at) > now()).map(({ final_at }) => final_at).sort(), when);
          const before = had.get(account) ?? [0, 0];
          assert.ok(used <= earned && earned === balance(vm, account) && earned >= before[0], `${when}: ${used} of ${earned}`);
          if (used < before[1]) count.back++;
          had.set(account, [earned, used]);
        }
      }
    }
    assert.ok(count.cast > 500 && count.without > 50 && count.back > 100 && count.stops > 80 && count.takenBack > 10 && count.inTheMiddle > 40, JSON.stringify(count));
  });
}
