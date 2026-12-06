const test = require('node:test');
const assert = require('node:assert/strict');

test('a retired Groq model falls back and the health probe uses the working model', async t => {
  const previous = { key: process.env.GROQ_API_KEYS, model: process.env.GROQ_MODEL };
  process.env.GROQ_API_KEYS = 'test-key';
  process.env.GROQ_MODEL = 'retired-model';
  t.after(() => {
    if (previous.key === undefined) delete process.env.GROQ_API_KEYS;
    else process.env.GROQ_API_KEYS = previous.key;
    if (previous.model === undefined) delete process.env.GROQ_MODEL;
    else process.env.GROQ_MODEL = previous.model;
  });
  const calls = [];
  t.mock.method(global, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body.model);
    if (body.model === 'retired-model') {
      return Response.json({ error: { code: 'model_not_found' } }, { status: 404 });
    }
    assert.equal(body.include_reasoning, false);
    return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
  });

  const { askJson, getStatus } = require('./groq');
  assert.deepEqual(await askJson([{ role: 'user', content: 'Return JSON' }]), { ok: true });
  const status = await getStatus();
  assert.equal(status.available, true);
  assert.equal(status.model, 'openai/gpt-oss-120b');
  assert.deepEqual(calls, ['retired-model', 'openai/gpt-oss-120b', 'openai/gpt-oss-120b']);
});
