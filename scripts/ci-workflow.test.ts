import { expect, test } from "bun:test";

test("CI job environment can be evaluated before a runner is assigned", async () => {
  const source = await Bun.file(new URL("../.github/workflows/ci.yml", import.meta.url)).text();
  const workflow = Bun.YAML.parse(source) as {
    jobs: Record<string, { env?: Record<string, string> }>;
  };
  for (const [job, { env }] of Object.entries(workflow.jobs)) {
    const runnerExpressions = Object.entries(env ?? {})
      .filter(([, value]) => /\$\{\{[^}]*\brunner\s*(?:\.|\[)/i.test(value));
    expect(runnerExpressions, `jobs.${job}.env`).toEqual([]);
  }
});

test("CI verify workflow runs all required automated quality and release structure gates", async () => {
  const source = await Bun.file(new URL("../.github/workflows/ci.yml", import.meta.url)).text();
  const workflow = Bun.YAML.parse(source) as {
    jobs: Record<string, { steps?: Array<{ run?: string }> }>;
  };
  const commands = (workflow.jobs.verify?.steps ?? [])
    .map((step) => step.run?.trim())
    .filter((cmd): cmd is string => Boolean(cmd));
  for (const required of [
    "bun test",
    "bun run typecheck",
    "bun run verify:brand",
    "bun run verify:beta -- --checks-only",
    "bun run evaluate:quality",
    "bun run verify:crash-recovery",
  ]) {
    expect(commands).toContain(required);
  }
});
