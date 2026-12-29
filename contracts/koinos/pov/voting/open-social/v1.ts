// Everything POV asks of Open Social, for the version that is on Koinos today: who may act for an
// account, and what is known about a post. build.mjs puts either this file or v2.ts next to the
// contract. Both offer the same, so the rules in Pov.ts don't know which one it is.
import { Arrays, Protobuf, System } from "@koinos/sdk-as";
import { IDENTITY, PUBLICATIONS } from "../network";
import { publications } from "../proto/publications";
import { Actor, Capability } from "./actor";

// The first 4 bytes of sha256 of the method's name.
const GET_POST_ENTRY_POINT: u32 = 0xe7392850;

// `version` is the current one, and `open` says whether everyone can read it.
export class Post {
  constructor(public version: Uint8Array | null, public open: bool) {}
}

export namespace OpenSocial {
  // Whoever the account belongs to today has to sign, or a device they allowed to do this (capability:
  // support). Without a device, only the account's own key will do.
  export function requireSigner(account: Uint8Array, device: Uint8Array | null): void {
    Actor.requireAuthorized(IDENTITY, account, device, Capability.SUPPORT);
  }

  export function post(id: Uint8Array, author: Uint8Array): Post {
    const call = System.call(PUBLICATIONS, GET_POST_ENTRY_POINT,
      Protobuf.encode(new publications.get_post_arguments(id), publications.get_post_arguments.encode));
    System.require(call.code == 0 && call.res.object != null, "post lookup failed");
    const post = Protobuf.decode<publications.get_post_result>(call.res.object!, publications.get_post_result.decode).value;
    System.require(post != null, "post not found");
    System.require(Arrays.equal(author, post!.author), "someone else wrote this post");
    return new Post(post!.latest_version, post!.state == publications.lifecycle_state.active && post!.audience == publications.audience_kind.everyone);
  }
}
