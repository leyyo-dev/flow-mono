import {
  config,
  deployment,
  DeveloperError,
  developerWarnings,
  type ConfigClass,
} from '@leyyo/core';

/** The name of the store each kind runs on, and the one `get()` answers without a name. */
export const FLOW_STORE_DEFAULT_NAME = 'main';

/** How a store of the flow engine is attached: the exception of a memory store. */
export interface FlowStoreAttachOptions {
  /**
   * Lets a memory store run outside `development` and `test`, with the reason; it loses what it
   * holds when the pod dies, and every pod keeps its own. `FLOW_<KIND>_MEMORY_REASON`
   * (`FLOW_RUNS_MEMORY_REASON`, ...) does the same for every memory store of the kind.
   */
  readonly memory?: { readonly reason: string };
}

/**
 * The stores of one kind of the flow engine (runs, blueprints, tasks, tables) by name. The engine
 * runs on `main`; the application attaches it at start with the setup of a backend
 * (`FlowRunRecords.create().configure({ store: 'main' }).attach()` of `@leyyo/flow-records`).
 * Without an attached `main`, the first call that needs it makes a memory one: a developer warning
 * in `development` and `test`, refused elsewhere without a reason.
 */
export interface FlowStoreRegistry<S, M extends S = S> {
  /** The kind of the stores: `runs`, `blueprints`, `tasks` or `tables`. */
  readonly kind: string;
  /** Whether a `main` store is attached (a memory one made by a call counts). */
  readonly isConfigured: boolean;
  /** The names of the attached stores. */
  readonly names: readonly string[];
  /**
   * Adds a store by name; the setups of the backends call it. Only the application attaches.
   * @throws {DeveloperError} `leyyo.flow.engine.name-taken` for a name attached before,
   * `leyyo.flow.engine.invalid-name` for a name that is not kebab-case.
   */
  attach(name: string, store: S, options?: FlowStoreAttachOptions): S;
  /**
   * Adds a memory store (tests, scripts, one pod), `main` by default; outside `development` and
   * `test` only with `memory: { reason }` or `FLOW_<KIND>_MEMORY_REASON`.
   * @throws {DeveloperError} the errors of `attach`, `leyyo.flow.engine.memory-refused` after the
   * start.
   */
  attachMemory(name?: string, options?: FlowStoreAttachOptions): M;
  /**
   * The store of a name (`main` by default). Without an attached `main`, a memory one is made
   * for it (`attachMemory`).
   * @throws {DeveloperError} `leyyo.flow.engine.unknown-store` for another name never attached;
   * `leyyo.flow.engine.memory-refused` for a memory `main` outside `development` and `test`
   * without a reason: one made by this call is not kept, and one attached before is refused here
   * when no start checked it (a process that never starts `FlowEngineHost`).
   */
  get(name?: string): S;
  /** The store of a name (`main` by default), or `undefined`; makes none. */
  find(name?: string): S | undefined;
  /**
   * Checks the memory store `main` against the environment; `FlowEngineHost` calls it at the
   * start, so a memory store attached before the start is refused there, and one made later is
   * checked when it is made. Without a start, `get` checks it at the first call. Either way it is
   * checked, and logged, once; before the config stage the variable cannot be read and the check
   * waits.
   * @throws {DeveloperError} `leyyo.flow.engine.memory-refused`.
   */
  checkMemory(): void;
  /** Only for tests: forgets the stores and the start. */
  $testReset(): void;
}

/** What a registry of one kind needs to know. */
export interface FlowStoreKind<M, S = M> {
  /** `runs`, `blueprints`, `tasks` or `tables`. */
  readonly kind: string;
  /** What the kind keeps, for the messages: `the runs of flows`. */
  readonly what: string;
  /** Makes a new memory store. */
  readonly memory: () => M;
  /** The config of `FLOW_<KIND>_MEMORY_REASON`. */
  readonly config: ConfigClass<{ readonly reason?: string | undefined }>;
  /** The env key of the reason, for the messages. */
  readonly reasonKey: string;
  /** The setup that attaches a lasting store, for the messages, with `{name}` for the name. */
  readonly setup: string;
  /**
   * Told of a `main` once it is attached (`attach`, `attachMemory`; never the memory one a first
   * call makes), for a kind whose host opens its store. What it throws reaches the caller.
   */
  readonly onAttach?: (store: S) => void;
  /** Told when a test forgets the stores, to forget what `onAttach` began. */
  readonly onReset?: () => void;
}

/** An attached store and how it came. */
interface Attached<S> {
  readonly store: S;
  readonly options: FlowStoreAttachOptions;
  readonly isMemory: boolean;
  /** Whether a memory store passed the check against the environment: checked, and logged, once. */
  isChecked: boolean;
}

const NAME = /^[a-z][a-z0-9-]{0,62}$/;

/** The stores of one kind by name; `docs/stores.md` of leyyo/common-mono. */
export class FlowStoreRegistryImpl<S, M extends S = S> implements FlowStoreRegistry<S, M> {
  private readonly _stores = new Map<string, Attached<S>>();
  /** Set once the start checked the stores: a memory store made since is checked when made. */
  private _isChecked = false;

  constructor(private readonly _kind: FlowStoreKind<M, S>) {}

  get kind(): string {
    return this._kind.kind;
  }

  get isConfigured(): boolean {
    return this._stores.has(FLOW_STORE_DEFAULT_NAME);
  }

  get names(): readonly string[] {
    return [...this._stores.keys()];
  }

