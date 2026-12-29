// What a vote and a flag do, rule by rule. Then what can be done if somebody's key is stolen, and what
// comes of attacks. How many votes people have is in votes.test.mjs. Everything goes through both compiled contracts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Contract, utils } from "koilib";
import { countFinal, flaggedBy, standingFlags, standingVotes } from "./totals.mjs";
import { createFixture as fixture, DAY, FIXTURE_START, inUse, people, posts as fixturePosts } from "./fixtures.mjs";
import { createHost } from "./host.mjs";
import { DELETED, FRIENDS, HIDDEN } from "./open-social.mjs";
import { CALL, createVm, digest, fixtureAddress, recordId, TRANSACTION, UPLOAD, uploadRule, v1, votingId } from "./vm.mjs";

const [nia, leo, maya, eli] = people;
const [first, second] = fixturePosts;
const upgradeKeys = ["upgrade-1", "upgrade-2", "upgrade-3"].map(fixtureAddress);

const dayStart = (n) => FIXTURE_START + (n - 1) * DAY;
const dayOf = (time) => (Number(time) - FIXTURE_START) / DAY + 1;
const day = (vm, n) => vm.advanceTo(dayStart(n));
const lastMomentOf = (vm, n) => vm.advanceTo(dayStart(n + 1) - 1);
const text = (address) => address.toString("base64");
const names = (label, count) => Array.from({ length: count }, (_, i) => fixtureAddress(`${label}-${i}`));
const item = (author, index = 0) => ({ author, post_id: digest(`${index}/${author.toString("hex")}`), version: digest(`revision/${index}`) });
const items = (author, count) => Array.from({ length: count }, (_, i) => item(author, i));
const inOrder = (accounts) => accounts.toSorted(Buffer.compare).map(text);
function random(seed) {
  return (limit) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed * limit / 2 ** 32); };
}

// Whoever does something here is on Open Social, and signs it with the account's own key.
function act(vm, account, method, args) {
  vm.openSocial.register(account);
  return vm.call(method, args, account);
}
const vote = (vm, voter, post) => act(vm, voter, "vote", { voter, ...post });
const takeBack = (vm, voter, { author, post_id }) => act(vm, voter, "vote", { voter, author, post_id, take_back: true });
const flag = (vm, flagger, account) => act(vm, flagger, "flag", { flagger, account });
const unflag = (vm, flagger, account) => act(vm, flagger, "flag", { flagger, account, take_back: true });
const voterOf = (vm, account) => vm.call("get_voter", { account }).result;
// How many of an account's votes are in use, and how many are ready.
const used = (vm, account) => inUse(voterOf(vm, account)), ready = (vm, account) => Number(voterOf(vm, account).earned) - used(vm, account);
// Two of the upgrade keys stop an account: `since` is when its key was stolen. 0 lets it vote again.
const stop = (vm, account, since, signers = upgradeKeys.slice(0, 2), caller) => vm.call("stop_account", { account, since }, signers, caller);
const calendar = (vm) => vm.call("get_calendar", {}).result;
const voteOf = (vm, voter, { author, post_id }) => vm.call("get_vote", { voter, author, post_id }).result.value;
const said = ({ events }, what) => events.filter(({ name }) => name === what).map(({ data }) => data);
const voted = (done) => said(done, "pov.voted");

const balance = (vm, owner) => Number(vm.record.call("balance_of", { owner }).result.value);
const supply = (vm) => Number(vm.record.call("total_supply", {}).result.value);
// What an author is waiting for: the day it's final, and how much that is. The record counts in hundredths.
// What it says was given to them is all theirs.
function waits(vm, owner) {
  const { given, pending } = vm.record.call("get_totals", { owner }).result;
  assert.equal(Number(given) / 100, balance(vm, owner));
  return pending.map(({ final_at, amount }) => [dayOf(final_at), Number(amount) / 100]);
}
// On which days an account's votes are ready again, and how many each time.
const comeBack = (vm, account) => voterOf(vm, account).open.map(({ final_at, votes }) => [dayOf(final_at), Number(votes)]);
const now = (vm) => Number(calendar(vm).now);
// The record's whole list of who gave to an account, or of whom it gave to, in pages of three.
function list(vm, method, account) {
  const byOwner = method === "get_amounts_by_owner", [of, key] = byOwner ? ["owner", "token_id"] : ["token_id", "owner"], found = [];
  for (;;) {
    const { values } = vm.record.call(method, { [of]: account, limit: 3, ...(found.length && { start: Buffer.from(found.at(-1)[key], "base64") }) }).result;
    found.push(...values);
    if (values.length < 3) return found.map((entry) => [entry[key], Number(entry.amount) / 100, Number(entry.pending) / 100]);
  }
}
const givenTo = (vm, owner) => list(vm, "get_amounts_by_owner", owner);
// Whom an account has flagged, or who has flagged it, in pages.
function flags(vm, method, account, limit = 3) {
  const found = [];
  for (;;) {
    const { accounts } = vm.call(method, { account, limit, ...(found.length && { start: Buffer.from(found.at(-1), "base64") }) }).result;
    found.push(...accounts);
    if (accounts.length < limit) return found;
  }
}
// Someone's POV as `reader` sees it: what the record says, less what the accounts gave that they have flagged.
const seenBy = (vm, reader, owner) => balance(vm, owner) - flags(vm, "get_flagged", reader).reduce((sum, account) => sum + Number(vm.record.call("get_amount", { owner, token_id: Buffer.from(account, "base64") }).result.amount) / 100, 0);
// Everything that a vote can change, for some people.
const numbers = (vm, people) => [supply(vm), ...people.map((account) => [voterOf(vm, account), balance(vm, account), waits(vm, account), givenTo(vm, account), list(vm, "get_amounts_by_token", account)])];

test("the ABIs offer votes, flags, a stop for stolen keys and reads, and no way to make or move POV but a vote", () => {
  const abi = (name) => JSON.parse(v1.contracts[name].abi), methods = (name, writes) => Object.entries(abi(name).methods).filter(([, method]) => writes !== method.read_only).map(([method]) => method).sort();
  assert.deepEqual([methods("voting", true), methods("voting", false)], [
    ["flag", "initialize", "stop_account", "take_back_stolen", "vote"], ["get_calendar", "get_flagged", "get_flagged_by", "get_vote", "get_voter"],
  ]);
  assert.deepEqual(methods("record", true), ["approve", "give", "transfer"], "the voting contract's own, and two that always refuse");
  assert.deepEqual(methods("record", false), [
    "balance_of", "decimals", "get_amount", "get_amounts_by_owner", "get_amounts_by_token", "get_info", "get_totals", "name", "symbol", "total_supply",
  ]);
  const events = (name) => Object.keys(abi(name).events).sort();
  assert.deepEqual([events("voting"), events("record")], [["pov.account_stopped", "pov.flagged", "pov.voted"], ["soulbound.amount_event"]]);
  assert.doesNotMatch(v1.contracts.voting.abi, /transfer|allowance|approv|weight|week|pool|settle/);
});

