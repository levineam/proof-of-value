// Adapted from Open Social's token votes, MIT license:
// https://github.com/therexdev/Open-Social-Protocol/blob/5767e9fcd9b0d119e53dd14cc1de6bd237080f1b/packages/contracts/token/assembly/Economy.ts
//
// POV voting, the rules: who can vote, and for how long a vote can be taken back. An upvote is the only
// vote there is, and it gives the author one POV. What people were given is kept by the other contract,
// the record in ../../record. This is the only contract that can add to it.
//
// Each POV that an account has earned gives it one vote at a time. The vote is in use until that upvote is
// final or taken back, and then it's ready again. So the upvotes of an account that aren't final yet are
// never more than its POV, and votes that nobody uses don't pile up. Only POV that is final counts, because
// that can't be taken away again. The two founders' votes are free. Nothing else here limits how many votes
// an account casts: Koinos charges mana for each one.
//
// Whoever disagrees with how an account votes can flag it, in public. None of the rules go by that, so it
// takes no POV and no votes from anyone. Apps leave what the account gave out of the totals that this one
// person sees.
//
// One source for every network. What differs between them (the chain, Open Social's contracts, the
// record, the two founders and the three upgrade keys) is in network.ts, which build.mjs writes. What
// differs between versions of Open Social is in ../open-social.
import { Arrays, Protobuf, Storage, System, authority } from "@koinos/sdk-as";
import { OpenSocial } from "./common/open-social";
import { Upgrade } from "./common/upgrade";
import { Util } from "./common/util";
import { CHAIN, FOUNDERS, RECORD, UPGRADE_KEYS } from "./network";
import { soulbound } from "./proto/soulbound";
import { pov } from "./proto/pov";

System.setSystemBufferSize(32 * 1024);

// What an upvote gives. The record counts in hundredths of a POV.
const ONE_POV: u64 = 100;
// Every vote can be taken back for seven full days, and then it's final. All votes from one day become
// final together, when the eighth day after it begins: never before seven days have passed, and never
// after eight. The record has that moment for each of them, so a new version of this contract can't just
// change this number.
const OPEN: u64 = 8;
const DAY: u64 = 24 * 60 * 60 * 1000;
// Voting can't begin later than this. Nobody can vote before, and setup runs only once, so a mistyped
// year would close POV for as long.
const MOST_AHEAD: u64 = 60 * DAY;
const ADDRESS = 25;
const POST_ID = 32;
// A node stops a question that takes too much computing.
const PAGE = 50;
// The first 4 bytes of sha256 of the names of the record's methods.
const GIVE_ENTRY_POINT: u32 = 0x0895a532;
const BALANCE_ENTRY_POINT: u32 = 0x5c721497;

export class Pov {
  private id: Uint8Array = System.getContractId();
  private config: Storage.Obj<pov.config> = new Storage.Obj<pov.config>(this.id, 1, pov.config.decode, pov.config.encode, null);
  private voters: Storage.Map<Uint8Array, pov.voter_state> = new Storage.Map<Uint8Array, pov.voter_state>(this.id, 2, pov.voter_state.decode, pov.voter_state.encode, () => new pov.voter_state());
  // By author, then voter, then post.
  private votes: Storage.Map<Uint8Array, pov.ballot> = new Storage.Map<Uint8Array, pov.ballot>(this.id, 3, pov.ballot.decode, pov.ballot.encode, null);
  // Whoever flagged someone, then whom. And the other way round, so that anyone can read both from here.
  private flagged: Storage.Map<Uint8Array, pov.flag_mark> = new Storage.Map<Uint8Array, pov.flag_mark>(this.id, 4, pov.flag_mark.decode, pov.flag_mark.encode, null);
  private flaggedBy: Storage.Map<Uint8Array, pov.flag_mark> = new Storage.Map<Uint8Array, pov.flag_mark>(this.id, 5, pov.flag_mark.decode, pov.flag_mark.encode, null);

  authorize(args: authority.authorize_arguments): authority.authorize_result {
    return Upgrade.authorize(args, UPGRADE_KEYS);
  }

