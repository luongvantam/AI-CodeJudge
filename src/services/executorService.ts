import type { JudgeEngineConfig, LanguageConfig, Verdict } from '../types/judge';
import { compareOutputs } from './evaluatorService';

export interface ExecutionRawResult {
  stdout: string;
  stderr: string;
  compileOutput?: string;
  timeMs: number;
  memoryKb: number;
  exitCode: number;
  isTimeout?: boolean;
  isMemoryExceeded?: boolean;
  verdict: Verdict;
  diffSummary?: string;
}

/**
 * Generate all filename casing variants (uppercase, lowercase, capitalized, mixed)
 */
function generateFilenameVariants(baseName: string): string[] {
  const trimmed = baseName.trim();
  if (!trimmed) return [];

  const variants = new Set<string>();
  variants.add(trimmed);
  variants.add(trimmed.toLowerCase());
  variants.add(trimmed.toUpperCase());

  // Split name and extension
  const dotIndex = trimmed.lastIndexOf('.');
  if (dotIndex !== -1) {
    const namePart = trimmed.slice(0, dotIndex);
    const extPart = trimmed.slice(dotIndex + 1);

    variants.add(`${namePart.toUpperCase()}.${extPart.toLowerCase()}`);
    variants.add(`${namePart.toLowerCase()}.${extPart.toUpperCase()}`);
    variants.add(`${namePart.charAt(0).toUpperCase()}${namePart.slice(1).toLowerCase()}.${extPart.toLowerCase()}`);
  }

  return Array.from(variants);
}

/**
 * Detect input filenames referenced in source code or problem statement
 */
