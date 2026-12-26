// What an app works out from the voting contract's events, and nothing else: which votes and flags stand, how
// many votes are final, and who has flagged someone. Someone's POV is the sum of what each person gave, so an
// app that knows whom its user has flagged leaves out those votes and counts the rest.

// The last event about a vote or a flag counts, so these take the events in order.
const standing = (events, keyOf) => [...new Map(events.map((event) => [keyOf(event), event])).values()].filter(({ taken_back }) => !taken_back);
export const standingVotes = (events) => standing(events, ({ voter, author, post_id }) => `${voter}/${author}/${post_id}`);
export const standingFlags = (events) => standing(events, ({ flagger, account }) => `${flagger}/${account}`);

export const countFinal = (votes, now) => votes.filter(({ final_at }) => Number(final_at) <= now).length;

// Who has flagged someone. Anyone can make new accounts, so whoever holds the most POV comes first. `povOf` says
// how much an account has.
export const flaggedBy = (flags, account, povOf) => flags.filter((flag) => flag.account === account).map(({ flagger }) => ({ id: flagger, pov: povOf(flagger) })).sort((a, b) => b.pov - a.pov || (a.id < b.id ? -1 : 1));