  initialize(args: pov.initialize_arguments): pov.initialize_result {
    System.requireAuthority(authority.authorization_type.contract_call, this.id);
    System.require(Arrays.equal(System.getChainId(), CHAIN), "wrong chain id");
    System.require(this.config.get() == null, "already initialized");
    System.require(args.day >= 10_000 && args.day <= DAY, "a day must last between 10 seconds and 24 hours");
    const now = Util.now();
    System.require(args.starts_at == 0 || args.starts_at >= now, "voting cannot begin in the past");
    System.require(args.starts_at <= now + MOST_AHEAD, "voting cannot begin more than 60 days from now");
    this.config.put(new pov.config(args.starts_at == 0 ? now : args.starts_at, args.day, OPEN));
    return new pov.initialize_result();
  }

  vote(args: pov.vote_arguments): pov.vote_result {
    const voter = Util.requireAddress(args.voter, "voter"), author = Util.requireAddress(args.author, "author");
    const id = this.digest(args.post_id, "post id"), cfg = this.cfg(), now = Util.now();
    this.requireSigner(voter, args.device);
    System.require(!Arrays.equal(voter, author), "cannot vote on your own post");
    System.require(now >= cfg.starts_at, "voting has not begun yet");
    if (!args.take_back) {
      // An upvote is for what the voter read, so it needs the current version of a public post.
      const post = OpenSocial.post(id, author);
      System.require(post.open, "only a public post can be upvoted");
      System.require(Arrays.equal(post.version, this.digest(args.version, "post version")), "post version does not match");
    }
    // What the vote depends on is only read now. An account can have a contract of its own, which Koinos
    // asks in the middle of all that, and that can vote too. From here on nothing runs any more but this
    // contract and the record.
    const key = this.key(author, voter, id), old = this.votes.get(key);
    if (args.take_back) {
      System.require(old != null, "no vote to take back");
      System.require(this.isOpen(cfg, old!, now), "your vote on this post is final");
      this.takeBack(cfg, now, key, old!);
      return new pov.vote_result();
    }
    System.require(old == null, "this is already your vote on this post");
    const vote = new pov.ballot(now, this.isFounder(voter)), finalAt = this.finalAt(cfg, now);
    if (!vote.free) {
      const known = this.voter(voter, now), open = known.open;
      let used: u64 = 0;
      for (let i = 0; i < open.length; i++) used += open[i].votes;
      System.require(used < this.earned(voter), "you have no votes ready");
      // No other vote becomes final later than one that is cast now.
      if (open.length > 0 && open[open.length - 1].final_at == finalAt) open[open.length - 1].votes++;
      else open.push(new pov.open_votes(finalAt, 1));
      this.keep(voter, known);
    }
    this.votes.put(key, vote);
    this.give(voter, author, new soulbound.pending_amount(finalAt, ONE_POV), null);
    this.tell(new pov.vote(voter, author, id, now, finalAt));
    return new pov.vote_result();
  }

  // A flag takes nothing from anyone, so it needs no votes and no POV. It doesn't go by the calendar
  // either, or by anything else that new rules for voting could change. The last one counts, so flagging
  // twice does no harm.
  flag(args: pov.flag_arguments): pov.flag_result {
    const flagger = Util.requireAddress(args.flagger, "flagger"), account = Util.requireAddress(args.account, "account");
    this.requireSigner(flagger, args.device);
    System.require(!Arrays.equal(flagger, account), "cannot flag yourself");
    const whom = Util.concat([flagger, account]), who = Util.concat([account, flagger]);
    if (args.take_back) {
      this.flagged.remove(whom);
      this.flaggedBy.remove(who);
    } else {
      this.flagged.put(whom, new pov.flag_mark(true));
      this.flaggedBy.put(who, new pov.flag_mark(true));
    }
    System.event("pov.flagged", Protobuf.encode(new pov.flag(flagger, account, args.take_back), pov.flag.encode), [flagger, account]);
    return new pov.flag_result();
  }