test("setup is authorized, for one chain, one-time, and voting can begin on a later date", () => {
  const vm = createVm(FIXTURE_START), args = { day: 10_000 }, build = v1;
  const elsewhere = createVm(FIXTURE_START, { build: { ...build, settings: { ...build.settings, chainId: utils.encodeBase64url(Buffer.from("different chain")) } } });
  assert.throws(() => elsewhere.call("initialize", args, votingId), /wrong chain id/);
  assert.throws(() => vm.call("initialize", args, nia), /authorization failed/);
  for (const day of [0, 9999, DAY + 1]) {
    assert.throws(() => vm.call("initialize", { day }, votingId), /a day must last between 10 seconds and 24 hours/);
  }
  // A mistyped year would close voting until then, and setup can't run twice.
  assert.throws(() => vm.call("initialize", { ...args, starts_at: FIXTURE_START - 1 }, votingId), /cannot begin in the past/);
  for (const late of [FIXTURE_START + 60 * DAY + 1, Date.UTC(2127, 0, 15)]) {
    assert.throws(() => vm.call("initialize", { ...args, starts_at: late }, votingId), /cannot begin more than 60 days from now/);
  }
  assert.throws(() => calendar(vm), /not initialized/);
  vm.call("initialize", args, votingId);
  assert.throws(() => vm.call("initialize", args, votingId), /already initialized/);
  assert.deepEqual(calendar(vm), { starts_at: String(FIXTURE_START), day: "10000", now: String(FIXTURE_START), final_at: String(FIXTURE_START + 80_000) });

  const later = createVm(FIXTURE_START), opens = FIXTURE_START + 60 * DAY;
  later.openSocial.publish(first);
  for (const who of [nia, eli]) later.openSocial.register(who);
  later.call("initialize", { day: DAY, starts_at: opens }, votingId);
  // Anyone can see when it begins.
  later.advanceTo(opens - 1);
  assert.deepEqual([calendar(later).starts_at, calendar(later).final_at], [String(opens), "0"]);
  for (const voter of [nia, eli]) for (const run of [vote, takeBack]) assert.throws(() => run(later, voter, first), /voting has not begun yet/);
  later.advanceTo(opens);
  assert.equal(calendar(later).final_at, String(opens + 8 * DAY));
  for (const founder of [nia, leo]) vote(later, founder, first);
  assert.deepEqual(waits(later, maya), [[69, 2]]);
});

// ---- Votes ----

test("an upvote gives the author one POV with the voter's address on it, whoever votes", () => {
  const vm = fixture([first, second], { voters: [eli], earned: 2 }), final_at = String(dayStart(9));
  const [cast, ...rest] = vote(vm, nia, first).events.toReversed();
  assert.deepEqual([cast.from, cast.name, cast.data, cast.impacted], ["voting", "pov.voted", {
    voter: text(nia), author: text(maya), post_id: text(first.post_id), at: String(FIXTURE_START), final_at, taken_back: false,
  }, [text(nia), text(maya)]]);
  // The record says it in its own words, before the vote is done.
  assert.deepEqual(rest.map(({ from, name, data }) => [from, name, data]), [["record", "soulbound.amount_event", {
    token_id: text(nia), owner: text(maya), amount: "0", pending: [{ final_at, amount: "100" }],
  }]]);
  // The other founder's does exactly the same, and so does a member's, however much POV they have.
  for (const voter of [leo, eli]) vote(vm, voter, first);
  assert.deepEqual([balance(vm, maya), waits(vm, maya)], [0, [[9, 3]]]);
  lastMomentOf(vm, 8);
  assert.deepEqual([balance(vm, maya), supply(vm)], [0, 2]);
  day(vm, 9);
  assert.deepEqual([balance(vm, maya), waits(vm, maya), supply(vm)], [3, [], 5]);
  assert.equal(balance(vm, eli), 2, "it takes nothing from the voter");
  assert.deepEqual(givenTo(vm, maya), inOrder([nia, leo, eli]).map((voter) => [voter, 1, 0]));
});

test("someone who hasn't earned anything can't vote, and nothing is stored for them. One upvote is enough to let them in", () => {
  const stranger = fixtureAddress("stranger"), vm = fixture([first, second, item(stranger)]);
  vote(vm, nia, item(stranger));
  lastMomentOf(vm, 8);
  const before = [vm.stored(), vm.record.stored()];
  for (const [voter, post] of [[stranger, first], [maya, second], [eli, first]]) {
    assert.throws(() => vote(vm, voter, post), /you have no votes ready/);
    assert.throws(() => takeBack(vm, voter, post), /no vote to take back/);
  }
  assert.deepEqual([vm.stored(), vm.record.stored()], before);
  // Once that upvote is final, the stranger can vote. Nobody else has to agree.
  day(vm, 9);
  vote(vm, stranger, first);
  assert.deepEqual(waits(vm, maya), [[17, 1]]);
  assert.throws(() => vote(vm, stranger, second), /you have no votes ready/);
});

test("everyone can cast all of their votes at once, and a founder as many as they like", () => {
  const authors = names("author", 4), posts = authors.flatMap((author) => items(author, 250)), vm = fixture(posts, { voters: [maya], earned: 600 });
  // A thousand in one go from a founder. Nobody has to wait for anything.
  for (const p of posts) vote(vm, nia, p);
  // Maya has earned 600 POV, so she can do the same 600 times.
  for (const [i, p] of posts.entries()) i < 600 ? vote(vm, maya, p) : assert.throws(() => vote(vm, maya, p), /you have no votes ready/);
  assert.deepEqual(authors.map((author) => waits(vm, author)), [500, 500, 350, 250].map((given) => [[9, given]]));
  day(vm, 9);
  assert.deepEqual([supply(vm), givenTo(vm, authors[2])], [600 + 1600, inOrder([maya, nia]).map((giver) => [giver, giver === text(maya) ? 100 : 250, 0])]);
});

test("one vote per account and post, never on your own post, and never with someone else's signature", () => {
  const vm = fixture([first, second, item(nia), item(leo)], { voters: [maya, eli] });
  for (const signer of [leo, votingId, recordId, []]) {
    assert.throws(() => vm.call("vote", { voter: nia, ...first }, signer), /authorization failed/);
  }
  vote(vm, nia, first);
  const before = [waits(vm, maya), voteOf(vm, nia, first)];
  day(vm, 2);
  assert.throws(() => vote(vm, nia, first), /this is already your vote on this post/);
  assert.deepEqual([waits(vm, maya), voteOf(vm, nia, first)], before, "voting again doesn't start it over");
  // The founders can vote for each other, but not for themselves either.
  vote(vm, nia, item(leo));
  vote(vm, leo, item(nia));
  assert.deepEqual([waits(vm, leo), waits(vm, nia)], [[[10, 1]], [[10, 1]]]);
  for (const [voter, post] of [[maya, first], [nia, item(nia)]]) for (const run of [vote, takeBack]) assert.throws(() => run(vm, voter, post), /cannot vote on your own post/);
  assert.throws(() => vote(vm, maya, { ...first, author: eli }), /someone else wrote this post/, "naming another author doesn't help");
  assert.throws(() => takeBack(vm, eli, first), /no vote to take back/);
  assert.throws(() => vote(vm, maya, item(eli)), /post not found/);
  assert.throws(() => vote(vm, eli, { ...first, version: second.version }), /post version does not match/);
  for (const [change, refusal] of [
    [{ version: undefined }, /post version is required/], [{ version: Buffer.alloc(31) }, /post version must be 32 bytes/], [{ post_id: Buffer.alloc(33) }, /post id too large/],
    [{ post_id: undefined }, /post id is required/], [{ author: undefined }, /author is required/], [{ author: Buffer.alloc(24) }, /author must be a 25-byte address/],
  ]) assert.throws(() => vote(vm, eli, { ...first, ...change }), refusal);
  assert.deepEqual(waits(vm, maya), [[9, 1]]);
});

test("every vote can be taken back for seven full days, at any moment of a day, and then it's final", () => {
  for (const at of [0, 1, DAY - 1, DAY, 3.5 * DAY, 7 * DAY - 1, 11 * DAY + 5]) {
    const posts = items(maya, 3), vm = fixture(posts), cast = FIXTURE_START + at;
    vm.advanceTo(cast);
    const final = Number(calendar(vm).final_at), when = (p) => { const vote = voteOf(vm, nia, p); return vote && [Number(vote.at), Number(vote.final_at)]; };
    assert.ok(final - cast >= 7 * DAY && final - cast <= 8 * DAY, `${(final - cast) / DAY} days, and anyone can see it before they vote`);
    for (const p of posts) assert.deepEqual(voted(vote(vm, nia, p)).map((said) => Number(said.final_at)), [final]);
    vm.advanceTo(final - 1);
    assert.deepEqual([when(posts[0]), balance(vm, maya)], [[cast, final], 0]);
    for (const p of posts.slice(0, 2)) takeBack(vm, nia, p);
    // Whoever votes again has a full week again.
    vote(vm, nia, posts[1]);
    const [, later] = when(posts[1]);
    assert.ok(later - (final - 1) >= 7 * DAY && later - (final - 1) <= 8 * DAY);
    vm.advanceTo(final);
    assert.deepEqual([...posts.map(when), balance(vm, maya)], [null, [final - 1, later], [cast, final], 1]);
    assert.throws(() => takeBack(vm, nia, posts[2]), /your vote on this post is final/);
    vm.advanceTo(later);
    assert.throws(() => takeBack(vm, nia, posts[1]), /your vote on this post is final/);
    assert.equal(balance(vm, maya), 2);
  }
});

