import { DeveloperError, ValidationError } from '@leyyo/core';
import type { BlueprintJson, NodeJson } from '@leyyo/flow-types';
import { blueprintCheck } from './blueprint-check.ts';
import { blueprintGraph } from './blueprint-graph.ts';
import { engineHost } from './engine-host.ts';
import { flowConnectors } from './flow-connectors.ts';
import { jsonSchemas } from './json-schemas.ts';
import { memoryRunStore } from './memory-run-store.ts';
import { mergeRounds } from './merge-rounds.ts';
import type { FlowRun, QueueEntry, RunError, RunStore } from './run-types.ts';
import { runIsolation } from './run-isolation.ts';
import { runWrites } from './run-writes.ts';
import type {
  NodeSample,
  SimulateOptions,
  Simulation,
  SimulationScenario,
  SimulationStep,
} from './simulation-types.ts';
import { stepRunner, type StepOutcome } from './step-runner.ts';

const MAX_STEPS = 1000;
const NO_SAMPLE = 'leyyo.flow.engine.no-sample';
const FLOW_CALL = 'leyyo.flow.engine.FlowCall@1';
/** The port kinds a scenario of failures tries. */
const FAILING = ['negative', 'error'];

/** One simulation: its own store in memory, its trace, its problems, its sample visits. */
interface Sim {
  readonly blueprint: BlueprintJson;
  readonly options: SimulateOptions;
  readonly store: RunStore;
  readonly steps: SimulationStep[];
  readonly problems: string[];
  /** The simulations of called flows, by the step key of their call, for the trace. */
  readonly callees: Map<string, Simulation>;
}

/**
 * Runs a flow without its side effects: a store in memory, samples instead of the nodes with side
 * effects, time that passes at once, secrets never read.
 */
class FlowSimulator {
  async run(blueprint: BlueprintJson, options: SimulateOptions): Promise<Simulation> {
    const starts = blueprintCheck.check(blueprint);
    this._checkScenario(options);
    const sim: Sim = {
      blueprint,
      options,
      store: memoryRunStore(),
      steps: [],
      problems: [],
      callees: new Map(),
    };
    let run = runWrites.create({
      blueprint,
      options,
      id: 'simulation',
      caller: undefined,
      starts,
      lease: { leaseUntil: '9999-12-31T00:00:00.000Z' },
      isolation: runIsolation.capture(),
    });
    await sim.store.insert(run);
    const maxSteps = options.maxSteps ?? MAX_STEPS;
    while (run.status === 'running' && run.steps < maxSteps) {
      run = run.queue.length > 0 ? await this._step(sim, run) : await this._passTime(sim, run);
    }
    const reached = new Set(sim.steps.map((s) => s.node));
    return {
      status: run.status === 'running' ? 'failed' : run.status,
      steps: sim.steps,
      outputs: run.outputs,
      ...(run.error === undefined ? {} : { error: run.error }),
      unreached: blueprint.nodes.map((n) => n.id).filter((id) => !reached.has(id)),
      problems:
        run.status === 'running'
          ? [...sim.problems, `took ${String(maxSteps)} steps`]
          : sim.problems,
    };
  }

  /** Runs the next node: its sample, or the node itself when it has no side effects. */
  private async _step(sim: Sim, run: FlowRun): Promise<FlowRun> {
    const [entry, ...rest] = run.queue;
    const node = sim.blueprint.nodes.find((n) => n.id === entry?.node);
    if (entry === undefined || node === undefined) {
      return run;
    }
    const visit = (run.visits[node.id] ?? 0) + 1;
    const sample = this._sampleOf(sim, node.id, visit);
    const outcome =
      sample === undefined
        ? await this._runNode(sim, { ...run, queue: rest }, { node, visit, entry })
        : await this._outcomeOf(sim, node, sample);
    const next: FlowRun = {
      ...run,
      queue: rest,
      visits: { ...run.visits, [node.id]: visit },
      steps: run.steps + 1,
    };
    const callee = sim.callees.get(`${node.id}:${String(visit)}`);
    sim.steps.push({
      ...this._traceOf(run, { node, visit, isSampled: sample !== undefined }, outcome),
      ...(callee === undefined ? {} : { callee }),
    });
    return runWrites.write(
      {
        save: (written) => sim.store.update(written),
        schedule: () => Promise.resolve(),
        fail: (failed, error) => this._fail(sim, failed, error),
      },
      { run: next, blueprint: sim.blueprint, entry },
      outcome,
    );
  }

