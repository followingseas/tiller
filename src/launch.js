// tiller 실행 모듈
// selection → claude 플래그 배열 조립(순수), claude 프로세스 spawn(부수효과)을 담당한다.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

import { SELECTION_STEPS } from './config.js';

// 각 selection 단계가 매핑되는 claude 플래그 이름.
const FLAG_NAMES = {
  mode: '--permission-mode',
  model: '--model',
  effort: '--effort',
};

/**
 * selection 을 claude 인자 배열로 조립한다(순수 함수).
 * - selection[step] 에 대응하는 options 항목의 flag 를 찾는다.
 * - flag 가 null(= claude 기본)이면 그 플래그를 생략한다.
 * - 순서는 SELECTION_STEPS(mode→model→effort), 마지막에 passthrough 를 그대로 붙인다.
 */
export function buildArgs(selection, options, passthrough = []) {
  const flags = [];

  for (const step of SELECTION_STEPS) {
    const opts = options[step] ?? [];
    const found = opts.find((opt) => opt.flag === selection[step]);
    if (found && found.flag !== null) {
      flags.push(FLAG_NAMES[step], found.flag);
    }
  }

  return [...flags, ...passthrough];
}

// 자식 대신 tiller 가 먼저 끝나지 않도록 받아 두는 종료 신호.
const EXIT_SIGNALS = ['SIGINT', 'SIGQUIT', 'SIGTERM', 'SIGHUP'];

// 이 중 터미널이 키 입력(Ctrl+C, Ctrl+\)으로 만들어 프로세스 그룹 전체에 보내는 신호.
const KEYBOARD_SIGNALS = ['SIGINT', 'SIGQUIT'];

/**
 * 터미널에 붙어 실행 중인지 본다. 붙어 있으면 자식도 키보드 신호를 터미널에서 직접 받는다.
 * 표준 입출력이 모두 redirect 돼도 Ctrl+C 는 오므로 isatty 가 아니라 /dev/tty 로 판정한다.
 */
export function hasTerminal() {
  try {
    fs.closeSync(fs.openSync('/dev/tty', 'r'));
    return true;
  } catch {
    return false;
  }
}

/**
 * 조립한 인자로 claude 를 실행한다(부수효과).
 * stdio: 'inherit' 로 TTY 를 그대로 넘겨 대화형 세션이 정상 동작하게 한다.
 * - 자식 종료코드를 그대로 반환한다. 신호로 끝났으면 128 + 신호 번호를 반환한다.
 * - 종료 신호를 받으면 자식에 전달하고, 자식이 끝날 때까지 기다린다.
 * - 터미널에서는 키보드 신호를 전달하지 않는다. 자식도 이미 받았고, 두 번 가면 Ctrl+C 를
 *   두 번 누른 것이 된다. 보낸 쪽을 구분할 수 없어, 터미널에서 tiller 에만 보낸 SIGINT 도
 *   전달하지 않는다(SIGTERM 은 전달한다).
 * - 실행파일을 못 찾으면 127, 찾았지만 실행할 수 없으면 126 을 안내와 함께 반환한다.
 * command·logError·terminal 을 주입받아 테스트할 수 있다.
 */
export function run(
  args,
  { command = 'claude', logError = console.error, terminal = hasTerminal() } = {},
) {
  return new Promise((resolve, reject) => {
    let child;

    const onSignal = (signal) => {
      if (terminal && KEYBOARD_SIGNALS.includes(signal)) return;
      child?.kill(signal);
    };
    const stopListening = () =>
      EXIT_SIGNALS.forEach((signal) => process.off(signal, onSignal));
    const finish = (code) => {
      stopListening();
      resolve(code);
    };
    const fail = (err) => {
      if (err.code === 'ENOENT') {
        logError(
          `tiller: '${command}' 명령을 찾을 수 없습니다. claude CLI 설치 여부와 PATH 를 확인하세요.`,
        );
        finish(127);
      } else if (err.syscall) {
        logError(
          `tiller: '${command}' 명령을 실행할 수 없습니다(${err.message}). 설치 상태와 실행 권한을 확인하세요.`,
        );
        finish(126);
      } else {
        stopListening();
        reject(err);
      }
    };

    EXIT_SIGNALS.forEach((signal) => process.on(signal, onSignal));

    // spawn 의 실패는 종류에 따라 예외로 던져지거나 error 이벤트로 온다
    try {
      child = spawn(command, args, { stdio: 'inherit' });
    } catch (err) {
      fail(err);
      return;
    }
    child.on('error', (err) => {
      // 실행한 뒤의 오류는 신호를 보내지 못한 것이다 — 자식은 살아 있으므로 close 를 기다린다
      if (child.pid === undefined) fail(err);
    });
    child.on('close', (code, signal) => {
      finish(signal ? 128 + os.constants.signals[signal] : code);
    });
  });
}
