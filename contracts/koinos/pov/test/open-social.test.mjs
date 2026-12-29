// POV with either version of Open Social: the one on Koinos today and the proposed version 2. The
// voting contract is built for one of them at a time. The rules are the same in both, and so is the
// record.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { utils } from "koilib";
import protobuf from "protobufjs";
import { countFinal, standingVotes } from "./totals.mjs";
import { createFixture, DAY, FIXTURE_START, inUse, people, votesAbout } from "./fixtures.mjs";
import { createOpenSocial, DELETED } from "./open-social.mjs";
import { digest, fixtureAddress, uploadRule, v1, v2, votingId } from "./vm.mjs";

const [nia, leo, maya, eli] = people;
const BACK = { take_back: true };
const text = (address) => Buffer.from(address).toString("base64");
const post = (author, name) => ({ author, post_id: digest(`${name}/${author.toString("hex")}`), version: digest(name) });
const day = (vm, n) => vm.advanceTo(FIXTURE_START + (n - 1) * DAY);
const vote = (vm, voter, { version, ...post }, { signer = voter, take_back, device } = {}) =>
  vm.call("vote", { voter, ...post, ...(take_back ? { take_back } : { version }), ...(device && { device }) }, signer);
const flag = (vm, flagger, account, { signer = flagger, ...args } = {}) => vm.call("flag", { flagger, account, ...args }, signer);
const keys = ["upgrade-1", "upgrade-2"].map(fixtureAddress), stop = (vm, account, since, signers = keys, caller) => vm.call("stop_account", { account, since }, signers, caller);
const voterOf = (vm, account) => vm.call("get_voter", { account }).result;
const totals = (vm, owner) => vm.record.call("get_totals", { owner }).result;
const balance = (vm, owner) => Number(vm.record.call("balance_of", { owner }).result.value);
const waiting = (vm, owner) => totals(vm, owner).pending.map(({ amount }) => Number(amount) / 100);
const voteOf = (vm, voter, { author, post_id }) => vm.call("get_vote", { voter, author, post_id }).result;
const flags = (vm, account) => ["get_flagged", "get_flagged_by"].map((method) => vm.call(method, { account, limit: 50 }).result.accounts);
// Everything that both contracts say about some accounts.
const everything = (vm, accounts) => [vm.call("get_calendar", {}).result, ...accounts.map((account) => [voterOf(vm, account), votesAbout(vm, account), totals(vm, account), flags(vm, account)])];
// What it answers or, if it refuses, why.
const said = (run) => { try { return run(); } catch (error) { return error.message; } };
function random(seed) {
  return (limit) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed * limit / 2 ** 32); };
}

test("the rules are the same with either version, vote for vote", () => {
  const voters = [nia, leo, maya, eli, fixtureAddress("uma")], posts = voters.flatMap((author) => ["one", "two", "three"].map((name) => post(author, name)));
  const both = [v1, v2].map((build) => createFixture(posts, { build, voters: voters.slice(2), earned: 1 })), count = { accepted: 0, refused: 0, without: 0, flags: 0 }, draw = random(7);
  const same = (run) => {
    const [first, second] = both.map((vm) => said(() => run(vm)));
    assert.deepEqual(second, first);
    return first;
  };
  for (let d = 1; d <= 40; d++) {
    for (const vm of both) day(vm, d);
    for (let step = 0; step < 6; step++) {
      const [voter, p, take_back] = [voters[draw(5)], posts[draw(15)], !draw(3)], cast = draw(10) ? p : { ...p, version: digest("another version") }, what = draw(20);
      const did = same((vm) => what > 2 ? vote(vm, voter, cast, { take_back }) : what ? flag(vm, voter, p.author, { take_back }) : stop(vm, voter, take_back ? FIXTURE_START + (d - 1) * DAY : 0));
      count[typeof did === "string" ? "refused" : what > 2 || !what ? "accepted" : "flags"]++;
      if (did === "you have no votes ready") count.without++;
    }
    same((vm) => everything(vm, voters));
  }
  assert.ok(count.accepted > 60 && count.refused > 60 && count.without > 5 && count.flags > 10, JSON.stringify(count));
});

