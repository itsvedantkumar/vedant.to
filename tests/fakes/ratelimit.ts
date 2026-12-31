// Stands in for @upstash/ratelimit. Every limiter counts its calls and answers
// with `limiter.answer` (allow by default); an answer that throws models an
// unreachable Upstash.
type Answer = { success: boolean; reason?: string };

const allow = (): Answer => ({ success: true });

export const limiter = {
  calls: 0,
  answer: allow as (prefix: string, id: string, rate: number) => Answer,
};

/** Back to "allow everything". */
export function resetLimiter(): void {
  limiter.answer = allow;
}

export class Ratelimit {
  static slidingWindow(): null {
    return null;
  }

  prefix: string;

  constructor(opts: { prefix?: string } = {}) {
    this.prefix = opts.prefix ?? '';
  }

  async limit(id: string, { rate = 1 }: { rate?: number } = {}): Promise<Answer> {
    limiter.calls++;
    return limiter.answer(this.prefix, id, rate);
  }
}
