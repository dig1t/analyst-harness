import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { moveUpNote, takeHarnessLines, triageTier } from '../../src/app/routing';
import { HarnessRuntime } from '../../src/app/runtime';
import { loadConfig } from '../../src/config/load';
import { formatEval, loadCases, nullCheck, runEval } from '../../src/evals/runner';
import { ScriptedProvider } from '../../src/llm/scripted';
import { tmpDir, writeFiles } from '../helpers';

const tiers = [
  { model: 'claude-haiku-5-5', effort: 'low' as const, for: 'small' },
  { model: 'claude-opus-5-6', effort: 'high' as const, for: 'large' },
];

async function root(extra: Record<string, string> = {}) {
  const dir = await tmpDir('harness-route-');
  await writeFiles(dir, {
    'config/harness.yaml': [
      'models: { routing: { enabled: true } }',
      'learning: { enabled: false }',
      'logging: { level: silent }',
    ].join('\n'),
    ...extra,
  });
  return dir;
}

describe('model routing', () => {
  test('triage reads a tier number and falls back to the strongest tier', async () => {
    const pick = (text: string) => triageTier(new ScriptedProvider([{ text }]), 'm', tiers, 'task');
    await expect(pick('1')).resolves.toBe(0);
    await expect(pick('Tier 2.')).resolves.toBe(1);
    await expect(pick('7')).resolves.toBe(1);
    await expect(pick('either 1 or 2')).resolves.toBe(1);
  });

  test('reads the MOVE UP and HARNESS lines', () => {
    expect(moveUpNote('Half done.\nMOVE UP')).toBe('Half done.');
    expect(moveUpNote('Do not MOVE UP yet')).toBeUndefined();
    expect(takeHarnessLines('Answer.\nHARNESS: grep_text hangs\n')).toEqual({
      text: 'Answer.',
      problems: ['grep_text hangs'],
    });
  });

  test('a run that asks to move up is redone one tier higher, and problems are recorded', async () => {
    const dir = await root();
    const provider = new ScriptedProvider((req) => {
      if (req.purpose === 'classify') return { text: '1' };
      return req.model === 'claude-haiku-5-5'
        ? { text: 'Read the file.\nMOVE UP' }
        : { text: 'Done.\nHARNESS: a tool failed' };
    });
    const rt = await HarnessRuntime.create({
      config: await loadConfig({ root: dir, env: {} }),
      env: {},
      provider,
      disableSql: true,
    });
    const result = await rt.runTask({ task: 'Do it', source: 'cli' });
    await rt.shutdown();
    expect(result).toMatchObject({ model: 'claude-sonnet-5-6', finalText: 'Done.' });
    const meta = (await rt.runs.getMeta(result.runId))!;
    expect(meta.harness).toEqual(['a tool failed']);
    expect(meta.escalatedFrom).toBeDefined();
    expect(JSON.stringify(provider.requests.at(-1)!.messages)).toContain('Read the file.');
  });
});

describe('run limits', () => {
  test('warns as the steps run out and asks for a handoff note at the limit', async () => {
    const dir = await root({
      'agents/analyst.md':
        '---\nname: analyst\ndescription: a\nmax_steps: 5\nprofile: t4-noplan-tools-64k\n---\nWork.',
    });
    const provider = new ScriptedProvider((req, i) => {
      if (req.purpose === 'classify') return { text: '2' };
      const last = JSON.stringify(req.messages.at(-1));
      if (last.includes('reached its limit')) return { text: 'Listed twice; nothing else done.' };
      return { toolCalls: [{ name: 'list_files', input: { path: '.', n: i } }] };
    });
    const rt = await HarnessRuntime.create({
      config: await loadConfig({ root: dir, env: {} }),
      env: {},
      provider,
      disableSql: true,
    });
    const result = await rt.runTask({ task: 'Loop', source: 'cli' });
    await rt.shutdown();
    expect(result).toMatchObject({ outcome: 'max_steps', finalText: 'Listed twice; nothing else done.' });
    const sent = JSON.stringify(provider.requests.at(-1)!.messages);
    expect(sent.match(/Run clock: step/g)).toHaveLength(2);
  });
});

describe('eval', () => {
  test('scores a case in a throwaway workspace and catches a check that cannot fail', async () => {
    const dir = await root({
      'evals/cases/count/case.yaml':
        'task: Count the rows\ncheck: grep -q 2 "$ANSWER_FILE" && test -f rows.txt\n',
      'evals/cases/count/files/rows.txt': 'a\nb\n',
      'evals/cases/vacuous/case.yaml': 'task: x\ncheck: test ! -e nothing\n',
    });
    const config = await loadConfig({ root: dir, env: {} });
    const cases = await loadCases(path.join(dir, 'evals', 'cases'));
    await expect(nullCheck(cases)).resolves.toEqual(['vacuous']);
    const rows = await runEval({
      runtime: {
        config,
        env: {},
        provider: new ScriptedProvider(() => ({ text: '2' })),
        disableSql: true,
      },
      cases: [cases[0]!],
      model: 'claude-opus-5-6',
    });
    expect(rows).toMatchObject([{ case: 'count', passed: true, model: 'claude-opus-5-6' }]);
    expect(formatEval(rows)).toContain('total: 1/1 passed');
    await expect(fsp.readdir(path.join(dir, 'data'))).resolves.toEqual(['evals']);
  });

  test('the shipped cases load and their checks fail when no work was done', async () => {
    const cases = await loadCases(path.join(__dirname, '..', '..', 'evals', 'cases'));
    expect(cases.length).toBeGreaterThan(0);
    await expect(nullCheck(cases)).resolves.toEqual([]);
  });
});