  /** A node without a sample: run when it has no side effects, else a problem and a failure. */
  private async _runNode(
    sim: Sim,
    run: FlowRun,
    at: { readonly node: NodeJson; readonly visit: number; readonly entry: QueueEntry },
  ): Promise<StepOutcome> {
    const { node } = at;
    if (node.connector === FLOW_CALL) {
      const called = await this._call(sim, run, at);
      if (called !== undefined) {
        return called;
      }
    }
    const spec = flowConnectors.find(node.connector);
    const example = this._exampleOf(node.connector);
    if (spec?.sideEffects === true && spec.kind !== 'trigger') {
      if (example !== undefined) {
        return { port: 'default', output: example, isHeld: false };
      }
      sim.problems.push(`the node ${node.id} has side effects and no sample`);
      return {
        error: { name: NO_SAMPLE, message: `The node ${node.id} has no sample`, node: node.id },
        isDeveloper: true,
      };
    }
    return stepRunner.run(run, {
      node,
      visit: at.visit,
      entering: blueprintGraph.entering(sim.blueprint, node.id, run),
      entry: at.entry,
      // Secrets are never read in a simulation; a placeholder stands in their place.
      secrets: (key) => `<secret:${key}>`,
    });
  }

  /**
   * A `FlowCall` without a sample of its own whose callee has samples (`callees`): the callee is
   * simulated with them, its outputs leave by `default`, its failure by `error`.
   */
  private async _call(
    sim: Sim,
    run: FlowRun,
    at: { readonly node: NodeJson; readonly visit: number },
  ): Promise<StepOutcome | undefined> {
    const scope = { ...run.outputs, $input: run.input, $ctx: run.ctx, $settings: run.settings };
    const input = stepRunner.inputOf(at.node, scope) as { flow?: unknown; input?: unknown };
    const ref = typeof input.flow === 'string' ? input.flow : '';
    const options = sim.options.callees?.[ref];
    if (options === undefined) {
      return undefined;
    }
    const blueprint = await engineHost.get().blueprints().find(ref);
    if (blueprint === undefined) {
      sim.problems.push(`the flow ${ref}, which ${at.node.id} calls, is not kept`);
      return undefined;
    }
    const callee = await this.run(blueprint, {
      ...options,
      input: input.input ?? null,
      ctx: run.ctx,
      settings: run.settings,
    });
    sim.callees.set(`${at.node.id}:${String(at.visit)}`, callee);
    sim.problems.push(...callee.problems.map((p) => `in ${ref}: ${p}`));
    if (callee.status === 'completed') {
      return { port: 'default', output: callee.outputs, isHeld: false };
    }
    if (callee.error === undefined) {
      // A callee that waits for a signal no sample answers: a gap of the samples, not a failure
      // of the flow, so it takes no error edge.
      return {
        error: {
          name: NO_SAMPLE,
          message: `The flow ${ref} did not end: ${callee.status}`,
          node: at.node.id,
        },
        isDeveloper: true,
      };
    }
    return { error: { ...callee.error, node: at.node.id }, isDeveloper: false };
  }

  /**
   * The scenarios that try every failure the samples give: one per sample that leaves by a port
   * of a negative or error kind, or fails.
   */
  scenarios(
    blueprint: BlueprintJson,
    samples: NonNullable<SimulateOptions['samples']>,
  ): SimulationScenario[] {
    const scenarios: SimulationScenario[] = [];
    for (const node of blueprint.nodes) {
      for (const [name, sample] of Object.entries(samples[node.id] ?? {})) {
        const first = (Array.isArray(sample) ? sample[0] : sample) as NodeSample | undefined;
        const port = first?.error === undefined ? (first?.port ?? 'default') : 'error';
        const kind = flowConnectors.portKindOf(node.connector, port, node.ports ?? []);
        if (FAILING.includes(kind)) {
          scenarios.push({ name: `${node.id}:${name}`, scenario: { [node.id]: name } });
        }
      }
    }
    return scenarios;
  }

  /** No step left: a wait with a time passes at once; a wait for a signal stays unanswered. */
  private async _passTime(sim: Sim, run: FlowRun): Promise<FlowRun> {
    if (run.waits.length === 0) {
      const problem = mergeRounds.problemOf(run, sim.blueprint);
      if (problem !== undefined) {
        return this._fail(sim, run, problem);
      }
      return sim.store.update({ ...runWrites.unleased(run), status: 'completed' });
    }
    const timed = run.waits.filter((w) => w.until !== undefined);
    if (timed.length === 0) {
      for (const wait of run.waits) {
        sim.problems.push(`the node ${wait.node} waits for a signal that no sample answers`);
      }
      return sim.store.update({ ...runWrites.unleased(run), status: 'waiting' });
    }
    let { outputs, queue } = run;
    for (const wait of timed) {
      outputs = { ...outputs, [wait.node]: null };
      queue = [
        ...queue,
        ...blueprintGraph.targets(sim.blueprint, wait.node, wait.onTime, wait.rounds),
      ];
    }
    return sim.store.update({
      ...run,
      outputs,
      queue,
      waits: run.waits.filter((w) => !timed.includes(w)),
    });
  }