test("a vote can be taken back and given again as often as you like, and leaves nothing behind", () => {
  const vm = fixture([first], { voters: [eli], earned: 1 }), stored = () => [vm, vm.record].map((contract) => contract.stored().filter(({ key }) => key.length).length), before = stored();
  vote(vm, eli, first);
  for (const d of [2, 2, 3, 7, 8]) {
    day(vm, d);
    const at = String(dayStart(d)), final_at = String(dayStart(d + 8)), about = { voter: text(nia), author: text(maya), post_id: text(first.post_id), at };
    const cast = { ...about, final_at, taken_back: false };
    assert.deepEqual([voted(vote(vm, nia, first)), voteOf(vm, nia, first), waits(vm, maya)], [[cast], cast, [[9, 1], [d + 8, 1]]]);
    assert.deepEqual([voted(takeBack(vm, nia, first)), voteOf(vm, nia, first), waits(vm, maya)], [[{ ...about, final_at: "0", taken_back: true }], null, [[9, 1]]]);
  }
  takeBack(vm, eli, first);
  assert.deepEqual([stored(), waits(vm, maya)], [before, []]);
  day(vm, 30);
  assert.equal(balance(vm, maya), 0);
});

// ---- Flags ----

test("anyone can flag an account in public and take that back, and nobody's numbers change", () => {
  const newcomer = fixtureAddress("newcomer"), everyone = [nia, leo, maya, eli, newcomer], vm = fixture([first, second], { voters: [eli], earned: 1 });
  vote(vm, eli, first);
  day(vm, 9);
  const before = numbers(vm, everyone), stored = [vm.stored(), vm.record.stored()];
  // A founder, a member, and someone without any POV.
  for (const flagger of [nia, eli, newcomer]) {
    const { events } = flag(vm, flagger, maya);
    assert.deepEqual(events.map(({ from, name, data, impacted }) => [from, name, data, impacted]), [["voting", "pov.flagged", { flagger: text(flagger), account: text(maya), taken_back: false }, [text(flagger), text(maya)]]]);
  }
  // A founder can be flagged like everyone else, and people can flag each other.
  flag(vm, eli, nia);
  flag(vm, maya, eli);
  // Doing it twice is the same as once.
  flag(vm, eli, nia);
  assert.deepEqual(everyone.map((account) => [flags(vm, "get_flagged", account), flags(vm, "get_flagged_by", account)]), [
    [[maya], [eli]], [[], []], [[eli], [nia, eli, newcomer]], [[nia, maya], [maya]], [[maya], []],
  ].map((both) => both.map(inOrder)));
  assert.deepEqual(numbers(vm, everyone), before);
  // Only whoever flagged someone sees other numbers. Eli gave Maya the only POV she has.
  assert.deepEqual(everyone.map((reader) => seenBy(vm, reader, maya)), [1, 1, 0, 1, 1]);
  assert.deepEqual(said(unflag(vm, maya, eli), "pov.flagged"), [{ flagger: text(maya), account: text(eli), taken_back: true }]);
  assert.equal(seenBy(vm, maya, maya), 1);
  for (const [flagger, account] of [[nia, maya], [eli, maya], [newcomer, maya], [eli, nia], [eli, nia]]) unflag(vm, flagger, account);
  assert.deepEqual([numbers(vm, everyone), [vm.stored(), vm.record.stored()]], [before, stored], "nothing is left of it");
});

test("a flag carries the name of whoever signs it, and never someone else's", () => {
  const vm = fixture([first], { voters: [eli] }), phone = fixtureAddress("phone"), cast = (args, signer, caller) => vm.call("flag", { flagger: eli, account: maya, ...args }, signer, caller);
  for (const take_back of [false, true]) {
    for (const signer of [nia, maya, votingId, []]) assert.throws(() => cast({ take_back }, signer), /authorization failed/);
    assert.throws(() => cast({ take_back }, eli, fixtureAddress("another contract")), /authorization failed/, "not through another contract either");
    assert.throws(() => cast({ take_back, account: eli }, eli), /cannot flag yourself/);
    assert.throws(() => cast({ take_back, flagger: phone }, phone), /unregistered/);
    for (const [change, refusal] of [
      [{ account: undefined }, /account is required/], [{ account: Buffer.alloc(24) }, /account must be a 25-byte address/],
      [{ flagger: undefined }, /flagger is required/], [{ flagger: Buffer.alloc(26) }, /flagger must be a 25-byte address/],
    ]) assert.throws(() => cast({ take_back, ...change }, eli), refusal);
    // A phone that may vote for its account can do this as well.
    assert.throws(() => cast({ take_back, device: phone }, phone), take_back ? /device expired/ : /unknown device/);
    if (take_back) continue;
    vm.openSocial.addDevice(eli, phone, { capabilities: 128, expiresAt: FIXTURE_START + 1000 });
    cast({ device: phone }, phone);
    vm.advanceTo(FIXTURE_START + 1000);
  }
  assert.deepEqual(flags(vm, "get_flagged_by", maya), [text(eli)]);
});

test("flags don't go by the rules for voting, so they work before it begins and for as long as the contract is there", () => {
  const vm = createVm(FIXTURE_START);
  flag(vm, eli, maya);
  assert.throws(() => calendar(vm), /not initialized/);
  vm.call("initialize", { day: DAY, starts_at: dayStart(5) }, votingId);
  flag(vm, nia, maya);
  day(vm, 1000);
  assert.deepEqual(flags(vm, "get_flagged_by", maya), inOrder([eli, nia]));
  unflag(vm, eli, maya);
  assert.deepEqual(flags(vm, "get_flagged_by", maya), [text(nia)]);
});

test("anyone can read in pages whom an account has flagged and who has flagged it", () => {
  // Someone whose address comes right before Maya's, and someone right after. Their flags aren't hers.
  const beside = (step) => { const next = Buffer.from(maya); next[24] += step; return next; }, neighbours = [beside(-1), beside(1)];
  const crowd = names("crowd", 100), vm = fixture([]);
  for (const other of crowd) { flag(vm, other, maya); flag(vm, maya, other); }
  for (const other of neighbours) { flag(vm, nia, other); flag(vm, other, nia); }
  for (const method of ["get_flagged", "get_flagged_by"]) {
    for (const limit of [1, 7, 50]) assert.deepEqual(flags(vm, method, maya, limit), inOrder(crowd));
    assert.deepEqual(neighbours.map((other) => flags(vm, method, other)), [[text(nia)], [text(nia)]]);
    for (const limit of [0, 51, -1]) assert.throws(() => flags(vm, method, maya, limit), /limit must be between 1 and 50/);
    assert.throws(() => vm.call(method, { limit: 3 }), /account is required/);
    assert.throws(() => vm.call(method, { account: maya, start: Buffer.alloc(24), limit: 3 }), /start must be a 25-byte address/);
  }
});

// ---- Open Social ----

