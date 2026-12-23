import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  calculateJwkThumbprint,
  decodeProtectedHeader,
  importJWK,
  jwtVerify,
} from "jose";

export const DPOP_ALG = "ES256";
const NONCE_LIFETIME_SECONDS = 300;
const MAX_PROOF_BYTES = 8192;
const CLOCK_SKEW_SECONDS = 30;

export type DpopConfig = { resource: string; secret: Buffer };

export function dpopConfig(resource: string): DpopConfig | undefined {
  const value = process.env.DPOP_NONCE_SECRET;
  if (!value) return;
  const secret = Buffer.from(value, "base64");
  if (secret.length !== 32 || secret.toString("base64") !== value)
    throw new Error("DPOP_NONCE_SECRET must be 32 bytes encoded as base64");
  return { resource, secret };
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

// Nonces may be reused by concurrent requests, but only at this resource.
// Single use is enforced separately for each verified (key, jti) pair.
function nonceMac({ resource, secret }: DpopConfig, value: string) {
  return createHmac("sha256", secret)
    .update(`mcp-dpop\0${resource}\0${value}`)
    .digest("base64url");
}

export function issueDpopNonce(config: DpopConfig): string {
  const value = `${nowSeconds()}.${randomBytes(16).toString("base64url")}`;
  return `${value}.${nonceMac(config, value)}`;
}

function validNonce(config: DpopConfig, nonce: unknown): boolean {
  if (typeof nonce !== "string") return false;
  const match = /^(\d+)\.[\w-]{22}\.([\w-]{43})$/.exec(nonce);
  if (!match) return false;
  const age = nowSeconds() - Number(match[1]);
  if (age < -CLOCK_SKEW_SECONDS || age >= NONCE_LIFETIME_SECONDS) return false;
  const expected = nonceMac(config, nonce.slice(0, nonce.lastIndexOf(".")));
  return timingSafeEqual(Buffer.from(match[2]), Buffer.from(expected));
}

// Only /mcp accepts DPoP. The public origin is deployment configuration,
// never the internal Next URL, Host, or forwarding headers.
function matchesTarget(request: Request, resource: string, htu: unknown) {
  return (
    new URL(request.url).pathname === "/mcp" &&
    typeof htu === "string" &&
    /^https?:\/\/[^/]/i.test(htu) &&
    !/[?#@\\\s]/.test(htu) &&
    new URL(htu).href === resource
  );
}

export async function verifyDpopProof(
  request: Request,
  token: string,
  jkt: string,
  config: DpopConfig,
): Promise<
  { jti: string } | "invalid_dpop_proof" | "invalid_iat" | "use_dpop_nonce"
> {
  const proof = request.headers.get("DPoP");
  // Headers joins duplicate fields with a comma. Do not let a permissive
  // base64 decoder accept anything other than a single compact JWS.
  if (
    !proof ||
    proof.length > MAX_PROOF_BYTES ||
    !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(proof)
  )
    return "invalid_dpop_proof";
  try {
    const { alg, typ, jwk, b64 } = decodeProtectedHeader(proof);
    if (
      alg !== DPOP_ALG ||
      typ !== "dpop+jwt" ||
      b64 === false ||
      jwk?.kty !== "EC" ||
      jwk.crv !== "P-256" ||
      "d" in jwk ||
      ("alg" in jwk && jwk.alg !== alg) ||
      ("use" in jwk && jwk.use !== "sig") ||
      (await calculateJwkThumbprint(jwk)) !== jkt
    )
      return "invalid_dpop_proof";
    const key = await importJWK(jwk, DPOP_ALG);
    const { payload } = await jwtVerify(proof, key, { algorithms: [DPOP_ALG] });
    const { htm, htu, ath, iat, jti, nonce } = payload;
    const now = nowSeconds();
    if (
      htm !== request.method ||
      !matchesTarget(request, config.resource, htu) ||
      ath !== createHash("sha256").update(token, "ascii").digest("base64url") ||
      typeof iat !== "number" ||
      typeof jti !== "string" ||
      !jti.trim() ||
      jti.length > 256
    )
      return "invalid_dpop_proof";
    if (iat < now - 60 || iat > now + CLOCK_SKEW_SECONDS) return "invalid_iat";
    if (!validNonce(config, nonce)) return "use_dpop_nonce";
    return { jti };
  } catch {
    return "invalid_dpop_proof";
  }
}
