import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { Dto, Field, ValidationError, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { flowConnectors, type ConnectorSpec } from '@leyyo/flow-engine';

@Dto()
class SendEmailInput {
  @Field('string')
  to!: string;
  @Field('string')
  subject!: string;
}

@Dto()
class SendEmailOutput {
  @Field('string')
  messageId!: string;
}

const sent: string[] = [];

const sendEmail: ConnectorSpec<SendEmailInput, SendEmailOutput> = {
  fqn: 'velo.notify.SendEmail',
  version: 1,
  kind: 'action',
  input: SendEmailInput,
  output: SendEmailOutput,
  ports: [{ name: 'bounced', kind: 'negative' }],
  secrets: ['MAIL_API_KEY'],
  sideEffects: true,
  look: { icon: 'mail', label: { en: 'Send an email', tr: 'E-posta gönder' } },
  execute: ({ input, secrets, stepKey }) => {
    sent.push(`${input.to} ${secrets['MAIL_API_KEY'] ?? ''} ${stepKey}`);
    return input.to.endsWith('@gone.example')
      ? { port: 'bounced', output: Object.assign(new SendEmailOutput(), { messageId: 'none' }) }
      : { output: Object.assign(new SendEmailOutput(), { messageId: `m-${stepKey}` }) };
  },
};

const call = (input: unknown) => ({
  input,
  secrets: { MAIL_API_KEY: 'k-1', OTHER: 'x' },
  stepKey: 'run-1:node-2',
});

afterEach(() => {
  flowConnectors.$testReset();
  sent.length = 0;
});

describe('attach and describe', () => {
  test('[flow-t70] describe gives the ports, the schemas from the DTOs and the hints', () => {
    flowConnectors.attach(sendEmail);
    const descriptor = flowConnectors.describe().find((d) => d.fqn === 'velo.notify.SendEmail');
    assert.deepEqual(descriptor?.ports, [
      { name: 'default', kind: 'neutral' },
      { name: 'error', kind: 'error' },
      { name: 'bounced', kind: 'negative' },
    ]);
    // A DTO's schema is a 2020-12 document: a reference into its own $defs.
    const defs = descriptor.input?.['$defs'] as Record<string, { properties: object }>;
    const properties = Object.values(defs)[0]?.properties ?? {};
    assert.deepEqual(Object.keys(properties), ['to', 'subject']);
    assert.deepEqual(
      [descriptor.secrets, descriptor.sideEffects, descriptor.look.icon],
      [['MAIL_API_KEY'], true, 'mail'],
    );
  });

  test('[flow-t71] a JSON Schema is given as it is, and a trigger has no error port', () => {
    flowConnectors.attach({
      fqn: 'velo.orders.OrderWebhook',
      version: 1,
      kind: 'trigger',
      output: { type: 'object', properties: { orderId: { type: 'string' } } },
      sideEffects: false,
      listen: () => Promise.resolve(() => Promise.resolve()),
    });
    const descriptor = flowConnectors.describe().find((d) => d.kind === 'trigger');
    assert.deepEqual(descriptor?.ports, [{ name: 'default', kind: 'neutral' }]);
    assert.deepEqual(descriptor.output, {
      type: 'object',
      properties: { orderId: { type: 'string' } },
    });
  });

  test('[flow-t72] the same FQN and version is attached once; a new version is another connector', () => {
    flowConnectors.attach(sendEmail);
    assert.throws(
      () => {
        flowConnectors.attach(sendEmail);
      },
      (e: unknown) => (e as DeveloperError).code === 'leyyo.flow.engine.duplicate-connector',
    );
    flowConnectors.attach({ ...sendEmail, version: 2 });
    assert.ok(flowConnectors.find('velo.notify.SendEmail@2'));
    assert.equal(flowConnectors.find('velo.notify.SendEmail@3'), undefined);
  });

  test('[flow-t73] a wrong FQN, kind, port or missing work is a developer error', () => {
    const invalid = (spec: Partial<ConnectorSpec>) => () => {
      flowConnectors.attach({ ...sendEmail, ...spec } as ConnectorSpec);
    };
    const isInvalid = (e: unknown) =>
      (e as DeveloperError).code === 'leyyo.flow.engine.invalid-connector';
    assert.throws(invalid({ fqn: 'SendEmail' }), isInvalid);
    assert.throws(invalid({ version: 0 }), isInvalid);
    assert.throws(invalid({ kind: 'robot' as never }), isInvalid);
    assert.throws(invalid({ ports: [{ name: 'error' }] }), isInvalid);
    assert.throws(invalid({ ports: [{ name: 'late', kind: 'purple' as never }] }), isInvalid);
    assert.throws(invalid({ kind: 'trigger' }), isInvalid);
  });
});

describe('execute', () => {
  test('[flow-t74] runs with the checked input and its own secrets, leaving by default', async () => {
    flowConnectors.attach(sendEmail);
    const result = await flowConnectors.execute(
      'velo.notify.SendEmail@1',
      call({ to: 'aiko@mail.example', subject: 'Your bike' }),
    );
    assert.deepEqual(
      { port: result.port, output: { ...(result.output as object) } },
      {
        port: 'default',
        output: { messageId: 'm-run-1:node-2' },
      },
    );
    assert.deepEqual(sent, ['aiko@mail.example k-1 run-1:node-2']);
  });

  test('[flow-t75] a connector may leave by its own port', async () => {
    flowConnectors.attach(sendEmail);
    const result = await flowConnectors.execute(
      'velo.notify.SendEmail@1',
      call({ to: 'old@gone.example', subject: 'Your bike' }),
    );
    assert.equal(result.port, 'bounced');
  });

  test('[flow-t76] an input that breaks the DTO is a ValidationError and runs nothing', async () => {
    flowConnectors.attach(sendEmail);
    const error = await testTool.rejectionOf(
      flowConnectors.execute('velo.notify.SendEmail@1', call({ to: 'aiko@mail.example' })),
    );
    assert.ok(error instanceof ValidationError);
    assert.deepEqual(sent, []);
  });

  test('[flow-t77] a missing secret, an unknown connector or port is a developer error', async () => {
    flowConnectors.attach({ ...sendEmail, execute: () => ({ port: 'lost' }) });
    const codeOf = async (work: Promise<unknown>) =>
      ((await testTool.rejectionOf(work)) as DeveloperError).code;
    const input = { to: 'aiko@mail.example', subject: 'Your bike' };
    assert.equal(
      await codeOf(flowConnectors.execute('velo.notify.SendEmail@1', { input, stepKey: 's' })),
      'leyyo.flow.engine.missing-secret',
    );
    assert.equal(
      await codeOf(flowConnectors.execute('velo.notify.SendSms@1', call(input))),
      'leyyo.flow.engine.unknown-connector',
    );
    assert.equal(
      await codeOf(flowConnectors.execute('velo.notify.SendEmail@1', call(input))),
      'leyyo.flow.engine.unknown-port',
    );
  });
});