test("posts come from Open Social: an upvote needs the current public version, and taking it back needs nothing", () => {
  const posts = items(maya, 4), vm = fixture(posts), [edited, ...others] = posts, next = { ...edited, version: digest("a new version") };
  vote(vm, nia, edited);
  vm.openSocial.publish(next);
  assert.throws(() => vote(vm, leo, edited), /post version does not match/);
  vote(vm, leo, next);
  // An author can't keep an upvote that someone wants back.
  for (const [p, change] of [[others[0], { state: HIDDEN }], [others[1], { state: DELETED }], [others[2], { audience: FRIENDS }]]) {
    vote(vm, nia, p);
    vm.openSocial.publish({ post_id: p.post_id, ...change });
    assert.throws(() => vote(vm, leo, p), /only a public post can be upvoted/);
    takeBack(vm, nia, p);
    assert.throws(() => vote(vm, nia, p), /only a public post can be upvoted/);
  }
  assert.deepEqual(waits(vm, maya), [[9, 2]]);
});

test("if Open Social ever named another author for a post, votes would stay where they are", () => {
  const vm = fixture([first, second]), moved = { ...first, author: leo };
  vote(vm, nia, first);
  vm.openSocial.publish(moved);
  assert.throws(() => vote(vm, leo, first), /someone else wrote this post/);
  assert.throws(() => takeBack(vm, nia, moved), /no vote to take back/);
  assert.deepEqual([waits(vm, maya), waits(vm, leo)], [[[9, 1]], []]);
  // Taking a vote back asks nothing about the post, so that always works.
  takeBack(vm, nia, first);
  assert.deepEqual([waits(vm, maya), waits(vm, leo)], [[], []]);
});

test("people come from Open Social: a vote belongs to the account, whichever key or device signs", () => {
  const posts = items(maya, 6), vm = fixture(posts, { voters: [eli] }), [phone, tablet, newKey, stranger] = ["phone", "tablet", "new key", "stranger"].map(fixtureAddress);
  const cast = (voter, signer, device, p = posts[0], take_back = false) => vm.call("vote", { voter, ...p, take_back, ...(device && { device }) }, signer);
  assert.throws(() => cast(stranger, stranger), /unregistered/, "not on Open Social yet");
  const SUPPORT = 128, soon = FIXTURE_START + 1000;
  assert.throws(() => cast(eli, phone, phone), /unknown device/);
  vm.openSocial.addDevice(eli, phone, { capabilities: 255 - SUPPORT, expiresAt: soon });
  assert.throws(() => cast(eli, phone, phone), /capability not granted/);
  vm.openSocial.addDevice(eli, phone, { capabilities: SUPPORT, expiresAt: soon });
  vm.openSocial.addDevice(eli, tablet, { capabilities: SUPPORT, expiresAt: soon, revoked: true });
  assert.throws(() => cast(eli, tablet, tablet), /device revoked/);
  assert.throws(() => cast(eli, eli, phone), /authorization failed/, "the device it names has to sign");
  assert.throws(() => cast(eli, phone), /authorization failed/, "and a device has to be named");
  cast(eli, phone, phone);
  assert.throws(() => cast(eli, eli), /this is already your vote on this post/);
  // A founder's device can vote like anyone's.
  vm.openSocial.addDevice(nia, tablet, { capabilities: 255, expiresAt: soon });
  cast(nia, tablet, tablet);
  assert.deepEqual(givenTo(vm, maya).map(([giver]) => giver), inOrder([nia, eli]));
  vm.advanceTo(soon);
  assert.throws(() => cast(eli, phone, phone, posts[1]), /device expired/);
  // Eli loses his key and recovers the account with a new one. Everything stays his, also his votes.
  vm.openSocial.register(eli, newKey);
  assert.throws(() => cast(eli, eli, undefined, posts[1]), /authorization failed/);
  cast(eli, newKey, undefined, posts[1]);
  cast(eli, newKey, undefined, posts[0], true);
  assert.deepEqual([givenTo(vm, maya).find(([giver]) => giver === text(eli)), used(vm, eli)], [[text(eli), 0, 1], 1]);
});

test("another contract can't vote for someone, not even in a transaction they signed", () => {
  // Nia signs something else, and the contract she signed it for calls voting as well.
  const other = fixtureAddress("another contract");
  for (const engine of [undefined, createHost]) {
    const vm = fixture([first], { engine, voters: [other], earned: 1 }), cast = (voter, take_back, caller) => vm.call("vote", { voter, ...first, take_back }, nia, caller);
    assert.throws(() => cast(nia, false, other), /authorization failed/);
    cast(nia, false);
    assert.throws(() => cast(nia, true, other), /authorization failed/);
    assert.deepEqual(waits(vm, maya), [[9, 1]]);
    // With POV of its own it can vote for itself, like anyone.
    cast(other, false, other);
    assert.deepEqual(waits(vm, maya), [[9, 2]]);
  }
});

test("a vote asks Open Social two questions: may this account do it, and what is this post. A flag asks only the first", () => {
  const vm = fixture([first], { voters: [eli], earned: 1 }), asked = [], identity = utils.decodeBase58(v1.settings.identity), method = (name) => digest(name).readUInt32BE();
  const { answer } = vm.openSocial, who = ["identity", method("resolve_actor")], what = ["publications", method("get_post")];
  vm.openSocial.answer = (id, entry, args, now) => { asked.push([Buffer.from(id).equals(identity) ? "identity" : "publications", entry]); return answer(id, entry, args, now); };
  for (const [run, expected] of [
    ...[nia, eli].flatMap((account) => [[() => vote(vm, account, first), [who, what]], [() => takeBack(vm, account, first), [who]], [() => flag(vm, account, maya), [who]], [() => unflag(vm, account, maya), [who]]]),
    ...[() => stop(vm, eli, FIXTURE_START), () => takeBackStolen(vm), () => flags(vm, "get_flagged", eli), () => voterOf(vm, eli)].map((run) => [run, []]),
  ]) {
    asked.length = 0;
    run();
    assert.deepEqual(asked, expected);
  }
});

// ---- The contracts themselves ----

test("a new version of either contract needs two of the three upgrade keys", () => {
  const [a, b, c] = upgradeKeys, vm = fixture([first]);
  for (const [name, contract] of [["voting", vm], ["record", vm.record]]) {
    const upload = uploadRule(contract), { wasm } = v1.contracts[name], next = { wasm, authorizes_upload_contract: true };
    assert.throws(() => upload(next, [a, b, c]), /not authorized/, "the first upload is the contract's own key");
    upload(next, [contract.id]);
    if (name === "voting") { vote(vm, nia, first); flag(vm, eli, nia); }
    // One upgrade key is never enough, not even with every other key there is.
    for (const signers of [[], [contract.id], [a, a], [nia, leo, votingId, recordId], ...upgradeKeys.flatMap((key) => [[key], [nia, leo, votingId, recordId, key]])]) {
      assert.throws(() => upload(next, signers), /not authorized/);
    }
    for (const signers of [[a, b], [b, a], [a, c], [b, c], upgradeKeys]) upload(next, signers);
    assert.deepEqual([waits(vm, maya), flags(vm, "get_flagged_by", nia)], [[[9, 1]], [text(eli)]], "a new version keeps everything that was recorded");
    // For anything else that Koinos asks a contract about itself, two upgrade keys mean nothing.
    assert.deepEqual([CALL, TRANSACTION, UPLOAD].map((type) => contract.authorizes(type, upgradeKeys)), [false, false, true]);
    // Koinos goes by what the last upload said. One that leaves the setting out hands the contract back to its own key.
    upload({ wasm }, [a, b]);
    assert.throws(() => upload(next, [a, b]), /not authorized/);
    upload(next, [contract.id]);
  }
});

