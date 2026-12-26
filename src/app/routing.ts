import { completeText, type CompletionResponse, type LLMProvider } from '../llm/provider';
import type { Effort } from '../core/types';

export interface Tier {
  model: string;
  effort: Effort;
  /** What this tier is for, shown to the triage model. */
  for: string;
}

/**
 * Pick the cheapest tier that should do the task well, with one small tool-free call. Anything
 * unreadable picks the strongest tier: a wasted expensive run beats a failed cheap one.
 */
export async function triageTier(
  provider: LLMProvider,
  model: string,
  tiers: Tier[],
  task: string,
  onResponse?: (res: CompletionResponse) => void,
): Promise<number> {
  const top = tiers.length - 1;
  try {
    const { text, response } = await completeText(provider, {
      model,
      system: `Pick the cheapest tier that will do the task well. Do not do the task.\n${tiers
        .map((t, i) => `${i + 1}: ${t.for}`)
        .join('\n')}\nReply with the tier number only.`,
      prompt: task.slice(0, 4_000),
      maxTokens: 1_024,
      effort: 'low',
      purpose: 'classify',
    });
    onResponse?.(response);
    const n = /^\D*(\d+)\D*$/.exec(text)?.[1];
    return n && Number(n) >= 1 && Number(n) <= tiers.length ? Number(n) - 1 : top;
  } catch {
    return top;
  }
}

export const MOVE_UP_PROMPT = `# Moving up

If this task needs more than you can do well (a judgment call, or a problem that survived your fix), stop before guessing, write where things stand (what is done, what is left), and end your answer with a line that is only MOVE UP. A stronger model takes over in the same workspace.`;

const MOVE_UP_RE = /(?:^|\n)\s*MOVE UP\s*$/;

/** The handoff note without its marker, or undefined when the answer asks for nothing. */
export function moveUpNote(text: string): string | undefined {
  return MOVE_UP_RE.test(text) ? text.replace(MOVE_UP_RE, '').trim() : undefined;
}

export const HARNESS_PROBLEM_PROMPT = `# Harness problems

If the harness itself is broken (a tool that fails for no fault of your input, a path or permission the instructions promise but do not give, two rules that contradict), end your answer with one line: HARNESS: <what broke, where>. Problems with the task or its data do not count.`;

/** Split the HARNESS: lines off an answer. */
export function takeHarnessLines(text: string): { text: string; problems: string[] } {
  const problems: string[] = [];
  const rest = text.replace(/^HARNESS:[ \t]*(.+)$\n?/gm, (_, p: string) => {
    problems.push(p.trim().slice(0, 500));
    return '';
  });
  return { text: rest.trimEnd(), problems };
}
