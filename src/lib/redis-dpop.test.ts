import net from "node:net";
import { expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { claimDpopProof, redisClient } from "./redis";

const resource = "https://mcp.example.test/mcp";
const jkt = randomUUID();

test("Redis admits one concurrent DPoP proof and replays don't extend its TTL", async () => {
  const jti = randomUUID();
  const claim = () => claimDpopProof(resource, jkt, jti);
  const results = await Promise.all(Array.from({ length: 20 }, claim));
  expect(results.filter(Boolean)).toHaveLength(1);
  const digest = createHash("sha256")
    .update(JSON.stringify([resource, jkt, jti]))
    .digest("hex");
  const key = `mcp-dpop:${digest}`;
  const ttl = await redisClient.ttl(key);
  expect(ttl).toBeGreaterThan(175);
  expect(ttl).toBeLessThanOrEqual(180);
  await redisClient.expire(key, 30);
  expect(await claim()).toBe(false);
  expect(await redisClient.ttl(key)).toBeLessThanOrEqual(30);
});

for (const stage of ["before write", "after write"]) {
  test(`Redis reconnect ${stage} recovers only the original proof claim`, async () => {
    const jti = randomUUID();
    const set = redisClient.set.bind(redisClient);
    const spy = spyOn(redisClient, "set").mockImplementationOnce(
      async (...args) => {
        if (stage === "after write") await set(...args);
        redisClient.destroy();
        throw new Error("ECONNRESET");
      },
    );
    try {
      expect(await claimDpopProof(resource, jkt, jti)).toBe(true);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(await claimDpopProof(resource, jkt, jti)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
}

for (const cause of ["QUIT", "reset", "reconnecting"]) {
  test(`concurrent claims recover together after ${cause}`, async () => {
    const jti = randomUUID();
    const claim = () => claimDpopProof(resource, jkt, jti);
    await claimDpopProof(resource, jkt, randomUUID());
    const epoch = redisClient.socketEpoch;
    // Pipeline claims behind QUIT, or interrupt them with a local reset.
    const quit = cause === "QUIT" ? redisClient.sendCommand(["QUIT"]) : null;
    const claims = Array.from({ length: 8 }, claim);
    if (cause !== "reconnecting") await quit;
    if (!quit) redisClient.destroy();
    if (cause === "reconnecting") claims.push(claim());
    expect((await Promise.all(claims)).filter(Boolean)).toHaveLength(1);
    expect(redisClient.socketEpoch).toBe(epoch + 1);
    expect(await claim()).toBe(false);
  });
}

test("a stalled Redis handshake cannot block later claims", async () => {
  await claimDpopProof(resource, jkt, randomUUID());
  redisClient.destroy();
  const stalled = net.createServer((socket) => socket.resume());
  await new Promise<void>((resolve) => stalled.listen(0, "127.0.0.1", resolve));
  const { port } = stalled.address() as net.AddressInfo;
  const spy = spyOn(net, "createConnection").mockImplementationOnce(() =>
    net.connect(port, "127.0.0.1"),
  );
  try {
    const jti = randomUUID();
    await expect(claimDpopProof(resource, jkt, jti)).rejects.toThrow();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(await claimDpopProof(resource, jkt, jti)).toBe(true);
  } finally {
    spy.mockRestore();
    stalled.close();
  }
}, 6000);
