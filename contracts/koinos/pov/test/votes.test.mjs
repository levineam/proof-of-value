// How votes are counted: each POV that an account has earned gives it one vote at a time. The vote is in use
// until that upvote is final or taken back, and then it's ready again. What a vote does is in
// contract.test.mjs. Everything here goes through the voting contract for both versions of Open Social.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFixture, DAY, FIXTURE_START, inUse } from "./fixtures.mjs";
import { createHost } from "./host.mjs";
import { digest, fixtureAddress as named, v1, v2, votingId } from "./vm.mjs";

const [nia, leo, maya, eli, sam, gus, ana, tom] = ["nia", "leo", "maya", "eli", "sam", "gus", "ana", "tom"].map(named);
const BACK = { take_back: true }, NONE = "you have no votes ready", FINAL = "your vote on this post is final";
const at = (n) => FIXTURE_START + (n - 1) * DAY, day = (vm, n) => vm.advanceTo(at(n));
const item = (author, index = 0) => ({ author, post_id: digest(`${index}/${author.toString("hex")}`), version: digest(`revision/${index}`) });
const items = (author, count, first = 0) => Array.from({ length: count }, (_, i) => item(author, first + i));
function random(seed) {
  return (limit) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed * limit / 2 ** 32); };
}

// Everyone here is on Open Social, and so is everything they vote on.
function vote(vm, voter, post, { signer = voter, ...args } = {}) {
  for (const account of [voter, post.author]) vm.openSocial.register(account);
  vm.openSocial.publish(post);
  return vm.call("vote", { voter, ...post, ...args }, signer);
}
// "ok", or why not.
const attempt = (run) => { try { run(); return "ok"; } catch (error) { return error.message; } };
const tries = (...args) => attempt(() => vote(...args));
const voterOf = (vm, account) => vm.call("get_voter", { account }).result;
// How many votes an account has, and how many of them are in use.
const counts = (vm, account) => { const voter = voterOf(vm, account); return [Number(voter.earned), inUse(voter)]; };
// The days on which votes come back, and how many.
const comeBack = (vm, account) => voterOf(vm, account).open.map(({ final_at, votes }) => [(Number(final_at) - FIXTURE_START) / DAY + 1, Number(votes)]);
const balance = (vm, owner) => Number(vm.record.call("balance_of", { owner }).result.value);
const everythingStored = (vm) => [vm.stored(), vm.record.stored()];

