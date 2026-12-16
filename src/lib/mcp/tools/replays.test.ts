import { expect, test } from "bun:test";
import { connectTestMcp, toolResultJSON } from "@/lib/mcp/mcp-test-fixtures";
import { registerReplayTools } from "@/lib/mcp/tools/replays";

test('manage_replays action "start" accepts 1-60 fps and preserves optional inputs', async () => {
  const calls: unknown[] = [];
  const replay = {
    replay_id: "rpl_test",
    replay_view_url: "https://example.test/replay",
    started_at: "2026-12-01T00:00:00Z",
    finished_at: null,
  };
  const { client, close } = await connectTestMcp(registerReplayTools, {
    browsers: {
      replays: {
        start: async (sessionId: string, body: unknown) => {
          calls.push([sessionId, body]);
          return replay;
        },
      },
    },
  });
  const start = (args = {}) =>
    client.callTool({
      name: "manage_replays",
      arguments: { action: "start", session_id: "brr_test", ...args },
    });
  try {
    const tool = (await client.listTools()).tools.find(
      ({ name }) => name === "manage_replays",
    );
    expect(tool?.inputSchema.properties?.framerate).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 60,
      description: expect.stringContaining(
        "macos and gpu browsers accept values above 20",
      ),
    });
    expect(toolResultJSON(await start())).toEqual(replay);
    expect(toolResultJSON(await start({ framerate: 1 }))).toEqual(replay);
    const options = {
      framerate: 60,
      max_duration_in_seconds: 1,
      record_audio: false,
    };
    expect(toolResultJSON(await start(options))).toEqual(replay);
    for (const framerate of [0, 1.5, 61]) {
      expect((await start({ framerate })).isError).toBe(true);
    }
    expect(calls).toEqual([
      ["brr_test", undefined],
      ["brr_test", { framerate: 1 }],
      ["brr_test", options],
    ]);
  } finally {
    await close();
  }
});
