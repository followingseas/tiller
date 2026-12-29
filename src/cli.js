// tiller 오케스트레이션
// 인자 파싱 → config 분기 → 로드/메뉴/저장/플래그조립/실행을 엮는다.
// 부수효과 의존성을 주입 가능하게 하여 흐름을 단위 테스트한다.

import { load, resolveConfigPath, save, SELECTION_STEPS } from './config.js';
import { buildArgs, run } from './launch.js';
import { promptSelections } from './prompt.js';

// 메뉴는 키 입력을 읽고 화면을 그리므로 입력과 출력이 모두 터미널이어야 한다.
const hasInteractiveTerminal = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

/**
 * argv(= process.argv.slice(2)) 를 받아 런처를 오케스트레이션한다.
 * - 'config' 서브커맨드: 전체 단계 메뉴를 띄워 selection 저장만 하고 종료(실행 안 함).
 * - 그 외: load → 무효 단계가 있으면 그 단계만 메뉴 → 저장 → 플래그 조립 → claude 실행.
 *   argv 전체를 claude 패스스루 인자로 넘기고, 자식 종료코드를 그대로 반환한다.
 * 메뉴에서 나가면 130, 설정을 준비하지 못하면 안내 후 1 을 반환한다.
 * 그 밖의 오류는 tiller 의 버그이므로 그대로 던진다.
 */
export async function main(argv, deps = {}) {
  const logError = deps.logError ?? console.error;
  const assemble = deps.buildArgs ?? buildArgs;
  const runClaude = deps.run ?? run;
  const configOnly = argv[0] === 'config';

  let config;
  try {
    config = await prepareConfig(configOnly, { ...deps, logError });
  } catch (err) {
    if (err?.name === 'ExitPromptError') return 130;
    if (!err?.syscall) throw err;
    logError(`tiller: 설정 파일을 읽거나 쓸 수 없습니다: ${resolveConfigPath()}\n${err.message}`);
    return 1;
  }

  if (config === null) return 1;
  if (configOnly) return 0;

  return runClaude(assemble(config.selection, config.options, argv));
}

/**
 * 설정을 읽고, 선택이 필요한 단계가 있으면 메뉴를 띄워 저장한 config 를 반환한다.
 * 메뉴가 필요한데 터미널이 아니면 안내하고 null 을 반환한다. 파이프로 들어온 내용을
 * 메뉴가 키 입력으로 읽어 엉뚱한 값을 저장하는 일을 막는다.
 */
async function prepareConfig(allSteps, deps) {
  const loadConfig = deps.load ?? load;
  const saveConfig = deps.save ?? save;
  const prompt = deps.promptSelections ?? promptSelections;
  const isInteractive = deps.isInteractive ?? hasInteractiveTerminal;

  const { config, invalidSteps, corruptedPath } = await loadConfig();
  const steps = allSteps ? SELECTION_STEPS : invalidSteps;
  if (steps.length === 0) return config;

  if (corruptedPath) {
    deps.logError(`tiller: 설정 파일이 올바른 JSON 이 아닙니다: ${corruptedPath}`);
  }

  if (!isInteractive()) {
    deps.logError(
      'tiller: 설정을 선택해야 하지만 터미널이 아니어서 메뉴를 띄울 수 없습니다. ' +
        '터미널에서 `tiller config` 를 먼저 실행하세요.',
    );
    return null;
  }

  if (corruptedPath) {
    deps.logError(
      '직접 고치려면 Ctrl+C 로 나가세요. ' +
        '다시 선택하면 원본은 같은 폴더에 config.json.bak 으로 남습니다(이미 있으면 번호가 붙습니다).',
    );
  }

  const picked = await prompt(config.options, config.selection, steps);
  return saveConfig(picked);
}
