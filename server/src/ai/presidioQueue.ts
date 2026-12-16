// F1: on-demand Presidio coordinator (spec §9). Guarantees two guards so a
// burst of mail on a ~2 GB server never spawns a second Presidio container:
//   1. At most one Presidio instance is ever starting or running.
//   2. Requests wait in one FIFO queue and run one at a time.
// After a quiet spell with an empty queue, the instance stops to free memory.

export type PresidioState = 'stopped' | 'starting' | 'running' | 'stopping';

export interface PresidioEntitySpan {
  entityType: string;
  start: number;
  end: number;
  score: number;
}

export interface PresidioAnalyzeRequest {
  text: string;
  language?: string;
  entities?: readonly string[];
}

export interface PresidioAnalyzeResult {
  spans: PresidioEntitySpan[];
}

/**
 * Container lifecycle and request hook for the single Presidio service.
 * C2 plugs the real Docker/HTTP client in here; tests pass a fake runner.
 *
 * Contract for `start()`: if `start()` rejects after partially creating or starting
 * an instance (e.g., readiness check failed), either `start()` tears down that
 * instance before rejecting or the next `start()` reuses it without spawning a
 * second instance. `PresidioQueue` also attempts a bounded `stop()` cleanup before
 * retrying after a failed start.
 */
export interface PresidioRunner {
  start(): Promise<void>;
  stop(): Promise<void>;
  analyze(request: PresidioAnalyzeRequest, signal?: AbortSignal): Promise<PresidioAnalyzeResult>;
}

export interface PresidioQueueOptions {
  /** Quiet period before stopping the idle Presidio container. Defaults to 60_000 ms. */
  idleTimeoutMs?: number;
  /** Maximum time to wait for a single runner.analyze() call before timing out. Defaults to 30_000 ms. */
  analyzeTimeoutMs?: number;
  /** Maximum time to wait for runner.stop() during timeout recovery or shutdown. Defaults to 10_000 ms. */
  stopTimeoutMs?: number;
  /** Maximum queued requests before backpressure rejects new arrivals. Defaults to 100. */
  maxQueueDepth?: number;
  /** Optional hook for background idle-stop or reset errors (never pass mail content). */
  onError?: (error: unknown) => void;
}

interface QueuedRequest {
  request: PresidioAnalyzeRequest;
  resolve: (result: PresidioAnalyzeResult) => void;
  reject: (error: unknown) => void;
}

const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_ANALYZE_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_QUEUE_DEPTH = 100;

export class PresidioQueue {
  readonly #runner: PresidioRunner;
  readonly #idleTimeoutMs: number;
  readonly #analyzeTimeoutMs: number;
  readonly #stopTimeoutMs: number;
  readonly #maxQueueDepth: number;
  readonly #onError: ((error: unknown) => void) | undefined;
  readonly #queue: QueuedRequest[] = [];

  #state: PresidioState = 'stopped';
  #startPromise: Promise<void> | null = null;
  #stopPromise: Promise<void> | null = null;
  #pumpPromise: Promise<void> | null = null;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #shuttingDown = false;
  /** True after an analysis timeout or failed start until runner.stop() confirms the old instance is gone. */
  #needsReset = false;

