import { execFile } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { HarnessRuntime, type RuntimeOptions } from '../app/runtime';
import type { HarnessConfig } from '../config/schema';
import type { Effort } from '../core/types';
import { appendJsonl, ensureDir } from '../util/fs';
import { formatUsd } from '../util/text';

const CaseSchema = z
  .object({
    task: z.string().min(1),
    agent: z.string().default('analyst'),
    /** regression must stay near 100%; capability is the hill to climb. */
    suite: z.enum(['regression', 'capability']).default('capability'),
    /** Shell command, run in the workspace after the run. Exit 0 passes. */
    check: z.string().min(1),
  })
  .strict();

export type EvalCase = z.infer<typeof CaseSchema> & { name: string; dir: string };

export interface EvalRow {
  case: string;
  suite: string;
  variant: string;
  passed: boolean;
  outcome: string;
  model: string;
  costUsd: number;
  tokens: number;
  steps: number;
  note: string;
  at: string;
}

export async function loadCases(dir: string): Promise<EvalCase[]> {
  const names = (await fsp.readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  return Promise.all(
    names.map(async (name) => {
      const file = path.join(dir, name, 'case.yaml');
      const parsed = CaseSchema.safeParse(YAML.parse(await fsp.readFile(file, 'utf8')));
      if (!parsed.success)
        throw new Error(`${file}: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
      return { ...parsed.data, name, dir: path.join(dir, name) };
    }),
  );
}

/** A throwaway copy of everything a run can write, so a case never touches the real install. */
async function sandboxConfig(config: HarnessConfig, root: string): Promise<HarnessConfig> {
  const r = config.resolved;
  const data = path.join(root, 'data');
  const copy = async (from: string, name: string) => {
    const to = path.join(root, name);
    await ensureDir(to);
    await fsp.cp(from, to, { recursive: true, force: true }).catch(() => undefined);
    return to;
  };
  const skills = await copy(r.skills, 'skills');
  return {
    ...config,
    // Fixed profile and no learning: two trials of a case differ only in the model's choices.
    profiles: { ...config.profiles, selection: 'fixed' },
    learning: { ...config.learning, enabled: false },
    discordEnv: { ...config.discordEnv, webhookReports: undefined, webhookAlerts: undefined },
    resolved: {
      ...r,
      data,
      workspace: path.join(data, 'workspace'),
      runs: path.join(data, 'runs'),
      state: path.join(data, 'state'),
      datasets: path.join(data, 'datasets'),
      dashboards: path.join(data, 'dashboards'),
      knowledge: await copy(r.knowledge, 'knowledge'),
      scrapers: await copy(r.scrapers, 'scrapers'),
      skills,
      learnedSkills: r.learnedSkills === r.skills ? skills : await copy(r.learnedSkills, 'learned-skills'),
    },
  };
}

/** Run the case's check. It reads what the run left behind; it must never execute it. */
export function runCheck(
  c: EvalCase,
  workspace: string,
  answerFile: string,
): Promise<{ passed: boolean; note: string }> {
  return new Promise((resolve) => {
    execFile(
      'bash',
      ['-c', c.check],
      {
        cwd: workspace,
        timeout: 60_000,
        env: { PATH: process.env.PATH, CASE_DIR: c.dir, ANSWER_FILE: answerFile, WORKSPACE: workspace },
      },
      (err, stdout, stderr) => resolve({ passed: !err, note: `${stdout}${stderr}`.trim().slice(0, 300) }),
    );
  });
}

async function prepareWorkspace(c: EvalCase, workspace: string): Promise<void> {
  await ensureDir(workspace);
  const files = path.join(c.dir, 'files');
  if (await fsp.stat(files).catch(() => undefined)) await fsp.cp(files, workspace, { recursive: true });
}

/**
 * The names of cases whose check passes before any work was done: such a check proves nothing.
 * A check for something that must NOT happen needs a positive condition too.
 */
export async function nullCheck(cases: EvalCase[]): Promise<string[]> {
  const bad: string[] = [];
  for (const c of cases) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'harness-null-'));
    const workspace = path.join(root, 'workspace');
    await prepareWorkspace(c, workspace);
    const answer = path.join(root, 'answer.txt');
    await fsp.writeFile(answer, '');
    if ((await runCheck(c, workspace, answer)).passed) bad.push(c.name);
    await fsp.rm(root, { recursive: true, force: true });
  }
  return bad;
}

export interface EvalOptions {
  runtime: RuntimeOptions;
  cases: EvalCase[];
  reps?: number;
  /** Pin one model (turns routing off). */
  model?: string;
  effort?: Effort;
  variant?: string;
  onRow?: (row: EvalRow) => void;
}

export async function runEval(opts: EvalOptions): Promise<EvalRow[]> {
  const base = opts.runtime.config;
  const variant = (opts.variant ?? opts.model ?? 'default').replace(/[^\w.-]/g, '-');
  const results = path.join(base.resolved.data, 'evals', `${variant}.jsonl`);
  await ensureDir(path.dirname(results));
  const rows: EvalRow[] = [];
  for (const c of opts.cases) {
    for (let rep = 0; rep < (opts.reps ?? 1); rep++) {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'harness-eval-'));
      const config = await sandboxConfig(base, root);
      config.models = {
        ...config.models,
        ...(opts.model ? { default: opts.model, routing: { ...config.models.routing, enabled: false } } : {}),
        ...(opts.effort ? { effort: opts.effort } : {}),
      };
      await prepareWorkspace(c, config.resolved.workspace);
      const rt = await HarnessRuntime.create({ ...opts.runtime, config });
      try {
        // Every attempt of a routed run costs money, so count them all.
        let costUsd = 0;
        let tokens = 0;
        const result = await rt.runTask({
          task: c.task,
          agent: c.agent,
          source: 'cli',
          onEvent: (e) => {
            if (e.type !== 'llm_response') return;
            costUsd += e.costUsd;
            const u = e.usage;
            tokens += u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
          },
        });
        const answer = path.join(root, 'answer.txt');
        await fsp.writeFile(answer, result.finalText);
        const check = await runCheck(c, config.resolved.workspace, answer);
        const row: EvalRow = {
          case: c.name,
          suite: c.suite,
          variant,
          // A run that died is a failure even when the check happens to pass.
          passed: check.passed && result.outcome === 'completed',
          outcome: result.outcome,
          model: result.model,
          costUsd,
          tokens,
          steps: result.steps,
          note: result.error ?? check.note,
          at: new Date().toISOString(),
        };
        rows.push(row);
        await appendJsonl(results, row);
        opts.onRow?.(row);
      } finally {
        await rt.shutdown();
        await fsp.rm(root, { recursive: true, force: true });
      }
    }
  }
  return rows;
}

export function formatEval(rows: EvalRow[]): string {
  const lines = ['case                             suite       passed  cost/pass  tokens'];
  const names = [...new Set(rows.map((r) => r.case))];
  for (const name of names) {
    const mine = rows.filter((r) => r.case === name);
    const passed = mine.filter((r) => r.passed).length;
    const cost = mine.reduce((n, r) => n + r.costUsd, 0);
    const tokens = mine.reduce((n, r) => n + r.tokens, 0);
    lines.push(
      `${name.padEnd(32)} ${mine[0]!.suite.padEnd(11)} ${`${passed}/${mine.length}`.padEnd(7)} ${(passed ? formatUsd(cost / passed) : '-').padEnd(10)} ${tokens}`,
    );
  }
  const total = rows.filter((r) => r.passed).length;
  lines.push(`total: ${total}/${rows.length} passed`);
  return lines.join('\n');
}
