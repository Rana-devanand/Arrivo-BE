import type { Command, Kv } from '../src/lib/redis.js';

/** The Redis commands the live cache uses, in memory. Keeps copies as text, like the real one. */
export class FakeKv implements Kv {
  down = false;
  commands = 0;
  now = () => Date.now();
  readonly data = new Map<string, { value: string | string[]; until: number }>();

  private get(key: string) {
    const hit = this.data.get(key);
    if (hit && hit.until <= this.now()) this.data.delete(key);
    return this.data.get(key);
  }

  async run(commands: Command[]): Promise<unknown[]> {
    if (this.down) throw new Error('down');
    this.commands += commands.length;
    return commands.map(([name, ...rest]) => {
      const args = rest.map(String);
      const key = args[0]!;
      const list = () => (this.get(key)?.value as string[] | undefined) ?? [];
      const put = (value: string[]) => this.data.set(key, { value, until: this.get(key)?.until ?? Infinity });
      switch (name) {
        case 'GET':
          return this.get(key)?.value ?? null;
        case 'MGET':
          return args.map((k) => this.get(k)?.value ?? null);
        case 'SET': {
          const before = this.get(key)?.value ?? null;
          if (args.includes('NX') && before !== null) return null;
          const ex = args.indexOf('EX');
          this.data.set(key, { value: args[1]!, until: ex > 0 ? this.now() + Number(args[ex + 1]) * 1000 : Infinity });
          return args.includes('GET') ? before : 'OK';
        }
        case 'DEL':
          return this.data.delete(key) ? 1 : 0;
        case 'EXPIRE': {
          const hit = this.get(key);
          if (hit) hit.until = this.now() + Number(args[1]) * 1000;
          return hit ? 1 : 0;
        }
        case 'RPUSH':
          put([...list(), ...args.slice(1)]);
          return list().length;
        case 'LPUSH':
          put([...args.slice(1).reverse(), ...list()]);
          return list().length;
        case 'LPOP': {
          const all = list();
          if (all.length === 0) return null;
          const n = Number(args[1]);
          if (all.length > n) put(all.slice(n));
          else this.data.delete(key);
          return all.slice(0, n);
        }
        default:
          throw new Error(`FakeKv does not know ${name}`);
      }
    });
  }
}
