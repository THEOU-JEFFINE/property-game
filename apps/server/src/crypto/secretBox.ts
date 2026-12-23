// AES-256-GCM sealing of the secret envelope (docs/stage1-design.md §12.2).
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { SecretBox } from "../runtime/ports";

const VERSION = 0x01;
const IV_LEN = 12;
const TAG_LEN = 16;

/** Layout: 0x01 | 12-byte IV | ciphertext | 16-byte tag. AAD binds it to a row. */
export function createSecretBox(key: Buffer): SecretBox {
  if (key.length !== 32) throw new Error("secret key must be 32 bytes");
  return {
    seal(plain: string, aad: string): Buffer {
      const iv = randomBytes(IV_LEN);
      const c = createCipheriv("aes-256-gcm", key, iv);
      c.setAAD(Buffer.from(aad, "utf8"));
      const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
      return Buffer.concat([Buffer.from([VERSION]), iv, body, c.getAuthTag()]);
    },
    open(sealed: Buffer, aad: string): string {
      if (sealed.length < 1 + IV_LEN + TAG_LEN || sealed[0] !== VERSION) throw new Error("bad sealed secret");
      const iv = sealed.subarray(1, 1 + IV_LEN);
      const tag = sealed.subarray(sealed.length - TAG_LEN);
      const d = createDecipheriv("aes-256-gcm", key, iv);
      d.setAAD(Buffer.from(aad, "utf8"));
      d.setAuthTag(tag);
      return Buffer.concat([d.update(sealed.subarray(1 + IV_LEN, sealed.length - TAG_LEN)), d.final()]).toString("utf8");
    },
  };
}
