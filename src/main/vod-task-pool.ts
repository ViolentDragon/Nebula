import { MAX_CONCURRENT_VOD_TASKS } from '../shared/video-repair';

type StartTask = () => Promise<void> | undefined;

export class VodTaskPool {
  private readonly starters = new Set<StartTask>();
  private filling = false;
  private active = 0;

  constructor(readonly limit: number = MAX_CONCURRENT_VOD_TASKS, private readonly report: (error: unknown) => void = console.error) {}

  get running(): number {
    return this.active;
  }

  register(start: StartTask): () => void {
    this.starters.add(start);
    return () => { this.starters.delete(start); };
  }

  fill(): void {
    if (this.filling) return;
    this.filling = true;
    try {
      while (this.active < this.limit) {
        let task: Promise<void> | undefined;
        for (const start of this.starters) {
          try {
            task = start();
          } catch (error) {
            this.report(error);
            continue;
          }
          if (!task) continue;
          // Move the busy queue behind the others so repairs and source checks can both advance.
          if (this.starters.delete(start)) this.starters.add(start);
          break;
        }
        if (!task) break;
        this.active += 1;
        void task.catch(this.report).finally(() => {
          this.active -= 1;
          this.fill();
        });
      }
    } finally {
      this.filling = false;
    }
  }

  run(signal: AbortSignal, work: () => Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const unregister = this.register(() => {
        unregister();
        signal.removeEventListener('abort', cancel);
        return Promise.resolve().then(() => {
          signal.throwIfAborted();
          return work();
        }).then(resolve, reject);
      });
      const cancel = () => { unregister(); reject(signal.reason); };
      signal.addEventListener('abort', cancel, { once: true });
      this.fill();
    });
  }
}