  // For when someone has stolen a key: a founder's, or that of anyone whom a thief's upvotes let in. The
  // account can't change anything here any more. What it voted from `since` on can be taken back, one by
  // one with take_back_stolen, for as long as it isn't final. To correct the time, send this again. 0 lets
  // the account vote again, once its owner has it back. The same two keys can replace this contract, so
  // this gives them no new power. A new version of it can name someone else as the founder, in the same
  // transaction or later.
  stop_account(args: pov.stop_account_arguments): pov.stop_account_result {
    System.require(Util.isEmpty(System.getCaller().caller) && this.authorize(new authority.authorize_arguments(authority.authorization_type.contract_upload)).value, "two of the upgrade keys have to sign this");
    this.cfg();
    const account = Util.requireAddress(args.account, "account"), now = Util.now(), known = this.voter(account, now);
    System.require(args.since <= now, "since must be a time that has passed");
    known.stopped_since = args.since;
    this.keep(account, known);
    System.event("pov.account_stopped", Protobuf.encode(new pov.account_stopped_event(account, args.since), pov.account_stopped_event.encode), [account]);
    return new pov.stop_account_result();
  }

  take_back_stolen(args: pov.take_back_stolen_arguments): pov.take_back_stolen_result {
    const cfg = this.cfg(), now = Util.now();
    for (let i = 0; i < args.votes.length; i++) {
      const key = args.votes[i], old = this.votes.get(key);
      // Someone else may have been faster, and what is final stays.
      if (old == null || !this.isOpen(cfg, old, now)) continue;
      const since = this.voters.get(key.slice(ADDRESS, 2 * ADDRESS))!.stopped_since;
      if (since > 0 && old.at >= since) this.takeBack(cfg, now, key, old);
    }
    return new pov.take_back_stolen_result();
  }

  get_calendar(args: pov.get_calendar_arguments): pov.get_calendar_result {
    const cfg = this.cfg(), now = Util.now();
    return new pov.get_calendar_result(cfg.starts_at, cfg.day, now, now < cfg.starts_at ? 0 : this.finalAt(cfg, now));
  }

  get_voter(args: pov.get_voter_arguments): pov.get_voter_result {
    this.cfg();
    const account = Util.requireAddress(args.account, "account"), known = this.voter(account, Util.now());
    return new pov.get_voter_result(this.earned(account), this.isFounder(account), known.stopped_since, known.open);
  }

  get_vote(args: pov.get_vote_arguments): pov.get_vote_result {
    const voter = Util.requireAddress(args.voter, "voter"), author = Util.requireAddress(args.author, "author"), id = this.digest(args.post_id, "post id");
    const cfg = this.cfg(), vote = this.votes.get(this.key(author, voter, id));
    return new pov.get_vote_result(vote == null ? null : new pov.vote(voter, author, id, vote.at, this.finalAt(cfg, vote.at)));
  }

  get_flagged(args: pov.get_flagged_arguments): pov.get_flagged_result {
    return new pov.get_flagged_result(this.page(this.flagged, args.account, args.start, args.limit));
  }

  get_flagged_by(args: pov.get_flagged_by_arguments): pov.get_flagged_by_result {
    return new pov.get_flagged_by_result(this.page(this.flaggedBy, args.account, args.start, args.limit));
  }

  // Whoever acts for an account signs, whichever of its keys or devices that is today: POV belongs to the
  // Open Social account. A stolen key can't even take a vote back, or it could undo what its owner gave
  // before the theft.
  private requireSigner(account: Uint8Array, device: Uint8Array | null): void {
    System.require(this.voters.get(account)!.stopped_since == 0, "this account was stopped");
    OpenSocial.requireSigner(account, device);
  }

  // Takes back a vote that isn't final. Whoever cast it can use it again, unless it was free.
  private takeBack(cfg: pov.config, now: u64, key: Uint8Array, old: pov.ballot): void {
    const author = key.slice(0, ADDRESS), voter = key.slice(ADDRESS, 2 * ADDRESS), finalAt = this.finalAt(cfg, old.at);
    if (!old.free) {
      const known = this.voter(voter, now), open = known.open;
      for (let i = 0; i < open.length; i++) {
        if (open[i].final_at != finalAt) continue;
        if (--open[i].votes == 0) open.splice(i, 1);
        break;
      }
      this.keep(voter, known);
    }
    this.votes.remove(key);
    this.give(voter, author, null, new soulbound.pending_amount(finalAt, ONE_POV));
    this.tell(new pov.vote(voter, author, key.slice(2 * ADDRESS), now, 0, true));
  }