test("the author has to be named, and has to be the one who wrote the post", () => {
  const p = post(maya, "one"), { author, ...unnamed } = p;
  for (const [build, why] of [[v1, /someone else wrote this post/], [v2, /post not found/]]) {
    const vm = createFixture([p, post(eli, "one")], { build });
    for (const how of [undefined, BACK]) assert.throws(() => vote(vm, nia, unnamed, how), /author is required/);
    assert.throws(() => vote(vm, nia, { ...p, author: eli }), why);
    vote(vm, nia, p);
    // Whatever somebody else reads or takes back in another author's name isn't there.
    assert.throws(() => vote(vm, nia, { ...p, author: eli }, BACK), /no vote to take back/);
    assert.deepEqual([voteOf(vm, nia, { ...p, author: eli }).value, waiting(vm, maya), waiting(vm, eli)], [null, [1], []]);
  }
});

test("version 2: who may vote or flag someone, and what for", () => {
  const p = post(maya, "one"), vm = createFixture([p], { build: v2, voters: [eli, maya] }), app = fixtureAddress("app");
  const refused = (why, ...cast) => assert.throws(() => vote(vm, ...cast), why);
  refused(/unregistered/, fixtureAddress("stranger"), p);
  // An app key has no permissions in version 2. Whoever added this one may only have meant it to post.
  for (const who of [nia, eli]) {
    vm.openSocial.register(who);
    vm.openSocial.addDevice(who, app, { expiresAt: Number.MAX_SAFE_INTEGER });
    for (const signer of [app, who, [app, who]]) {
      refused(/own key/, who, p, { signer, device: app });
      assert.throws(() => flag(vm, who, maya, { signer, device: app }), /own key/);
    }
    refused(/authorization failed/, who, p, { signer: app });
    // It makes no difference if the account itself is named as the device: that's still its own key.
    vote(vm, who, p, { device: who });
    flag(vm, who, maya, { device: who });
  }
  assert.throws(() => flag(vm, fixtureAddress("stranger"), maya), /unregistered/);
  assert.deepEqual([waiting(vm, maya), inUse(voterOf(vm, eli)), flags(vm, maya)[1]], [[2], 1, [nia, eli].toSorted(Buffer.compare).map(text)]);

  // Someone else can have a post with the same id, so the author tells them apart.
  const copied = { ...p, author: eli };
  refused(/post not found/, nia, copied);
  vm.openSocial.publish(copied);
  vote(vm, nia, copied);
  assert.deepEqual([p, copied].map((one) => voteOf(vm, nia, one).value.author), [maya, eli].map(text));

  const edited = { ...p, version: digest("edited") };
  vm.openSocial.publish(edited);
  refused(/version does not match/, leo, p);
  vote(vm, leo, edited);
  // Known gap in version 2: nobody told the chain that this one is gone.
  vm.openSocial.publish({ ...edited, state: DELETED });
  vote(vm, eli, edited, BACK);
  vote(vm, eli, edited);
  refused(/your own post/, maya, edited);
});

test("version 2: two authors can have a post with the same id, and nothing mixes them up", () => {
  // Maya and Eli write exactly the same words.
  const same = digest("the same words"), [hers, his] = [maya, eli].map((author) => ({ author, post_id: same, version: same })), vm = createFixture([hers, his], { build: v2 });
  const events = [[nia, hers], [leo, hers], [nia, his], [leo, his], [leo, his, BACK]].flatMap((cast) => vote(vm, ...cast).events).filter(({ name }) => name === "pov.voted").map(({ data }) => data);
  day(vm, 9);
  // Neither the record, nor what an app makes of the events.
  const seen = (who) => countFinal(standingVotes(events).filter(({ author }) => author === text(who)), FIXTURE_START + 8 * DAY);
  assert.deepEqual([maya, eli].map((who) => [balance(vm, who), seen(who)]), [[2, 2], [1, 1]]);
});

