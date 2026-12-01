import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, copyFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { Bridge, resolveTarget, delay, exists, profilePID, processAlive } from '../scripts/lib/host.mjs';

const launcher = process.env.GOLAND_OPS_LIVE_IDE;
const sdk = process.env.GOLAND_OPS_LIVE_SDK;
const license = process.env.GOLAND_OPS_LIVE_LICENSE;
const enabled = !!(launcher && sdk && license && process.platform === 'win32');

// This is an opt-in functional test of the real IDE protocol and persistent effects.
// It creates a separate profile, project and processes. It never opens a business project.
test('real isolated IDE: configuration, Run, diagnostics, logs and Debug', { skip: !enabled, timeout: 480000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'goland-ops-live-'));
  const project = path.join(root, 'project');
  const profile = path.join(root, 'config');
  const data = path.join(root, 'state');
  const results = [];
  let target;
  let bridge;
  let failure;
  async function fixtureScript(body, name, anyModality = true) {
    const script = path.join(root, name + '.groovy');
    const profileLiteral = normalized(profile).replaceAll("'", "\\'");
    await writeFile(script, "import com.intellij.openapi.application.*\nif(new File(PathManager.configPath).canonicalPath==new File('" + profileLiteral + "').canonicalPath)ApplicationManager.getApplication().invokeLater({" + body + "} as Runnable" + (anyModality ? ',ModalityState.any()' : '') + ")\n");
    const child = spawn(launcher, ['ideScript', script], { env: target.env, windowsHide: true, stdio: 'ignore' });
    child.on('error', () => {});
    await delay(1500);
  }
  const xml = s => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  const normalized = p => p.replaceAll('\\', '/');
  async function command(operation, args = {}, expected = 'ok', timeout = 20000) {
    let result = await bridge.send(operation, args, { timeout });
    for (let retry = 0; result.code === 'IDE_MODAL_DIALOG' && retry < 4; retry++) {
      await dismissFixtureIntro();
      result = await bridge.send(operation, args, { timeout });
    }
    results.push({ operation, result });
    console.log(operation + ': ' + result.outcome + ' ' + (result.code || ''));
    if (expected) assert.equal(result.outcome, expected, JSON.stringify(result));
    return result;
  }
  async function dismissFixtureIntro() {
    await fixtureScript("def observations=[];java.awt.Window.windows.findAll{it.visible && it instanceof javax.swing.JDialog}.each{d->def texts=[];def visit;visit={c->if((c instanceof javax.swing.JLabel || c instanceof javax.swing.AbstractButton) && c.text)texts.add(c.text);if(c instanceof java.awt.Container)c.components.each{visit(it)}};visit(d);observations.add([title:d.title,text:texts.take(20)]);if(texts.any{it.contains('GoLand Goes AI')||it.contains('Meet the Islands Theme')})d.dispose()};new File('" + normalized(path.join(root, 'fixture-dialogs.txt')).replaceAll("'", "\\'") + "').text=observations.inspect()", 'dismiss-fixture-ai');
  }
  const config = (name, args, file = 'main.go') => '<component name="ProjectRunConfigurationManager"><configuration default="false" name="' + xml(name) + '" type="GoApplicationRunConfiguration" factoryName="Go Application"><module name="probe"/><working_directory value="$PROJECT_DIR$"/><parameters value="' + xml(args) + '"/><envs><env name="GOTOOLCHAIN" value="local"/><env name="TEST_TOKEN" value="must-not-appear-in-output"/></envs><kind value="FILE"/><filePath value="$PROJECT_DIR$/' + file + '"/><directory value="$PROJECT_DIR$"/><method v="2"><option name="RunConfigurationTask" enabled="false" run_configuration_name="DoNotRun" run_configuration_type="GoApplicationRunConfiguration"/></method></configuration></component>';
  try {
    for (const folder of ['config/options', 'system', 'plugins', 'logs', 'project/.idea/runConfigurations', 'state'])
      await mkdir(path.join(root, folder), { recursive: true });
    await copyFile(license, path.join(profile, 'goland.key'));
    await writeFile(path.join(profile, 'options/go.sdk.xml'), '<application><component name="GoSdkList"><sdk-url><set><option value="file://' + xml(normalized(sdk)) + '"/></set></sdk-url></component></application>');
    await writeFile(path.join(profile, 'options/ide.general.xml'), '<application><component name="GeneralSettings"><option name="reopenLastProject" value="false"/></component></application>');
    const properties = path.join(root, 'idea.properties');
    await writeFile(properties, ['config', 'system', 'plugins', 'log'].map(k => 'idea.' + k + '.path=' + normalized(path.join(root, k === 'log' ? 'logs' : k))).join('\n'));
    const vmOptions = path.join(root, 'vmoptions');
    const originalVM = await readFile(path.join(path.dirname(launcher), 'goland64.exe.vmoptions'), 'utf8');
    await writeFile(vmOptions, originalVM + '\n-Djb.consents.confirmation.enabled=false\n-Didea.initially.ask.config=false\n-Didea.trust.all.projects=true\n');
    await writeFile(path.join(project, 'go.mod'), 'module goland-ops-live\n\ngo 1.25\n');
    const program = [
      'package main',
      'import ("fmt";"os";"time")',
      'func compute(input int) int {',
      ' before := input + 7',
      ' result := double(before) // BREAK',
      ' fmt.Println("COMPUTED", result) // AFTER',
      ' return result',
      '}',
      'func double(input int) int {',
      ' if len(os.Args)>3 {',
      '  deadline := time.Now().Add(90*time.Second)',
      '  for { if _,e:=os.Stat(os.Args[3]);e==nil { break }; if time.Now().After(deadline) { return -1 }; time.Sleep(50*time.Millisecond) }',
      ' }',
      ' return input*2',
      '}',
      'func main() {',
      ' fmt.Printf("READY pid=%d\\n", os.Getpid())',
      ' fmt.Println("TOKEN", os.Getenv("TEST_TOKEN"))',
      ' deadline := time.Now().Add(180*time.Second)',
      ' for {',
      '  if len(os.Args)>1 && os.Args[1]=="debug" { if _,e:=os.Stat(os.Args[2]); e==nil { break } }',
      '  if time.Now().After(deadline) { return }; time.Sleep(50*time.Millisecond)',
      ' }',
      ' fmt.Println("DONE", compute(5))',
      '}',
    ].join('\n');
    await writeFile(path.join(project, 'main.go'), program);
    await writeFile(path.join(project, 'broken.go'), 'package main\nfunc main() { this is not valid go }\n');
    await writeFile(path.join(project, '.idea/modules.xml'), '<project version="4"><component name="ProjectModuleManager"><modules><module fileurl="file://$PROJECT_DIR$/.idea/probe.iml" filepath="$PROJECT_DIR$/.idea/probe.iml"/></modules></component></project>');
    await writeFile(path.join(project, '.idea/probe.iml'), '<module type="WEB_MODULE" version="4"><component name="Go" enabled="true"/><component name="GoModuleSettings" enabled="true"/><component name="NewModuleRootManager"><content url="file://$MODULE_DIR$"/><orderEntry type="inheritedJdk"/><orderEntry type="sourceFolder" forTests="false"/></component></module>');
    await writeFile(path.join(project, '.idea/workspace.xml'), '<project version="4"><component name="GOROOT" url="file://' + xml(normalized(sdk)) + '"/></project>');
    await writeFile(path.join(project, '.idea/runConfigurations/run.xml'), config('Probe Run', 'run'));
    await writeFile(path.join(project, 'stepgate'), 'ready');
    await writeFile(path.join(project, '.idea/runConfigurations/debug.xml'), config('Probe Debug', 'debug "' + normalized(path.join(project, 'trigger')) + '" "' + normalized(path.join(project, 'stepgate')) + '"'));
    await writeFile(path.join(project, '.idea/runConfigurations/bad.xml'), config('Probe Bad', '', 'broken.go'));
    target = await resolveTarget({ ide: launcher, profile, project, dataDir: data, properties, vmOptions });
    bridge = new Bridge(target, { timeout: 30000 });
    let opened = await bridge.ensureProject();
    for (let setupWait = 0; opened.code === 'IDE_MODAL_DIALOG' && setupWait < 15; setupWait++) {
      // Only fixture setup dismisses the optional AI advertisement, without accepting terms.
      // Production code deliberately reports blockers instead of manipulating dialogs.
      await dismissFixtureIntro();
      opened = await bridge.send('project.probe');
    }
    results.push({ operation: 'project.ensure', result: opened });
    assert.equal(opened.outcome, 'ok', JSON.stringify(opened));
    for (let i = 0; i < 120; i++) {
      const probe = await command('project.probe');
      if (!probe.project.indexing) break;
      await delay(500);
    }
    await command('doctor');
    const inspected = await command('config.show', { config: 'Probe Run' });
    assert.ok(!JSON.stringify(inspected).includes('must-not-appear-in-output'));
    assert.equal(inspected.configuration.storage.shared, true);
    assert.ok(inspected.configuration.beforeRun.some(task => task.provider === 'RunConfigurationTask' && task.enabled === false));
    await command('config.check', { config: 'Probe Run' });
    // Keep a real launch unobserved after processStarted to reproduce a caller
    // disappearing before terminal receipt. Only the isolated fixture alters ticks.
    const fixtureProjectPath = normalized(project).replaceAll("'", "\\'");
    const fixtureRegistry = "def p=com.intellij.openapi.project.ProjectManager.getInstance().openProjects.find{it.basePath && java.nio.file.Files.isSameFile(new File(it.basePath).toPath(),new File('" + fixtureProjectPath + "').toPath())};assert p!=null;def key=com.intellij.openapi.util.Key.findKeyByName('yjx.goland.ops.v1');def registry=ApplicationManager.getApplication().getUserData(key);";
    const replayMarker = path.join(root, 'unexpected-replay');
    const markerLiteral = normalized(replayMarker).replaceAll("'", "\\'");
    let injectionNumber = 0;
    async function confirmedFixture(body, name) {
      const receipt = path.join(root, 'injection-' + (++injectionNumber));
      const receiptLiteral = normalized(receipt).replaceAll("'", "\\'");
      await fixtureScript("try {" + body + ";new File('" + receiptLiteral + "').text='ok'} catch(Throwable t){new File('" + receiptLiteral + "').text=t.toString()}", name, false);
      for (let i = 0; i < 100 && !await exists(receipt); i++) await delay(100);
      assert.equal(await readFile(receipt, 'utf8'), 'ok', name);
    }
    async function unobservedLaunch() {
      await confirmedFixture(fixtureRegistry + "def c=p.messageBus.connect();c.subscribe(com.intellij.execution.ExecutionManager.EXECUTION_TOPIC,[processStarted:{String executorId,env,h->if(env.runProfile.name=='Probe Run'){def r=registry.requests.values().find{!it.done && it.environment?.is(env)};assert r!=null;r.tick=null;c.disconnect()}}] as com.intellij.execution.ExecutionListener)", 'drop-launch-observer');
      const lost = await command('run.start', { config: 'Probe Run' }, 'unknown', 12000);
      const status = await command('run.status', { config: 'Probe Run' });
      assert.ok(status.pending.some(r => r.requestId === lost.requestId));
      assert.ok(status.sessions.some(s => s.state === 'running'));
      return { requestId: lost.requestId, session: status.sessions.find(s => s.state === 'running').session };
    }
    async function poisonAndTerminate(lost) {
      const terminated = path.join(root, 'terminated-' + lost.requestId);
      const terminatedLiteral = normalized(terminated).replaceAll("'", "\\'");
      await confirmedFixture(fixtureRegistry + "def r=registry.requests['" + lost.requestId + "'];assert !r.done;assert !r.handler.processTerminated;r.tick={new File('" + markerLiteral + "').text='tick replayed'};r.reconcile={new File('" + markerLiteral + "').text='reconcile replayed'};r.handler.addProcessListener([processTerminated:{e->new File('" + terminatedLiteral + "').text='ended'}] as com.intellij.execution.process.ProcessListener);r.handler.destroyProcess()", 'terminate-unobserved-launch');
      for (let i = 0; i < 100 && !await exists(terminated); i++) await delay(100);
      assert.equal(await readFile(terminated, 'utf8'), 'ended');
      await delay(600); // Retain the production observer's console-flush grace.
    }
    async function busyUpdate(requestId) {
      const busy = await command('config.update', { config: 'Probe Run', revision: inspected.configuration.revision, patch: { programArguments: 'MUST_NOT_APPLY' } }, 'failed');
      assert.equal(busy.code, 'BUSY');
      assert.ok(busy.message.includes(requestId));
    }
    const lost = await unobservedLaunch();
    // A timed-out but running launch is still occupied, even after status reads.
    await busyUpdate(lost.requestId);
    await poisonAndTerminate(lost);
    // The acquire path must settle the exact prior launch before a new dispatch,
    // without first using attempt.show or run.status to advance that request.
    let recovered;
    for (let i = 0; i < 20; i++) {
      recovered = await command('run.start', { config: 'Probe Run' }, null, 30000);
      if (recovered.outcome !== 'failed' || recovered.code !== 'BUSY') break;
      await delay(250); // Only a confirmed pre-dispatch BUSY rejection is retryable.
    }
    if (recovered.outcome !== 'ok') {
      const diagnostic = path.join(root, 'terminal-observer.txt');
      const diagnosticLiteral = normalized(diagnostic).replaceAll("'", "\\'");
      await confirmedFixture(fixtureRegistry + "def r=registry.requests['" + lost.requestId + "'];def s=com.intellij.execution.RunManager.getInstance(p).allSettings.find{it.name=='Probe Run'};new File('" + diagnosticLiteral + "').text=[done:r.done,advancing:r.advancing,phase:r.phase,terminated:r.handler?.processTerminated,error:r.observerError,observer:r.settleTerminal!=null,profileMatch:r.profile==PathManager.configPath,projectMatch:r.project==p.basePath,configurationMatch:r.environment?.runProfile?.is(s.configuration),busyKey:r.busyKey].toString()", 'capture-terminal-observer');
      console.log(await readFile(diagnostic, 'utf8'));
    }
    assert.equal(recovered.outcome, 'ok', JSON.stringify(recovered));
    assert.notEqual(recovered.session, lost.session);
    const original = await command('attempt.show', { request: lost.requestId });
    assert.equal(original.attempt.result.code, 'PROCESS_EXITED');
    assert.equal(original.attempt.result.requestId, lost.requestId);
    assert.equal(await exists(replayMarker), false);
    await command('run.stop', { session: recovered.session });

    const statusLost = await unobservedLaunch();
    await poisonAndTerminate(statusLost);
    // A real process has exited, but without its retained handler there is no
    // trusted terminal proof. Time and the absence of an active session do not suffice.
    await confirmedFixture(fixtureRegistry + "def r=registry.requests['" + statusLost.requestId + "'];r.fixtureHandler=r.handler;r.handler=null;r.phase='starting'", 'hide-terminal-evidence');
    assert.ok((await command('run.status')).pending.some(r => r.requestId === statusLost.requestId));
    await busyUpdate(statusLost.requestId);
    await confirmedFixture(fixtureRegistry + "def r=registry.requests['" + statusLost.requestId + "'];r.handler=r.fixtureHandler;r.remove('fixtureHandler');r.phase='terminated'", 'restore-terminal-evidence');
    // Identity mismatches retain the lock, even for a terminated process.
    await confirmedFixture(fixtureRegistry + "registry.requests['" + statusLost.requestId + "'].profile=p.basePath", 'mismatch-old-profile');
    await busyUpdate(statusLost.requestId);
    const mismatched = await command('run.status');
    assert.ok(mismatched.pending.some(r => r.requestId === statusLost.requestId));
    await confirmedFixture(fixtureRegistry + "registry.requests['" + statusLost.requestId + "'].profile=PathManager.configPath;registry.requests['" + statusLost.requestId + "'].project=PathManager.configPath", 'mismatch-old-project');
    await busyUpdate(statusLost.requestId);
    await confirmedFixture(fixtureRegistry + "registry.requests['" + statusLost.requestId + "'].project=p.basePath", 'restore-old-target');
    const settled = await command('run.status');
    assert.ok(!settled.pending.some(r => r.requestId === statusLost.requestId));
    assert.equal((await command('attempt.show', { request: statusLost.requestId })).attempt.result.code, 'PROCESS_EXITED');
    assert.equal(await exists(replayMarker), false);

    // A restart still waiting to stop has no safe launch-terminal observer.
    // Neither an expired deadline nor arbitrary tick/reconcile is release proof.
    const unresolvedId = '11111111-1111-4111-8111-111111111111';
    await confirmedFixture(fixtureRegistry + "def s=com.intellij.execution.RunManager.getInstance(p).allSettings.find{it.name=='Probe Run'};def k=p.basePath+'\\n'+s.uniqueID;def r=[id:'" + unresolvedId + "',operation:'run.restart',profile:PathManager.configPath,project:p.basePath,busyKey:k,deadline:0,done:false,phase:'stopping',tick:{new File('" + markerLiteral + "').text='restart replayed'},reconcile:{new File('" + markerLiteral + "').text='reconcile replayed'}];registry.busy[k]=r", 'unresolved-restart');
    await busyUpdate(unresolvedId);
    assert.ok((await command('run.status')).pending.some(r => r.requestId === unresolvedId));
    assert.equal(await exists(replayMarker), false);
    await confirmedFixture(fixtureRegistry + "registry.busy.entrySet().removeIf{it.value.id=='" + unresolvedId + "'}", 'remove-restart-fixture');
    if (process.env.GOLAND_OPS_LIVE_FOCUS === 'terminal-recovery') return;
    const clone = await command('config.clone', { config: 'Probe Run', name: 'Probe Copy', patch: { programArguments: 'run' } });
    assert.equal(clone.configuration.storage.shared, false);
    assert.deepEqual(clone.configuration.beforeRun, inspected.configuration.beforeRun);
    const update = await command('config.update', { config: 'Probe Copy', revision: clone.configuration.revision, patch: { goToolArguments: '', environment: { CUSTOM: 'value' } } });
    assert.equal(update.configuration.name, 'Probe Copy');
    assert.ok('CUSTOM' in update.configuration.environment);
    const removed = await command('config.update', { config: 'Probe Copy', revision: update.configuration.revision, patch: { environment: { KEPT: 'value' }, removeEnvironment: ['CUSTOM'] } });
    assert.ok(!('CUSTOM' in removed.configuration.environment), 'removeEnvironment must delete the key, not only report ok');
    assert.ok('KEPT' in removed.configuration.environment);
    assert.ok(!('CUSTOM' in (await command('config.show', { config: 'Probe Copy' })).configuration.environment));
    await command('config.update', { config: 'Probe Copy', revision: 'stale', patch: { programArguments: 'wrong' } }, 'failed');
    await command('config.clone', { config: 'Probe Run', name: 'Probe Copy' }, 'failed');
    const freshShared = await command('config.show', { config: 'Probe Run' });
    const shared = await command('config.update', { config: 'Probe Run', revision: freshShared.configuration.revision, patch: { goToolArguments: '' } });
    assert.equal(shared.configuration.storage.shared, true);
    let started = await command('run.start', { config: 'Probe Run' }, null, 20000);
    if (started.outcome !== 'ok') {
      await command('attempt.show', { request: started.requestId }, null);
      await command('doctor', {}, null);
      await dismissFixtureIntro();
      for (let i = 0; i < 20 && started.outcome === 'unknown'; i++) {
        await delay(200);
        started = await bridge.send('run.start', { config: 'Probe Run' }, { id: started.requestId });
      }
      assert.equal(started.outcome, 'ok', JSON.stringify(started));
    }
    await command('run.start', { config: 'Probe Run' }, 'failed');
    const session = started.session;
    const log = await command('logs', { session, tail: 100 });
    assert.match(log.output, /READY pid=/);
    assert.ok(!JSON.stringify(log).includes('must-not-appear-in-output'));
    const startAttempt = await command('attempt.show', { request: started.requestId });
    assert.ok(!JSON.stringify(startAttempt).includes('must-not-appear-in-output'));
    const extra = await command('logs', { session, cursor: log.cursor, tail: 100 });
    assert.equal(extra.gap, false);
    const clearProject = normalized(project).replaceAll("'", "\\'");
    await fixtureScript("def p=com.intellij.openapi.project.ProjectManager.getInstance().openProjects.find{it.basePath && java.nio.file.Files.isSameFile(new File(it.basePath).toPath(),new File('" + clearProject + "').toPath())};def d=com.intellij.execution.ui.RunContentManager.getInstance(p).allDescriptors.find{it.displayName=='Probe Run'};def c=d.executionConsole;for(int i=0;i<4 && c.metaClass.respondsTo(c,'getDelegate');i++)c=c.delegate;c.clear()", 'clear-fixture-console', false);
    assert.equal((await command('logs', { session, cursor: log.cursor })).gap, true);
    const restarted = await command('run.restart', { session }, 'ok', 45000);
    assert.notEqual(restarted.session, session);
    await command('run.stop', { session: restarted.session });
    const bad = await command('run.start', { config: 'Probe Bad' }, null, 15000);
    assert.equal(bad.outcome, 'failed', JSON.stringify(bad));
    const attempt = await command('attempt.show', { request: bad.requestId });
    assert.ok(attempt.attempt.phase);
    assert.match((attempt.attempt.output || '') + (bad.output || ''), /syntax error|unexpected|not valid/i);

    const task = 'live-debug-test';
    const bp = await command('breakpoint.set', { file: 'main.go', line: 5, task });
    const debug = await command('debug.start', { config: 'Probe Debug' }, 'ok', 45000);
    const debugSession = debug.debug.session;
    await writeFile(path.join(project, 'trigger'), 'go');
    const paused = await command('debug.wait', { session: debugSession, state: 'paused' });
    assert.equal(paused.debug.position.line, 5);
    const pause = paused.debug.pause;
    const stack = await command('debug.stack', { session: debugSession, pause, limit: 20 });
    assert.equal(stack.frames[0].line, 5);
    const frame = stack.frames[0].frame;
    const locals = await command('debug.variables', { session: debugSession, pause, frame, limit: 30 });
    assert.ok(locals.variables.some(v => v.name === 'before' && v.value === '12'));
    const evaluation = await command('debug.eval', { session: debugSession, pause, frame, expression: 'before' });
    assert.equal(evaluation.result.value, '12');
    await command('debug.eval', { session: debugSession, pause, frame, expression: 'panic(1)' }, 'failed');
    const stepped = await command('debug.step-over', { session: debugSession, pause });
    assert.equal(stepped.debug.position.line, 6);
    await command('debug.variables', { session: debugSession, pause, frame }, 'failed');
    const next = await command('debug.variables', { session: debugSession, pause: stepped.debug.pause, limit: 30 });
    assert.ok(next.variables.some(v => v.name === 'result' && v.value === '24'));
    await command('debug.continue', { session: debugSession, pause: stepped.debug.pause });
    await command('debug.wait', { session: debugSession, state: 'stopped' });
    await command('breakpoint.cleanup', { task });
    const owned = await command('breakpoint.list');
    assert.ok(!owned.breakpoints.some(b => b.owned));

    // A deliberately blocking step must remain interruptible rather than deadlocking its config.
    await rm(path.join(project, 'trigger'), { force: true });
    await rm(path.join(project, 'stepgate'), { force: true });
    await command('breakpoint.set', { file: 'main.go', line: 5, task: 'long-step' });
    const longDebug = await command('debug.start', { config: 'Probe Debug' });
    await writeFile(path.join(project, 'trigger'), 'go');
    const longPaused = await command('debug.wait', { session: longDebug.debug.session, state: 'paused' });
    const stepPending = await command('debug.step-over', { session: longDebug.debug.session, pause: longPaused.debug.pause }, 'unknown', 3000);
    await command('debug.continue', { session: longDebug.debug.session }, 'failed');
    const interrupted = await command('debug.pause', { session: longDebug.debug.session });
    const stepOutcome = await command('attempt.show', { request: stepPending.requestId });
    assert.equal(stepOutcome.attempt.result.code, 'INTERRUPTED');
    await fixtureScript('System.gc(); System.runFinalization()', 'gc-key-ref', false);
    const afterGC = await command('debug.status', { session: longDebug.debug.session });
    assert.equal(afterGC.debug.session, longDebug.debug.session);
    // Stopping a suspended debug session must not require --pause.
    await command('debug.stop', { session: longDebug.debug.session });
    await command('breakpoint.cleanup', { task: 'long-step' });

    // A manual Run is created outside the tool's launch listener, then discovered and controlled.
    await command('config.clone', { config: 'Probe Run', name: 'Probe Manual' });
    const projectLiteral = normalized(project).replaceAll("'", "\\'");
    const fixtureProject = "def p=com.intellij.openapi.project.ProjectManager.getInstance().openProjects.find{it.basePath && java.nio.file.Files.isSameFile(new File(it.basePath).toPath(),new File('" + projectLiteral + "').toPath())};assert p!=null;";
    await fixtureScript(fixtureProject + "def s=com.intellij.execution.RunManager.getInstance(p).allSettings.find{it.name=='Probe Manual'};com.intellij.execution.ProgramRunnerUtil.executeConfiguration(s,com.intellij.execution.executors.DefaultRunExecutor.getRunExecutorInstance())", 'manual-run', false);
    let manual;
    for (let i = 0; i < 30; i++) {
      const status = await command('run.status', { config: 'Probe Manual' });
      manual = status.sessions.find(s => s.state === 'running');
      if (manual) break;
      await delay(200);
    }
    assert.ok(manual);
    assert.match((await command('logs', { session: manual.session })).output, /READY/);
    const manualRestart = await command('run.restart', { session: manual.session }, 'ok', 45000);
    await command('run.stop', { session: manualRestart.session });

    // Discover two manually launched Debug sessions of the same configuration.
    await rm(path.join(project, 'trigger'), { force: true });
    const manualDebug = fixtureProject + "def s=com.intellij.execution.RunManager.getInstance(p).allSettings.find{it.name=='Probe Debug'};s.configuration.setAllowRunningInParallel(true);com.intellij.execution.ProgramRunnerUtil.executeConfiguration(s,com.intellij.execution.executors.DefaultDebugExecutor.getDebugExecutorInstance())";
    await fixtureScript(manualDebug, 'manual-debug-one', false);
    await fixtureScript(manualDebug, 'manual-debug-two', false);
    let debugSessions;
    for (let i = 0; i < 30; i++) {
      debugSessions = (await command('debug.list')).sessions.filter(s => s.state !== 'stopped');
      if (debugSessions.length === 2) break;
      await delay(200);
    }
    assert.equal(debugSessions.length, 2);
    await command('run.start', { config: 'Probe Debug' }, 'failed');
    await command('breakpoint.set', { file: 'main.go', line: 5, config: 'Probe Debug', task: 'ambiguous-test' }, 'failed');
    const runDebug = (await command('run.status')).sessions.find(s => s.executor.includes('Debug') && s.state === 'running');
    await command('run.stop', { session: runDebug?.session || debugSessions[0].session }, 'failed');
    const missingRun = await command('run.stop', { session: 'missing-session-token' }, 'failed');
    assert.equal(missingRun.code, 'SESSION_NOT_FOUND');
    const missingDebug = await command('debug.status', { session: 'missing-session-token' }, 'failed');
    assert.equal(missingDebug.code, 'DEBUG_SESSION_NOT_FOUND');
    const pausedOne = await command('debug.pause', { session: debugSessions[0].session });
    assert.equal(pausedOne.debug.state, 'paused');
    assert.equal((await command('debug.status', { session: debugSessions[1].session })).debug.state, 'running');
    await command('debug.stop', { session: debugSessions[0].session, pause: pausedOne.debug.pause });
    await command('debug.stop', { session: debugSessions[1].session });

    // Preserve a user's breakpoint, and do not adopt changes to a tool-created breakpoint.
    await fixtureScript(fixtureProject + "def vf=com.intellij.openapi.vfs.LocalFileSystem.getInstance().findFileByPath(p.basePath+'/main.go');def t=com.intellij.xdebugger.XDebuggerUtil.getInstance().lineBreakpointTypes.find{it.id=='DlvLineBreakpoint'};ApplicationManager.getApplication().runWriteAction({com.intellij.xdebugger.XDebuggerManager.getInstance(p).breakpointManager.addLineBreakpoint(t,vf.url,5,t.createBreakpointProperties(vf,5))} as Runnable)", 'user-breakpoint', false);
    const reused = await command('breakpoint.set', { file: 'main.go', line: 6, task: 'user-preservation' });
    assert.equal(reused.reused, true);
    assert.equal(reused.breakpoint.owned, false);
    await command('breakpoint.disable', { breakpoint: reused.breakpoint.breakpoint, revision: reused.breakpoint.revision, task: 'user-preservation' }, 'failed');
    const explicitDisable = await command('breakpoint.disable', { breakpoint: reused.breakpoint.breakpoint, revision: reused.breakpoint.revision, task: 'user-preservation', allowUserBreakpoint: true });
    assert.equal(explicitDisable.breakpoint.owned, false);
    await command('breakpoint.enable', { breakpoint: explicitDisable.breakpoint.breakpoint, revision: explicitDisable.breakpoint.revision, task: 'user-preservation', allowUserBreakpoint: true });
    const recoverable = await command('breakpoint.set', { file: 'main.go', line: 5, task: 'persistence-task' });
    await fixtureScript(fixtureProject + "def b=com.intellij.xdebugger.XDebuggerManager.getInstance(p).breakpointManager.allBreakpoints.find{it.sourcePosition?.line==4};ApplicationManager.getApplication().runWriteAction({b.setCondition('input == 5')} as Runnable)", 'simulate-user-edit', false);
    const changed = (await command('breakpoint.list')).breakpoints.find(b => b.breakpoint === recoverable.breakpoint.breakpoint);
    await command('breakpoint.disable', { breakpoint: changed.breakpoint, revision: changed.revision, task: 'persistence-task' }, 'failed');
    const conflicted = await command('breakpoint.cleanup', { task: 'persistence-task' }, 'blocked');
    assert.ok(conflicted.breakpoints.some(b => b.state === 'conflict'));
    const beforeRunEdit = (await command('config.show', { config: 'Probe Run' })).configuration;
    assert.equal(beforeRunEdit.sdk.state, 'configured');
    const beforeExpiry = await command('config.show', { config: 'Probe Copy' });
    const expired = await bridge.send('config.update', { config: 'Probe Copy', revision: beforeExpiry.configuration.revision, patch: { programArguments: 'MUST_NOT_EXECUTE' } }, { timeout: 1 });
    await delay(1500);
    const expiredResult = await bridge.send('config.update', {}, { id: expired.requestId });
    assert.equal(expiredResult.code, 'EXPIRED_BEFORE_DISPATCH');
    assert.equal((await command('config.show', { config: 'Probe Copy' })).configuration.programArguments, beforeExpiry.configuration.programArguments);

    // Normal project/IDE reopen must retain local/shared storage and ownership evidence.
    const closedPid = await profilePID(profile);
    await fixtureScript("ApplicationManager.getApplication().invokeLater({com.intellij.openapi.application.ex.ApplicationManagerEx.getApplicationEx().exit(false,true)} as Runnable)", 'reopen-save-exit');
    for (let i = 0; i < 100 && (await profilePID(profile) || (closedPid && processAlive(closedPid))); i++) await delay(100);
    const reopened = await bridge.ensureProject();
    assert.equal(reopened.outcome, 'ok', JSON.stringify(reopened));
    const persistedCopy = await command('config.show', { config: 'Probe Copy' });
    assert.equal(persistedCopy.configuration.storage.shared, false);
    assert.ok(Object.hasOwn(persistedCopy.configuration.environment, 'CUSTOM'));
    assert.deepEqual(persistedCopy.configuration.beforeRun, clone.configuration.beforeRun);
    assert.equal((await command('config.show', { config: 'Probe Run' })).configuration.storage.shared, true);
    assert.equal((await command('breakpoint.list')).breakpoints.find(b => b.line === 6).owned, false);
    await command('breakpoint.cleanup', { task: 'persistence-task' }, 'blocked');
  } catch (error) { failure = error; }
  finally {
    if (bridge) {
      try {
        const status = await bridge.send('run.status');
        for (const s of status.sessions || []) {
          if (s.state === 'running' && !s.executor.includes('Debug')) await bridge.send('run.stop', { session: s.session });
        }
        const ds = await bridge.send('debug.list');
        for (const s of ds.sessions || []) if (s.state !== 'stopped') await bridge.send('debug.stop', { session: s.session, pause: s.pause });
      } catch {}
    }
    // Test-only cleanup, profile identity is checked inside the IDE before normal exit.
    const ownPid = target ? await profilePID(profile) : null;
    if (ownPid) {
      await fixtureScript("java.awt.Window.windows.findAll{it.visible && it instanceof javax.swing.JDialog}.each{it.dispose()};ApplicationManager.getApplication().invokeLater({com.intellij.openapi.application.ex.ApplicationManagerEx.getApplicationEx().exit(false,true)} as Runnable)", 'exit-fixture');
      for (let i = 0; i < 100 && await profilePID(profile); i++) await delay(100);
      for (let i = 0; i < 100 && processAlive(ownPid); i++) await delay(100);
    }
    // Never retain the copied license in diagnostics.
    await rm(path.join(profile, 'goland.key'), { force: true });
    const residual = await profilePID(profile) || (ownPid && processAlive(ownPid));
    if (residual && !failure) failure = new Error('Isolated IDE did not exit; retained test directory: ' + root);
    await writeFile(path.join(root, 'evidence.json'), JSON.stringify(results, null, 2));
    if (failure || process.env.GOLAND_OPS_KEEP_EVIDENCE) console.log('temporary evidence: ' + root);
    else if (!residual) await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    if (failure) throw failure;
  }
});
