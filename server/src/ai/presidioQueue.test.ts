// F1 acceptance: proves with a fake container lifecycle runner that two
// concurrent bursts of synthetic mail start only one Presidio instance and
// serialize every request through one queue.
import { describe, expect, it } from 'vitest';
import {
  PresidioQueue,
  type PresidioAnalyzeRequest,
  type PresidioAnalyzeResult,
  type PresidioRunner,
} from './presidioQueue.js';

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakePresidioRunner implements PresidioRunner {
  startCount = 0;
  stopCount = 0;
  activeInstances = 0;
  maxActiveInstances = 0;
  activeStarts = 0;
  maxConcurrentStarts = 0;
  activeLifecycleOps = 0;
  maxConcurrentLifecycleOps = 0;
  activeAnalyses = 0;
  maxConcurrentAnalyses = 0;
  analyzedTexts: string[] = [];

  startHook?: () => Promise<void>;
  stopHook?: () => Promise<void>;
  analyzeHook?: (req: PresidioAnalyzeRequest) => Promise<void>;

  async start(): Promise<void> {
    this.startCount += 1;
    this.activeStarts += 1;
    this.maxConcurrentStarts = Math.max(this.maxConcurrentStarts, this.activeStarts);
    this.activeLifecycleOps += 1;
    this.maxConcurrentLifecycleOps = Math.max(
      this.maxConcurrentLifecycleOps,
      this.activeLifecycleOps,
    );
    try {
      await this.startHook?.();
      this.activeInstances += 1;
      this.maxActiveInstances = Math.max(this.maxActiveInstances, this.activeInstances);
    } finally {
      this.activeStarts -= 1;
      this.activeLifecycleOps -= 1;
    }
  }

  async stop(): Promise<void> {
    this.stopCount += 1;
    this.activeLifecycleOps += 1;
    this.maxConcurrentLifecycleOps = Math.max(
      this.maxConcurrentLifecycleOps,
      this.activeLifecycleOps,
    );
    try {
      await this.stopHook?.();
      this.activeInstances = Math.max(0, this.activeInstances - 1);
    } finally {
      this.activeLifecycleOps -= 1;
    }
  }

  async analyze(request: PresidioAnalyzeRequest, _signal?: AbortSignal): Promise<PresidioAnalyzeResult> {
    if (this.activeInstances !== 1) {
      throw new Error(`Expected exactly 1 running instance, saw ${this.activeInstances}`);
    }
    this.activeAnalyses += 1;
    this.maxConcurrentAnalyses = Math.max(this.maxConcurrentAnalyses, this.activeAnalyses);
    this.analyzedTexts.push(request.text);
    try {
      await this.analyzeHook?.(request);
      return {
        spans: [{ entityType: 'ORGANIZATION', start: 0, end: 4, score: 0.95 }],
      };
    } finally {
      this.activeAnalyses -= 1;
    }
  }
}