test("whoever controls Open Social's version 2 can't vote for anyone, and can't flag anyone for them", () => {
  // Say its contract is replaced by one that answers whatever they like, and that calls voting itself
  // in transactions that people signed for something else.
  const p = post(maya, "one"), others = post(eli, "one"), vm = createFixture([p, others], { build: v2, voters: [eli] });
  const core = Buffer.from(utils.decodeBase58(v2.settings.core)), thief = fixtureAddress("thief"), everyone = [nia, leo, maya, eli, thief, core];
  const { root } = protobuf.parse(readFileSync(new URL("../upstream/osp_core.proto", import.meta.url), "utf8"), { keepCase: true });
  const says = (answers) => { vm.openSocial.answer = (_, entry, args) => {
    const method = ["get_account", "get_post"].find((name) => digest(name).readUInt32BE() === entry), [asked, answer] = ["arguments", "result"].map((part) => root.lookupType(`osp_core.${method}_${part}`));
    const value = answers[method](asked.decode(args));
    return value instanceof Uint8Array ? value : answer.encode(answer.fromObject({ value })).finish();
  }; };
  const known = { post_id: p.post_id, head_fingerprint: p.version }, get_post = () => known, key = (app_key) => ({ app_key, expires_at: "18446744073709551615" });

  // A founder and a member, each with a vote that could be taken back.
  vote(vm, nia, others);
  for (const voter of [eli, leo]) vote(vm, voter, p);
  day(vm, 3);
  const before = everything(vm, everyone);
  for (const get_account of [
    ({ account }) => ({ account, app_keys: [key(thief)] }), ({ account }) => ({ account, app_keys: [thief, core, account].map(key) }), () => ({ account: thief }), () => ({ account: core, app_keys: [key(thief)] }),
  ]) {
    says({ get_account, get_post });
    for (const voter of [nia, eli]) for (const [signers, caller] of [[[thief]], [[thief, core]], [[thief, core], core], [[voter, thief, core], core]]) {
      for (const take_back of [false, true]) for (const device of [undefined, thief, core, voter]) {
        const how = { take_back, ...(device && { device }) };
        for (const about of [p, others]) assert.throws(() => vm.call("vote", { voter, ...about, ...how }, signers, caller), /own key|authorization failed/);
        assert.throws(() => vm.call("flag", { flagger: voter, account: maya, ...how }, signers, caller), /own key|authorization failed/);
      }
      assert.throws(() => stop(vm, voter, FIXTURE_START, signers, caller), /two of the upgrade keys have to sign this/);
    }
  }
  const draw = random(7);
  for (let i = 0; i < 300; i++) {
    const anything = () => Uint8Array.from({ length: draw(120) }, () => draw(256));
    says({ get_account: anything, get_post: anything });
    for (const run of [vote, flag]) assert.throws(() => run(vm, [nia, eli][i % 2], run === vote ? p : maya, { signer: [thief, core] }));
  }
  assert.deepEqual(everything(vm, everyone), before);

  // A vote is only ever about what the voter signed, whatever the contract says about the post.
  says({ get_account: () => ({ account: thief }), get_post: () => ({ ...known, post_id: others.post_id }) });
  const { data } = vote(vm, nia, p).events.at(-1);
  assert.deepEqual([data.voter, data.post_id, data.author, data.taken_back], [text(nia), text(p.post_id), text(maya), false]);
  // All that is left to them is to stop people from voting. What they have stays, and becomes final.
  says({ get_account: () => new Uint8Array(0), get_post });
  assert.throws(() => vote(vm, nia, p, BACK), /unregistered/);
  day(vm, 11);
  assert.deepEqual([maya, eli].map((who) => balance(vm, who)), [3, 60 + 1]);
});

test("known limit of version 1: whoever controls Open Social's contract can vote as anyone, also as a founder", () => {
  // It says whose signature counts for an account. Here it says a thief's does for Nia's.
  const p = post(maya, "one"), thief = fixtureAddress("thief"), theirs = post(thief, "one"), vm = createFixture([p, theirs], { build: v1 });
  assert.throws(() => vote(vm, nia, p, { signer: thief }), /authorization failed/);
  vm.openSocial.register(nia, thief);
  for (const about of [p, theirs]) vote(vm, nia, about, { signer: thief });
  // Stopping the account helps here too.
  stop(vm, nia, FIXTURE_START);
  assert.throws(() => vote(vm, nia, p, { ...BACK, signer: thief }), /this account was stopped/);
  vm.call("take_back_stolen", { votes: [p, theirs].map(({ author, post_id }) => Buffer.concat([author, nia, post_id])) }, []);
  assert.deepEqual([waiting(vm, maya), waiting(vm, thief)], [[], []]);
});