for (const build of [v1, v2]) for (const [engine, which] of [[undefined, "Koinos's MockVM"], [createHost, "the small host"]]) {
  const about = `${build.settings.openSocial}, ${which}: `, start = (options) => createFixture([], { build, engine, ...options });

  test(`${about}each POV gives one vote at a time, from the moment it's final, and votes don't pile up`, () => {
    for (const earned of [0, 1, 3, 7]) {
      const vm = start();
      for (const post of items(maya, earned)) vote(vm, leo, post);
      vm.advanceTo(at(9) - 1);
      assert.deepEqual([counts(vm, maya), tries(vm, maya, item(sam))], [[0, 0], NONE], "a millisecond too early");
      // The first time, the moment those upvotes are final, and after half a year without any: she never has more
      // votes than POV.
      for (const [i, n] of [9, 17, 200].entries()) {
        day(vm, n);
        assert.deepEqual([counts(vm, maya), comeBack(vm, maya)], [[earned, 0], []]);
        assert.deepEqual(items(sam, earned + 2, 10 * i).map((post) => tries(vm, maya, post)), [...Array(earned).fill("ok"), NONE, NONE]);
        vm.advanceTo(at(n + 8) - 1);
        assert.deepEqual([counts(vm, maya), comeBack(vm, maya), tries(vm, maya, item(sam, 50))], [[earned, earned], earned ? [[n + 8, earned]] : [], NONE]);
      }
      day(vm, 208);
      // She keeps her own POV.
      assert.deepEqual([balance(vm, maya), counts(vm, maya), balance(vm, sam)], [earned, [earned, 0], 3 * earned]);
    }
  });

  test(`${about}each vote comes back when its own upvote is final, or as soon as that is taken back`, () => {
    const vm = start({ voters: [maya], earned: 5 }), posts = items(sam, 12), cast = (time, ...some) => { vm.advanceTo(time); for (const i of some) vote(vm, maya, posts[i]); };
    // Whatever time of the day it is, votes from one day come back together.
    cast(at(1), 0);
    cast(at(2) - 1, 1);
    cast(at(3) + 5, 2);
    cast(at(4) + DAY / 2, 3, 4);
    assert.deepEqual([comeBack(vm, maya), tries(vm, maya, posts[5])], [[[9, 2], [11, 1], [12, 2]], NONE]);
    // Taking one back changes nothing about the others. The next upvote takes its own time.
    vote(vm, maya, posts[2], BACK);
    assert.deepEqual([comeBack(vm, maya), tries(vm, maya, posts[2], BACK), counts(vm, maya)], [[[9, 2], [12, 2]], "no vote to take back", [5, 4]]);
    vote(vm, maya, posts[3], BACK);
    assert.deepEqual(comeBack(vm, maya), [[9, 2], [12, 1]]);
    cast(at(6), 2, 5);
    assert.deepEqual([comeBack(vm, maya), tries(vm, maya, posts[6])], [[[9, 2], [12, 1], [14, 2]], NONE]);
    for (const [n, back, ready] of [[9, [[12, 1], [14, 2]], 2], [12, [[14, 2]], 3], [14, [], 5]]) {
      vm.advanceTo(at(n) - 1);
      assert.ok(comeBack(vm, maya)[0][0] === n && counts(vm, maya)[1] > 5 - ready, `a millisecond before day ${n}`);
      day(vm, n);
      assert.deepEqual([comeBack(vm, maya), counts(vm, maya)], [back, [5, 5 - ready]], `day ${n}`);
    }
    assert.deepEqual([tries(vm, maya, posts[0], BACK), tries(vm, maya, posts[0]), balance(vm, sam)], [FINAL, "this is already your vote on this post", 5]);
  });

  test(`${about}a vote that is taken back can be used again at once, as often as you like`, () => {
    const vm = start({ voters: [maya], earned: 1 }), [one, other] = items(sam, 2);
    for (let i = 0; i < 3; i++) {
      vote(vm, maya, one);
      assert.deepEqual([counts(vm, maya), tries(vm, maya, other)], [[1, 1], NONE]);
      vote(vm, maya, one, BACK);
      assert.deepEqual([counts(vm, maya), tries(vm, maya, one, BACK), counts(vm, maya)], [[1, 0], "no vote to take back", [1, 0]]);
    }
    vote(vm, maya, other);
    assert.deepEqual([tries(vm, maya, one), tries(vm, maya, other), counts(vm, maya)], [NONE, "this is already your vote on this post", [1, 1]]);
    // Once it's final, she can't take it back, and has her vote again.
    day(vm, 9);
    assert.deepEqual([tries(vm, maya, other, BACK), counts(vm, maya), tries(vm, maya, other), tries(vm, maya, one)], [FINAL, [1, 0], "this is already your vote on this post", "ok"]);
    assert.deepEqual([counts(vm, maya), balance(vm, sam)], [[1, 1], 1]);
  });

  test(`${about}POV that becomes final while other votes are in use adds one vote at that moment`, () => {
    const vm = start({ voters: [maya], earned: 2 }), posts = items(sam, 12);
    for (const n of [1, 4]) { day(vm, n); vote(vm, leo, item(maya, n)); }
    day(vm, 5);
    for (const post of posts.slice(0, 2)) vote(vm, maya, post);
    for (const [n, earned, used, more] of [[9, 3, 2, 1], [12, 4, 3, 1], [13, 4, 2, 2]]) {
      vm.advanceTo(at(n) - 1);
      assert.equal(tries(vm, maya, posts[11]), NONE, `a millisecond before day ${n}`);
      day(vm, n);
      assert.deepEqual([counts(vm, maya), posts.slice(n - 7, n - 6 + more).map((post) => tries(vm, maya, post))], [[earned, used], [...Array(more).fill("ok"), NONE]], `day ${n}`);
    }
  });

  test(`${about}an upvote that was taken back gives the author no vote`, () => {
    const vm = start(), [kept, takenBack] = items(maya, 2);
    for (const post of [kept, takenBack]) vote(vm, leo, post);
    vote(vm, leo, takenBack, BACK);
    day(vm, 9);
    assert.deepEqual([tries(vm, maya, item(sam)), tries(vm, maya, item(sam, 1)), counts(vm, maya)], ["ok", NONE, [1, 1]]);
  });

  test(`${about}the two founders vote without having earned POV, as often as they like, and it isn't counted`, () => {
    const vm = start(), posts = items(maya, 40);
    for (const post of posts) vote(vm, nia, post);
    vote(vm, nia, posts[2], BACK);
    // They can vote for each other, but not for themselves.
    vote(vm, leo, item(nia));
    for (const founder of [nia, leo]) for (const how of [undefined, BACK]) assert.equal(tries(vm, founder, item(founder), how), "cannot vote on your own post");
    const said = (...rows) => rows.map(([earned, founder]) => ({ earned, founder, stopped_since: "0", open: [] })), who = [nia, leo, maya, sam];
    assert.deepEqual(who.map((account) => voterOf(vm, account)), said(["0", true], ["0", true], ["0", false], ["0", false]));
    day(vm, 9);
    assert.deepEqual(who.map((account) => voterOf(vm, account)), said(["1", true], ["0", true], ["39", false], ["0", false]));
    // Having earned some doesn't change that either.
    for (const post of items(sam, 3)) vote(vm, nia, post);
    assert.equal(tries(vm, nia, item(nia, 1)), "cannot vote on your own post");
    assert.deepEqual(voterOf(vm, nia), said(["1", true])[0]);
  });

  // What the rule says, worked out from the votes that stand, next to what the contract does: at any time of the
  // day, and right before, at and after the moment when votes become final.
  test(`${about}someone can vote whenever fewer of their upvotes aren't final than they have POV, and never otherwise`, () => {
    const people = [maya, eli, sam, gus], vm = start({ voters: people, earned: 3 }), draw = random(7), standing = [], count = { ok: 0, [NONE]: 0, back: 0, [FINAL]: 0 };
    let next = 0, most = 0;
    for (let n = 1; n <= 45; n++) for (const time of [at(n), at(n) + 1, at(n) + 1 + draw(DAY - 3), at(n + 1) - 1]) {
      vm.advanceTo(time);
      for (const voter of people) {
        const mine = standing.filter((vote) => vote.voter === voter), open = mine.filter(({ final }) => final > time), earned = 3 + standing.filter(({ author, final }) => author === voter && final <= time).length;
        assert.deepEqual(counts(vm, voter), [earned, open.length]);
        assert.ok(open.length <= earned);
        most = Math.max(most, comeBack(vm, voter).length);
        if (draw(2)) continue;
        if (mine.length && !draw(3)) {
          const old = mine.at(-1 - draw(Math.min(mine.length, 12))), said = tries(vm, voter, old.post, BACK);
          assert.equal(said, old.final > time ? "ok" : FINAL);
          count[said === "ok" ? "back" : said]++;
          if (said === "ok") standing.splice(standing.indexOf(old), 1);
          continue;
        }
        const author = people.filter((other) => other !== voter)[draw(3)], post = item(author, ++next), said = tries(vm, voter, post);
        assert.equal(said, open.length < earned ? "ok" : NONE);
        count[said]++;
        if (said === "ok") standing.push({ voter, author, post, final: at(n + 8) });
      }
    }
    assert.ok(Object.values(count).every((times) => times > 30) && most === 8, `${JSON.stringify(count)}, from up to ${most} days at once`);
  });

  test(`${about}three votes, from the first POV until they're all ready again`, () => {
    const vm = start();
    for (const [post, founder] of [[item(maya, 1), nia], [item(maya, 2), leo], [item(maya, 3), nia]]) vote(vm, founder, post);
    assert.deepEqual(counts(vm, maya), [0, 0]);
    for (const [n, voter, author, how, said, earned, ready] of [
      [9, maya, sam, , "ok", 3, 2], [9, maya, gus, , "ok", 3, 1], [9, maya, ana, , "ok", 3, 0], [9, maya, tom, , NONE, 3, 0],
      [11, maya, ana, BACK, "ok", 3, 1], [11, maya, tom, , "ok", 3, 0],
      [17, maya, sam, BACK, FINAL, 3, 2], [19, maya, tom, BACK, FINAL, 3, 3], [20, leo, maya, , "ok", 3, 3], [28, maya, ana, , "ok", 4, 3],
    ]) {
      day(vm, n);
      assert.deepEqual([tries(vm, voter, item(author), how), counts(vm, maya)], [said, [earned, earned - ready]], `day ${n}`);
    }
    assert.deepEqual([maya, sam, gus, ana, tom].map((account) => counts(vm, account)), [[4, 1], [1, 0], [1, 0], [0, 0], [1, 0]], "so Sam, Gus and Tom have a vote now");
  });

  // Known limit: what someone gives comes back, so POV grows by itself in a group that only votes for itself.
  test(`${about}two friends who vote only for each other can double their POV every eight days`, () => {
    const vm = start({ voters: [maya], earned: 1 }), found = [];
    let posts = 0;
    for (let n = 1; n <= 57; n++) {
      day(vm, n);
      for (const [voter, author] of [[maya, sam], [sam, maya]]) while (tries(vm, voter, item(author, ++posts)) === "ok");
      if (n % 8 === 1) found.push([balance(vm, maya), balance(vm, sam)]);
    }
    assert.deepEqual(found, [[1, 0], [1, 1], [2, 2], [4, 4], [8, 8], [16, 16], [32, 32], [64, 64]]);
  });

  // In version 2, only an account's own key can vote.
  if (build.settings.openSocial === "v1") test(`${about}a phone uses the votes of its account`, () => {
    const vm = start({ voters: [maya], earned: 2 }), phone = named("phone"), onPhone = { signer: phone, device: phone }, posts = items(sam, 3);
    vm.openSocial.addDevice(maya, phone, { capabilities: 128, expiresAt: Number.MAX_SAFE_INTEGER });
    assert.deepEqual([tries(vm, maya, posts[0], onPhone), tries(vm, maya, posts[1]), tries(vm, maya, posts[2], onPhone), tries(vm, maya, posts[2])], ["ok", "ok", NONE, NONE]);
    assert.deepEqual([counts(vm, maya), counts(vm, phone)], [[2, 2], [0, 0]]);
    assert.deepEqual([tries(vm, maya, posts[1], { ...BACK, ...onPhone }), counts(vm, maya)], ["ok", [2, 1]], "what one of them gave, the other can take back");
  });
}

