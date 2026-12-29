// One wallet per user, derived from one master secret. Nothing is stored:
//   private key = HMAC-SHA256(master secret, "genlayer-market:v1:" + user id)
// Same user id, same wallet, on any server that holds the secret.
import { createHmac, randomBytes } from "node:crypto";
import { createAccount } from "genlayer-js";

const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export function newMasterSecret(): string {
  return randomBytes(32).toString("hex");
}

/** Refuses a bad id instead of changing it, so two ids never share a wallet. */
export function checkUserId(id: unknown): string {
  if (typeof id !== "string" || id.length === 0) throw new Error("userId is required (your stable id for this user)");
  if (id.length > 128) throw new Error("userId is longer than 128 characters");
  if (id.trim() !== id) throw new Error("userId has leading or trailing spaces");
  if (/[\u0000-\u001f\u007f-\u009f]/.test(id)) throw new Error("userId contains control characters");
  // Half a surrogate pair turns into the same bytes as any other half: two ids would share a wallet.
  if (/\p{Surrogate}/u.test(id)) throw new Error("userId is not valid Unicode");
  if (id.normalize("NFC") !== id) throw new Error("userId is not in Unicode NFC form");
  return id;
}

export class UserWallets {
  readonly #master: Buffer;
  readonly #label: string;

  constructor(masterSecret: string, version = 1) {
    const hex = String(masterSecret ?? "").trim().replace(/^0x/i, "");
    // The messages never contain the value.
    if (!/^([0-9a-fA-F]{2})+$/.test(hex)) throw new Error("The wallet master secret must be hex");
    if (hex.length < 64) throw new Error("The wallet master secret must be at least 32 bytes");
    if (!Number.isInteger(version) || version < 1) throw new Error("The wallet version must be an integer >= 1");
    this.#master = Buffer.from(hex, "hex");
    this.#label = `genlayer-market:v${version}:`;
  }

  #key(userId: string): `0x${string}` {
    const id = checkUserId(userId);
    for (let n = 0; ; n++) {
      const hex = createHmac("sha256", this.#master)
        .update(this.#label + id + (n ? `\u0000${n}` : ""), "utf8")
        .digest("hex");
      const k = BigInt("0x" + hex);
      if (k > 0n && k < CURVE_ORDER) return `0x${hex}`;
    }
  }

  account(userId: string) {
    return createAccount(this.#key(userId));
  }

  addressFor(userId: string): string {
    return this.account(userId).address;
  }

  toJSON() {
    return {};
  }
}
