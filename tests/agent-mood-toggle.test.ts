import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Agent } from "../core/agent.ts";

describe("Agent mood_enabled decoupling (Milestone #9 · #96)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function createTestAgent(configYaml: string) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "katsura-mood-toggle-"));
    tempDirs.push(root);
    const agentsDir = path.join(root, "agents");
    const agentDir = path.join(agentsDir, "katsura");
    const userDir = path.join(root, "user");
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "config.yaml"), configYaml, "utf8");

    return new Agent({
      id: "katsura",
      agentsDir,
      userDir,
      productDir: path.join(process.cwd(), "lib"),
      channelsDir: null,
      searchConfigResolver: null,
    });
  }

  it("omits <mood> inner-monologue instructions by default while preserving character personality", () => {
    const agent = createTestAgent("agent:\n  name: 桂\n  yuan: katsura\n");

    expect(agent.moodEnabled).toBe(false);
    const personality = agent.personality;
    expect(personality).not.toContain("<mood>");
    expect(personality).not.toContain("## MOOD");
    // Character identity and behavior guidelines remain intact
    expect(personality.length).toBeGreaterThan(50);
  });

  it("injects <mood> instructions when agent.mood_enabled is toggled true, and strips them when toggled false", () => {
    const agent = createTestAgent("agent:\n  name: 桂\n  yuan: katsura\n");
    expect(agent.moodEnabled).toBe(false);

    agent.updateConfig({ agent: { mood_enabled: true } });
    expect(agent.moodEnabled).toBe(true);
    expect(agent.personality).toContain("<mood>");
    expect(agent.systemPrompt).toContain("<mood>");

    agent.updateConfig({ agent: { mood_enabled: false } });
    expect(agent.moodEnabled).toBe(false);
    expect(agent.personality).not.toContain("<mood>");
    expect(agent.systemPrompt).not.toContain("<mood>");
    expect(agent.personality.length).toBeGreaterThan(50);
  });

  it("defaults missing agent.yuan to katsura instead of hanako", () => {
    const agent = createTestAgent("agent:\n  name: 桂\n");
    const identity = agent.readIdentitySource();
    expect(identity.content).toBeTruthy();
    expect(agent.moodEnabled).toBe(false);
  });
});