  /** A sample as a step's outcome, its output checked against the connector's schema. */
  private async _outcomeOf(sim: Sim, node: NodeJson, sample: NodeSample): Promise<StepOutcome> {
    if (sample.error !== undefined) {
      return {
        error: { name: sample.error.name, message: sample.error.message ?? '', node: node.id },
        isDeveloper: false,
      };
    }
    const port = sample.port ?? 'default';
    const ports = [
      'default',
      ...(flowConnectors.find(node.connector)?.ports ?? []).map((p) => p.name),
      ...(node.ports ?? []).map((p) => p.name),
    ];
    if (!ports.includes(port)) {
      sim.problems.push(`the sample of ${node.id} leaves by ${port}, which the node does not have`);
    }
    const schema = flowConnectors
      .describe()
      .find((d) => `${d.fqn}@${String(d.version)}` === node.connector)?.output;
    if (schema !== undefined && sample.output !== undefined) {
      try {
        await jsonSchemas.check(schema, sample.output);
      } catch (e) {
        if (!(e instanceof ValidationError)) {
          throw e;
        }
        sim.problems.push(`the sample of ${node.id} does not fit its output schema`);
      }
    }
    return { port, output: sample.output ?? null, isHeld: false };
  }

  /** Every node of the scenario has the sample it names, reached or not. */
  private _checkScenario(options: SimulateOptions): void {
    for (const [nodeId, name] of Object.entries(options.scenario ?? {})) {
      if (options.samples?.[nodeId]?.[name] === undefined) {
        throw new DeveloperError(
          'leyyo.flow.engine.unknown-sample',
          `The node ${nodeId} has no sample ${name}`,
          { node: nodeId, sample: name },
        );
      }
    }
  }

  /** The sample of a node for a visit: the scenario's, else its first; a list one per visit. */
  private _sampleOf(sim: Sim, nodeId: string, visit: number): NodeSample | undefined {
    const named = sim.options.samples?.[nodeId];
    if (named === undefined) {
      return undefined;
    }
    // The scenario was checked first: a name it gives is a sample of the node.
    const name = sim.options.scenario?.[nodeId] ?? Object.keys(named)[0];
    const sample = name === undefined ? undefined : named[name];
    if (Array.isArray(sample)) {
      const list = sample as readonly NodeSample[];
      return list[Math.min(visit, list.length) - 1];
    }
    return sample as NodeSample | undefined;
  }

  /** The first example of a connector's output schema, for a node with side effects. */
  private _exampleOf(ref: string): unknown {
    const output = flowConnectors
      .describe()
      .find((d) => `${d.fqn}@${String(d.version)}` === ref)?.output;
    const examples = output?.['examples'];
    return Array.isArray(examples) ? (examples[0] as unknown) : undefined;
  }

  private _traceOf(
    run: FlowRun,
    at: { readonly node: NodeJson; readonly visit: number; readonly isSampled: boolean },
    outcome: StepOutcome,
  ): SimulationStep {
    const { node, visit, isSampled } = at;
    return {
      node: node.id,
      visit,
      isSampled,
      ...(isSampled ? {} : this._inputOf(run, node)),
      ...('error' in outcome
        ? { error: outcome.error }
        : outcome.wait === undefined
          ? { port: outcome.port, output: outcome.output }
          : { isWaiting: true }),
      ...('error' in outcome || outcome.state === undefined ? {} : { state: outcome.state }),
    };
  }

  /** The input of a node with its references filled; none when they cannot be (its step failed). */
  private _inputOf(run: FlowRun, node: NodeJson): { input?: unknown } {
    const scope = { ...run.outputs, $input: run.input, $ctx: run.ctx, $settings: run.settings };
    try {
      return { input: stepRunner.inputOf(node, scope) };
    } catch {
      return {};
    }
  }

  private _fail(sim: Sim, run: FlowRun, error: RunError): Promise<FlowRun> {
    return sim.store.update({
      ...runWrites.unleased(run),
      waits: [],
      queue: [],
      status: 'failed',
      error,
    });
  }
}

/** The one simulator of the package; never exported from it. */
export const flowSimulator = new FlowSimulator();
