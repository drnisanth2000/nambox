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
  /** Maximum queued requests before backpressure rejects new arrivals. Defaults to 100. */
  maxQueueDepth?: number;
  /** Optional hook for background idle-stop errors (never pass mail content). */
  onError?: (error: unknown) => void;
}

interface QueuedRequest {
  request: PresidioAnalyzeRequest;
  resolve: (result: PresidioAnalyzeResult) => void;
  reject: (error: unknown) => void;
}

const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_ANALYZE_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_QUEUE_DEPTH = 100;

export class PresidioQueue {
  readonly #runner: PresidioRunner;
  readonly #idleTimeoutMs: number;
  readonly #analyzeTimeoutMs: number;
  readonly #maxQueueDepth: number;
  readonly #onError: ((error: unknown) => void) | undefined;
  readonly #queue: QueuedRequest[] = [];

  #state: PresidioState = 'stopped';
  #startPromise: Promise<void> | null = null;
  #stopPromise: Promise<void> | null = null;
  #pumpPromise: Promise<void> | null = null;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #shuttingDown = false;

  constructor(runner: PresidioRunner, options: PresidioQueueOptions = {}) {
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) {
      throw new RangeError('idleTimeoutMs must be a non-negative finite number');
    }
    const analyzeTimeoutMs = options.analyzeTimeoutMs ?? DEFAULT_ANALYZE_TIMEOUT_MS;
    if (!Number.isFinite(analyzeTimeoutMs) || analyzeTimeoutMs <= 0) {
      throw new RangeError('analyzeTimeoutMs must be a positive finite number');
    }
    const maxQueueDepth = options.maxQueueDepth ?? DEFAULT_MAX_QUEUE_DEPTH;
    if (!Number.isInteger(maxQueueDepth) || maxQueueDepth <= 0) {
      throw new RangeError('maxQueueDepth must be a positive integer');
    }
    this.#runner = runner;
    this.#idleTimeoutMs = idleTimeoutMs;
    this.#analyzeTimeoutMs = analyzeTimeoutMs;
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
   * Presidio instance if it is running or starting.
   */
  async shutdown(): Promise<void> {
    this.#shuttingDown = true;
    this.#clearIdleTimer();
    if (this.#pumpPromise) {
      await this.#pumpPromise;
    }
    await this.#stopInstance();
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
        // Treat a timed-out call as a wedged instance and stop it before starting the next
        // queued request so two analyses can never overlap inside Presidio.
        await this.#stopInstance().catch((stopErr) => {
          this.#onError?.(stopErr);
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
      if (!this.#shuttingDown && this.#state === 'running' && this.#queue.length === 0) {
        this.#scheduleIdleStop();
      }
    }
  }

  async #ensureRunning(): Promise<void> {
    while (this.#state !== 'running') {
      if (this.#state === 'starting' && this.#startPromise) {
        await this.#startPromise;
        continue;
      }
      if (this.#state === 'stopping' && this.#stopPromise) {
        // If an idle stop fails, #stopInstance restores state to 'running'; swallow its error
        // here so arriving mail proceeds against the still-running Presidio instance.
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
            this.#state = 'stopped';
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

  async #stopInstance(): Promise<void> {
    if (this.#state === 'stopped') return;
    if (this.#state === 'stopping' && this.#stopPromise) {
      await this.#stopPromise;
      return;
    }
    if (this.#state === 'starting' && this.#startPromise) {
      await this.#startPromise.catch(() => undefined);
    }
    if (this.#state !== 'running') return;

    this.#state = 'stopping';
    const pending = Promise.resolve()
      .then(() => this.#runner.stop())
      .then(
        () => {
          this.#state = 'stopped';
        },
        (error: unknown) => {
          // Container may still be running: stay 'running' so the next analyze() never spawns a second copy.
          this.#state = 'running';
          throw error;
        },
      )
      .finally(() => {
        this.#stopPromise = null;
      });
    this.#stopPromise = pending;
    await pending;
  }

  #scheduleIdleStop(): void {
    this.#clearIdleTimer();
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null;
      if (this.#shuttingDown || this.#pumpPromise || this.#queue.length > 0) {
        return;
      }
      void this.#stopInstance().catch((error: unknown) => {
        this.#onError?.(error);
        if (!this.#shuttingDown && this.#state === 'running' && !this.#pumpPromise && this.#queue.length === 0) {
          this.#scheduleIdleStop();
        }
      });
    }, this.#idleTimeoutMs);
    this.#idleTimer.unref?.();
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== null) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
  }
}