test("Koinos's library can write a vote and a flag and read them from the ABI, with ordinary addresses", async () => {
  const abi = JSON.parse(v1.contracts.voting.abi), vm = fixture([first]), address = (bytes) => utils.encodeBase58(bytes), base64 = (bytes) => utils.encodeBase64url(bytes);
  const provider = { readContract: async ({ entry_point, args }) => ({ result: base64(vm.run(entry_point, utils.decodeBase64url(args ?? "")).value) }) };
  const contract = new Contract({ id: address(votingId), abi, provider }), device = address(fixtureAddress("phone"));
  const written = [
    ["vote", { voter: address(nia), author: address(maya), post_id: base64(first.post_id), version: base64(first.version), device, take_back: true }],
    ["flag", { flagger: address(eli), account: address(nia), device, take_back: true }],
  ];
  for (const [name, args] of written) {
    const { call_contract: { entry_point, args: encoded } } = await contract.encodeOperation({ name, args });
    assert.equal(entry_point, digest(name).readUInt32BE());
    assert.deepEqual(await contract.serializer.deserialize(encoded, `pov.${name}_arguments`), args);
  }
  const ask = async (method, account) => (await contract.functions[method]({ account: address(account), limit: 50 })).result;
  // For an empty page, the library returns nothing at all.
  assert.equal(await ask("get_flagged_by", nia), undefined);
  vote(vm, nia, first);
  for (const flagger of [maya, eli]) flag(vm, flagger, nia);
  assert.deepEqual([await ask("get_flagged_by", nia), await ask("get_flagged", eli)], [{ accounts: [maya, eli].toSorted(Buffer.compare).map(address) }, { accounts: [address(nia)] }]);
  const { result } = await contract.functions.get_vote({ voter: address(nia), author: address(maya), post_id: base64(first.post_id) });
  assert.deepEqual(result, { value: { voter: address(nia), author: address(maya), post_id: base64(first.post_id), at: String(FIXTURE_START), final_at: String(dayStart(9)) } });
});

// Random votes for some days, at any moment of them: new ones, some taken back and given again, and tries to
// take back what is final. Now and then the upgrade keys stop a member, or let one vote again. `between` runs
// before each of them.
function play(vm, { voters, posts, days, draw, steps = 8, perDay = () => {}, between = () => {} }) {
  const events = [], tried = [], count = { cast: 0, again: 0, takenBack: 0 }, refused = new Set();
  for (let d = 1; d <= days; d++) {
    day(vm, d);
    perDay(events);
    for (const time of Array.from({ length: steps }, () => dayStart(d) + draw(DAY)).sort((a, b) => a - b)) {
      vm.advanceTo(time);
      if (!draw(25)) {
        const account = voters[2 + draw(voters.length - 2)];
        stop(vm, account, voterOf(vm, account).stopped_since === "0" ? time : 0);
      }
      between();
      const old = tried.length && draw(5) < 3 ? tried.at(-1 - draw(Math.min(tried.length, 30))) : undefined;
      const [voter, post] = old ?? [voters[draw(voters.length)], posts[draw(posts.length)]], back = old && draw(2);
      try {
        events.push(...voted((back ? takeBack : vote)(vm, voter, post)));
        count[back ? "takenBack" : old ? "again" : "cast"]++;
        if (!old) tried.push([voter, post]);
      } catch (error) {
        refused.add(error.message);
      }
    }
  }
  return { events, count, refused };
}

test("after random votes everything adds up every day, and the votes alone rebuild all of it", () => {
  for (const [seed, members] of [[3, 6], [9, 3]]) {
    const voters = [nia, leo, ...names("day", members)], posts = voters.flatMap((author) => items(author, 30)), vm = fixture(posts, { voters: voters.slice(2), earned: 2 });
    const known = new Map([...voters].map((account) => [text(account), account]));
    const check = (cast) => {
      const at = now(vm), standing = standingVotes([...voted({ events: vm.earlier }), ...cast]), times = (votes, by) => voters.map((account) => votes.filter((vote) => vote[by] === text(account)).length);
      // The contract has these votes and no others.
      assert.equal(everyVote(vm).length, standing.length);
      for (const said of cast.slice(-40)) assert.deepEqual(voteOf(vm, known.get(said.voter), { author: known.get(said.author), post_id: Buffer.from(said.post_id, "base64") }), standing.find(({ voter, post_id }) => voter === said.voter && post_id === said.post_id) ?? null);
      const final = standing.filter(({ final_at }) => Number(final_at) <= at), open = standing.filter((vote) => !final.includes(vote));
      const byDay = (by, account) => { const days = open.filter((vote) => vote[by] === text(account)).map(({ final_at }) => dayOf(final_at)).sort((a, b) => a - b); return [...new Set(days)].map((d) => [d, days.filter((other) => other === d).length]); };
      // Someone's POV is the number of people's votes for them that are final. The rest waits, by the day.
      assert.deepEqual(voters.map((author) => balance(vm, author)), times(final, "author"));
      for (const [i, account] of voters.entries()) {
        assert.deepEqual(waits(vm, account), byDay("author", account));
        assert.ok(waits(vm, account).length <= 8, "at most eight moments");
        // Each upvote of a member that isn't final uses one of their votes until it is, and they never have more of
        // those than POV. A founder's aren't counted.
        assert.deepEqual(comeBack(vm, account), i < 2 ? [] : byDay("voter", account));
        assert.ok(ready(vm, account) >= 0);
      }
      // And by name, from both sides.
      const pairs = voters.flatMap((giver) => voters.map((owner) => [giver, owner, ...[final, open].map((votes) => votes.filter((vote) => vote.voter === text(giver) && vote.author === text(owner)).length)])).filter(([, , ...amounts]) => amounts.some(Boolean)).map(([giver, owner, ...amounts]) => [text(giver), text(owner), ...amounts].join(" ")).sort();
      assert.deepEqual(voters.flatMap((owner) => givenTo(vm, owner).map(([giver, ...amounts]) => [giver, text(owner), ...amounts].join(" "))).sort(), pairs);
      assert.deepEqual(voters.flatMap((giver) => list(vm, "get_amounts_by_token", giver).map(([owner, ...amounts]) => [text(giver), owner, ...amounts].join(" "))).sort(), pairs);
      assert.equal(supply(vm), final.length);
    };
    const { events, count, refused } = play(vm, { voters, posts, days: 40, draw: random(seed), steps: 20, perDay: check });
    for (let d = 41; d <= 50; d++) { day(vm, d); check(events); }
    const more = supply(vm) - 2 * members;
    assert.ok(count.cast > 100 && count.again > 30 && count.takenBack > 60 && more > 40, `${JSON.stringify(count)}, ${more} POV`);
    assert.deepEqual([...refused].sort(), ["cannot vote on your own post", "no vote to take back", "this account was stopped", "this is already your vote on this post", "you have no votes ready", "your vote on this post is final"]);
  }
});

test("the same votes come to the same with flags and without them", () => {
  const voters = [nia, leo, ...names("same", 5)], posts = voters.flatMap((author) => items(author, 12)), draw = random(77);
  const [one, other] = [false, true].map((flagging) => {
    const vm = fixture(posts, { voters: voters.slice(2), earned: 2 });
    let done = 0;
    const flagSomeone = () => { try { (draw(3) ? flag : unflag)(vm, voters[draw(voters.length)], voters[draw(voters.length)]); done++; } catch ({ message }) { assert.match(message, /cannot flag yourself|this account was stopped/); } };
    const { events, refused } = play(vm, { voters, posts, days: 40, draw: random(6), steps: 12, between: flagging ? flagSomeone : undefined });
    assert.ok(refused.has("you have no votes ready"));
    if (flagging) assert.ok(done > 200 && voters.some((account) => flags(vm, "get_flagged_by", account).length > 3), String(done));
    return [events, numbers(vm, voters), vm.record.stored(), vm.stored().filter(({ space }) => space.id < 4)];
  });
  assert.ok(one[0].length > 100);
  assert.deepEqual(other, one);
});

