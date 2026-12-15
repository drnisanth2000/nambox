// The client for the Presidio service (presidio/). It only finds things; the encoder replaces them.

/** One thing Presidio found: its kind and where it is in the text. */
export interface Finding {
  type: string;
  start: number;
  end: number;
  score: number;
}

export interface PresidioClient {
  analyze(text: string): Promise<Finding[]>;
}

/** What the server needs from fetch. Typed here: the server's TypeScript settings carry no DOM or Node types. */
type FetchLike = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal?: unknown }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** Talks to the Presidio container inside the Docker set, for example http://presidio:3000. */
export class HttpPresidio implements PresidioClient {
  constructor(
    private readonly baseUrl: string,
    private readonly fetchFn: FetchLike = (globalThis as unknown as { fetch: FetchLike }).fetch,
  ) {}

  async analyze(text: string): Promise<Finding[]> {
    const response = await this.fetchFn(`${this.baseUrl}/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!response.ok) throw new PresidioUnavailable(`Presidio answered ${response.status}`);
    const body = (await response.json()) as { findings?: unknown };
    if (!Array.isArray(body.findings)) throw new PresidioUnavailable('Presidio gave no findings list');
    return body.findings.map((f) => {
      const { type, start, end, score } = f as Finding;
      if (typeof type !== 'string' || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > text.length || start >= end) {
        throw new PresidioUnavailable('Presidio gave a finding outside the text');
      }
      return { type, start, end, score: Number(score) };
    });
  }
}

/** Without Presidio nothing is encoded, so nothing is sent: the request fails closed. */
export class PresidioUnavailable extends Error {}