  constructor(runner: PresidioRunner, options: PresidioQueueOptions = {}) {
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) {
      throw new RangeError('idleTimeoutMs must be a non-negative finite number');
    }
    const analyzeTimeoutMs = options.analyzeTimeoutMs ?? DEFAULT_ANALYZE_TIMEOUT_MS;
    if (!Number.isFinite(analyzeTimeoutMs) || analyzeTimeoutMs <= 0) {
      throw new RangeError('analyzeTimeoutMs must be a positive finite number');
    }
    const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
    if (!Number.isFinite(stopTimeoutMs) || stopTimeoutMs <= 0) {
      throw new RangeError('stopTimeoutMs must be a positive finite number');
    }
    const maxQueueDepth = options.maxQueueDepth ?? DEFAULT_MAX_QUEUE_DEPTH;
    if (!Number.isInteger(maxQueueDepth) || maxQueueDepth <= 0) {
      throw new RangeError('maxQueueDepth must be a positive integer');
    }
    this.#runner = runner;
    this.#idleTimeoutMs = idleTimeoutMs;
    this.#analyzeTimeoutMs = analyzeTimeoutMs;
    this.#stopTimeoutMs = stopTimeoutMs;
    this.#maxQueueDepth = maxQueueDepth;
    this.#onError = options.onError;
  }

  get state(): PresidioState {
    return this.#state;
  }

  get queueDepth(): number {
    return this.#queue.length;
  }

  /**
   * Queues one text analysis request behind the single Presidio queue.
   * Starts the single Presidio instance on demand if it is stopped.
   */
  analyze(request: PresidioAnalyzeRequest): Promise<PresidioAnalyzeResult> {
    if (this.#shuttingDown) {
      return Promise.reject(new Error('Presidio queue is shut down'));
    }
    if (this.#queue.length >= this.#maxQueueDepth) {
      return Promise.reject(new Error('Presidio queue is full'));
    }

    // Any arriving work cancels a pending idle shutdown before it fires.
    this.#clearIdleTimer();

    return new Promise<PresidioAnalyzeResult>((resolve, reject) => {
      this.#queue.push({ request, resolve, reject });
      if (!this.#pumpPromise) {
        this.#pumpPromise = this.#pump();
      }
    });
  }

  /**
   * Drains already-queued requests, cancels the idle timer, and stops the
   * Presidio instance if it is running, starting, or awaiting reset.
   */
  async shutdown(): Promise<void> {
    this.#shuttingDown = true;
    this.#clearIdleTimer();
    if (this.#pumpPromise) {
      await this.#pumpPromise;
    }
    await this.#awaitBoundedStop(this.#needsReset);
  }

  async #analyzeWithTimeout(request: PresidioAnalyzeRequest): Promise<PresidioAnalyzeResult> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    const analyzePromise = Promise.resolve().then(() =>
      this.#runner.analyze(request, controller.signal),
    );
    try {
      return await Promise.race([
        analyzePromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            const timeoutError = new Error('Presidio analysis timed out');
            controller.abort(timeoutError);
            reject(timeoutError);
          }, this.#analyzeTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      if (timedOut) {
        // Prevent late rejections from the cancelled call from surfacing as unhandled rejections.
        void analyzePromise.catch(() => undefined);
        // Mark the instance unavailable until runner.stop() confirms the old work is gone, and
        // start cleanup in the background so the timed-out caller receives its rejection promptly.
        this.#needsReset = true;
        void this.#stopInstance(true).catch((stopErr) => {
          this.#onError?.(stopErr);
          this.#scheduleResetRetryIfIdle();
        });
      }
      throw error;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  async #pump(): Promise<void> {
    try {
      while (this.#queue.length > 0) {
        this.#clearIdleTimer();
        const next = this.#queue.shift();
        if (!next) continue;
        try {
          await this.#ensureRunning();
          const result = await this.#analyzeWithTimeout(next.request);
          next.resolve(result);
        } catch (error) {
          next.reject(error);
        }
      }
    } finally {
      // Clear synchronously before #pump() settles so sequential `await analyze()` continuations
      // never see a stale #pumpPromise and deadlock.
      this.#pumpPromise = null;
      if (
        !this.#shuttingDown
        && (this.#state === 'running' || (this.#needsReset && this.#state !== 'stopping'))
        && this.#queue.length === 0
      ) {
        this.#scheduleIdleStop();
      }
    }
  }

  async #ensureRunning(): Promise<void> {
    while (this.#state !== 'running' || this.#needsReset) {
      if (this.#needsReset) {
        await this.#awaitBoundedStop(true);
        continue;
      }
      if (this.#state === 'starting' && this.#startPromise) {
        await this.#startPromise;
        continue;
      }
      if (this.#state === 'stopping' && this.#stopPromise) {
        // If an ordinary idle stop fails (no analysis timed out), #stopInstance restores state
        // to 'running'; swallow its error here so arriving mail proceeds against the running instance.
        await this.#stopPromise.catch(() => undefined);
        continue;
      }

      // Transition from stopped -> starting in one single-flight promise so
      // concurrent callers or rapid retries can never invoke runner.start() twice.
      this.#state = 'starting';
      const pending = Promise.resolve()
        .then(() => this.#runner.start())
        .then(
          () => {
            this.#state = 'running';
          },
          (error: unknown) => {
            // A failed start may have partially allocated a container before rejecting;
            // require a clean stop() before the next retry can start a fresh instance.
            this.#state = 'stopped';
            this.#needsReset = true;
            throw error;
          },
        )
        .finally(() => {
          this.#startPromise = null;
        });
      this.#startPromise = pending;
      await pending;
    }
  }

  async #awaitBoundedStop(force: boolean): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stopPromise = this.#stopInstance(force);
    try {
      await Promise.race([
        stopPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error('Presidio stop timed out'));
          }, this.#stopTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      // Suppress late rejection from an in-flight stop if the timeout fired first.
      void stopPromise.catch(() => undefined);
      throw error;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  async #stopInstance(force = false): Promise<void> {
    if (this.#state === 'stopped' && !force) return;
    if (this.#state === 'stopping' && this.#stopPromise) {
      await this.#stopPromise;
      return;
    }
    if (this.#state === 'starting' && this.#startPromise) {
      await this.#startPromise.catch(() => undefined);
    }
    if (this.#state !== 'running' && !force) return;

    const prevState = this.#state;
    this.#state = 'stopping';
    const pending = Promise.resolve()
      .then(() => this.#runner.stop())
      .then(
        () => {
          this.#state = 'stopped';
          this.#needsReset = false;
        },
        (error: unknown) => {
          // Container may still be running: restore previous state so we never spawn a second
          // copy. If #needsReset is set (after an analysis timeout or failed start), it stays
          // true so #ensureRunning() will not dispatch another analysis until stop() succeeds.
          this.#state = prevState === 'running' ? 'running' : 'stopped';
          throw error;
        },
      )
      .finally(() => {
        this.#stopPromise = null;
      });
    this.#stopPromise = pending;
    await pending;
  }

  #scheduleResetRetryIfIdle(): void {
    if (!this.#shuttingDown && this.#needsReset && !this.#pumpPromise && this.#queue.length === 0) {
      this.#scheduleIdleStop(Math.max(10, this.#idleTimeoutMs));
    }
  }

  #scheduleIdleStop(delayMs = this.#idleTimeoutMs): void {
    this.#clearIdleTimer();
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (this.#shuttingDown || this.#pumpPromise || this.#queue.length > 0) {
        return;
      }
      void this.#stopInstance(this.#needsReset).catch((error: unknown) => {
        this.#onError?.(error);
        if (
          !this.#shuttingDown
          && (this.#state === 'running' || this.#needsReset)
          && !this.#pumpPromise
          && this.#queue.length === 0
        ) {
          this.#scheduleIdleStop(Math.max(10, this.#idleTimeoutMs));
        }
      });
    }, delayMs);
    this.#idleTimer.unref?.();
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== null) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
  }
}
