const test = require('node:test');
const assert = require('node:assert/strict');
const { parseFormCommand, repairClosedFormMessage } = require('./formcontrol');

test('form command parser supports a silent close without changing normal close', () => {
  assert.deepEqual(parseFormCommand('!closeform'), {
    command: 'closeform',
    silent: false,
  });
  assert.deepEqual(parseFormCommand(' !CLOSEFORM silent '), {
    command: 'closeform',
    silent: true,
  });
  assert.deepEqual(parseFormCommand('!closeform --silent'), {
    command: 'closeform',
    silent: true,
  });
});

test('form command parser rejects unknown close arguments', () => {
  assert.equal(parseFormCommand('!closeform now'), null);
  assert.equal(parseFormCommand('!openform silent'), null);
  assert.equal(parseFormCommand('hello'), null);
});

test('optional closed-screen message repairs retry without reopening the form', async () => {
  const delays = [];
  let calls = 0;
  const result = await repairClosedFormMessage({ guildId: '1' }, {
    delays: [10, 20, 30],
    wait: async delay => { delays.push(delay); },
    call: async () => ++calls < 3
      ? { accepting: false, messageUpdated: false, warning: 'temporary Google form error' }
      : { accepting: false, messageUpdated: true },
  });
  assert.deepEqual(result, { repaired: true, attempts: 3 });
  assert.deepEqual(delays, [10, 20, 30]);
  assert.equal(calls, 3);
});

test('closed-screen repair remains bounded when Google keeps rejecting optional text', async () => {
  const result = await repairClosedFormMessage({ guildId: '1' }, {
    delays: [0, 0],
    wait: async () => {},
    call: async () => { throw new Error('Invalid data updating form'); },
  });
  assert.equal(result.repaired, false);
  assert.equal(result.attempts, 2);
  assert.match(result.error, /Invalid data updating form/);
});
