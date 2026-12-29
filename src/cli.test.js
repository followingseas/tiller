import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { main } from './cli.js';
import { defaultConfig } from './config.js';

// 부수효과 의존성을 모두 가짜로 채운 deps 를 만든다. 각 테스트는 필요한 것만 override.
function makeDeps(overrides = {}) {
  return {
    load: async () => ({ config: defaultConfig(), invalidSteps: [] }),
    save: async (sel) => ({
      ...defaultConfig(),
      selection: { ...defaultConfig().selection, ...sel },
    }),
    promptSelections: async () => ({}),
    buildArgs: () => [],
    run: async () => 0,
    isInteractive: () => true,
    logError: () => {},
    ...overrides,
  };
}

test('main 은 config 서브커맨드면 전체 단계 메뉴 → 저장만 하고 실행하지 않는다', async () => {
  const events = [];
  const deps = makeDeps({
    load: async () => {
      events.push('load');
      return { config: defaultConfig(), invalidSteps: [] };
    },
    promptSelections: async (_opts, _cur, steps) => {
      events.push(['prompt', steps]);
      return { mode: 'auto', model: 'opus', effort: 'high' };
    },
    save: async (sel) => {
      events.push(['save', sel]);
      return { ...defaultConfig(), selection: sel };
    },
    run: async () => {
      events.push('run');
      return 0;
    },
  });

  const code = await main(['config'], deps);

  assert.equal(code, 0);
  assert.deepEqual(events, [
    'load',
    ['prompt', ['mode', 'model', 'effort']],
    ['save', { mode: 'auto', model: 'opus', effort: 'high' }],
  ]);
  assert.ok(!events.includes('run'));
});

test('main 은 selection 이 유효하면 메뉴 없이 바로 claude 를 실행하고 종료코드를 전파한다', async () => {
  const events = [];
  const deps = makeDeps({
    load: async () => ({ config: defaultConfig(), invalidSteps: [] }),
    promptSelections: async () => {
      events.push('prompt');
      return {};
    },
    buildArgs: (_sel, _opts, passthrough) => {
      events.push(['buildArgs', passthrough]);
      return ['ASSEMBLED'];
    },
    run: async (args) => {
      events.push(['run', args]);
      return 7;
    },
  });

  const code = await main(['hello'], deps);

  assert.equal(code, 7);
  assert.ok(!events.includes('prompt'));
  assert.deepEqual(events, [
    ['buildArgs', ['hello']],
    ['run', ['ASSEMBLED']],
  ]);
});

test('main 은 일부 단계가 무효면 그 단계만 메뉴 → 저장 후 실행한다', async () => {
  const events = [];
  const deps = makeDeps({
    load: async () => ({ config: defaultConfig(), invalidSteps: ['model'] }),
    promptSelections: async (_opts, _cur, steps) => {
      events.push(['prompt', steps]);
      return { model: 'sonnet' };
    },
    save: async (sel) => {
      events.push(['save', sel]);
      return { ...defaultConfig(), selection: { ...defaultConfig().selection, ...sel } };
    },
    buildArgs: () => ['ASSEMBLED'],
    run: async () => {
      events.push('run');
      return 0;
    },
  });

  const code = await main([], deps);

  assert.equal(code, 0);
  assert.deepEqual(events[0], ['prompt', ['model']]);
  // 고른 단계만 저장한다 — 나머지는 메뉴가 떠 있는 동안 파일에서 바뀌었을 수 있다
  assert.deepEqual(events[1], ['save', { model: 'sonnet' }]);
  assert.ok(events.includes('run'));
});

test('main 은 터미널이 아니면 메뉴를 띄우지 않고 안내 후 1 을 반환한다', async () => {
  for (const argv of [['-p', 'hi'], ['config']]) {
    const events = [];
    const messages = [];
    const deps = makeDeps({
      load: async () => ({ config: defaultConfig(), invalidSteps: ['mode', 'model', 'effort'] }),
      promptSelections: async () => events.push('prompt'),
      save: async () => events.push('save'),
      run: async () => events.push('run'),
      isInteractive: () => false,
      logError: (m) => messages.push(m),
    });

    const code = await main(argv, deps);

    assert.equal(code, 1);
    assert.deepEqual(events, []);
    assert.match(messages.join('\n'), /tiller config/);
  }
});

test('main 은 터미널이 아니어도 저장된 설정이 유효하면 실행한다', async () => {
  const code = await main(['-p', 'hi'], makeDeps({ isInteractive: () => false, run: async () => 3 }));

  assert.equal(code, 3);
});

test('main 은 메뉴에서 Ctrl+C 로 나가면 저장·실행 없이 130 을 반환한다', async () => {
  for (const argv of [[], ['config']]) {
    const events = [];
    const messages = [];
    const deps = makeDeps({
      load: async () => ({ config: defaultConfig(), invalidSteps: ['mode'] }),
      promptSelections: async () => {
        throw Object.assign(new Error('User force closed the prompt'), { name: 'ExitPromptError' });
      },
      save: async () => events.push('save'),
      run: async () => events.push('run'),
      logError: (m) => messages.push(m),
    });

    const code = await main(argv, deps);

    assert.equal(code, 130);
    assert.deepEqual(events, []);
    assert.deepEqual(messages, []);
  }
});

test('main 은 손상된 설정 파일의 경로를 메뉴보다 먼저 알린다', async () => {
  const events = [];
  const deps = makeDeps({
    load: async () => ({
      config: defaultConfig(),
      invalidSteps: ['mode', 'model', 'effort'],
      corruptedPath: '/home/u/.config/tiller/config.json',
    }),
    promptSelections: async () => {
      events.push('prompt');
      return {};
    },
    logError: (m) => events.push(m),
  });

  await main([], deps);

  assert.match(events[0], /\/home\/u\/\.config\/tiller\/config\.json/);
  assert.match(events[1], /config\.json\.bak 으로 남습니다\(이미 있으면 번호가 붙습니다\)/);
  assert.equal(events.at(-1), 'prompt');
});

test('main 은 설정 파일 I/O 오류를 경로와 함께 알리고 1 을 반환한다', async () => {
  const messages = [];
  const deps = makeDeps({
    load: async () => {
      throw Object.assign(new Error("EACCES: permission denied, open '/x/config.json'"), {
        code: 'EACCES',
        syscall: 'open',
      });
    },
    logError: (m) => messages.push(m),
  });

  const code = await main([], deps);

  assert.equal(code, 1);
  assert.match(messages.join('\n'), /설정 파일을 읽거나 쓸 수 없습니다: .*config\.json\nEACCES/);
});

test('main 은 예상하지 못한 오류는 삼키지 않고 그대로 던진다', async () => {
  const deps = makeDeps({
    load: async () => {
      throw new TypeError('bug');
    },
  });

  await assert.rejects(main([], deps), TypeError);
});

test('bin 은 최초 실행의 파이프 입력을 메뉴 선택으로 읽지 않는다', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'tiller 테스트-'));
  try {
    const bin = fileURLToPath(new URL('../bin/cli.js', import.meta.url));

    const result = spawnSync(process.execPath, [bin, '-p', 'review'], {
      input: '6\n\n\n',
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home },
    });

    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /tiller config/);
    assert.deepEqual(await fs.readdir(home), []);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
