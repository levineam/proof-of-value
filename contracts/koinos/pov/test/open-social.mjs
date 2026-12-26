// The two answers that POV needs from Open Social, given from memory: identity.resolve_actor (who may act for an
// account) and publications.get_post (who wrote a post, and what state it is in). In the proposed version 2 they
// are osp_core.get_account and osp_core.get_post. This stands in for those contracts and follows what they do.
import protobuf from "protobufjs";

// Koinos entry points are the first four bytes of sha256(method name).
const RESOLVE_ACTOR = 0x9f7b95a1;
const GET_POST = 0xe7392850;
const GET_ACCOUNT = 0x896a62e4;
const { root } = protobuf.parse(`syntax = "proto3";
  message resolve_actor_arguments { bytes account = 1; bytes device = 2; uint32 capability = 3; }
  message resolve_actor_result { bool ok = 1; bytes signer = 2; string reason = 3; }
  message get_post_arguments { bytes post_id = 1; }
  message get_post_result { post_record value = 1; }
  message post_record { bytes author = 1; bytes latest_version = 4; uint32 state = 5; bytes reply_to = 6; uint32 audience = 7; }
  message v2_get_account_arguments { bytes account = 1; }
  message v2_get_account_result { v2_account_record value = 1; }
  message v2_account_record { bytes account = 1; repeated v2_app_key_entry app_keys = 4; }
  message v2_app_key_entry { bytes app_key = 1; uint64 expires_at = 2; }
  message v2_get_post_arguments { bytes post_id = 1; bytes author = 2; }
  message v2_get_post_result { v2_post_record value = 1; }
  message v2_post_record { bytes post_id = 1; bytes head_fingerprint = 2; }
`, { keepCase: true });
const hex = (bytes) => Array.from(bytes ?? [], (byte) => byte.toString(16).padStart(2, "0")).join("");
const bytesOf = (text) => Uint8Array.from(text.match(/../g), (byte) => parseInt(byte, 16));
const read = (name, bytes) => root.lookupType(name).decode(bytes);
const write = (name, value) => root.lookupType(name).encode(value).finish();

export const ACTIVE = 0, HIDDEN = 1, DELETED = 2;
export const EVERYONE = 0, FRIENDS = 1;

export function createOpenSocial({ identity, publications, core }) {
  // Version 2 finds a post by its author and its id together, so two authors can have the same id.
  const people = new Map(), posts = new Map(), byAuthor = new Map();

  function resolveActor({ account, device, capability }, now) {
    const refuse = (reason) => ({ ok: false, reason });
    const person = people.get(hex(account));
    if (!person) return refuse("unregistered");
    if (!device.length || hex(device) === hex(account)) return { ok: true, signer: person.owner };
    const known = person.devices.get(hex(device));
    if (!known) return refuse("unknown device");
    if (known.revoked) return refuse("device revoked");
    if (known.expiresAt <= now) return refuse("device expired");
    if (capability && !(known.capabilities & capability)) return refuse("capability not granted");
    return { ok: true, signer: device };
  }

  return {
    // `owner` differs from the account only after someone recovers a lost key.
    register(account, owner) {
      const known = people.get(hex(account));
      people.set(hex(account), { owner: owner ?? known?.owner ?? account, devices: known?.devices ?? new Map() });
    },
    addDevice(account, device, { capabilities, expiresAt, revoked = false }) {
      people.get(hex(account)).devices.set(hex(device), { capabilities, expiresAt, revoked });
    },
    // Adds a post, or changes one. An edit gives it a new version.
    publish({ post_id, ...record }) {
      const post = { state: ACTIVE, audience: EVERYONE, ...posts.get(hex(post_id)), ...record };
      posts.set(hex(post_id), post);
      byAuthor.set(`${hex(post.author)}/${hex(post_id)}`, post);
    },
    // What the called contract would return, as bytes.
    answer(contractId, entryPoint, args, now) {
      if (hex(contractId) === hex(identity) && entryPoint === RESOLVE_ACTOR) {
        return write("resolve_actor_result", resolveActor(read("resolve_actor_arguments", args), Number(now)));
      }
      if (hex(contractId) === hex(publications) && entryPoint === GET_POST) {
        const post = posts.get(hex(read("get_post_arguments", args).post_id));
        return write("get_post_result", { value: post && { ...post, latest_version: post.version } });
      }
      // Version 2 has no owner but the account itself, no permissions, and no state of a post.
      if (hex(contractId) === hex(core) && entryPoint === GET_ACCOUNT) {
        const { account } = read("v2_get_account_arguments", args), person = people.get(hex(account));
        const app_keys = [...person?.devices ?? []].filter(([, { revoked }]) => !revoked).map(([key, { expiresAt }]) => ({ app_key: bytesOf(key), expires_at: expiresAt }));
        return write("v2_get_account_result", { value: person && { account, app_keys } });
      }
      if (hex(contractId) === hex(core) && entryPoint === GET_POST) {
        const { post_id, author } = read("v2_get_post_arguments", args), post = byAuthor.get(`${hex(author)}/${hex(post_id)}`);
        return write("v2_get_post_result", { value: post && { post_id, head_fingerprint: post.version } });
      }
      throw new Error(`The contract called something it shouldn't: ${hex(contractId)}, entry point 0x${entryPoint.toString(16)}`);
    },
  };
}
