import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import type { ExtensionCommand } from "../cli/extensions.js";
import type { McpServerStatus } from "../cli/mcp/bridge.js";
import { parseSkill, type Skill } from "../cli/prompt.js";
import { extendResourceDiscovery } from "../cli/resource-paths.js";
import { type PreparedResourceInfo, resourcesText } from "../cli/resources.js";
import { parseTemplate } from "../cli/templates.js";
import type { AgentEvent } from "../src/events.js";
import { testDirectory } from "./helpers/setup.js";

it("资源清单只投影已知来源、斜杠赢家和当前路线保存指令,不泄露正文或MCP配置", () => {
  const events: AgentEvent[] = [
    {
      type: "session/start",
      at: "",
      model: "fake",
      system: [
        { id: "role", name: "Role", text: "PRIVATE_ROLE", enabled: true },
        {
          id: "instructions",
          name: "Project instructions",
          source: "/old/AGENTS.md",
          text: "PRIVATE_ORIGINAL",
          enabled: true,
        },
      ],
    },
    {
      type: "context/edit",
      at: "",
      target: 0,
      field: "system",
      value: [
        { id: "custom", name: "Custom", text: "PRIVATE_CUSTOM", enabled: true },
        {
          id: "instructions",
          name: "Edited instructions",
          source: "/saved/AGENTS.md",
          text: "PRIVATE_EDITED",
          enabled: false,
        },
      ],
    },
    {
      type: "context/edit",
      at: "",
      target: 0,
      field: "system",
      value: [
        {
          id: "other-route",
          name: "Other route",
          source: "/departed/AGENTS.md",
          text: "PRIVATE_DEPARTED",
          enabled: true,
        },
      ],
    },
    { type: "context/select", at: "", target: 1 },
  ];
  const skills: Skill[] = ["help", "shared", "manual"].map((name) => ({
    name,
    path: `/skills/${name}/SKILL.md`,
    dir: `/skills/${name}`,
    description: `skill ${name}`,
    body: "PRIVATE_SKILL_BODY",
    disableModelInvocation: name === "manual",
  }));
  const templates = ["help", "shared"].map((name) => ({
    name,
    path: `/prompts/${name}.md`,
    description: `template ${name}`,
    body: "PRIVATE_TEMPLATE_BODY",
  }));
  const commands: ExtensionCommand[] = [
    { name: "custom-command", description: "custom", handler() {} },
  ];
  const mcp = [
    {
      name: "docs",
      source: "/workspace/.mcp.json",
      skipped: false,
      config: { url: "PRIVATE_URL", headers: { auth: "PRIVATE_HEADER" }, env: "PRIVATE_ENV" },
    },
    { name: "untrusted", source: "/workspace/.mcp.json", skipped: true },
  ];
  const prepared: PreparedResourceInfo = {
    extensions: [{ path: "./explicit-extension.ts", source: "explicit" }],
    diagnostics: [
      {
        kind: "skill",
        path: "/ignored/SKILL.md",
        message: "Duplicate skill shared: /ignored/SKILL.md\u001b[31m",
        collision: {
          name: "shared",
          winnerPath: "/skills/shared/SKILL.md",
          loserPath: "/ignored/SKILL.md\u001b[31m",
        },
      },
      { kind: "template", path: "/broken.md", message: "Invalid template /broken.md: YAML error" },
    ],
    mcp,
    providers: [
      {
        name: "acme",
        source: "/plugins/acme.mjs",
        protocol: "custom",
        models: ["new"],
        ...{ apiKey: "PRIVATE_PROVIDER_KEY", endpoint: "PRIVATE_PROVIDER_ENDPOINT" },
      },
    ],
    selection: { provider: "acme", model: "old" },
  };
  const statuses: McpServerStatus[] = ["docs", "unknown-server"].map((name) => ({
    name,
    phase: "closed",
    transport: "http",
    toolCount: 0,
    ms: 1,
    missingVars: [],
    instructions: "PRIVATE_SERVER_INSTRUCTIONS",
    error: "PRIVATE_SERVER_ERROR",
  }));
  const input = { events, skills, templates, commands, prepared, statuses };
  const before = JSON.stringify(input);
  const text = resourcesText(input);
  expect(text).toContain("Available resources\nRuntime: Prepared");
  expect(text).toContain("Skills\n- help\n  Source: /skills/help/SKILL.md");
  expect(text).toContain("Slash: /help hidden by built-in /help");
  expect(text).toContain("Slash: /shared hidden by template shared (/prompts/shared.md)");
  expect(text).toContain("Slash: /shared available");
  expect(text).toContain("Slash: /manual available");
  expect(text).toContain("Available to read by path; body is not automatically loaded.");
  expect(text).toContain("Extensions\n- ./explicit-extension.ts");
  expect(text).toContain("Selected: acme/old (retained; not in catalogue)");
  expect(text).toContain("Source: /plugins/acme.mjs\n  Protocol: custom\n  Models: new");
  expect(text).toContain("- /custom-command\n  Source: Unknown (not recorded)");
  expect(text).toContain(
    "- docs\n  Source: /workspace/.mcp.json\n  Preparation: Selected\n  Connection: Closed",
  );
  expect(text).toContain(
    "- untrusted\n  Source: /workspace/.mcp.json\n  Preparation: Skipped\n  Connection: Unknown (not recorded)",
  );
  expect(text).toContain("- unknown-server\n  Source: Unknown (not recorded)");
  expect(text).toContain("/ignored/SKILL.md");
  expect(text).toContain("/skills/shared/SKILL.md");
  expect(text).toContain("template: Invalid template /broken.md: YAML error");
  expect(text).not.toMatch(/PRIVATE_|\/old\/|\/departed\/|Other route/);
  expect(text).not.toContain("\u001b");
  expect(text).toContain("Saved system instructions");
  expect(text).toContain("- Custom\n  Source: Unknown (not recorded)\n  Input: Included");
  expect(text).toContain("- Edited instructions\n  Source: /saved/AGENTS.md\n  Input: Excluded");

  const history = resourcesText({ events, skills, templates, statuses });
  expect(history).toContain("Runtime: Not prepared");
  expect(history).toContain("Source: /skills/manual/SKILL.md");
  expect(history).toContain("Source: /prompts/shared.md");
  expect(history).toContain("- Edited instructions\n  Source: /saved/AGENTS.md\n  Input: Excluded");
  expect(history).toContain(
    "- docs\n  Source: Unknown (not recorded)\n  Preparation: Unknown (not recorded)\n  Connection: Closed",
  );
  expect(resourcesText({ events: events.slice(0, 1), skills: [], templates: [] })).toContain(
    "- Role\n  Source: Unknown (not recorded)\n  Input: Included",
  );
  expect(JSON.stringify(input)).toBe(before);
});