test("voting can move from version 1 to version 2: the record and everything that is kept carry on", () => {
  // The move is a new version of the voting contract at the same address. Next to it, the same votes
  // where nothing moves.
  const before = ["one", "two", "three"].map((name) => post(maya, name)), after = [post(maya, "after"), post(eli, "after")];
  const [moving, staying] = [0, 1].map(() => createFixture(before, { build: v1, voters: [eli, maya], earned: 3 })), both = [moving, staying], members = [nia, leo, maya, eli];
  const inBoth = (run) => both.map(run), cast = (...args) => inBoth((vm) => vote(vm, ...args).events), mark = (...args) => inBoth((vm) => flag(vm, ...args).events), same = () => assert.deepEqual(...inBoth((vm) => everything(vm, members)));
  inBoth((vm) => { for (const who of members) vm.openSocial.register(who); vm.openSocial.publish(after[1]); });
  for (const voter of [nia, eli]) cast(voter, before[0]);
  inBoth((vm) => day(vm, 4));
  for (const voter of [nia, leo, eli]) cast(voter, before[1]);
  cast(leo, before[2]);
  for (const account of [leo, maya]) mark(eli, account);

  const upload = uploadRule(moving), next = { wasm: v2.contracts.voting.wasm, authorizes_upload_contract: true };
  upload({ ...next, wasm: v1.contracts.voting.wasm }, [votingId]);
  for (const signers of [[votingId], [keys[0]], [nia, leo]]) assert.throws(() => upload(next, signers), /not authorized/);
  upload(next, keys);
  same();
  assert.throws(() => moving.call("initialize", { day: DAY }, votingId), /already initialized/);

  // Version 2 knows nobody and nothing yet. Once people have registered there, it's the same accounts,
  // so everyone can use the votes they have ready right away.
  Object.assign(moving.openSocial, createOpenSocial({ core: utils.decodeBase58(v2.settings.core) }));
  inBoth((vm) => { for (const p of after) vm.openSocial.publish(p); });
  for (const run of [() => vote(moving, eli, after[0]), () => flag(moving, eli, leo, BACK)]) assert.throws(run, /unregistered/);
  for (const who of members) moving.openSocial.register(who);
  assert.deepEqual(...cast(eli, after[0]), "both say the same about a vote");
  assert.deepEqual([eli, maya].map((who) => voterOf(moving, who)), [[[9, "1"], [12, "2"]], []].map((open) => ({ earned: "3", founder: false, stopped_since: "0", open: open.map(([d, votes]) => ({ final_at: String(FIXTURE_START + (d - 1) * DAY), votes })) })), "all three of Eli's are in use");
  cast(leo, after[0]);
  cast(maya, after[1]);
  assert.deepEqual(...mark(eli, leo, BACK), "or about a flag");
  // A vote from before the move stays, and becomes final when it said so. Until then it can be taken back,
  // because that needs nothing from the post. It can't be given again: version 2 doesn't know the post.
  cast(eli, before[1], BACK);
  assert.throws(() => vote(moving, eli, before[1]), /post not found/);
  for (let d = 5; d <= 14; d++) { inBoth((vm) => day(vm, d)); same(); }
  assert.deepEqual([[maya, eli].map((who) => balance(moving, who)), flags(moving, eli)[0]], [[3 + 7, 3 + 1], [text(maya)]]);
});

test("known risk in the move: version 2 doesn't know who recovered an account in version 1", () => {
  const p = post(maya, "one"), newKey = fixtureAddress("new key");
  const [first, second] = [v1, v2].map((build) => createFixture([p], { build, voters: [eli] }));
  for (const vm of [first, second]) vm.openSocial.register(eli, newKey);
  vote(first, eli, p, { signer: newKey });
  assert.throws(() => vote(first, eli, p, BACK), /authorization failed/, "whoever took the old key gets nothing");
  vote(second, eli, p);
  assert.throws(() => vote(second, eli, p, { ...BACK, signer: newKey }), /authorization failed/);
});
