import { createHash } from "node:crypto";
import {
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  SignJWT,
} from "jose";

export async function dpopClient() {
  const { privateKey, publicKey } = await generateKeyPair("ES256", {
    extractable: true,
  });
  const jwk = await exportJWK(publicKey);
  const jkt = await calculateJwkThumbprint(jwk);

  function sign(
    token: string,
    claims: Record<string, unknown> = {},
    header: Record<string, unknown> = {},
  ) {
    return new SignJWT({
      jti: crypto.randomUUID(),
      iat: Math.floor(Date.now() / 1000),
      htm: "POST",
      htu: "https://mcp.example.test/mcp",
      ath: createHash("sha256").update(token).digest("base64url"),
      ...claims,
    })
      .setProtectedHeader({ typ: "dpop+jwt", alg: "ES256", jwk, ...header })
      .sign(privateKey);
  }
  return { jkt, jwk, privateKey, sign };
}
