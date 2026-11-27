import type { MachineDocs } from './internal.types.ts';
import type { IsStateOptions, MachineOfField } from './types.ts';

/** A machine of this package, which writes itself for a document without throwing. */
interface DocWriter {
  toDocJson(): Record<string, unknown>;
}

const isDocWriter = (machine: object): machine is DocWriter =>
  typeof (machine as Partial<DocWriter>).toDocJson === 'function';

class MachineDocsImpl implements MachineDocs {
  of(machine: MachineOfField): Record<string, unknown> {
    if (isDocWriter(machine)) {
      return machine.toDocJson();
    }
    const json: Record<string, unknown> = { ...machine.toJSON() };
    delete json['name'];
    return json;
  }

  resolve(options: IsStateOptions): MachineOfField {
    return typeof options === 'function' ? options() : options;
  }
}

/** The JSON of machines for the API documents; inside this package only. */
export const machineDocs: MachineDocs = new MachineDocsImpl();
