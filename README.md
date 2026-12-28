# Proof of Value (POV)

POV is a decentralized reputation system that is open and accessible to all. It is intended to be part of the [Open Social Protocol](https://github.com/therexdev/Open-Social-Protocol) which is a decentralized social protocol built on AT Protocol and the Koinos blockchain. It leverages a multi-token, non-transferable ("soulbound") smart contract.

- **Multi-token** because every account has the ability to distribute POV tokens that are identified with that account.
- **Non-transferable, or soulbound,** because recipients of POV cannot transfer (and therefore cannot sell) the tokens they receive. Instead, POV entitles the holder to distribute more POV.

POV is distributed by upvotes, which makes the distribution decentralized. The non-transferability limits speculation. The more POV you have, the more influence you have over newly created tokens. So it is stake-weighted, but your stake must be earned.

## 1 POV, 1 vote, 1 POV

- **Vote-based.** An upvote gives the author of a post 1 POV. There are no fractions of POV.
- **Inflation-based.** Receiving 1 POV grants you the ability to create and distribute 1 POV to another account every week.
- **Regenerating.** Votes take about 1 week to finalize to give users an opportunity to undo their decision. Once the vote is finalized the POV is distributed. Once the POV from a vote is final, you regain the ability to create and distribute another POV. Votes are use-it-or-lose-it.
- **No self-voting.** An account cannot use its POV to vote on its own posts.
- **Limited by mana.** The only other limit is mana, the resource that every action on Koinos uses.
- **Seeding.** At the start nobody has any POV. Two founder accounts can vote without it to begin the distribution process.

## Flagging

The multi-token design means that everyone can see which accounts gave POV to which other accounts making it easy to identify patterns in voting behaviors.

The POV smart contract allows accounts to "flag" other accounts. The recommended front end implementation is to hide from the user any POV that has been distributed by an account that has been flagged by the user. This allows users to punish bad actors without removing any POV from anyone else's account. Additional tools can be built on top of this feature, e.g. user interfaces can look at which accounts are accumulating a large number of flags and proactively hide them.

## v1

This is just a v1. It is two Koinos smart contracts. One keeps the record of who gave whom how much POV. The other has the rules for voting and flagging. Both are built and have been tested on a computer, with a stand-in for Open Social's contracts, but they aren't on any public network yet. For now, any two of three upgrade keys can replace the contracts or stop an account whose key was stolen.

The contracts, the exact rules, the known limits and how to run the tests are in [contracts/koinos/pov](contracts/koinos/pov/README.md).

The [whitepaper](WHITEPAPER.md), the [roadmap](ROADMAP.md) and the other documents in this repository describe an earlier design called SWARM. They are kept for reference.

## License

[MIT](LICENSE)
