/** One Redis command, e.g. ['SET', 'key', 'value', 'EX', 60]. */
export type Command = (string | number)[];

/** The little of Redis the live cache needs, so tests can use a fake one. */
export interface Kv {
  /** Runs the commands in order, in one round trip. Throws when Redis cannot be reached or refuses one. */
  run(commands: Command[]): Promise<unknown[]>;
}

/** Redis must never make a request slow: past this, the database answers instead. */
const TIMEOUT_MS = 1500;

/** Upstash Redis over its REST API, which suits serverless hosts (no connection to keep open). */
export function upstash(url: string, token: string, timeoutMs = TIMEOUT_MS): Kv {
  const endpoint = `${url.replace(/\/+$/, '')}/pipeline`;
  return {
    async run(commands) {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(commands),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`Redis answered ${res.status}`);
      const rows = (await res.json()) as { result?: unknown; error?: string }[];
      // Only the command's name: keys and values may hold private things.
      return rows.map((r, i) => {
        if (r.error) throw new Error(`Redis refused ${String(commands[i]?.[0])}`);
        return r.result ?? null;
      });
    },
  };
}
