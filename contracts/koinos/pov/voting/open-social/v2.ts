// The same as v1.ts for the proposed version 2 of Open Social, where one contract knows the accounts,
// their app keys, and a fingerprint of each version of a post.
import { Arrays, Protobuf, System, authority } from "@koinos/sdk-as";
import { CORE } from "../network";
import { osp_core } from "../proto/osp_core";
import { Util } from "./util";

// The first 4 bytes of sha256 of each method's name.
const GET_ACCOUNT_ENTRY_POINT: u32 = 0x896a62e4;
const GET_POST_ENTRY_POINT: u32 = 0xe7392850;

// `version` is the current one, and `open` says whether everyone can read it.
export class Post {
  constructor(public version: Uint8Array | null, public open: bool) {}
}

export namespace OpenSocial {
  // Only the account's own key can act for it. App keys have no permissions in version 2, so one that
  // was only meant to post could vote too. Open Social's contract is asked whether the account is
  // registered, and never whose signature counts. So whoever controls that contract can stop people
  // from voting, flagging or taking a vote back, but not do any of it for them.
  export function requireSigner(account: Uint8Array, device: Uint8Array | null): void {
    System.require(Util.isEmpty(device) || Arrays.equal(device, account), "only the account's own key can do this");
    const known = Protobuf.decode<osp_core.get_account_result>(
      ask(GET_ACCOUNT_ENTRY_POINT, Protobuf.encode(new osp_core.get_account_arguments(account), osp_core.get_account_arguments.encode)),
      osp_core.get_account_result.decode).value;
    System.require(known != null, "unregistered");
    System.requireAuthority(authority.authorization_type.contract_call, account);
  }

  // Two people can have a post with the same id here, because it is only a fingerprint of what the
  // post says. Everything is public, and the chain doesn't know whether a post was deleted.
  export function post(id: Uint8Array, author: Uint8Array): Post {
    const post = Protobuf.decode<osp_core.get_post_result>(
      ask(GET_POST_ENTRY_POINT, Protobuf.encode(new osp_core.get_post_arguments(id, author), osp_core.get_post_arguments.encode)),
      osp_core.get_post_result.decode).value;
    System.require(post != null, "post not found");
    return new Post(post!.head_fingerprint, true);
  }

  function ask(entryPoint: u32, args: Uint8Array): Uint8Array {
    const call = System.call(CORE, entryPoint, args);
    System.require(call.code == 0, "Open Social did not answer");
    const answer = call.res.object;
    return answer == null ? new Uint8Array(0) : answer;
  }
}