// ---- Accounts with a contract of their own ----

// Koinos asks such a contract whether its account agrees, in the middle of the account's own vote. At that
// moment it can do anything, also vote again. Only the small host can show this.
for (const build of [v1, v2]) {
  const about = `${build.settings.openSocial}: `;
  // Maya has such a contract. `asked` gets a way to vote for her from inside it, and whatever it does, it agrees.
  function start(earned, posts, asked) {
    let host;
    const vm = createFixture(posts, { build, voters: [maya], earned, engine: (...args) => host = createHost(...args) });
    host.wallet(maya, (_, __, call) => {
      asked((post, args = {}, from = maya) => call(votingId, ...vm.encode("vote", { voter: maya, ...post, ...args }), from));
      return true;
    });
    return vm;
  }

  for (const [from, how] of [[maya, "itself"], [named("relay"), "through another contract"]]) {
    test(`${about}an account that votes again in the middle of its own vote, ${how}, still has one vote at a time for each POV`, () => {
      for (const earned of [1, 3]) for (const depth of [0, 1, 5, 25]) {
        const posts = items(sam, 120);
        let level = 0, first = 0;
        const vm = start(earned, posts, (again) => { if (level < depth) { const post = posts[first + ++level]; attempt(() => again(post, {}, from)); } });
        // Then it votes as often as it can. Anyone can send that, because the contract agrees. The second time is
        // right when the first votes come back.
        for (const [n, given] of [[1, 0], [9, earned]]) {
          day(vm, n);
          [level, first] = [0, given ? 60 : 0];
          assert.deepEqual([counts(vm, maya), balance(vm, sam)], [[earned, 0], given]);
          const said = [posts[first], ...posts.slice(first + 30, first + 60)].map((post) => tries(vm, maya, post, { signer: tom }));
          assert.deepEqual([counts(vm, maya), said.at(-1)], [[earned, earned], NONE], `${depth} deep: ${said}`);
        }
        day(vm, 17);
        assert.equal(balance(vm, sam), 2 * earned);
      }
    });
  }

  test(`${about}an account that takes back or repeats a vote in the middle of it has as many in use as stand in the end`, () => {
    for (const before of [true, false]) for (const outer of [{}, BACK]) for (const inner of [{}, BACK]) for (const same of [true, false]) {
      const [one, other] = items(sam, 2);
      let ready = false;
      const vm = start(2, [one, other], (again) => { if (ready) { ready = false; attempt(() => again(same ? one : other, inner)); } });
      if (before) vote(vm, maya, one);
      ready = true;
      tries(vm, maya, one, outer);
      const standing = [one, other].filter(({ author, post_id }) => vm.call("get_vote", { voter: maya, author, post_id }).result.value).length;
      assert.deepEqual(counts(vm, maya), [2, standing], JSON.stringify({ before, outer, inner, same }));
    }
  });

  test(`${about}several votes in one transaction all count, and one too many undoes all of them`, () => {
    for (const [earned, expected] of [[5, "ok"], [4, NONE], [2, NONE]]) {
      const posts = items(sam, 5);
      let ready = true;
      const vm = start(earned, posts, (again) => { if (ready) { ready = false; for (const post of posts.slice(1)) again(post); } }), before = everythingStored(vm);
      assert.equal(tries(vm, maya, posts[0]), expected);
      assert.deepEqual(counts(vm, maya), [earned, expected === "ok" ? 5 : 0]);
      if (expected === "ok") assert.deepEqual(posts.map((post) => tries(vm, maya, post, BACK)), posts.map(() => "ok"), "each of them can be taken back");
      else assert.deepEqual(everythingStored(vm), before);
    }
  });
}
