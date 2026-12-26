// POV, the record: who gave whom how much, and what everyone holds. It knows nothing about posts,
// votes, founders or limits. Only the voting contract named in network.ts can add to it, and
// whatever that contract does, it can't touch what is final.
import { Arrays, Protobuf, Storage, System, authority } from "@koinos/sdk-as";
import { Upgrade } from "./common/upgrade";
import { Util } from "./common/util";
import { UPGRADE_KEYS, VOTING } from "./network";
import { soulbound } from "./proto/soulbound";

const NAME = "Proof of Value";
const SYMBOL = "POV";
// POV itself is whole numbers only. The amounts it's made of are in hundredths.
const DECIMALS: u32 = 2;
const WHOLE: u64 = 100;
// Nothing can wait longer than this, or for more moments than this at a time. A voting contract that
// goes wrong could otherwise leave people waiting for years, or make a total too long to add up.
const MOST_AHEAD: u64 = 31 * 24 * 60 * 60 * 1000;
const MOST_WAITING = 31;
const ADDRESS = 25;
// A node stops a question that takes too much computing, and 100 names can.
const PAGE = 50;

export class Soulbound {
  private id: Uint8Array = System.getContractId();
  private supply: Storage.Obj<soulbound.tally> = new Storage.Obj<soulbound.tally>(this.id, 1, soulbound.tally.decode, soulbound.tally.encode, null);
  private owners: Storage.Map<Uint8Array, soulbound.tally> = new Storage.Map<Uint8Array, soulbound.tally>(this.id, 2, soulbound.tally.decode, soulbound.tally.encode, null);
  // Who was given something, then by whom.
  private amounts: Storage.Map<Uint8Array, soulbound.tally> = new Storage.Map<Uint8Array, soulbound.tally>(this.id, 3, soulbound.tally.decode, soulbound.tally.encode, null);
  // The other way round, without the amount.
  private gave: Storage.Map<Uint8Array, soulbound.gave_mark> = new Storage.Map<Uint8Array, soulbound.gave_mark>(this.id, 4, soulbound.gave_mark.decode, soulbound.gave_mark.encode, null);

  authorize(args: authority.authorize_arguments): authority.authorize_result {
    return Upgrade.authorize(args, UPGRADE_KEYS);
  }

  give(args: soulbound.give_arguments): soulbound.give_result {
    // Koinos says which contract is calling, and leaves it empty for someone who calls from outside.
    // So the voting contract's own key isn't enough: it has to be its code.
    System.require(Arrays.equal(System.getCaller().caller, VOTING), "only the voting contract can change this record");
    const giver = Util.requireAddress(args.giver, "giver"), receiver = Util.requireAddress(args.receiver, "receiver");
    const pair = Util.concat([receiver, giver]), other = Util.concat([giver, receiver]);
    const now = Util.now(), supply = this.now(this.supply.get(), now), owner = this.now(this.owners.get(receiver), now), amount = this.now(this.amounts.get(pair), now);
    // How many whole POV each moment brings someone depends on what comes before it. So all of theirs
    // leaves the supply first, and is added to it again at the end.
    const before = this.whole(owner);
    for (let i = 0; i < before.length; i++) this.part(supply, before[i].final_at).amount -= before[i].amount;
    if (args.withdraws != null) {
      // Only what this person gave and isn't final can be withdrawn. Everything else is out of reach:
      // `now` has already added what is final to the rest, and has no moment for it any more.
      const old = args.withdraws!;
      this.withdraw(amount, old);
      this.withdraw(owner, old);
    }
    if (args.gives != null && args.gives!.amount > 0) {
      const gives = args.gives!;
      System.require(gives.final_at > now && gives.final_at - now <= MOST_AHEAD, "this has to become final within the next 31 days");
      // Every moment that anything waits for is in the supply, so this is the limit for everybody.
      this.part(supply, gives.final_at);
      const all = this.part(owner, gives.final_at), theirs = this.part(amount, gives.final_at);
      all.amount = this.sum(all.amount, gives.amount);
      theirs.amount += gives.amount;
    }
    const after = this.whole(owner);
    for (let i = 0; i < after.length; i++) {
      const part = this.part(supply, after[i].final_at);
      part.amount = this.sum(part.amount, after[i].amount);
    }
    // What is waiting is added to the rest later, without another look.
    this.sum(owner.amount, this.pending(owner));
    this.sum(supply.amount, this.pending(supply));
    this.supply.put(supply);
    this.keep(this.owners, receiver, owner);
    if (!this.keep(this.amounts, pair, amount)) this.gave.remove(other);
    else if (this.gave.get(other) == null) this.gave.put(other, new soulbound.gave_mark(true));
    System.event("soulbound.amount_event", Protobuf.encode(new soulbound.amount_event(giver, receiver, amount.amount, amount.pending), soulbound.amount_event.encode), [receiver, giver]);
    return new soulbound.give_result();
  }