test("the small host gives the same answers as Koinos's MockVM", () => {
  const voters = [nia, leo, ...names("both", 4)], posts = voters.flatMap((author) => items(author, 5)), [mock, host] = [undefined, createHost].map((engine) => fixture(posts, { engine, voters: voters.slice(2, 5), earned: 1 }));
  // Whatever happens, both have to say it: every result and event, or the same refusal.
  const both = (run) => {
    const [ours, theirs] = [mock, host].map((vm) => { try { return run(vm); } catch (error) { return error.message; } });
    assert.deepEqual(theirs, ours);
    return ours;
  };
  const draw = random(11), count = { accepted: 0, refused: 0 }, answers = new Set(), tell = (said) => { count[typeof said === "string" ? "refused" : "accepted"]++; answers.add(said); };
  const lists = (vm, account) => ["get_amounts_by_owner", "get_amounts_by_token"].flatMap((method) => [false, true].map((descending) => vm.record.call(method, { owner: account, token_id: account, limit: 2, descending })));
  for (let d = 1; d <= 32; d++) {
    for (const vm of [mock, host]) day(vm, d);
    for (let step = 0; step < 6; step++) {
      const voter = voters[draw(6)], cast = { voter, ...posts[draw(posts.length)], take_back: !draw(3) }, signer = draw(12) ? voter : maya, about = { flagger: voter, account: voters[draw(6)], take_back: !draw(3) };
      for (const vm of [mock, host]) vm.openSocial.register(voter);
      tell(both((vm) => vm.call("vote", cast, signer)));
      if (!draw(3)) tell(both((vm) => vm.call("flag", about, signer)));
      if (!draw(20)) tell(both((vm) => stop(vm, voters[2 + (d + step) % 4], step % 3 ? 0 : dayStart(d))));
    }
    if (d === 20) tell(both((vm) => stop(vm, nia, dayStart(18), upgradeKeys.slice(1))));
    if (d > 20) tell(both((vm) => vm.call("take_back_stolen", { votes: posts.slice(d - 21, d - 15).map(({ author, post_id }) => Buffer.concat([author, nia, post_id])) })));
    both((vm) => [calendar(vm), ...voters.flatMap((account) => [voterOf(vm, account), balance(vm, account), waits(vm, account), ...lists(vm, account), flags(vm, "get_flagged", account), flags(vm, "get_flagged_by", account, 2)]), ...posts.map((p) => voteOf(vm, voters[d % 6], p))]);
  }
  assert.deepEqual(both((vm) => [vm, vm.record].flatMap((contract) => [contract.authorizes(UPLOAD, upgradeKeys.slice(1)), contract.authorizes(UPLOAD, [upgradeKeys[0]])])), [true, false, true, false]);
  assert.ok(count.refused > 40 && count.accepted > 40 && answers.has("you have no votes ready"), JSON.stringify(count));
});

test("taking votes back leaves no trace: everyone ends up as if they had cast only what stood in the end", () => {
  const voters = [nia, leo, ...names("mind", 5)], posts = voters.flatMap((author) => items(author, 12)), known = new Map([...voters, ...posts.map((p) => p.post_id)].map((bytes) => [text(bytes), bytes]));
  const vm = fixture(posts, { voters: voters.slice(2), earned: 2 }), { events, count, refused } = play(vm, { voters, posts, days: 40, draw: random(5), steps: 12 });
  assert.ok(count.again > 20 && count.takenBack > 40 && refused.has("you have no votes ready"), JSON.stringify(count));
  // The same votes on new contracts, each at the moment it was cast.
  const sure = fixture(posts, { voters: voters.slice(2), earned: 2 }), postOf = new Map(posts.map((p) => [text(p.post_id), p]));
  for (const { voter, post_id, at } of standingVotes(events).sort((a, b) => a.at - b.at)) {
    sure.advanceTo(Number(at));
    vote(sure, known.get(voter), postOf.get(post_id));
  }
  for (let d = 41; d <= 50; d++) {
    const [one, other] = [vm, sure].map((vm) => { day(vm, d); return [supply(vm), ...voters.map((account) => [balance(vm, account), waits(vm, account), givenTo(vm, account), list(vm, "get_amounts_by_token", account), used(vm, account)])]; });
    assert.deepEqual(one, other);
  }
});

test("however long and however much people vote, what is kept about an account stays small", () => {
  // Six upvotes a day for each of them, and 48 POV are enough for that: every day, six votes come back.
  const voters = names("many", 5), posts = items(maya, 400), vm = fixture(posts, { voters, earned: 48 });
  const kept = (contract, id, account) => contract.stored().filter(({ space, key }) => space.id === id && Buffer.from(key).equals(account)).map(({ bytes }) => bytes);
  let most = 0;
  for (let d = 1; d <= 60; d++) {
    day(vm, d);
    for (const voter of voters) for (let n = 0; n < 6; n++) vote(vm, voter, posts[(d * 6 + n) % 400]);
    // Her totals in the record. The voting contract keeps nothing about an author.
    const [total] = kept(vm.record, 2, maya);
    most = Math.max(most, waits(vm, maya).length);
    assert.ok(total <= 8 * 12 + 4, `day ${d}: ${total} bytes`);
    assert.deepEqual(kept(vm, 2, maya), []);
  }
  assert.equal(most, 8, "of the 31 moments that the record has room for");
  // Every vote stays, so that it can't be cast twice. That is 89 bytes each, with its key, and two more for a
  // founder's, which says that it was free.
  vote(vm, nia, posts[0]);
  const votesBy = (voter) => vm.stored().filter(({ space, key }) => space.id === 3 && Buffer.from(key).subarray(25, 50).equals(voter)).map(({ key, bytes }) => key.length + bytes);
  assert.deepEqual(voters.map((voter) => votesBy(voter).length), voters.map(() => 60 * 6));
  assert.deepEqual([new Set(voters.flatMap(votesBy)), new Set(votesBy(nia))], [new Set([82 + 7]), new Set([82 + 9])]);
  // Which votes are in use takes 11 bytes for each day, and nothing is kept about a founder.
  assert.deepEqual([...voters, nia].map((voter) => kept(vm, 2, voter)), [...voters.map(() => [8 * 11]), []]);
  // A flag is 52 bytes, kept twice.
  flag(vm, nia, maya);
  assert.deepEqual(vm.stored().filter(({ space }) => space.id > 3).map(({ key, bytes }) => key.length + bytes), [52, 52]);
});

// ---- If somebody's key is stolen ----

// What anyone can send: the author, the voter and the post of each vote. Whoever looks for stolen
// votes doesn't have to be careful. This names every vote that there is.
const everyVote = (vm) => vm.stored().filter(({ space }) => space.id === 3).map(({ key }) => key);
const takeBackStolen = (vm, votes = everyVote(vm)) => vm.call("take_back_stolen", { votes });
// On which of these posts an account has a vote.
const standing = (vm, voter, posts) => posts.map((p) => Boolean(voteOf(vm, voter, p)));

test("two of the three upgrade keys can stop any account and let it vote again, and nobody else can", () => {
  const [a, b, c] = upgradeKeys, vm = fixture([first], { voters: [eli], earned: 1 }), since = dayStart(2), before = vm.stored(), [stranger, other] = ["stranger", "another contract"].map(fixtureAddress);
  day(vm, 3);
  for (const since of [dayStart(2), 0]) {
    for (const signers of [[], [a], [b], [c], [a, a], [nia, leo], [leo, votingId, recordId, a]]) assert.throws(() => stop(vm, nia, since, signers), /two of the upgrade keys have to sign this/);
    assert.throws(() => stop(vm, nia, since, upgradeKeys, other), /two of the upgrade keys have to sign this/, "not through another contract either");
    assert.throws(() => stop(vm, undefined, since), /account is required/);
  }
  assert.throws(() => stop(vm, nia, dayStart(3) + 1), /since must be a time that has passed/);
  // A founder, a member, and someone who has never voted.
  for (const [who, signers] of [[nia, [b, c]], [eli, [a, c]], [stranger, [a, b]]]) {
    const { events } = stop(vm, who, since, signers);
    assert.deepEqual(events.map(({ name, data, impacted }) => [name, data, impacted]), [["pov.account_stopped", { account: text(who), since: String(since) }, [text(who)]]]);
    assert.equal(voterOf(vm, who).stopped_since, String(since));
    // From now on the key is good for nothing.
    for (const run of [vote, takeBack]) assert.throws(() => run(vm, who, first), /this account was stopped/);
    for (const run of [flag, unflag]) assert.throws(() => run(vm, who, maya), /this account was stopped/);
  }
  vote(vm, leo, first);
  // Its owner has it back. Nothing is left of the stop, and each of them can do what they could before.
  for (const who of [nia, eli, stranger]) assert.equal(stop(vm, who, 0).events[0].data.since, "0");
  takeBack(vm, leo, first);
  assert.deepEqual(vm.stored(), before);
  for (const who of [nia, eli]) vote(vm, who, first);
  assert.throws(() => vote(vm, stranger, first), /you have no votes ready/);
  flag(vm, stranger, maya);
});

