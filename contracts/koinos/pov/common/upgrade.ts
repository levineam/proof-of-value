// The rule for replacing a contract, the same for both. build.mjs copies this file next to each.
import { System, authority } from "@koinos/sdk-as";

// How many of the upgrade keys must sign. A build without any keys can never be replaced.
const APPROVALS = 2;

export namespace Upgrade {
  // Koinos asks this before it accepts a new version of a contract, as long as each upload
  // sets `authorizes_upload_contract`. The contract's own key can't do it alone any more.
  // Inside a contract Koinos checks signatures only as `contract_call`, whatever is asked for.
  export function authorize(args: authority.authorize_arguments, keys: Uint8Array[]): authority.authorize_result {
    let approvals = 0;
    if (args.type == authority.authorization_type.contract_upload) {
      for (let i = 0; i < keys.length; i++) {
        if (System.checkAuthority(authority.authorization_type.contract_call, keys[i])) approvals++;
      }
    }
    return new authority.authorize_result(approvals >= APPROVALS);
  }
}
