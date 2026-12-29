import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { buildArgs, hasTerminal, run } from './launch.js';
import { defaultConfig } from './config.js';

// 받은 신호를 한 줄씩 출력하고, 첫 신호를 받고 잠시 뒤 종료코드 5 로 스스로 끝나는 자식.
// 신호가 두 번 전달되면 두 줄이 남는다. 신호가 오지 않으면 9 로 끝난다.
const SIGNAL_RECORDER = `
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']) {
    process.on(name, () => {
      console.log(name);
      setTimeout(() => process.exit(5), 300);
    });
  }
  setTimeout(() => process.exit(9), 10000);
  console.log('ready');
`;

/**
 * run() 을 별도 프로세스에서 실행하고, 자식이 준비되면 send(pid) 로 신호를 보낸다.
 * detached 로 띄워 테스트 러너와 세션을 나눈다 — 터미널이 없는 상태가 되고, 프로세스 그룹
 * 전체에 신호를 보내도 테스트 러너는 받지 않는다.
 */
function runAndSignal(options, send) {
  const driver = `
    import { run } from ${JSON.stringify(new URL('./launch.js', import.meta.url).href)};
    const code = await run(['-e', ${JSON.stringify(SIGNAL_RECORDER)}], {
      command: process.execPath,
      ...${JSON.stringify(options)},
    });
    console.log('run=' + code);
  `;

  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', driver], {
      detached: true,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let out = '';
    let sent = false;
    proc.stdout.on('data', (chunk) => {
      out += chunk;
      if (!sent && out.includes('ready')) {
        sent = true;
        send(proc.pid);
      }
    });
    proc.on('error', reject);
    proc.on('close', (code, signal) => resolve({ lines: out.trim().split('\n'), code, signal }));
  });
}

test('buildArgs 는 selection 을 claude 플래그 배열로 조립한다', () => {
  const { options } = defaultConfig();
  const selection = { mode: 'manual', model: 'opus', effort: 'high' };

  assert.deepEqual(buildArgs(selection, options), [
    '--permission-mode', 'manual',
    '--model', 'opus',
    '--effort', 'high',
  ]);
});

test('buildArgs 는 flag 가 null 인 선택값(claude 기본)의 플래그를 생략한다', () => {
  const { options } = defaultConfig();
  const selection = { mode: 'manual', model: null, effort: null };

  assert.deepEqual(buildArgs(selection, options), ['--permission-mode', 'manual']);
});

test('buildArgs 는 mode→model→effort 순서로 조립한다', () => {
  const { options } = defaultConfig();
  const selection = { mode: 'auto', model: 'sonnet', effort: 'low' };

  assert.deepEqual(buildArgs(selection, options), [
    '--permission-mode', 'auto',
    '--model', 'sonnet',
    '--effort', 'low',
  ]);
});

test('buildArgs 는 조립한 플래그 뒤에 passthrough 인자를 그대로 붙인다', () => {
  const { options } = defaultConfig();
  const selection = { mode: 'manual', model: 'opus', effort: 'high' };

  assert.deepEqual(buildArgs(selection, options, ['--resume', '프롬프트']), [
    '--permission-mode', 'manual',
    '--model', 'opus',
    '--effort', 'high',
    '--resume', '프롬프트',
  ]);
});

test('buildArgs 는 일부만 기본(null)일 때 나머지 플래그와 passthrough 를 남긴다', () => {
  const { options } = defaultConfig();
  const selection = { mode: 'plan', model: null, effort: null };

  assert.deepEqual(buildArgs(selection, options, ['hello']), [
    '--permission-mode', 'plan',
    'hello',
  ]);
});

test('buildArgs 는 passthrough 를 생략하면 플래그만 반환한다', () => {
  const { options } = defaultConfig();
  const selection = { mode: 'auto', model: 'haiku', effort: 'max' };

  assert.deepEqual(buildArgs(selection, options), [
    '--permission-mode', 'auto',
    '--model', 'haiku',
    '--effort', 'max',
  ]);
});

test('run 은 자식 프로세스의 종료코드를 그대로 반환한다', async () => {
  const code = await run(['-e', 'process.exit(3)'], { command: process.execPath });

  assert.equal(code, 3);
});

test('run 은 자식이 정상 종료하면 0 을 반환한다', async () => {
  const code = await run(['-e', ''], { command: process.execPath });

  assert.equal(code, 0);
});

test('run 은 명령을 찾지 못하면(ENOENT) 안내 후 127 을 반환한다', async () => {
  const messages = [];

  const code = await run([], {
    command: 'tiller-no-such-binary-xyz',
    logError: (m) => messages.push(m),
  });

  assert.equal(code, 127);
  assert.match(messages.join('\n'), /찾을 수 없/);
});