describe('PresidioQueue (F1)', () => {
  it('starts only one Presidio instance and serializes two concurrent bursts through one queue', async () => {
    const runner = new FakePresidioRunner();
    const coldStart = deferred();
    runner.startHook = () => coldStart.promise;

    let releaseFirstAnalyze = deferred();
    let analyzeCalls = 0;
    runner.analyzeHook = async () => {
      analyzeCalls += 1;
      if (analyzeCalls === 1) {
        await releaseFirstAnalyze.promise;
      } else {
        await Promise.resolve();
      }
    };

    const queue = new PresidioQueue(runner, { idleTimeoutMs: 5_000 });

    // Burst 1 arrives while Presidio is cold (triggers slow cold start).
    const burstOne = Promise.all([
      queue.analyze({ text: 'Synthetic invoice from Vendor One for [CLINIC NAME]' }),
      queue.analyze({ text: 'Synthetic notice from Vendor Two for [CLINIC NAME]' }),
      queue.analyze({ text: 'Synthetic statement from Bank Alpha' }),
    ]);

    // Yield once so start() is actively in flight before Burst 2 lands.
    await Promise.resolve();
    expect(queue.state).toBe('starting');
    expect(runner.startCount).toBe(1);

    // Burst 2 arrives concurrently while cold start is still running.
    const burstTwo = Promise.all([
      queue.analyze({ text: 'Synthetic case note for Patient Sample 1' }),
      queue.analyze({ text: 'Synthetic case note for Patient Sample 2' }),
      queue.analyze({ text: 'Synthetic receipt from Supplier Beta' }),
    ]);

    // Finish cold start and let the first queued item begin, then release it.
    coldStart.resolve();
    await Promise.resolve();
    await Promise.resolve();
    releaseFirstAnalyze.resolve();

    const [resultsOne, resultsTwo] = await Promise.all([burstOne, burstTwo]);

    expect(resultsOne).toHaveLength(3);
    expect(resultsTwo).toHaveLength(3);
    expect(runner.startCount).toBe(1);
    expect(runner.maxActiveInstances).toBe(1);
    expect(runner.maxConcurrentStarts).toBe(1);
    expect(runner.maxConcurrentAnalyses).toBe(1);
    expect(runner.analyzedTexts).toEqual([
      'Synthetic invoice from Vendor One for [CLINIC NAME]',
      'Synthetic notice from Vendor Two for [CLINIC NAME]',
      'Synthetic statement from Bank Alpha',
      'Synthetic case note for Patient Sample 1',
      'Synthetic case note for Patient Sample 2',
      'Synthetic receipt from Supplier Beta',
    ]);

    await queue.shutdown();
    expect(runner.stopCount).toBe(1);
    expect(queue.state).toBe('stopped');
  });

  it('stops after a quiet spell and starts one instance again for a later burst', async () => {
    const runner = new FakePresidioRunner();
    const queue = new PresidioQueue(runner, { idleTimeoutMs: 25 });

    await queue.analyze({ text: 'First synthetic mail' });
    expect(runner.startCount).toBe(1);
    expect(runner.stopCount).toBe(0);

    // Wait past the quiet spell so the idle timer stops the container.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(queue.state).toBe('stopped');
    expect(runner.stopCount).toBe(1);
    expect(runner.activeInstances).toBe(0);

    // A second burst starts one fresh instance without ever running two at once.
    await Promise.all([
      queue.analyze({ text: 'Second burst mail A' }),
      queue.analyze({ text: 'Second burst mail B' }),
    ]);
    expect(runner.startCount).toBe(2);
    expect(runner.maxActiveInstances).toBe(1);
    expect(runner.maxConcurrentAnalyses).toBe(1);

    await queue.shutdown();
  });

  it('waits for an in-flight stop before starting a new instance', async () => {
    const runner = new FakePresidioRunner();
    const stopGate = deferred();
    runner.stopHook = () => stopGate.promise;

    const queue = new PresidioQueue(runner, { idleTimeoutMs: 15 });
    await queue.analyze({ text: 'Initial synthetic mail' });

    // Wait for idle stop to begin and block inside stop().
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(queue.state).toBe('stopping');
    expect(runner.stopCount).toBe(1);

    // Enqueue while stopping: must NOT overlap start() with stop().
    const nextRequest = queue.analyze({ text: 'Arrived during stop' });
    await Promise.resolve();
    expect(runner.startCount).toBe(1);

    stopGate.resolve();
    await nextRequest;

    expect(runner.startCount).toBe(2);
    expect(runner.maxConcurrentLifecycleOps).toBe(1);
    expect(runner.maxActiveInstances).toBe(1);

    // Release shutdown cleanly (reset stopHook so shutdown doesn't block).
    delete runner.stopHook;
    await queue.shutdown();
    await expect(queue.analyze({ text: 'After shutdown' })).rejects.toThrow(
      'Presidio queue is shut down',
    );
  });

  it('recovers cleanly if a cold start fails without wedging the queue', async () => {
    const runner = new FakePresidioRunner();
    let failNextStart = true;
    runner.startHook = async () => {
      if (failNextStart) {
        failNextStart = false;
        throw new Error('container start failed');
      }
    };

    const queue = new PresidioQueue(runner, { idleTimeoutMs: 5_000 });

    await expect(queue.analyze({ text: 'Mail during failed start' })).rejects.toThrow(
      'container start failed',
    );
    expect(queue.state).toBe('stopped');

    const recovered = await queue.analyze({ text: 'Mail after recovery' });
    expect(recovered.spans).toHaveLength(1);
    expect(runner.startCount).toBe(2);
    expect(runner.maxActiveInstances).toBe(1);

    await queue.shutdown();
  });

  it('does not deadlock on back-to-back sequential analyze() calls', async () => {
    const runner = new FakePresidioRunner();
    const queue = new PresidioQueue(runner, { idleTimeoutMs: 5_000 });

    const first = await queue.analyze({ text: 'Sequential mail 1' });
    const second = await queue.analyze({ text: 'Sequential mail 2' });
    const third = await queue.analyze({ text: 'Sequential mail 3' });

    expect(first.spans).toHaveLength(1);
    expect(second.spans).toHaveLength(1);
    expect(third.spans).toHaveLength(1);
    expect(runner.startCount).toBe(1);
    expect(runner.maxActiveInstances).toBe(1);

    await queue.shutdown();
  });

  it('stays running without spawning a second instance if stop() fails', async () => {
    const runner = new FakePresidioRunner();
    let failOnce = true;
    const errors: unknown[] = [];
    runner.stopHook = async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('docker stop timed out');
      }
    };

    const queue = new PresidioQueue(runner, { idleTimeoutMs: 20, onError: (e) => errors.push(e) });
    await queue.analyze({ text: 'First mail' });

    // Wait for first idle stop attempt to fail.
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(runner.maxActiveInstances).toBe(1);

    // Next analyze() must reuse the still-running container (or cleanly restart only if a retry stopped it),
    // never running 2 instances at once.
    await queue.analyze({ text: 'Second mail after failed stop' });
    expect(runner.maxActiveInstances).toBe(1);

    await queue.shutdown();
    expect(queue.state).toBe('stopped');
  });

  it('recovers cleanly if runner.start() throws synchronously', async () => {
    const runner = new FakePresidioRunner();
    let throwSync = true;
    const origStart = runner.start.bind(runner);
    runner.start = () => {
      if (throwSync) {
        throwSync = false;
        throw new Error('sync start failure');
      }
      return origStart();
    };

    const queue = new PresidioQueue(runner, { idleTimeoutMs: 5_000 });
    await expect(queue.analyze({ text: 'First attempt' })).rejects.toThrow('sync start failure');
    expect(queue.state).toBe('stopped');

    const ok = await queue.analyze({ text: 'Second attempt' });
    expect(ok.spans).toHaveLength(1);
    expect(runner.maxActiveInstances).toBe(1);

    await queue.shutdown();
  });

  it('times out a hung analyze() call, aborts its signal, and resets the instance so analyses never overlap', async () => {
    const runner = new FakePresidioRunner();
    const origAnalyze = runner.analyze.bind(runner);
    let hangFirst = true;
    let firstSignalAborted = false;
    let stopCalledBeforeSecondAnalyze = false;
    let activeCount = 0;
    let maxActive = 0;

    const origStop = runner.stop.bind(runner);
    runner.stop = async () => {
      // Simulate stopping the wedged container killing the stuck in-flight analysis.
      activeCount = 0;
      stopCalledBeforeSecondAnalyze = true;
      await origStop();
    };

    runner.analyze = async (req, signal) => {
      activeCount += 1;
      if (activeCount > maxActive) maxActive = activeCount;
      if (hangFirst) {
        hangFirst = false;
        signal?.addEventListener('abort', () => {
          firstSignalAborted = true;
        });
        return new Promise<never>(() => {}); // stays hung past timeout unless killed by stop()
      }
      try {
        expect(stopCalledBeforeSecondAnalyze).toBe(true);
        return await origAnalyze(req);
      } finally {
        activeCount -= 1;
      }
    };

    const queue = new PresidioQueue(runner, { idleTimeoutMs: 5_000, analyzeTimeoutMs: 30 });
    const first = queue.analyze({ text: 'Hung mail' });
    const second = queue.analyze({ text: 'Following mail' });

    await expect(first).rejects.toThrow('Presidio analysis timed out');
    const secondRes = await second;
    expect(secondRes.spans).toHaveLength(1);
    expect(firstSignalAborted).toBe(true);
    expect(stopCalledBeforeSecondAnalyze).toBe(true);
    expect(maxActive).toBe(1);
    expect(runner.startCount).toBe(2);
    expect(runner.maxActiveInstances).toBe(1);

    await queue.shutdown();
  });

  it('enforces maxQueueDepth backpressure when the queue is full', async () => {
    const runner = new FakePresidioRunner();
    const gate = deferred();
    const origAnalyze = runner.analyze.bind(runner);
    let blockFirst = true;
    runner.analyze = async (req) => {
      if (blockFirst) {
        blockFirst = false;
        await gate.promise;
      }
      return origAnalyze(req);
    };

    const queue = new PresidioQueue(runner, { idleTimeoutMs: 5_000, maxQueueDepth: 1 });
    const p1 = queue.analyze({ text: 'In-flight' });
    await Promise.resolve();
    const p2 = queue.analyze({ text: 'Queued slot 1' });
    await expect(queue.analyze({ text: 'Overflow slot' })).rejects.toThrow('Presidio queue is full');

    gate.resolve();
    await Promise.all([p1, p2]);
    await queue.shutdown();
  });

  it('processes mail arriving during a failed idle stop instead of rejecting it', async () => {
    const runner = new FakePresidioRunner();
    const stopGate = deferred();
    runner.stopHook = async () => {
      await stopGate.promise;
      throw new Error('transient stop failure');
    };
    const errors: unknown[] = [];
    const queue = new PresidioQueue(runner, { idleTimeoutMs: 15, onError: (e) => errors.push(e) });

    await queue.analyze({ text: 'First mail' });
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(queue.state).toBe('stopping');

    // Mail arrives while stop() is in flight and about to fail.
    const arriving = queue.analyze({ text: 'Mail during failed stop' });
    stopGate.resolve();

    const result = await arriving;
    expect(result.spans).toHaveLength(1);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(runner.maxActiveInstances).toBe(1);

    delete runner.stopHook;
    await queue.shutdown();
  });

  it('rejects a timed-out caller promptly even if runner.stop() hangs and bounds queued/shutdown waits', async () => {
    const runner = new FakePresidioRunner();
    const stopGate = deferred();
    let analyzeCalls = 0;

    runner.stopHook = () => stopGate.promise;
    runner.analyze = async () => {
      analyzeCalls += 1;
      return new Promise<never>(() => {}); // hangs forever
    };

    const queue = new PresidioQueue(runner, {
      idleTimeoutMs: 5_000,
      analyzeTimeoutMs: 25,
      stopTimeoutMs: 40,
    });

    const first = queue.analyze({ text: 'Hung mail' });
    const second = queue.analyze({ text: 'Queued behind hung stop' });

    await expect(first).rejects.toThrow('Presidio analysis timed out');
    await expect(second).rejects.toThrow('Presidio stop timed out');
    // Second request must NEVER have been dispatched onto the wedged instance.
    expect(analyzeCalls).toBe(1);

    await expect(queue.shutdown()).rejects.toThrow('Presidio stop timed out');

    // Clean up hung stop promise for test teardown.
    stopGate.resolve();
  });

  it('keeps the instance unavailable after a failed timeout reset until stop() succeeds', async () => {
    const runner = new FakePresidioRunner();
    const origAnalyze = runner.analyze.bind(runner);
    let hangFirst = true;
    let failStopOnce = true;
    let analyzeCalls = 0;

    runner.stopHook = async () => {
      if (failStopOnce) {
        failStopOnce = false;
        throw new Error('reset stop failed');
      }
    };
    runner.analyze = async (req, signal) => {
      analyzeCalls += 1;
      if (hangFirst) {
        hangFirst = false;
        return new Promise<never>(() => {});
      }
      return origAnalyze(req, signal);
    };

    const errors: unknown[] = [];
    const queue = new PresidioQueue(runner, {
      idleTimeoutMs: 5_000,
      analyzeTimeoutMs: 25,
      stopTimeoutMs: 500,
      onError: (e) => errors.push(e),
    });

    const first = queue.analyze({ text: 'Times out' });
    await expect(first).rejects.toThrow('Presidio analysis timed out');

    // First background reset stop failed; wait a tick so it settles, then send another request.
    // The next request retries stop() (which now succeeds), restarts a fresh instance, and succeeds
    // without ever overlapping on the wedged instance.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(analyzeCalls).toBe(1);

    const recovered = await queue.analyze({ text: 'After successful reset' });
    expect(recovered.spans).toHaveLength(1);
    expect(runner.startCount).toBe(2);
    expect(runner.maxActiveInstances).toBe(1);

    await queue.shutdown();
  });

  it('cleans up an instance allocated by a failed start() so retry never creates a second instance', async () => {
    const runner = new FakePresidioRunner();
    const origStart = runner.start.bind(runner);
    let failAfterAllocate = true;
    runner.start = async () => {
      if (failAfterAllocate) {
        failAfterAllocate = false;
        // Simulate container started, then readiness check failed before start() resolved.
        await origStart();
        throw new Error('readiness check failed');
      }
      await origStart();
    };

    const queue = new PresidioQueue(runner, { idleTimeoutMs: 5_000 });
    await expect(queue.analyze({ text: 'First mail' })).rejects.toThrow('readiness check failed');
    expect(runner.activeInstances).toBe(1);

    // Retry must stop the leaked instance before calling start() again -> maxActiveInstances stays 1.
    const ok = await queue.analyze({ text: 'Retry mail' });
    expect(ok.spans).toHaveLength(1);
    expect(runner.maxActiveInstances).toBe(1);
    expect(runner.stopCount).toBeGreaterThanOrEqual(1);

    await queue.shutdown();
  });

  it('automatically retries background reset cleanup after a failed timeout stop without new requests', async () => {
    const runner = new FakePresidioRunner();
    let failStopOnce = true;
    runner.stopHook = async () => {
      if (failStopOnce) {
        failStopOnce = false;
        throw new Error('transient stop failure');
      }
    };
    runner.analyze = async () => new Promise<never>(() => {});

    const errors: unknown[] = [];
    const queue = new PresidioQueue(runner, {
      idleTimeoutMs: 20,
      analyzeTimeoutMs: 25,
      stopTimeoutMs: 500,
      onError: (e) => errors.push(e),
    });

    await expect(queue.analyze({ text: 'Times out' })).rejects.toThrow('Presidio analysis timed out');

    // First background stop failed; wait for the automatic idle cleanup retry with no further requests.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(errors).toHaveLength(1);
    expect(runner.stopCount).toBe(2);
    expect(runner.activeInstances).toBe(0);
    expect(queue.state).toBe('stopped');

    await queue.shutdown();
  });
});