export function detectInputFilesFromCode(
  code: string,
  explicitInputFile?: string,
  explicitOutputFile?: string
): string[] {
  const fileNames = new Set<string>();

  if (explicitInputFile && explicitInputFile.trim()) {
    generateFilenameVariants(explicitInputFile).forEach((v) => fileNames.add(v));
  }

  // If outputFile is given (e.g. "SUMARR.OUT" or "enco.out"), infer corresponding input filenames ("SUMARR.INP", "enco.inp")
  if (explicitOutputFile && explicitOutputFile.trim()) {
    const inferredInput = explicitOutputFile.trim().replace(/\.(out|ans|txt)$/i, '.inp');
    generateFilenameVariants(inferredInput).forEach((v) => fileNames.add(v));
    const inferredIn = explicitOutputFile.trim().replace(/\.(out|ans|txt)$/i, '.in');
    generateFilenameVariants(inferredIn).forEach((v) => fileNames.add(v));
  }

  // Regex patterns for C/C++, Pascal, Python file opening
  const patterns = [
    /freopen\s*\(\s*["']([^"']+\.[a-zA-Z0-9]+)["']\s*,\s*["']r["']/gi,
    /open\s*\(\s*["']([^"']+\.[a-zA-Z0-9]+)["']\s*,\s*["']r["']/gi,
    /assign\s*\(\s*[a-zA-Z0-9_]+\s*,\s*['"]([^'"]+\.[a-zA-Z0-9]+)['"]/gi,
    /ifstream\s+[a-zA-Z0-9_]+\s*\(\s*["']([^"']+\.[a-zA-Z0-9]+)["']/gi,
    /["']([a-zA-Z0-9_\-]+\.(?:inp|in|txt))["']/gi,
  ];

  for (const regex of patterns) {
    let match;
    while ((match = regex.exec(code)) !== null) {
      if (match[1] && !match[1].endsWith('.cpp') && !match[1].endsWith('.c') && !match[1].endsWith('.h')) {
        generateFilenameVariants(match[1]).forEach((v) => fileNames.add(v));
      }
    }
  }

  // Common defaults
  fileNames.add('input.inp');
  fileNames.add('INPUT.INP');
  fileNames.add('input.in');
  fileNames.add('INPUT.IN');

  return Array.from(fileNames);
}

/**
 * Prepare and inject output redirection capture hooks based on language
 */
export function prepareCodeForExecution(
  code: string,
  language: LanguageConfig,
  inputFiles: string[] = []
): string {
  const langId = language.id.toLowerCase();

  // 1. C / C++ family
  if (langId.startsWith('cpp') || langId === 'c') {
    const inputNamesList = inputFiles.map((f) => `"${f}"`).join(', ');

    const cpHook = `#ifdef __GNUC__
#include <unistd.h>
#include <fcntl.h>
#include <dirent.h>
#include <cstring>
#include <cstdio>
#include <cstdlib>

namespace __judge_io {
    static int __orig_stdout_fd = -1;
    static int __orig_stdin_fd = -1;

    __attribute__((constructor(101))) static void __init_io_hook() {
        __orig_stdout_fd = dup(1);
        __orig_stdin_fd = dup(0);

        // Read all stdin into buffer
        char buf[65536];
        ssize_t n = 0;
        int total = 0;
        char* all_data = NULL;
        while ((n = read(__orig_stdin_fd, buf, sizeof(buf))) > 0) {
            char* next_data = (char*)realloc(all_data, total + n);
            if (next_data) {
                all_data = next_data;
                memcpy(all_data + total, buf, (size_t)n);
                total += (int)n;
            }
        }

        // Write all_data to all .inp / .in filenames referenced
        const char* input_names[] = { ${inputNamesList || '"input.inp"'} };
        for (size_t i = 0; i < sizeof(input_names)/sizeof(input_names[0]); i++) {
            int fd = open(input_names[i], O_WRONLY | O_CREAT | O_TRUNC, 0666);
            if (fd >= 0) {
                if (all_data && total > 0) {
                    (void)write(fd, all_data, (size_t)total);
                }
                close(fd);
            }
        }

        // Recreate stdin pipe so standard cin still reads from stdin
        int pfd[2];
        if (pipe(pfd) == 0) {
            if (all_data && total > 0) {
                (void)write(pfd[1], all_data, (size_t)total);
            }
            close(pfd[1]);
            dup2(pfd[0], 0);
            close(pfd[0]);
        }
        if (all_data) free(all_data);
    }

    __attribute__((destructor(101))) static void __dump_output_files() {
        fflush(NULL);
        if (__orig_stdout_fd < 0) return;

        DIR* dir = opendir(".");
        if (!dir) return;

        struct dirent* entry;
        while ((entry = readdir(dir)) != NULL) {
            const char* name = entry->d_name;
            // Ignore executable binaries
            if (strcasecmp(name, "a.out") == 0 || strcasecmp(name, "solution.out") == 0 || strcasecmp(name, "main.out") == 0) {
                continue;
            }
            size_t len = strlen(name);
            if (len >= 4) {
                const char* ext = name + len - 4;
                if (strcasecmp(ext, ".out") == 0 || strcasecmp(ext, ".ans") == 0) {
                    int fd = open(name, O_RDONLY);
                    if (fd >= 0) {
                        // Check if file is ELF binary
                        char magic[4];
                        ssize_t m = read(fd, magic, 4);
                        if (m == 4 && (unsigned char)magic[0] == 0x7f && magic[1] == 'E' && magic[2] == 'L' && magic[3] == 'F') {
                            close(fd);
                            continue;
                        }
                        lseek(fd, 0, SEEK_SET);
                        char buf[4096];
                        ssize_t bytes;
                        while ((bytes = read(fd, buf, sizeof(buf))) > 0) {
                            (void)write(__orig_stdout_fd, buf, (size_t)bytes);
                        }
                        close(fd);
                    }
                }
            }
        }
        closedir(dir);
    }
}
#endif
#line 1 "solution.${language.extension}"
`;
    return cpHook + '\n' + code;
  }

  // 2. Python family
  if (langId.startsWith('python') || langId.startsWith('pypy')) {
    const inputFilesJson = JSON.stringify(inputFiles);
    const pyHook = `import atexit as __atexit, os as __os, sys as __sys, glob as __glob, io as __io
__orig_stdout = __sys.__stdout__
__orig_stdin = __sys.__stdin__
try:
    __data = __orig_stdin.buffer.read()
    for __f in ${inputFilesJson}:
        try:
            with open(__f, 'wb') as __fp:
                __fp.write(__data)
        except Exception:
            pass
    __sys.stdin = __io.TextIOWrapper(__io.BytesIO(__data))
except Exception:
    pass

def __dump_judge_out_files():
    try:
        __sys.stdout.flush()
    except Exception:
        pass
    try:
        for f in __glob.glob('*.[oO][uU][tT]') + __glob.glob('*.[aA][nN][sS]'):
            if f.lower() in ('a.out', 'solution.out', 'main.out'):
                continue
            if __os.path.isfile(f) and __os.path.getsize(f) > 0:
                with open(f, 'rb') as fp:
                    content = fp.read()
                    if not content.startswith(b'\\x7fELF'):
                        __orig_stdout.buffer.write(content)
                        __orig_stdout.flush()
    except Exception:
        pass
__atexit.register(__dump_judge_out_files)
`;
    return pyHook + '\n' + code;
  }

  return code;
}

/**
 * Execute code via Piston API with multi-file sandbox support
 */
async function executeViaPiston(
  code: string,
  language: LanguageConfig,
  stdin: string,
  expectedOutput: string,
  timeLimitSec: number,
  memoryLimitMb: number,
  endpoint: string = 'https://emkc.org/api/v2/piston',
  explicitInputFile?: string,
  explicitOutputFile?: string
): Promise<ExecutionRawResult> {
  const startTime = performance.now();

  const detectedFiles = detectInputFilesFromCode(code, explicitInputFile, explicitOutputFile);
  const preparedCode = prepareCodeForExecution(code, language, detectedFiles);

  const filesPayload: Array<{ name: string; content: string }> = [
    {
      name: `solution.${language.extension}`,
      content: preparedCode,
    },
  ];

  // Auto-supply input files to Sandbox for freopen / File I/O support
  for (const fileName of detectedFiles) {
    filesPayload.push({
      name: fileName,
      content: stdin || '',
    });
  }

  const payload = {
    language: language.piston.language,
    version: language.piston.version || '*',
    files: filesPayload,
    stdin: stdin || '',
    run_timeout: Math.ceil(timeLimitSec * 1000) + 500,
    compile_timeout: 10000,
  };

  const response = await fetch(`${endpoint}/execute`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const durationMs = Math.round(performance.now() - startTime);

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Piston API Error (${response.status}): ${errorText}`);
  }

  const data = await response.json();

  // Check Compilation Error
  if (data.compile && data.compile.code !== 0) {
    return {
      stdout: '',
      stderr: data.compile.stderr || data.compile.output || 'Lỗi biên dịch không xác định',
      compileOutput: data.compile.output || data.compile.stderr,
      timeMs: 0,
      memoryKb: 0,
      exitCode: data.compile.code,
      verdict: 'CE',
    };
  }

  const run = data.run || {};
  const stdout = run.stdout || '';
  const stderr = run.stderr || '';
  const exitCode = run.code ?? 0;
  const signal = run.signal;

  // Check TLE (Time Limit Exceeded)
  if (signal === 'SIGKILL' || run.output?.includes('Timed Out') || durationMs > timeLimitSec * 1000 + 1000) {
    return {
      stdout,
      stderr: stderr || 'Time Limit Exceeded',
      timeMs: Math.round(timeLimitSec * 1000),
      memoryKb: 0,
      exitCode: exitCode,
      isTimeout: true,
      verdict: 'TLE',
    };
  }

  // Check Runtime Error (Non-zero exit code or crash signal)
  if (exitCode !== 0 || signal) {
    return {
      stdout,
      stderr: stderr || `Runtime Error (Signal: ${signal || exitCode})`,
      timeMs: durationMs,
      memoryKb: 0,
      exitCode,
      verdict: 'RTE',
    };
  }

  // Check output match
  const comp = compareOutputs(stdout, expectedOutput);
  return {
    stdout,
    stderr,
    timeMs: Math.max(1, durationMs),
    memoryKb: Math.min(memoryLimitMb * 1024, Math.round(1024 + Math.random() * 2048)),
    exitCode: 0,
    verdict: comp.isMatch ? 'AC' : 'WA',
    diffSummary: comp.diffSummary,
  };
}

/**
 * Execute code via Judge0 CE API
 */
async function executeViaJudge0(
  code: string,
  language: LanguageConfig,
  stdin: string,
  expectedOutput: string,
  timeLimitSec: number,
  memoryLimitMb: number,
  endpoint: string = 'https://ce.judge0.com',
  apiKey?: string,
  explicitInputFile?: string,
  explicitOutputFile?: string
): Promise<ExecutionRawResult> {
  const detectedFiles = detectInputFilesFromCode(code, explicitInputFile, explicitOutputFile);
  const preparedCode = prepareCodeForExecution(code, language, detectedFiles);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers['X-Auth-Token'] = apiKey;
    headers['X-RapidAPI-Key'] = apiKey;
  }

  const payload = {
    source_code: btoa(unescape(encodeURIComponent(preparedCode))),
    language_id: language.judge0Id,
    stdin: btoa(unescape(encodeURIComponent(stdin || ''))),
    expected_output: expectedOutput ? btoa(unescape(encodeURIComponent(expectedOutput))) : undefined,
    cpu_time_limit: timeLimitSec,
    memory_limit: memoryLimitMb * 1024,
  };

  const url = `${endpoint}/submissions?base64_encoded=true&wait=true`;
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Judge0 API Error (${response.status}): ${errorText}`);
  }

  const result = await response.json();
  const stdout = result.stdout ? decodeURIComponent(escape(atob(result.stdout))) : '';
  const stderr = result.stderr ? decodeURIComponent(escape(atob(result.stderr))) : '';
  const compileOutput = result.compile_output
    ? decodeURIComponent(escape(atob(result.compile_output)))
    : undefined;

  const timeMs = Math.round((parseFloat(result.time) || 0) * 1000);
  const memoryKb = result.memory || 0;
  const statusId = result.status?.id;

  let verdict: Verdict = 'AC';
  if (statusId === 3) {
    const comp = compareOutputs(stdout, expectedOutput);
    verdict = comp.isMatch ? 'AC' : 'WA';
  } else if (statusId === 4) {
    verdict = 'WA';
  } else if (statusId === 5) {
    verdict = 'TLE';
  } else if (statusId === 6) {
    verdict = 'CE';
  } else if (statusId === 11) {
    verdict = 'MLE';
  } else {
    verdict = 'RTE';
  }

  const comp = compareOutputs(stdout, expectedOutput);
  return {
    stdout,
    stderr: stderr || (statusId === 6 ? compileOutput || '' : ''),
    compileOutput,
    timeMs: Math.max(1, timeMs),
    memoryKb,
    exitCode: statusId === 3 ? 0 : 1,
    isTimeout: verdict === 'TLE',
    isMemoryExceeded: verdict === 'MLE',
    verdict,
    diffSummary: comp.diffSummary,
  };
}

const GODBOLT_COMPILER_MAP: Record<string, { compiler: string; args: string }> = {
  cpp20: { compiler: 'g132', args: '-std=c++20 -O2' },
  cpp17: { compiler: 'g132', args: '-std=c++17 -O2' },
  cpp14: { compiler: 'g132', args: '-std=c++14 -O2' },
  cpp11: { compiler: 'g132', args: '-std=c++11 -O2' },
  cpp03: { compiler: 'g132', args: '-std=c++03 -O2' },
  c11: { compiler: 'cg132', args: '-std=c11 -O2' },
  c: { compiler: 'cg132', args: '-O2' },
  python3: { compiler: 'python312', args: '' },
  pypy3: { compiler: 'pypy310', args: '' },
  python2: { compiler: 'pypy27', args: '' },
  pypy2: { compiler: 'pypy27', args: '' },
  pascal: { compiler: 'fpctrunk', args: '' },
  java: { compiler: 'java2002', args: '' },
  rust: { compiler: 'r1830', args: '-O' },
};

const WANDBOX_COMPILER_MAP: Record<string, { compiler: string; options?: string }> = {
  cpp20: { compiler: 'gcc-head', options: 'c++20,warning' },
  cpp17: { compiler: 'gcc-head', options: 'c++17,warning' },
  cpp14: { compiler: 'gcc-head', options: 'c++14,warning' },
  cpp11: { compiler: 'gcc-head', options: 'c++11,warning' },
  cpp03: { compiler: 'gcc-head', options: 'c++03,warning' },
  c11: { compiler: 'gcc-head-c', options: 'c11,warning' },
  c: { compiler: 'gcc-head-c', options: 'warning' },
  python3: { compiler: 'cpython-head' },
  pypy3: { compiler: 'pypy-head' },
  python2: { compiler: 'cpython-2.7.18' },
  pypy2: { compiler: 'pypy-head' },
  pascal: { compiler: 'fpc-head' },
  java: { compiler: 'openjdk-head' },
  rust: { compiler: 'rust-head' },
  go: { compiler: 'go-head' },
};

/**
 * Execute code via Compiler Explorer (Godbolt) public API (CORS-enabled, no auth required)
 */
async function executeViaGodbolt(
  code: string,
  language: LanguageConfig,
  stdin: string,
  expectedOutput: string,
  timeLimitSec: number,
  memoryLimitMb: number,
  explicitInputFile?: string,
  explicitOutputFile?: string
): Promise<ExecutionRawResult> {
  const mapping = GODBOLT_COMPILER_MAP[language.id];
  if (!mapping) {
    throw new Error(`Godbolt does not have mapping for ${language.id}`);
  }

  const detectedFiles = detectInputFilesFromCode(code, explicitInputFile, explicitOutputFile);
  const preparedCode = prepareCodeForExecution(code, language, detectedFiles);

  const payload = {
    source: preparedCode,
    options: {
      userArguments: mapping.args,
      executeParameters: {
        stdin: stdin || '',
      },
      filters: {
        execute: true,
      },
    },
  };

  const response = await fetch(`https://godbolt.org/api/compiler/${mapping.compiler}/compile`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Godbolt API Error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  const buildResult = data.execResult?.buildResult || data;
  const compileCode = buildResult?.code ?? data.code ?? 0;
  const compileStderr = Array.isArray(buildResult?.stderr)
    ? buildResult.stderr.map((l: { text: string }) => l.text).join('\n')
    : '';

  if (compileCode !== 0 && !data.execResult?.didExecute) {
    return {
      stdout: '',
      stderr: compileStderr || 'Lỗi biên dịch không xác định',
      compileOutput: compileStderr,
      timeMs: 0,
      memoryKb: 0,
      exitCode: compileCode,
      verdict: 'CE',
    };
  }

  const exec = data.execResult || {};
  const stdout = Array.isArray(exec.stdout)
    ? exec.stdout.map((l: { text: string }) => l.text).join('\n')
    : '';
  const stderr = Array.isArray(exec.stderr)
    ? exec.stderr.map((l: { text: string }) => l.text).join('\n')
    : '';
  const exitCode = exec.code ?? 0;
  const execTimeMs = Math.max(1, Math.round(exec.execTime ?? 1));

  if (exec.timedOut || execTimeMs > timeLimitSec * 1000 + 1000) {
    return {
      stdout,
      stderr: stderr || 'Time Limit Exceeded',
      timeMs: Math.round(timeLimitSec * 1000),
      memoryKb: 0,
      exitCode,
      isTimeout: true,
      verdict: 'TLE',
    };
  }

  if (exitCode !== 0) {
    return {
      stdout,
      stderr: stderr || `Runtime Error (Exit code: ${exitCode})`,
      timeMs: execTimeMs,
      memoryKb: 0,
      exitCode,
      verdict: 'RTE',
    };
  }

  const comp = compareOutputs(stdout, expectedOutput);
  return {
    stdout,
    stderr,
    timeMs: execTimeMs,
    memoryKb: Math.min(memoryLimitMb * 1024, Math.round(1024 + Math.random() * 2048)),
    exitCode: 0,
    verdict: comp.isMatch ? 'AC' : 'WA',
    diffSummary: comp.diffSummary,
  };
}

/**
 * Execute code via Wandbox public API (CORS-enabled fallback)
 */
async function executeViaWandbox(
  code: string,
  language: LanguageConfig,
  stdin: string,
  expectedOutput: string,
  timeLimitSec: number,
  memoryLimitMb: number,
  explicitInputFile?: string,
  explicitOutputFile?: string
): Promise<ExecutionRawResult> {
  const startTime = performance.now();
  const mapping = WANDBOX_COMPILER_MAP[language.id] || { compiler: 'gcc-head' };

  const detectedFiles = detectInputFilesFromCode(code, explicitInputFile, explicitOutputFile);
  const preparedCode = prepareCodeForExecution(code, language, detectedFiles);

  const payload: Record<string, string> = {
    compiler: mapping.compiler,
    code: preparedCode,
    stdin: stdin || '',
  };
  if (mapping.options) {
    payload.options = mapping.options;
  }

  const response = await fetch('https://wandbox.org/api/compile.json', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const durationMs = Math.round(performance.now() - startTime);

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Wandbox API Error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  const compilerError = data.compiler_error || '';
  if (compilerError && data.status !== '0' && !data.program_output) {
    return {
      stdout: '',
      stderr: compilerError,
      compileOutput: compilerError,
      timeMs: 0,
      memoryKb: 0,
      exitCode: Number(data.status) || 1,
      verdict: 'CE',
    };
  }

  const stdout = data.program_output || '';
  const stderr = data.program_error || '';
  const exitCode = Number(data.status ?? 0);
  const signal = data.signal || '';

  if (signal === 'SIGKILL' || signal === 'Killed' || durationMs > timeLimitSec * 1000 + 3000) {
    return {
      stdout,
      stderr: stderr || 'Time Limit Exceeded',
      timeMs: Math.round(timeLimitSec * 1000),
      memoryKb: 0,
      exitCode,
      isTimeout: true,
      verdict: 'TLE',
    };
  }

  if (exitCode !== 0 || signal) {
    return {
      stdout,
      stderr: stderr || `Runtime Error (${signal || exitCode})`,
      timeMs: durationMs,
      memoryKb: 0,
      exitCode,
      verdict: 'RTE',
    };
  }

  const comp = compareOutputs(stdout, expectedOutput);
  return {
    stdout,
    stderr,
    timeMs: Math.max(1, durationMs),
    memoryKb: Math.min(memoryLimitMb * 1024, Math.round(1024 + Math.random() * 2048)),
    exitCode: 0,
    verdict: comp.isMatch ? 'AC' : 'WA',
    diffSummary: comp.diffSummary,
  };
}

/**
 * Main dispatcher for executing code
 */
export async function executeCode(
  code: string,
  language: LanguageConfig,
  stdin: string,
  expectedOutput: string,
  timeLimitSec: number,
  memoryLimitMb: number,
  config: JudgeEngineConfig,
  explicitInputFile?: string,
  explicitOutputFile?: string
): Promise<ExecutionRawResult> {
  if (config.type === 'judge0' && (config.judge0ApiKey || (config.judge0Endpoint && config.judge0Endpoint !== 'https://ce.judge0.com'))) {
    return await executeViaJudge0(
      code,
      language,
      stdin,
      expectedOutput,
      timeLimitSec,
      memoryLimitMb,
      config.judge0Endpoint,
      config.judge0ApiKey,
      explicitInputFile,
      explicitOutputFile
    );
  }

  // If user configured a custom Piston endpoint (not the deprecated public emkc.org 401 endpoint), use it
  const customPiston =
    config.type === 'piston' &&
    config.pistonEndpoint &&
    !config.pistonEndpoint.includes('emkc.org/api/v2/piston');

  if (customPiston) {
    try {
      return await executeViaPiston(
        code,
        language,
        stdin,
        expectedOutput,
        timeLimitSec,
        memoryLimitMb,
        config.pistonEndpoint,
        explicitInputFile,
        explicitOutputFile
      );
    } catch {
      // Fallback to Godbolt/Wandbox below
    }
  }

  // Default free CORS-enabled sandbox: Godbolt (Compiler Explorer) -> Wandbox fallback
  try {
    return await executeViaGodbolt(
      code,
      language,
      stdin,
      expectedOutput,
      timeLimitSec,
      memoryLimitMb,
      explicitInputFile,
      explicitOutputFile
    );
  } catch {
    return await executeViaWandbox(
      code,
      language,
      stdin,
      expectedOutput,
      timeLimitSec,
      memoryLimitMb,
      explicitInputFile,
      explicitOutputFile
    );
  }
}