it("资源清单:用户级的 Claude Code 与 Clarook 指令文件单列在 User instructions 下", () => {
  const events: AgentEvent[] = [
    {
      type: "session/start",
      at: "",
      model: "fake",
      system: [
        {
          id: "instructions",
          name: "Project instructions",
          text: "PRIVATE_INSTRUCTIONS",
          enabled: true,
          source: "/home/user/.claude/CLAUDE.md, /home/user/.clarook/AGENTS.md, /repo/AGENTS.md",
        },
      ],
    },
  ];
  const text = resourcesText({ events, skills: [], templates: [] });
  expect(text).toContain(
    "- User instructions\n  Source: /home/user/.claude/CLAUDE.md, /home/user/.clarook/AGENTS.md\n  Input: Included",
  );
  expect(text).toContain("- Project instructions\n  Source: /repo/AGENTS.md\n  Input: Included");
  expect(text).not.toContain("Project instructions\n  Source: /home/user/.claude/CLAUDE.md");
  expect(text).not.toContain("PRIVATE_");
});

it("明确注册路径加载文件和目录,遵ignore及物理去重,原准备正文与较早来源优先", () => {
  const cwd = testDirectory("registered-resources-");
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  const skill = (path: string, name: string) =>
    write(path, `---\nname: ${name}\n---\n${name} body`);
  const baseSkillPath = skill(join(cwd, "base", "SKILL.md"), "base-skill");
  const baseTemplatePath = write(join(cwd, "base-prompts", "basic.md"), "Saved template body");
  const base = {
    skills: {
      items: [parseSkill(baseSkillPath, "---\nname: base-skill\n---\nSaved skill body")],
      diagnostics: [],
    },
    templates: { items: [parseTemplate(baseTemplatePath, "Saved template body")], diagnostics: [] },
  };
  write(baseSkillPath, "---\ndisable-model-invocation: wrong\n---\nMust not reread");
  write(baseTemplatePath, "---\ndescription: [broken\n---\nMust not reread");
  const tree = join(cwd, "skill-tree");
  write(join(tree, ".gitignore"), "ignored/\n*.skip.md\n");
  write(join(tree, ".ignore"), "from-ignore/\n");
  write(join(tree, ".fdignore"), "from-fdignore/\n");
  for (const directory of [
    "ignored",
    "from-ignore",
    "from-fdignore",
    ".hidden",
    "node_modules/dependency",
  ])
    skill(join(tree, directory, "SKILL.md"), `excluded-${directory.replaceAll("/", "-")}`);
  write(join(tree, "README.md"), "Installation notes");
  const declared = write(
    join(tree, "release.md"),
    "---\ndescription: Release checks\n---\nRelease procedure",
  );
  const docs = write(join(cwd, "manual", "notes.md"), "Explicitly chosen instructions");
  skill(join(tree, "root.md"), "loose-root");
  skill(join(tree, "ignored.skip.md"), "excluded-extension");
  skill(join(tree, "nested", "loose.md"), "excluded-nested-loose");
  write(join(tree, "nested", ".gitignore"), "*.md\n!keep/SKILL.md\n");
  skill(join(tree, "nested", "keep", "SKILL.md"), "nested-kept");
  skill(join(tree, "nested", "drop", "SKILL.md"), "excluded-nested-ignore");
  skill(join(tree, "stop", "SKILL.md"), "stopped-root");
  skill(join(tree, "stop", "child", "SKILL.md"), "excluded-under-skill");
  const first = skill(join(tree, "first", "SKILL.md"), "registered");
  const baseCollision = skill(join(tree, "base-collision", "SKILL.md"), "base-skill");
  symlinkSync(tree, join(tree, "cycle"), process.platform === "win32" ? "junction" : "dir");
  const second = skill(join(cwd, "later", "SKILL.md"), "registered");
  const explicit = skill(join(cwd, "explicit", "instruction.md"), "explicit-skill");
  const broken = write(
    join(cwd, "broken", "SKILL.md"),
    "---\ndisable-model-invocation: wrong\n---\nbad",
  );
  const prompts = join(cwd, "prompts");
  write(join(prompts, "basic.md"), "Losing to base");
  const firstPrompt = write(join(prompts, "registered.md"), "First registered template");
  write(join(prompts, "nested", "excluded.md"), "No recursive templates");
  const laterPrompt = write(join(cwd, "later-prompts", "registered.md"), "Later template");
  const filePrompt = write(join(cwd, "explicit-prompts", "file.md"), "Explicit template");
  const before = JSON.stringify(base);
  const result = extendResourceDiscovery(
    base,
    [
      {
        source: "extension:first",
        skillPaths: [
          baseSkillPath,
          "missing/SKILL.md",
          "skill-tree",
          "manual",
          docs,
          explicit,
          pathToFileURL(explicit).href,
          broken,
        ],
        promptPaths: [
          baseTemplatePath,
          "prompts",
          pathToFileURL(filePrompt).href,
          "https://example.test/remote.md",
        ],
      },
      { source: "extension:later", skillPaths: [second], promptPaths: [laterPrompt] },
    ],
    cwd,
  );
  expect(result.skills.items.map(({ name }) => name).sort()).toEqual([
    "base-skill",
    "explicit-skill",
    "loose-root",
    "manual",
    "nested-kept",
    "registered",
    "skill-tree",
    "stopped-root",
  ]);
  expect(result.templates.items.map(({ name }) => name)).toEqual(["basic", "registered", "file"]);
  expect(result.skills.items.find(({ name }) => name === "skill-tree")?.path).toBe(declared);
  expect(result.skills.items[0]).toBe(base.skills.items[0]);
  expect(result.templates.items[0]).toBe(base.templates.items[0]);
  expect(result.skills.items.find(({ name }) => name === "registered")).toMatchObject({
    path: first,
    registeredBy: "extension:first",
  });
  expect(result.templates.items.find(({ name }) => name === "registered")).toMatchObject({
    path: firstPrompt,
    registeredBy: "extension:first",
  });
  expect(result.skills.diagnostics.find(({ path }) => path === second)?.collision).toEqual({
    name: "registered",
    winnerPath: first,
    loserPath: second,
    winnerSource: "extension:first",
    loserSource: "extension:later",
  });
  expect(result.skills.diagnostics.find(({ path }) => path === baseCollision)?.collision).toEqual({
    name: "base-skill",
    winnerPath: baseSkillPath,
    loserPath: baseCollision,
    loserSource: "extension:first",
  });
  expect(
    result.templates.diagnostics.find(({ path }) => path === laterPrompt)?.collision,
  ).toMatchObject({
    winnerPath: firstPrompt,
    loserPath: laterPrompt,
    winnerSource: "extension:first",
    loserSource: "extension:later",
  });
  expect(result.skills.diagnostics.some(({ path }) => path === broken)).toBe(true);
  expect(
    result.skills.diagnostics.some(({ path }) => path === join(cwd, "missing", "SKILL.md")),
  ).toBe(true);
  expect(
    result.templates.diagnostics.some(({ path }) => path === "https://example.test/remote.md"),
  ).toBe(true);
  expect(result.skills.diagnostics.some(({ path }) => path === baseSkillPath)).toBe(false);
  expect(result.templates.diagnostics.some(({ path }) => path === baseTemplatePath)).toBe(false);
  expect(JSON.stringify(base)).toBe(before);
  const controller = new AbortController();
  const reason = new Error("Resource preparation cancelled");
  controller.abort(reason);
  expect(() =>
    extendResourceDiscovery(
      base,
      [{ source: "cancelled", skillPaths: [tree] }],
      cwd,
      controller.signal,
    ),
  ).toThrow(reason);
});