test("a stolen key can't undo what its owner gave, and what came after can be taken back while it isn't final", () => {
  for (const victim of [nia, eli]) {
    const posts = items(maya, 4), vm = fixture(posts, { voters: [eli], earned: 3 }), theft = dayStart(3), votes = () => standing(vm, victim, posts);
    // Only Eli's votes are counted. Nia is a founder.
    const uses = (n) => assert.equal(used(vm, victim), victim === eli ? n : 0);
    vote(vm, victim, posts[0]);
    vote(vm, leo, posts[1]);
    vm.advanceTo(theft);
    for (const p of posts.slice(2)) vote(vm, victim, p);
    uses(3);
    day(vm, 4);
    // Nobody can take a vote back as stolen before the keys have said so.
    takeBackStolen(vm);
    assert.deepEqual(votes(), [true, false, true, true]);
    stop(vm, victim, theft);
    for (const p of posts) for (const run of [vote, takeBack]) assert.throws(() => run(vm, victim, p), /this account was stopped/);
    // Whoever sends this doesn't have to know which votes were stolen.
    takeBackStolen(vm);
    assert.deepEqual([votes(), waits(vm, maya)], [[true, false, false, false], [[9, 2]]]);
    uses(1);
    // The owner has the account back, with the votes that were taken back.
    stop(vm, victim, 0);
    for (const p of posts.slice(2)) vote(vm, victim, p);
    uses(3);
    takeBackStolen(vm);
    assert.deepEqual(votes(), [true, false, true, true]);
  }
});

test("when the theft was can be corrected, and what a thief undid before anyone noticed doesn't come back", () => {
  const posts = items(maya, 6), vm = fixture(posts, { voters: [eli], earned: 5 }), is = (votes, uses) => assert.deepEqual([standing(vm, eli, posts).map(Number), used(vm, eli)], [votes, uses]);
  const stolenSince = (n) => { stop(vm, eli, dayStart(n)); takeBackStolen(vm); };
  for (const p of posts.slice(0, 3)) vote(vm, eli, p);
  day(vm, 3);
  vote(vm, eli, posts[3]);
  day(vm, 5);
  // The thief takes back two of Eli's votes, gives one of them again and casts a new one.
  for (const p of posts.slice(0, 2)) takeBack(vm, eli, p);
  for (const p of [posts[1], posts[4]]) vote(vm, eli, p);
  day(vm, 7);
  is([0, 1, 1, 1, 1, 0], 4);
  // The first guess is a day too late.
  stolenSince(6);
  is([0, 1, 1, 1, 1, 0], 4);
  stolenSince(5);
  is([0, 0, 1, 1, 0, 0], 2);
  // It turns out that the key was stolen even earlier. Going back to a later day changes nothing any more.
  stolenSince(3);
  is([0, 0, 1, 0, 0, 0], 1);
  stolenSince(5);
  is([0, 0, 1, 0, 0, 0], 1);
  // What is final stays, whatever the keys say, and that vote is ready again.
  day(vm, 9);
  stolenSince(1);
  is([0, 0, 1, 0, 0, 0], 0);
  stop(vm, eli, 0);
  for (const p of posts.slice(3, 6)) vote(vm, eli, p);
  takeBackStolen(vm);
  is([0, 0, 1, 1, 1, 1], 3);
});

test("after a random theft everything is as if the thief had never cast a vote", () => {
  const members = names("theft", 3), voters = [nia, leo, ...members], authors = names("theft author", 2), posts = authors.flatMap((author) => items(author, 5));
  const count = { kept: 0, stolen: 0, takenBack: 0, undone: 0, refused: 0 };
  for (let seed = 1; seed <= 25; seed++) {
    // The second one doesn't get what is done with the stolen key. All of it happens within a week, so nothing
    // is final yet.
    const [vm, honest] = [0, 1].map(() => fixture(posts, { voters: members, earned: 5 })), draw = random(seed), victim = voters[draw(5)];
    const times = [...new Set(Array.from({ length: 120 }, () => FIXTURE_START + draw(7 * DAY)))].sort((a, b) => a - b), theft = times[20 + draw(40)], noticed = times[80 + draw(30)];
    for (const time of times) {
      for (const each of [vm, honest]) each.advanceTo(time);
      // At first the keys are wrong about when the theft was.
      if (time === noticed) stop(vm, victim, times[draw(80)]);
      const voter = draw(3) ? voters[draw(5)] : victim, p = posts[draw(posts.length)], back = !draw(3), stolen = voter === victim && time >= theft;
      try { (back ? takeBack : vote)(vm, voter, p); } catch (error) {
        assert.match(error.message, stolen && time >= noticed ? /this account was stopped/ : /you have no votes ready|no vote to take back|already your vote/);
        count.refused++;
        continue;
      }
      const stood = voteOf(honest, voter, p);
      if (!back && !stolen) vote(honest, voter, p);
      // What a thief took back doesn't come back.
      else if (stood) takeBack(honest, voter, p);
      count[back ? "takenBack" : stolen ? "stolen" : "kept"]++;
      if (stood && stolen) count.undone++;
    }
    stop(vm, victim, theft);
    takeBackStolen(vm);
    stop(vm, victim, 0);
    const all = (vm) => [voters.map((voter) => standing(vm, voter, posts)), authors.map((author) => [waits(vm, author), givenTo(vm, author)]), voters.map((account) => voterOf(vm, account))];
    assert.deepEqual(all(vm), all(honest), `seed ${seed}`);
  }
  assert.ok(Object.values(count).every((times) => times > 20), JSON.stringify(count));
});

// ---- Attacks ----

test("attack: one account casts thousands of votes for a friend", () => {
  const [spammer, friend] = names("spam", 2), honest = names("honest", 10), posts = items(friend, 3000);
  // The first one has earned 60 POV, so 60 of its upvotes get through every eight days. The second one is a founder:
  // that only their mana limits them is a known limit.
  for (const [who, name, given] of [[spammer, "an account that has earned 60 POV", 180], [nia, "a founder", 3000]]) {
    const vm = fixture([...posts, ...items(maya, 10)], { voters: [spammer, ...honest] });
    let refused = 0;
    // Ten people give the friend one each, and Maya too. Then come 125 a day from a single account.
    for (const [i, voter] of honest.entries()) for (const p of [posts[0], item(maya, i)]) vote(vm, voter, p);
    for (let d = 1; d <= 24; d++) {
      day(vm, d);
      for (const p of posts.slice((d - 1) * 125, d * 125)) try { vote(vm, who, p); } catch ({ message }) { assert.equal(message, "you have no votes ready"); refused++; }
    }
    // For the record that's no more to keep than a few votes would be.
    assert.deepEqual(waits(vm, friend), who === spammer ? [[25, 60]] : [25, 26, 27, 28, 29, 30, 31, 32].map((d) => [d, 125]));
    assert.ok(Math.max(...vm.record.stored().map(({ bytes }) => bytes)) <= 100);
    day(vm, 32);
    flag(vm, eli, who);
    assert.deepEqual({
      refused, friendHasForEveryone: seenBy(vm, leo, friend), friendHasForWhoeverFlagsTheAccount: seenBy(vm, eli, friend), everyoneElseTogether: balance(vm, maya),
    }, { refused: 3000 - given, friendHasForEveryone: given + 10, friendHasForWhoeverFlagsTheAccount: 10, everyoneElseTogether: 10 }, name);
  }
});