  name(args: soulbound.name_arguments): soulbound.name_result {
    return new soulbound.name_result(NAME);
  }

  symbol(args: soulbound.symbol_arguments): soulbound.symbol_result {
    return new soulbound.symbol_result(SYMBOL);
  }

  decimals(args: soulbound.decimals_arguments): soulbound.decimals_result {
    return new soulbound.decimals_result(0);
  }

  get_info(args: soulbound.get_info_arguments): soulbound.get_info_result {
    return new soulbound.get_info_result(NAME, SYMBOL, 0);
  }

  total_supply(args: soulbound.total_supply_arguments): soulbound.total_supply_result {
    return new soulbound.total_supply_result(this.now(this.supply.get(), Util.now()).amount);
  }

  balance_of(args: soulbound.balance_of_arguments): soulbound.balance_of_result {
    const owner = this.now(this.owners.get(Util.requireAddress(args.owner, "owner")), Util.now());
    return new soulbound.balance_of_result(owner.amount / WHOLE);
  }

  transfer(args: soulbound.transfer_arguments): soulbound.transfer_result {
    System.require(false, "POV cannot be transferred");
    return new soulbound.transfer_result();
  }

  approve(args: soulbound.approve_arguments): soulbound.approve_result {
    System.require(false, "POV cannot be transferred, so there is nothing to approve");
    return new soulbound.approve_result();
  }

  get_amount(args: soulbound.get_amount_arguments): soulbound.get_amount_result {
    const pair = Util.concat([Util.requireAddress(args.owner, "owner"), Util.requireAddress(args.token_id, "token id")]);
    const amount = this.now(this.amounts.get(pair), Util.now());
    return new soulbound.get_amount_result(amount.amount, amount.pending, DECIMALS);
  }

  get_amounts_by_owner(args: soulbound.get_amounts_by_owner_arguments): soulbound.get_amounts_by_owner_result {
    const now = Util.now(), owner = Util.requireAddress(args.owner, "owner");
    const rows = this.page<soulbound.tally>(this.amounts, owner, args.start, args.limit, args.descending);
    const values: soulbound.token_amount[] = [];
    for (let i = 0; i < rows.length; i++) {
      const amount = this.now(rows[i].value, now);
      values.push(new soulbound.token_amount(rows[i].key!.slice(ADDRESS), amount.amount, this.pending(amount)));
    }
    return new soulbound.get_amounts_by_owner_result(values, DECIMALS);
  }

  get_amounts_by_token(args: soulbound.get_amounts_by_token_arguments): soulbound.get_amounts_by_token_result {
    const now = Util.now(), giver = Util.requireAddress(args.token_id, "token id");
    const rows = this.page<soulbound.gave_mark>(this.gave, giver, args.start, args.limit, args.descending);
    const values: soulbound.owner_amount[] = [];
    for (let i = 0; i < rows.length; i++) {
      const receiver = rows[i].key!.slice(ADDRESS), amount = this.now(this.amounts.get(Util.concat([receiver, giver])), now);
      values.push(new soulbound.owner_amount(receiver, amount.amount, this.pending(amount)));
    }
    return new soulbound.get_amounts_by_token_result(values, DECIMALS);
  }