test('run 은 자식이 신호로 끝나면 128 + 신호 번호를 반환한다', async () => {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    const code = await run(['-e', `process.kill(process.pid, '${signal}'); setInterval(() => {}, 1000)`], {
      command: process.execPath,
    });

    assert.equal(code, 128 + os.constants.signals[signal]);
  }
});

test('run 은 SIGTERM·SIGHUP 을 자식에 전달하고 자식이 끝날 때까지 기다린다', async () => {
  for (const signal of ['SIGTERM', 'SIGHUP']) {
    const result = await runAndSignal({}, (pid) => process.kill(pid, signal));

    assert.deepEqual(result.lines, ['ready', signal, 'run=5']);
  }
});

test('run 은 터미널이 없으면 SIGINT 도 자식에 전달한다', async () => {
  const result = await runAndSignal({}, (pid) => process.kill(pid, 'SIGINT'));

  assert.deepEqual(result.lines, ['ready', 'SIGINT', 'run=5']);
});

test('run 은 터미널의 Ctrl+C 를 자식에 한 번만 보이고 자식이 끝날 때까지 기다린다', async () => {
  // 터미널은 Ctrl+C 를 포그라운드 프로세스 그룹 전체에 보낸다
  const result = await runAndSignal({ terminal: true }, (pid) => process.kill(-pid, 'SIGINT'));

  assert.deepEqual(result.lines, ['ready', 'SIGINT', 'run=5']);
});

test('run 은 자식에 신호를 보내지 못해도(EPERM) 자식이 끝날 때까지 기다린다', async () => {
  const { kill } = ChildProcess.prototype;
  // 다른 사용자 권한으로 도는 자식에 신호를 보내면 kill 은 error 이벤트를 낸다
  ChildProcess.prototype.kill = function fakeKill() {
    this.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM', syscall: 'kill' }));
    return false;
  };
  try {
    const messages = [];
    const running = run(['-e', 'setTimeout(() => process.exit(5), 300)'], {
      command: process.execPath,
      logError: (m) => messages.push(m),
    });
    process.emit('SIGTERM', 'SIGTERM');

    assert.equal(await running, 5);
    assert.deepEqual(messages, []);
  } finally {
    ChildProcess.prototype.kill = kill;
  }
});

const scriptMissing =
  spawnSync('sh', ['-c', 'command -v script']).status === 0 ? false : 'script 명령이 없다';

test('hasTerminal 은 표준 입출력이 모두 redirect 돼도 터미널을 찾는다', { skip: scriptMissing }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tiller-test-'));
  try {
    const out = path.join(dir, 'out');
    const file = path.join(dir, 'check.mjs');
    await fs.writeFile(
      file,
      `import fs from 'node:fs';
       import { hasTerminal } from ${JSON.stringify(new URL('./launch.js', import.meta.url).href)};
       fs.writeFileSync(${JSON.stringify(out)}, String(hasTerminal()));`,
    );
    const command = `'${process.execPath}' '${file}' </dev/null >/dev/null 2>&1`;

    // script 는 pseudo terminal 을 만들어 그 안에서 명령을 실행한다(인자 형식은 OS 마다 다르다)
    const args =
      process.platform === 'linux'
        ? ['-qec', command, '/dev/null']
        : ['-q', '/dev/null', '/bin/sh', '-c', command];
    spawnSync('script', args, { stdio: 'ignore' });

    assert.equal(await fs.readFile(out, 'utf8'), 'true');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('run 은 끝난 뒤 신호 처리기를 남기지 않는다', async () => {
  const count = () =>
    ['SIGINT', 'SIGQUIT', 'SIGTERM', 'SIGHUP'].map((signal) => process.listenerCount(signal));
  const before = count();

  await run(['-e', ''], { command: process.execPath });
  await run([], { command: 'tiller-no-such-binary-xyz', logError: () => {} });
  await assert.rejects(run(['a\0b'], { command: process.execPath })); // spawn 이 받지 않는 인자

  assert.deepEqual(count(), before);
});

test('run 은 실행할 수 없는 파일이면 안내 후 126 을 반환한다', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tiller-test-'));
  try {
    const noPermission = path.join(dir, 'no-permission');
    await fs.writeFile(noPermission, '#!/bin/sh\n', { mode: 0o644 });
    const commands = [noPermission];

    // 형식이 잘못된 실행 파일은 macOS 에서만 spawn 이 예외를 던진다(Linux 는 sh 로 넘긴다)
    if (process.platform === 'darwin') {
      const badFormat = path.join(dir, 'bad-format');
      await fs.writeFile(badFormat, '\x7fELF', { mode: 0o755 });
      commands.push(badFormat);
    }

    for (const command of commands) {
      const messages = [];

      const code = await run([], { command, logError: (m) => messages.push(m) });

      assert.equal(code, 126);
      assert.match(messages.join('\n'), /실행할 수 없습니다/);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