test("attack: a group that votes only for each other", () => {
  // A founder gave each of these eight accounts 7 POV. Every eight days, as soon as their votes are ready again,
  // they use all of them to upvote each other. Their POV has doubled by then, so that takes twice as many posts.
  const group = names("group", 8), rounds = 7, vm = fixture([], { voters: group, earned: 7 }), found = { upvotes: 0, posts: 0 };
  for (let round = 0; round < rounds; round++) {
    day(vm, 1 + 8 * round);
    for (let i = 0; i < 2 ** round; i++) for (const p of group.map((author) => item(author, 2 ** round + i))) {
      vm.openSocial.publish(p);
      found.posts++;
      for (const voter of group) if (p.author !== voter) { vote(vm, voter, p); found.upvotes++; }
    }
    assert.ok(group.every((member) => !ready(vm, member)), "none of them has a vote ready");
  }
  day(vm, 1 + 8 * rounds);
  for (const [name, flagged] of [["forEveryone", 0], ["forWhoeverFlagsOneOfThem", 1], ["forWhoeverFlagsFour", 4], ["forWhoeverFlagsAllEight", 8]]) {
    for (const member of group.slice(0, flagged)) flag(vm, eli, member);
    found[name] = group.reduce((sum, member) => sum + seenBy(vm, eli, member), 0);
  }
  assert.equal(group.reduce((sum, member) => sum + seenBy(vm, leo, member), 0), found.forEveryone, "nobody else sees anything of it");
  // Whoever flags all of them still counts the 56 that the founder gave.
  assert.deepEqual(found, {
    upvotes: 7112, posts: 1016, forEveryone: 56 * 2 ** 7, forWhoeverFlagsOneOfThem: 56 + 7112 * 7 / 8, forWhoeverFlagsFour: 56 + 7112 / 2, forWhoeverFlagsAllEight: 56,
  });
});

test("attack: a thousand accounts that haven't earned anything", () => {
  const friend = fixtureAddress("friend"), vm = fixture([item(friend), first], { voters: [eli], earned: 1 }), before = [vm.stored(), vm.record.stored()];
  const crowd = Array.from({ length: 1000 }, (_, i) => digest(`crowd ${i}`).subarray(0, 25));
  let refused = 0;
  for (const account of crowd) assert.throws(() => vote(vm, account, item(friend)), /you have no votes ready/), refused++;
  assert.deepEqual([vm.stored(), vm.record.stored()], before);
  day(vm, 9);
  assert.deepEqual({ refused, povCreated: supply(vm) - 1 }, { refused: 1000, povCreated: 0 });

  // They can flag someone, like anyone. Maya has 2 POV, and one of her votes is in use.
  for (const voter of [leo, eli]) vote(vm, voter, first);
  day(vm, 17);
  vote(vm, maya, item(friend));
  const everyone = [nia, leo, maya, eli, friend], was = numbers(vm, everyone), events = [...crowd, eli].flatMap((account) => said(flag(vm, account, maya), "pov.flagged"));
  assert.deepEqual(numbers(vm, everyone), was);
  const people = flaggedBy(standingFlags(events), text(maya), (account) => balance(vm, Buffer.from(account, "base64")));
  assert.deepEqual({
    flags: people.length, mayaHasForEveryoneElse: seenBy(vm, leo, maya), mayaHasForTheThousand: seenBy(vm, crowd[0], maya), votesSheHasReady: ready(vm, maya), whereEliIsInTheList: people.findIndex(({ id }) => id === text(eli)) + 1,
  }, { flags: 1001, mayaHasForEveryoneElse: 2, mayaHasForTheThousand: 2, votesSheHasReady: 1, whereEliIsInTheList: 1 });
});

test("attack: a founder's key is stolen", () => {
  const friend = fixtureAddress("friend"), helpers = names("helper", 20), members = names("member", 5), hers = items(maya, 3), theirs = items(friend, 400), lures = helpers.map((helper) => items(helper, 13)), found = {};
  for (const [name, noticed] of [["noticedAfterTwoDays", 5], ["noticedAfterTenDays", 13]]) {
    const vm = fixture([...hers, ...theirs, ...lures.flat()], { voters: members }), theft = dayStart(3), stolen = [];
    const steal = (voter, p) => { vote(vm, voter, p); stolen.push(Buffer.concat([p.author, voter, p.post_id])); };
    // Before the theft: Nia and the five members give Maya two each.
    for (const voter of [nia, ...members]) for (const p of hers.slice(0, 2)) vote(vm, voter, p);
    // Then the thief upvotes twenty accounts of their own every day with Nia's key, so that these can vote as
    // well, and gives a friend three upvotes. Whatever votes the twenty get go to the friend.
    let next = 0;
    for (let d = 3; d < noticed; d++) {
      day(vm, d);
      for (const posts of lures) steal(nia, posts[d]);
      for (let i = 0; i < 3; i++) steal(nia, theirs[next++]);
      for (const helper of helpers) while (ready(vm, helper)) steal(helper, theirs[next++]);
    }
    day(vm, noticed);
    const messages = () => { for (let i = 0; i < stolen.length; i += 50) takeBackStolen(vm, stolen.slice(i, i + 50)); return Math.ceil(stolen.length / 50); };
    // First the founder's own votes. Whoever has something final from her now that isn't hers can still vote, so
    // people have to look at those accounts, and the keys stop the thief's as well.
    stop(vm, nia, theft);
    let sent = messages();
    const others = list(vm, "get_amounts_by_token", nia).filter(([to, final]) => final && helpers.some((helper) => text(helper) === to)), votesTheyStillHad = helpers.reduce((sum, helper) => sum + ready(vm, helper), 0);
    for (const [account] of others) stop(vm, Buffer.from(account, "base64"), theft);
    if (others.length) sent += messages();
    for (const account of [nia, ...others.map(([account]) => Buffer.from(account, "base64"))]) assert.throws(() => vote(vm, account, hers[2]), /this account was stopped/);
    assert.ok(helpers.every((helper) => !ready(vm, helper) || voterOf(vm, helper).stopped_since !== "0"), "nobody else of theirs has a vote");
    day(vm, 60);
    // Whoever flags an account leaves out its honest votes too. Nia's own are from before the theft.
    flag(vm, eli, nia);
    const see = (reader) => ({ friend: seenBy(vm, reader, friend), theTwenty: helpers.reduce((sum, helper) => sum + seenBy(vm, reader, helper), 0), maya: seenBy(vm, reader, maya) });
    found[name] = { stolenVotes: stolen.length, accountsToStop: 1 + others.length, votesTheyStillHad, messagesToTakeVotesBack: sent, forEveryone: see(leo), forWhoeverFlagsNiasOldAccount: see(eli) };
  }
  assert.deepEqual(found, {
    noticedAfterTwoDays: {
      stolenVotes: 46, accountsToStop: 1, votesTheyStillHad: 0, messagesToTakeVotesBack: 1,
      forEveryone: { friend: 0, theTwenty: 0, maya: 12 }, forWhoeverFlagsNiasOldAccount: { friend: 0, theTwenty: 0, maya: 10 },
    },
    noticedAfterTenDays: {
      stolenVotes: 270, accountsToStop: 21, votesTheyStillHad: 20, messagesToTakeVotesBack: 12,
      forEveryone: { friend: 9, theTwenty: 60, maya: 12 }, forWhoeverFlagsNiasOldAccount: { friend: 0, theTwenty: 0, maya: 10 },
    },
  });
});

test("known limit: an account that someone flagged still gives votes to others", () => {
  const [spammer, newcomer] = names("ignored", 2), vm = fixture([item(newcomer), first], { voters: [spammer], earned: 1 });
  flag(vm, eli, spammer);
  vote(vm, spammer, item(newcomer));
  day(vm, 9);
  assert.deepEqual([balance(vm, newcomer), seenBy(vm, eli, newcomer)], [1, 0]);
  // The voting rules don't go by flags. So the newcomer can vote, and that counts for Eli too.
  vote(vm, newcomer, first);
  day(vm, 17);
  assert.equal(seenBy(vm, eli, maya), 1);
  flag(vm, eli, newcomer);
  assert.equal(seenBy(vm, eli, maya), 0);
});