  attach(name: string, store: S, options: FlowStoreAttachOptions = {}): S {
    return this._add(name, store, options, false);
  }

  attachMemory(name = FLOW_STORE_DEFAULT_NAME, options: FlowStoreAttachOptions = {}): M {
    const store = this._kind.memory();
    this._add(name, store, options, true);
    return store;
  }

  get(name = FLOW_STORE_DEFAULT_NAME): S {
    const found = this._stores.get(name);
    if (found !== undefined) {
      if (found.isMemory && !found.isChecked && name === FLOW_STORE_DEFAULT_NAME) {
        // A process that never starts `FlowEngineHost` has no start to fail at: the first call
        // that asks for the store checks it.
        this._checkMemory(name, found);
      }
      return found.store;
    }
    if (name !== FLOW_STORE_DEFAULT_NAME) {
      throw new DeveloperError(
        'leyyo.flow.engine.unknown-store',
        `No store ${name} of ${this._kind.what}`,
        {
          kind: this._kind.kind,
          name,
          known: this.names,
          fix: `Attach it at start: ${this._setup(name)}.`,
        },
      );
    }
    // The memory `main` made by its first call: checked before it is kept, so a refused one
    // fails the call that made it and keeps nothing.
    const made: Attached<S> = {
      store: this._kind.memory(),
      options: {},
      isMemory: true,
      isChecked: false,
    };
    this._checkMemory(name, made);
    this._stores.set(name, made);
    return made.store;
  }

  find(name = FLOW_STORE_DEFAULT_NAME): S | undefined {
    return this._stores.get(name)?.store;
  }

  checkMemory(): void {
    this._isChecked = true;
    const attached = this._stores.get(FLOW_STORE_DEFAULT_NAME);
    if (attached?.isMemory === true) {
      this._checkMemory(FLOW_STORE_DEFAULT_NAME, attached);
    }
  }

  $testReset(): void {
    this._stores.clear();
    this._isChecked = false;
    this._kind.onReset?.();
  }

  private _add(name: string, store: S, options: FlowStoreAttachOptions, isMemory: boolean): S {
    if (!NAME.test(name)) {
      throw new DeveloperError(
        'leyyo.flow.engine.invalid-name',
        `The store name ${name} of ${this._kind.what} is not kebab-case`,
        {
          kind: this._kind.kind,
          name,
          fix: "Name it in lowercase kebab-case; the engine runs on 'main'.",
        },
      );
    }
    if (this._stores.has(name)) {
      throw new DeveloperError(
        'leyyo.flow.engine.name-taken',
        `The store ${name} of ${this._kind.what} is attached already`,
        { kind: this._kind.kind, name, fix: 'Attach each store once, with a name of its own.' },
      );
    }
    const attached: Attached<S> = { store, options, isMemory, isChecked: false };
    if (isMemory && this._isChecked && name === FLOW_STORE_DEFAULT_NAME) {
      // Made after the start (a memory `main` made by its first call): checked here, so a refused
      // one fails the call that made it and is never kept.
      this._checkMemory(name, attached);
    }
    this._stores.set(name, attached);
    if (name === FLOW_STORE_DEFAULT_NAME) {
      this._kind.onAttach?.(store);
    }
    return store;
  }

  private _setup(name: string): string {
    return this._kind.setup.replace('{name}', name);
  }

  /**
   * A warning in `development` and `test`, a reason everywhere else. Each store is checked, and
   * logged, once, whichever comes first: the start or the first call that asks for it.
   */
  private _checkMemory(name: string, attached: Attached<S>): void {
    if (attached.isChecked) {
      return;
    }
    const environment = deployment.environment;
    const { kind, what, reasonKey } = this._kind;
    if (environment === 'development' || environment === 'test') {
      developerWarnings.warn(
        'leyyo.flow.engine.memory',
        `The store ${name} of ${what} is in memory`,
        {
          kind,
          name,
          hint: `A memory store keeps ${what} of one pod and loses them when the pod dies; outside development and test it needs a reason.`,
          fix: `Attach a store: ${this._setup(name)}.`,
        },
      );
      attached.isChecked = true;
      return;
    }
    if (!config.isLoaded) {
      // A call before the config stage: the variable cannot be read yet, so the check waits for
      // the start or for the first call after it.
      return;
    }
    // The option first, the variable second; an empty text of one never hides the other.
    const reason = [attached.options.memory?.reason, config.get(this._kind.config).reason].find(
      (i) => typeof i === 'string' && i.trim() !== '',
    );
    if (reason === undefined) {
      throw new DeveloperError(
        'leyyo.flow.engine.memory-refused',
        `The store ${name} of ${what} would be in memory in ${environment}`,
        {
          kind,
          name,
          environment,
          hint: `A memory store loses ${what} when the pod dies, and every pod keeps its own, so it runs outside development and test only with a stated reason.`,
          fix: `For an application that runs one pod, state why memory is fine; one line is enough:\n${reasonKey}='one pod'\n(or attachMemory('${name}', { memory: { reason: 'one pod' } })). With several pods, attach a shared store: ${this._setup(name)}.`,
        },
      );
    }
    developerWarnings.warn(
      'leyyo.flow.engine.memory.exception',
      `The store ${name} of ${what} is in memory in ${environment}`,
      {
        kind,
        name,
        environment,
        reason,
        hint: `The reason is taken as given and cannot be checked. A memory store loses ${what} when the pod dies, and every pod keeps its own.`,
      },
    );
    attached.isChecked = true;
  }
}
