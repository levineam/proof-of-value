# Proof of Value (POV)

POV is intended to be a decentralized reputation system built on a multi-token, non-transferable ("soulbound") smart contract.

**Multi-token** because every account has the ability to distribute POV tokens that are identified with that account. **Non-transferable, or soulbound,** because recipients of POV cannot transfer (and therefore cannot sell) the tokens they receive. Instead, POV entitles the holder to distribute more POV: each POV an account has earned lets it give 1 POV to someone else, about once a week, by upvoting one of their posts. Giving POV doesn't use up what the giver has earned: once an upvote is final, the ability to give another POV regenerates.

Accounts cannot mint POV to themselves. The contract refuses an upvote on your own post, so POV always comes from someone else's account. Someone can still open a second account and upvote themselves from there, but that account has to earn POV first, and everyone can see where the POV came from.

That is the point of keeping each account's tokens separate. If Ben's upvotes give Ann 5 POV and Carla's give her 3, Ann has 8, and anyone can see the 5 and the 3. If you don't trust Ben, you can flag his account, and the 5 no longer count in the totals you see. Nobody else's totals change.

An upvote can be taken back for a week. After that it's final. The only other limit is mana, the resource that every action on Koinos uses.

At the start nobody has any POV, so the two founders can upvote without having earned it. From then on, being upvoted is what lets people in.

There are two contracts on Koinos. The **record** keeps who gave whom how much. The **voting contract** has the rules,
and nothing else can add to the record.

Any app can use both. The record knows nothing about posts. The voting contract asks Open Social who may act for an
account and what the current version of a post is, and everything that depends on Open Social is in one small file.

These sources are for reading and testing. Neither contract is on any network yet.

## The rules

1. **POV can only be earned.** At the start, nobody has any.
2. **Each final POV backs one upvote at a time.** Unused votes don't pile up.
3. **An upvote uses one ready vote and gives the author 1 POV,** with the address of the account that upvoted on it.
   It takes nothing from the voter's own POV. An account can upvote a post once, and never its own.
4. **An upvote can be taken back until it's final.** All upvotes of one day become final together when the eighth day
   after it begins, so every upvote stays open for seven to eight days. Taking an upvote back returns the vote right
   away. Once it's final, neither contract has a way to take the author's POV away, and the voter's ability to give
   regenerates.
5. **Anyone can flag an account, in public, and take the flag back.** It needs no vote. Apps then leave what the
   flagged account gave out of the totals that this one person sees. Nobody else's totals change, and the flagged
   account can vote as before.
6. **The two founders' votes are free.** Otherwise nobody could cast the first one.
7. **Two of three upgrade keys can replace the contracts.** They can also stop an account whose key was stolen.
   Anyone can then take back what was voted with that key since the theft, as long as it isn't final.
8. **Mana is the only other limit.**

## Build and test

Use Node 22 or newer and Yarn 1. The compiler, MockVM and the other tools are the ones that [spike](../spike/README.md)
pins. From the repository root:

```sh
(cd contracts/koinos/spike && COREPACK_ENABLE_PROJECT_SPEC=0 yarn install --frozen-lockfile)   # only once
npm run pov:test   # builds both contracts, then runs every test
```

`npm run pov:build` only builds. The tests run the compiled WASM in MockVM on your computer. They need no network, no
keys and no mana.

The accounts that are built in are made up ([settings.mjs](settings.mjs)), and anyone can sign for them. A build
for a network needs the real founders, upgrade keys and contract addresses, that network's chain id, and Open
Social's contract addresses there. The two contracts have each other's address built in, so both addresses have to
be known before the build.

## What is where

| Path | What it is |
| --- | --- |
| [record/assembly/Soulbound.ts](record/assembly/Soulbound.ts) | The record. A wallet can read it like any Koinos token (KCS-4), but transfers and approvals are refused. It also lists who gave someone POV, and whom someone gave it to |
| [voting/assembly/Pov.ts](voting/assembly/Pov.ts) | The rules above: votes, flags, and what can be done about a stolen key |
| [voting/open-social/](voting/open-social) | Everything that voting asks of Open Social. [v1.ts](voting/open-social/v1.ts) is for its contracts on mainnet today, and [v2.ts](voting/open-social/v2.ts) for the proposed version 2 |
| [common/upgrade.ts](common/upgrade.ts) | Who can replace a contract |
| [record.test.mjs](test/record.test.mjs) | The record on its own, with a voting contract that asks for anything at all |
| [votes.test.mjs](test/votes.test.mjs) | How votes are counted, also when an account has a contract of its own that votes again in the middle of its vote |
| [contract.test.mjs](test/contract.test.mjs) | Each rule, then stolen keys and attacks |
| [open-social.test.mjs](test/open-social.test.mjs) | Version 1 and version 2 of Open Social, and the move from one to the other |
| [upgrade.test.mjs](test/upgrade.test.mjs) | New versions of the contract that arrive while votes can still be taken back |
| [upstream/](upstream) | Unchanged copies from [Open Social](https://github.com/therexdev/Open-Social-Protocol/tree/5767e9fcd9b0d119e53dd14cc1de6bd237080f1b) (MIT): message definitions, two helpers and three small tools. Its identity and publications contracts at that commit are the ones that were on mainnet on December 26, 2026. `osp_core.proto` is from its [pull request 30](https://github.com/therexdev/Open-Social-Protocol/pull/30), which proposes version 2 |

In the tests, [open-social.mjs](test/open-social.mjs) answers in place of Open Social's contracts.

## With version 1 or version 2 of Open Social

The record and the rules are the same. Only these differ:

| | Version 1 | Version 2 |
| --- | --- | --- |
| Who can vote or flag for an account | Its owner, or a device with the support capability | Only the account's own key |
| What an upvote needs | The current version of a post that everyone can read | The current version of a post |
| If somebody else controls Open Social's contracts | They can vote as anyone | They can keep people from voting, flagging or taking a vote back, but not do it for them |

## Known limits

- **The founders can create as much POV as their mana allows,** without having earned any first.
- **A closed group that votes only for itself can double its POV about every week.** A member's ability to give
  regenerates while the author also gains POV, and an account isn't a person, so accounts that only upvote each other
  look like a group of friends to the contract. Mana is what slows that down, and a flag keeps what they gave out of
  the totals of whoever flags.
- **Two upgrade keys can create POV,** because they can replace the voting contract. They can replace the record too.
- **Replies are posts in Open Social, so the contract takes votes on them.** An app decides where it offers a vote.

This folder was first meant for another design. [EARLIER-DESIGN.md](EARLIER-DESIGN.md) describes it. It was never
built.
