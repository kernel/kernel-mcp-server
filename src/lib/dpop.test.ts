import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { randomBytes } from "node:crypto";
import { exportJWK } from "jose";
import { issueDpopNonce, verifyDpopProof } from "./dpop";
import { dpopClient } from "./dpop.test-fixtures";

const config = {
  resource: "https://mcp.example.test/mcp",
  secret: randomBytes(32),
};
const client = await dpopClient();
const token = "test-token";
const now = 1_800_000_000;
let nonce: string;

beforeEach(() => {
  setSystemTime(now * 1000);
  nonce = issueDpopNonce(config);
});
afterEach(() => setSystemTime());

function verify(proof: string, path = "/mcp?foo=1", method = "POST") {
  const request = new Request(`http://internal:3000${path}`, {
    method,
    headers: {
      DPoP: proof,
      Host: "other.example",
      "X-Forwarded-Host": "other.example",
      "X-Forwarded-Proto": "http",
    },
  });
  return verifyDpopProof(request, token, client.jkt, config);
}

describe("DPoP proof verification", () => {
  test("uses the public URI and actual method, not proxy headers, query or internal origin", async () => {
    const jti = crypto.randomUUID();
    const proof = await client.sign(token, {
      nonce,
      jti,
      htm: "GET",
      htu: "HTTPS://MCP.EXAMPLE.TEST:443/mcp",
    });
    expect(await verify(proof, "/mcp?q=1", "GET")).toEqual({ jti });
    expect(await verify(proof, "/sse", "GET")).toBe("invalid_dpop_proof");
    expect(await verify(proof)).toBe("invalid_dpop_proof");
  });

  test("accepts only fresh signed proofs with a jti, ath and matching target", async () => {
    for (const iat of [now - 60, now + 0.5, now + 30]) {
      const proof = await client.sign(token, { nonce, iat, jti: "test-id" });
      expect(await verify(proof)).toEqual({ jti: "test-id" });
    }
    for (const iat of [now - 61, now + 31]) {
      expect(await verify(await client.sign(token, { nonce, iat }))).toBe(
        "invalid_iat",
      );
    }
    for (const claims of [
      { iat: undefined },
      { iat: "now" },
      { jti: undefined },
      { jti: " " },
      { jti: 123 },
      { jti: "x".repeat(257) },
      { ath: undefined },
      { ath: "bad-hash" },
      { htm: "post" },
      { htm: undefined },
      { htu: undefined },
      { htu: "http://internal:3000/mcp" },
      { htu: "https://other.example/mcp" },
      { htu: `${config.resource}?q=1` },
      { htu: `${config.resource}#part` },
      { htu: `${config.resource}/other` },
    ]) {
      expect(await verify(await client.sign(token, { nonce, ...claims }))).toBe(
        "invalid_dpop_proof",
      );
    }
  });

  test("rejects duplicate fields, malformed JWTs, wrong keys and invalid JOSE headers", async () => {
    const proof = await client.sign(token, { nonce });
    const other = await dpopClient();
    for (const invalid of [
      "",
      "a.b.c",
      `${proof}, ${proof}`,
      `${proof}=`,
      await other.sign(token, { nonce }),
      await other.sign(token, { nonce }, { jwk: client.jwk }),
      await client.sign(token, { nonce }, { typ: "JWT" }),
      await client.sign(token, { nonce }, { jwk: undefined }),
      await client.sign(
        token,
        { nonce },
        { jwk: await exportJWK(client.privateKey) },
      ),
      await client.sign(
        token,
        { nonce },
        { jwk: { ...client.jwk, crv: "P-384" } },
      ),
      await client.sign(
        token,
        { nonce },
        { jwk: { ...client.jwk, use: "enc" } },
      ),
      ...["HS256", "none", "ES384"].map((alg) =>
        [
          Buffer.from(
            JSON.stringify({ alg, typ: "dpop+jwt", jwk: client.jwk }),
          ).toString("base64url"),
          ...proof.split(".").slice(1),
        ].join("."),
      ),
    ])
      expect(await verify(invalid)).toBe("invalid_dpop_proof");
  });

  test("challenges missing, tampered, cross-resource and expired nonces", async () => {
    for (const bad of [
      undefined,
      "",
      nonce.slice(0, -1) + (nonce.endsWith("a") ? "b" : "a"),
      issueDpopNonce({ ...config, resource: "https://auth.example.test" }),
      issueDpopNonce({ ...config, secret: randomBytes(32) }),
    ]) {
      expect(await verify(await client.sign(token, { nonce: bad }))).toBe(
        "use_dpop_nonce",
      );
    }
    setSystemTime((now - 30) * 1000);
    expect(
      await verify(await client.sign(token, { nonce, jti: "test-id" })),
    ).toEqual({ jti: "test-id" });
    setSystemTime((now + 299) * 1000);
    const proof = await client.sign(token, { nonce, jti: "test-id" });
    expect(await verify(proof)).toEqual({ jti: "test-id" });
    setSystemTime((now + 300) * 1000);
    expect(await verify(proof)).toBe("use_dpop_nonce");
  });
});