  // What is known about an account now. Its upvotes that are final by this moment no longer use a vote.
  private voter(account: Uint8Array, now: u64): pov.voter_state {
    const known = this.voters.get(account)!;
    while (known.open.length > 0 && known.open[0].final_at <= now) known.open.shift();
    return known;
  }

  private keep(account: Uint8Array, known: pov.voter_state): void {
    if (known.open.length > 0 || known.stopped_since > 0) this.voters.put(account, known);
    else this.voters.remove(account);
  }

  // The record names whoever gave something.
  private give(voter: Uint8Array, author: Uint8Array, gives: soulbound.pending_amount | null, withdraws: soulbound.pending_amount | null): void {
    this.ask(GIVE_ENTRY_POINT, Protobuf.encode(new soulbound.give_arguments(voter, author, gives, withdraws), soulbound.give_arguments.encode));
  }

  private tell(vote: pov.vote): void {
    System.event("pov.voted", Protobuf.encode(vote, pov.vote.encode), [vote.voter!, vote.author!]);
  }

  // How much POV an account has earned: whole and final. It never gets less.
  private earned(account: Uint8Array): u64 {
    const answer = this.ask(BALANCE_ENTRY_POINT, Protobuf.encode(new soulbound.balance_of_arguments(account), soulbound.balance_of_arguments.encode));
    // Koinos leaves out an answer of 0.
    return answer == null ? 0 : Protobuf.decode<soulbound.balance_of_result>(answer, soulbound.balance_of_result.decode).value;
  }

  private cfg(): pov.config {
    const config = this.config.get();
    System.require(config != null, "POV is not initialized");
    // The record has the moment when each vote becomes final. A version of this contract with another
    // number would look for it at the wrong one. Where votes were counted by earlier rules, this number
    // is missing.
    System.require(config!.open == OPEN, "the votes here were counted by other rules");
    return config!;
  }

  // Anything the record refuses undoes the whole vote.
  private ask(entryPoint: u32, args: Uint8Array): Uint8Array | null {
    const answer = System.call(RECORD, entryPoint, args);
    System.require(answer.code == 0, "the record did not answer");
    return answer.res.object;
  }

  private digest(value: Uint8Array | null, label: string): Uint8Array {
    const digest = Util.requireBytes(value, POST_ID, label);
    System.require(digest.length == POST_ID, label + " must be 32 bytes");
    return digest;
  }

  // In version 2 of Open Social, two authors can have a post with the same id. The author tells them apart.
  private key(author: Uint8Array, voter: Uint8Array, id: Uint8Array): Uint8Array {
    return Util.concat([author, voter, id]);
  }

  // When a vote that was cast at this moment becomes final.
  private finalAt(cfg: pov.config, at: u64): u64 {
    return cfg.starts_at + ((at - cfg.starts_at) / cfg.day + OPEN) * cfg.day;
  }

  private isOpen(cfg: pov.config, vote: pov.ballot, now: u64): bool {
    return this.finalAt(cfg, vote.at) > now;
  }

  private isFounder(account: Uint8Array): bool {
    return Arrays.equal(account, FOUNDERS[0]) || Arrays.equal(account, FOUNDERS[1]);
  }

  // The second address of the rows that begin with this account's. Koinos compares keys of the same length
  // only, so where a page begins has to be as long as a key, whether or not there is one.
  private page(map: Storage.Map<Uint8Array, pov.flag_mark>, whose: Uint8Array | null, start: Uint8Array | null, limit: i32): Uint8Array[] {
    System.require(limit > 0 && limit <= PAGE, "limit must be between 1 and 50");
    const account = Util.requireAddress(whose, "account"), found: Uint8Array[] = [];
    let key = Util.concat([account, Util.isEmpty(start) ? new Uint8Array(ADDRESS) : Util.requireAddress(start, "start")]);
    while (found.length < limit) {
      const next = map.getNext(key);
      if (next == null || !Arrays.equal(next.key!.slice(0, ADDRESS), account)) break;
      key = next.key!;
      found.push(key.slice(ADDRESS));
    }
    return found;
  }
}
