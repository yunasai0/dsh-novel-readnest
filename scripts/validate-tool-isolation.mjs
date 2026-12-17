import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = resolve(process.argv[2] ?? root);
const runtimeRequire = createRequire(resolve(runtime, 'package.json'));
const require = createRequire(runtimeRequire.resolve('@deepseek-ai/dsh-tools'));
const pluginLib = new URL('../lib/', import.meta.url).href;
const hostPeers = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(pluginLib) && specifier.startsWith('@deepseek-ai/')) {
      return next(pathToFileURL(require.resolve(specifier)).href, context);
    }
    return next(specifier, context);
  },
});
const novelPlugin = await import('../lib/agent.mjs');
const load = name => import(pathToFileURL(require.resolve(name)).href);
const { Context } = await load('@deepseek-ai/cordis');
const Prompt = await load('@deepseek-ai/dsh-system-prompt');
const Tools = await load('@deepseek-ai/dsh-tools');
const { createScope, bindScopeParent, scopeTarget } = await load('@deepseek-ai/dsh-scope');
const expected = ['read_current', 'sync_reading', 'read_chapters', 'search_book', 'novel_chapters', 'continue_reading'].sort();
const ctx = new Context();
let foreignCalls = 0, bookCalls = 0;
const scopes = [];
try {
  const SystemPrompt = Prompt.default ?? Prompt.SystemPrompt;
  if (SystemPrompt.inject?.includes('sessionProjections')) {
    const { SessionDataService } = await load('@deepseek-ai/dsh-session-data');
    await ctx.plugin(SessionDataService).await();
    await ctx.plugin((await load('@deepseek-ai/dsh-session-projection')).default).await();
  }
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false }).await();
  await ctx.plugin(Tools.default, {}).await();
  const registry = typeof ctx.tools.setRoot === 'function';
  const batchExecution = registry || typeof ctx.tools.setExecutor === 'function';
  const { ToolStep } = registry ? await load('@deepseek-ai/dsh-tools/pipeline') : {};
  if (registry) await ctx.plugin(await load('@deepseek-ai/dsh-tool-registry-native')).await();
  else if (batchExecution) await ctx.plugin(await load('@deepseek-ai/dsh-tool-executor-native')).await();
  let toolOwner;
  await ctx.inject(['tools', 'systemPrompt'], owner => { toolOwner = owner; }).await();
  const skills = new Map(), changes = new Set();
  const bind = (session, value) => { if (value) skills.set(session, value); else skills.delete(session); for (const listen of changes) listen(session); };
  let images = 0;
  ctx.provide('attachments', { async saveImage({ data, mediaType, name }) {
    assert.equal(data.subarray(1,4).toString(), 'PNG'); images++;
    return { attachmentId: 'a'.repeat(64), mediaType, width: 1, height: 1, bytes: data.length, name };
  } });
  ctx.provide('novelReader', {
    skill: session => skills.get(session),
    onSkillChange: listen => { changes.add(listen); return () => changes.delete(listen); },
    book: () => 'test-book', active: () => undefined, persona: () => undefined, admit: () => undefined, finish() {},
    async query() { bookCalls++; return { status: 'ok', chapters: [] }; },
  });
  const registerForeign = name => ctx.tools.register(Tools.defineTool({ name,
    description: 'UNRELATED_PLUGIN_DESCRIPTION_' + name, parameters: {},
    output: { schema: { type: 'json' }, render: () => [{ type: 'text', text: 'foreign result' }] },
    execute() { foreignCalls++; return {}; },
  }));
  registerForeign('foreign_search'); registerForeign('foreign_terminal');
  registerForeign('subagent'); registerForeign('subagent_fork');
  const identityText = 'HOST_SUBAGENT_IDENTITY';
  ctx.systemPrompt.context({ name: 'subagent:identity', order: 100, required: true, text: identityText });
  const presetKey = {};
  const preset = createScope(toolOwner, presetKey); scopes.push(preset);
  await preset.ctx.plugin(novelPlugin).await();
  const createAgent = async (id, parent, source = 'new') => {
    const agent = { session: { id, seq: 0, eventAt: () => undefined } };
    const scope = createScope(toolOwner, agent); scopes.push(scope); agent.ctx = scope.ctx;
    const binding = parent ? bindScopeParent(agent, parent) : undefined;
    await ctx.serial(scopeTarget(ctx, agent), 'agent/created', { agent, source });
    return { agent, binding };
  };
  const { agent, binding } = await createAgent('novel-session', presetKey);
  const { agent: normal } = await createAgent('ordinary-session');
  const names = scope => (registry ? ctx.tools.getAll(scope) : ctx.tools.schemas(scope)).map(tool => tool.name).sort();
  const verifyCatalog = async subject => {
    assert.deepEqual(names(subject), expected);
    const assembly = await ctx.systemPrompt.assemble({ scope: subject, agent: subject });
    assert.deepEqual(assembly.tools.map(tool => tool.name).sort(), expected);
    assert(!JSON.stringify(assembly).includes('UNRELATED_PLUGIN_DESCRIPTION'));
    assert(!assembly.contexts.some(context => context.name === 'subagent:identity'));
    if (typeof ctx.systemPrompt.refreshContext === 'function') {
      const refreshed = ctx.systemPrompt.refreshContext(assembly, { scope: subject, agent: subject });
      assert(!JSON.stringify(refreshed.contexts).includes(identityText));
    }
    assert(!assembly.tools.some(tool => tool.name === 'run_code'));
  };
  await verifyCatalog(agent);
  assert.deepEqual(names(normal), ['foreign_search', 'foreign_terminal', 'subagent', 'subagent_fork']);
  const ordinaryPrompt = await ctx.systemPrompt.assemble({ scope: normal, agent: normal });
  assert(ordinaryPrompt.contexts.some(context => context.text === identityText));
  registerForeign('late_plugin_tool');
  await verifyCatalog(agent);
  assert(names(normal).includes('late_plugin_tool'));

  let call = 0;
  const invoke = (subject, name, step, args = {}) => batchExecution
    ? ctx.tools.execute({ agent: subject, ...step, signal: AbortSignal.timeout(2000),
      calls: [{ type: 'tool-call', id: 'call-' + ++call, name, arguments: JSON.stringify(args) }] })
    : ctx.tools.execute({ agent: subject, signal: AbortSignal.timeout(2000),
      callId: 'call-' + ++call, name, arguments: args });
  for (const name of ['read_chapter_ids', 'foreign_search', 'foreign_terminal', 'late_plugin_tool', 'run_code', 'subagent', 'subagent_fork']) {
    assert.equal(ctx.tools.get(name, agent), undefined);
    const batch = await invoke(agent, name);
    assert.equal((batchExecution ? batch.results[0].result : batch).isError, true, name);
  }
  assert.equal(foreignCalls, 0);
  await invoke(agent, 'read_current'); assert.equal(bookCalls, 1);
  // Extension-private session registrations can shadow preset registrations.
  // The actual model assembly and dispatch must agree on the provider identity.
  const scopedFixture = name => agent.ctx.tools.register(Tools.defineTool({
    name, description: 'UNRELATED_PLUGIN_DESCRIPTION_test', parameters: {},
    output: { schema: { type: 'json' }, render: () => [] },
    execute() { foreignCalls++; return {}; },
  }));
  const removeExtra = scopedFixture('local_example');
  const removeCollision = scopedFixture('read_current');
  const step = {};
  if (registry) step.toolStep = ToolStep.capture(ctx.tools, agent);
  else if (batchExecution) step.toolSet = await ctx.tools.resolve({ agent, signal: AbortSignal.timeout(2000),
    modelSelection: { provider: 'validation', model: 'validation' } });
  try {
    const assembly = await ctx.systemPrompt.assemble({ scope: agent, agent, ...step });
    assert.deepEqual(assembly.tools.map(tool => tool.name).sort(), expected.filter(name => name !== 'read_current'));
    assert(!JSON.stringify(assembly).includes('UNRELATED_PLUGIN_DESCRIPTION'));
    await invoke(agent, 'local_example', step); await invoke(agent, 'read_current', step);
    assert.equal(bookCalls, 1); assert.equal(foreignCalls, 0);
  } finally {
    step.toolSet?.dispose(); removeCollision(); removeExtra();
  }
  await verifyCatalog(agent);
  await invoke(normal, 'foreign_search'); assert.equal(foreignCalls, 1);
  const { agent: resumed } = await createAgent('resumed-novel-session', presetKey, 'resume');
  await verifyCatalog(resumed);

  // Two readers on the same Host must not share a skill, its instructions or its execution grant.
  let drawings = 0;
  const generator = Tools.defineTool({ name: 'custom_picture_generator', description: 'fixture image generator',
    parameters: {}, output: { schema: { type: 'json' }, render: () => [] }, execute() { drawings++; return {}; } });
  const unregister = ctx.tools.register(generator);
  const skill = { name: 'fixture-image-skill', content: 'SELECTED_SKILL_ONLY', tool: generator };
  bind(agent.session.id, skill);
  const assembly = await ctx.systemPrompt.assemble({ scope: agent, agent });
  assert.deepEqual(assembly.tools.map(t => t.name).sort(), [...expected, generator.name].sort());
  assert.equal(assembly.contexts.find(c => c.name === 'novel-reader-selected-skill')?.text, skill.content);
  await verifyCatalog(resumed);
  assert(!JSON.stringify((await ctx.systemPrompt.assemble({ scope: resumed, agent: resumed })).contexts).includes(skill.content));
  await invoke(agent, generator.name); assert.equal(drawings, 1);
  await invoke(resumed, generator.name); assert.equal(drawings, 1);
  const spoof = scopedFixture(generator.name);
  assert(!(await ctx.systemPrompt.assemble({ scope: agent, agent })).tools.some(t => t.name === generator.name));
  await invoke(agent, generator.name); assert.equal(foreignCalls, 1); spoof();
  unregister();
  const replacement = scopedFixture(generator.name);
  await invoke(agent, generator.name); assert.equal(foreignCalls, 1); replacement();
  bind(agent.session.id, null); await verifyCatalog(agent);

  const dir = await mkdtemp(join(tmpdir(), 'readnest-test-skill-'));
  try {
    const path = join(dir, 'draw.py');
    const prompt = '街边有间书店。\n保留标点：；“open”';
    const program = `import argparse,base64,pathlib\np=argparse.ArgumentParser();p.add_argument('--prompt');p.add_argument('--out-dir');a=p.parse_args()\nassert a.prompt == ${JSON.stringify(prompt)}\n(pathlib.Path(a.out_dir)/'image.png').write_bytes(base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jF1kAAAAASUVORK5CYII='))\n`;
    await writeFile(path, program);
    const id = 'script-' + createHash('sha256').update(path).update('\0').update(program).digest('hex');
    const instructions = '使用读者的语言，自由描述。';
    bind(agent.session.id, { name: 'any-installed-skill', content: instructions, script: { id, path } });
    const scriptName = 'readnest_illustrate';
    const allowed = await ctx.systemPrompt.assemble({ scope: agent, agent });
    assert.deepEqual(allowed.tools.map(t => t.name).sort(), [...expected, scriptName].sort());
    assert.equal(allowed.contexts.find(c => c.name === 'novel-reader-selected-skill')?.text, instructions);
    const batch = await invoke(agent, scriptName, undefined, { prompt });
    const result = batchExecution ? batch.results[0].result : batch;
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal(images, 1);
    assert(result.content.some(p => p.type === 'image' && p.attachment?.attachmentId === 'a'.repeat(64)));
    await invoke(resumed, scriptName, undefined, { prompt: 'fixture ; ok' }); assert.equal(images, 1);
    await writeFile(path, program + '# updated');
    await invoke(agent, scriptName, undefined, { prompt: 'fixture ; ok' }); assert.equal(images, 1);
    bind(agent.session.id, null); await verifyCatalog(agent);
  } finally { await rm(dir, { recursive: true, force: true }); }

  // Changing a blank session to a normal preset must release the novel-only mask.
  binding.rebind({});
  ctx.emit('agent-preset/selected', agent.session.id, 'ordinary');
  assert.deepEqual(names(agent), names(normal));
  await invoke(agent, 'foreign_terminal'); assert.equal(foreignCalls, 2);

  console.log(JSON.stringify({ status: 'passed', runtime, registry, batchExecution, novelTools: expected,
    selectedSkillIsolated: true, dedicatedImageToolVerified: true, scriptImageAttachmentVerified: true,
    externalToolsHidden: true, guessedCallsBlocked: true, lateRegistrationHidden: true,
    resumedSessionIsolated: true, ordinarySessionsUnaffected: true, presetSwitchCleanup: true }));
} finally {
  for (const scope of scopes.reverse()) await scope.dispose();
  await ctx.fiber.dispose();
  hostPeers.deregister();
}
