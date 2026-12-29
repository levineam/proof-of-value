// Made-up people and posts, and both contracts on the first day of voting.
import { createVm, digest, fixtureAddress, votingId } from "./vm.mjs";

export const DAY = 86_400_000;
export const FIXTURE_START = 1_800_000_000_000;

// The first two are the founders, and the other two are members.
export const people = ["nia", "leo", "maya", "eli"].map(fixtureAddress);
const [nia, leo, maya, eli] = people;
export const posts = [maya, eli].map((author, i) => ({ author, post_id: digest(`post ${i}`), version: digest(`version of post ${i}`) }));

// POV on the first day, next to an Open Social that has these posts, their authors and the founders. Whoever
// is in `voters` has earned `earned` POV by then, and can give as many: Nia upvoted that many posts of
// theirs eight days before. `vm.earlier` has the events of those votes.
export function createFixture(list = posts, { voters = [], earned = 60, ...options } = {}) {
  const vm = createVm(FIXTURE_START - 8 * DAY, options);
  for (const { author, ...post } of list) {
    vm.openSocial.register(author);
    vm.openSocial.publish({ ...post, author });
  }
  for (const account of [nia, leo, ...voters]) vm.openSocial.register(account);
  vm.call("initialize", { day: DAY }, votingId);
  vm.earlier = voters.flatMap((author) => Array.from({ length: earned }, (_, i) => {
    const post = { author, post_id: digest(`earlier/${i}/${author.toString("hex")}`), version: digest(`earlier/${i}`) };
    vm.openSocial.publish(post);
    return vm.call("vote", { voter: nia, ...post }, nia).events;
  }).flat());
  vm.advanceTo(FIXTURE_START);
  return vm;
}

// The votes that stand on someone's posts, whoever cast them. The contract has no list of them, because an
// app gets them from its events. So this looks at what it keeps, and asks about each.
export const votesAbout = (vm, author) => vm.stored().filter(({ space, key }) => space.id === 3 && Buffer.from(key).subarray(0, 25).equals(author)).map(({ key }) => Buffer.from(key)).sort(Buffer.compare)
  .map((key) => vm.call("get_vote", { author, voter: key.subarray(25, 50), post_id: key.subarray(50) }).result.value);
// How many of someone's votes are in use, because their upvotes aren't final yet, from what `get_voter` says.
// What's left of the POV they have earned is how many votes they have ready.
export const inUse = ({ open }) => open.reduce((sum, { votes }) => sum + Number(votes), 0);