  get_totals(args: soulbound.get_totals_arguments): soulbound.get_totals_result {
    const owner = this.now(this.owners.get(Util.requireAddress(args.owner, "owner")), Util.now());
    return new soulbound.get_totals_result(owner.amount, owner.pending, DECIMALS);
  }

  // What is stored, brought up to this moment. Everything is read and changed through this, so
  // there is nothing for anyone to settle.
  private now(stored: soulbound.tally | null, now: u64): soulbound.tally {
    if (stored == null) return new soulbound.tally();
    while (stored.pending.length > 0 && stored.pending[0].final_at <= now) stored.amount += stored.pending.shift().amount;
    return stored;
  }

  // What waits for one moment. If that is nothing yet, this makes room for it.
  private part(tally: soulbound.tally, finalAt: u64): soulbound.pending_amount {
    const pending = tally.pending;
    for (let i = 0; i < pending.length; i++) if (pending[i].final_at == finalAt) return pending[i];
    System.require(pending.length < MOST_WAITING, "too many moments to wait for");
    const part = new soulbound.pending_amount(finalAt);
    pending.push(part);
    pending.sort((a, b) => a.final_at < b.final_at ? -1 : 1);
    return part;
  }

  private withdraw(tally: soulbound.tally, old: soulbound.pending_amount): void {
    const pending = tally.pending;
    for (let i = 0; i < pending.length; i++) {
      if (pending[i].final_at != old.final_at) continue;
      System.require(old.amount <= pending[i].amount, "that much is not waiting for that moment");
      pending[i].amount -= old.amount;
      if (pending[i].amount == 0) pending.splice(i, 1);
      return;
    }
    System.require(old.amount == 0, "that much is not waiting for that moment");
  }

  // The whole POV that each moment brings someone, if nothing changes until then.
  private whole(owner: soulbound.tally): soulbound.pending_amount[] {
    const whole: soulbound.pending_amount[] = [];
    let held = owner.amount;
    for (let i = 0; i < owner.pending.length; i++) {
      const part = owner.pending[i], before = held / WHOLE;
      held += part.amount;
      whole.push(new soulbound.pending_amount(part.final_at, held / WHOLE - before));
    }
    return whole;
  }

  // Whoever takes everything back leaves nothing behind.
  private keep(map: Storage.Map<Uint8Array, soulbound.tally>, key: Uint8Array, tally: soulbound.tally): bool {
    const any = tally.amount > 0 || tally.pending.length > 0;
    if (any) map.put(key, tally);
    else map.remove(key);
    return any;
  }

  // No sum can run over: it would start again from zero.
  private sum(a: u64, b: u64): u64 {
    System.require(b <= u64.MAX_VALUE - a, "amount too large");
    return a + b;
  }

  private pending(tally: soulbound.tally): u64 {
    let all: u64 = 0;
    for (let i = 0; i < tally.pending.length; i++) all = this.sum(all, tally.pending[i].amount);
    return all;
  }

  // The rows whose keys begin with `first`. Koinos compares keys of the same length only, so where a
  // page begins has to be as long as a key, whether or not there is one.
  private page<T>(map: Storage.Map<Uint8Array, T>, first: Uint8Array, start: Uint8Array | null, limit: i32, descending: bool): System.ProtoDatabaseObject<T>[] {
    System.require(limit > 0 && limit <= PAGE, "limit must be between 1 and 50");
    const edge = new Uint8Array(ADDRESS).fill(descending ? 255 : 0);
    let key = Util.concat([first, Util.isEmpty(start) ? edge : Util.requireAddress(start, "start")]);
    const found: System.ProtoDatabaseObject<T>[] = [];
    while (found.length < limit) {
      const next = descending ? map.getPrev(key) : map.getNext(key);
      if (next == null || !Arrays.equal(next.key!.slice(0, ADDRESS), first)) break;
      key = next.key!;
      found.push(next);
    }
    return found;
  }
}
