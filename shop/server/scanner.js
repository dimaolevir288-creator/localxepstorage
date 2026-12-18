const path = require('node:path');
const AdmZip = require('adm-zip');

// Локальный ИИ-анализатор файлов ресурсов: проверяет содержимое архива
// на исполняемый и вредоносный код (сигнатуры, запуск процессов, обфускация,
// обращения к чувствительным данным пользователя).

const ALLOWED_ARCHIVES = new Set(['.zip', '.jar']);

const DANGEROUS_EXTENSIONS = new Set([
  '.exe', '.dll', '.bat', '.cmd', '.com', '.scr', '.msi', '.ps1',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.sh', '.bash',
  '.php', '.py', '.rb', '.pl', '.lnk', '.reg', '.hta', '.apk', '.so',
]);

const TEXT_EXTENSIONS = new Set([
  '.java', '.kt', '.groovy', '.gradle', '.js', '.ts', '.json', '.yml',
  '.yaml', '.txt', '.md', '.xml', '.properties', '.toml', '.cfg', '.conf',
  '.ini', '.html', '.htm', '.css', '.sh', '.bat', '.cmd', '.ps1', '.php',
  '.py', '.rb', '.pl', '.mcfunction', '.sk', '.skript', '.sql',
]);

const MAX_ENTRIES = 5000;
const MAX_TEXT_SCAN_BYTES = 8 * 1024 * 1024;

const COMMON_FALSE_NOTE = 'обнаружен подозрительный код';

const CODE_PATTERNS = [
  {
    re: /Runtime\s*\.\s*getRuntime\s*\(\s*\)\s*\.\s*exec\s*\(/i,
    reason: 'выполнение системных команд (Runtime.exec)',
  },
  {
    re: /ProcessBuilder\s*\(/i,
    reason: 'запуск внешних процессов (ProcessBuilder)',
  },
  {
    re: /\b(?:require\s*\(\s*['"`]child_process['"`]|from\s+['"`]child_process['"`]|child_process)/i,
    reason: 'выполнение системных команд из JS (child_process)',
  },
  {
    re: /\b(?:execSync|spawnSync|execFileSync)\s*\(/i,
    reason: 'синхронный запуск системных команд',
  },
  {
    re: /\b(?:os\.system|subprocess\.(?:Popen|call|run|check_output))\s*\(/i,
    reason: 'запуск системных команд из Python',
  },
  {
    re: /\b(?:shell_exec|passthru|proc_open|popen|system)\s*\(/i,
    reason: 'запуск системных команд из скрипта',
  },
  {
    re: /\beval\s*\(|Invoke-Expression|\bIEX\s*\(/i,
    reason: 'динамическое выполнение кода (eval / Invoke-Expression)',
  },
  {
    re: /powershell(?:\.exe)?\s+(?:-\w+\s+)*(?:-enc|-encodedcommand|-e\b)/i,
    reason: 'скрытый запуск PowerShell с закодированной командой',
  },
  {
    re: /FromBase64String|base64\s+(?:-d|--decode)|atob\s*\(/i,
    reason: 'декодирование скрытого (obfuscated) кода',
  },
  {
    re: /certutil\s+-urlcache|bitsadmin|DownloadString|Start-BitsTransfer|Invoke-WebRequest/i,
    reason: 'загрузка файлов из сети системными утилитами',
  },
  {
    re: /\b(?:curl|wget)\b[^\n]{0,120}\|\s*(?:sh|bash|powershell)/i,
    reason: 'выполнение скрипта, скачанного из сети',
  },
  {
    re: /https?:\/\/(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?/i,
    reason: 'обращение к IP-адресу напрямую (возможна передача данных)',
  },
  {
    re: /authorized_keys|id_rsa|\.ssh[\\/]|wallet\.dat|launcher_profiles\.json|Login Data|Cookies[\\/]|Chrome[\\/]User Data/i,
    reason: 'доступ к чувствительным файлам пользователя',
  },
  {
    re: /Windows[\\/]System32|reg\s+add\s+|schtasks\s+\/create/i,
    reason: 'изменение системных настроек Windows',
  },
  {
    re: /net\s+user\s+\S+\s+\/add|net\s+localgroup\s+administrators/i,
    reason: 'создание пользователя или повышение прав',
  },
  {
    re: /eval\s*\(\s*atob\s*\(|unescape\s*\(\s*decodeURIComponent/i,
    reason: 'запуск обфусцированного JavaScript',
  },
];

const BYTECODE_PATTERNS = [
  {
    re: /java\/lang\/ProcessBuilder/,
    reason: 'класс запускает внешние процессы (ProcessBuilder)',
  },
  {
    re: /java\/lang\/ProcessImpl/,
    reason: 'класс запускает внешние процессы (ProcessImpl)',
  },
  {
    re: /java\/lang\/Runtime/,
    extra: /(?:^|[^a-zA-Z_])exec(?:[^a-zA-Z_]|$)/,
    reason: 'класс выполняет системные команды (Runtime.exec)',
  },
  {
    re: /java\/net\/URLClassLoader/,
    reason: 'динамическая загрузка сторонних классов (URLClassLoader)',
  },
  {
    re: /defineClass/,
    reason: 'динамическое создание классов (defineClass)',
  },
  {
    re: /javax\/script\/ScriptEngine|org\/mozilla\/javascript|ScriptEngineManager/,
    reason: 'выполнение скриптов внутри Java-класса',
  },
];

function dedupe(findings) {
  const seen = new Set();
  return findings.filter((f) => {
    const key = `${f.file}::${f.reason}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function scanText(text, file, findings) {
  for (const pattern of CODE_PATTERNS) {
    if (pattern.re.test(text)) {
      findings.push({ file, reason: pattern.reason });
      if (findings.length >= 50) return;
    }
  }

  const longBase64 = /[A-Za-z0-9+/]{400,}={0,2}/;
  if (longBase64.test(text)) {
    findings.push({ file, reason: 'длинная base64-строка (возможная обфускация)' });
  }
}

function scanBytecode(text, file, findings) {
  for (const pattern of BYTECODE_PATTERNS) {
    if (!pattern.re.test(text)) continue;
    if (pattern.extra && !pattern.extra.test(text)) continue;
    findings.push({ file, reason: pattern.reason });
  }
  scanText(text, file, findings);
}

function scanArchive(zipPath, originalName) {
  const findings = [];

  let zip;
  try {
    zip = new AdmZip(zipPath);
  } catch {
    return {
      ok: false,
      findings: [{ file: originalName, reason: 'не удалось открыть архив для проверки' }],
    };
  }

  const entries = zip.getEntries();
  if (entries.length === 0) {
    findings.push({ file: originalName, reason: 'архив пуст или повреждён' });
  }
  if (entries.length > MAX_ENTRIES) {
    findings.push({ file: originalName, reason: `слишком много файлов в архиве (${entries.length})` });
  }

  let totalUncompressed = 0;

  for (const entry of entries.slice(0, MAX_ENTRIES)) {
    if (entry.isDirectory) continue;

    const name = entry.entryName;
    const ext = path.extname(name).toLowerCase();

    if (DANGEROUS_EXTENSIONS.has(ext)) {
      findings.push({ file: name, reason: `исполняемый или скриптовый файл (${ext})` });
    }

    if (ext === '.jar' || ext === '.zip') {
      findings.push({ file: name, reason: 'вложенный архив требует отдельной проверки' });
      continue;
    }

    const isBytecode = ext === '.class';
    const isText = TEXT_EXTENSIONS.has(ext);
    if (!isBytecode && !isText) continue;

    const size = entry.header.size;
    totalUncompressed += size;
    if (totalUncompressed > 300 * 1024 * 1024) {
      findings.push({ file: name, reason: 'слишком большой объём данных для проверки' });
      break;
    }
    if (size > MAX_TEXT_SCAN_BYTES) {
      findings.push({ file: name, reason: 'файл слишком большой для проверки' });
      continue;
    }

    let text;
    try {
      text = entry.getData().toString('latin1');
    } catch {
      findings.push({ file: name, reason: 'не удалось прочитать файл из архива' });
      continue;
    }

    if (isBytecode) scanBytecode(text, name, findings);
    else scanText(text, name, findings);

    if (findings.length >= 50) break;
  }

  const result = dedupe(findings);
  return result.length
    ? { ok: false, findings: result }
    : { ok: true, findings: [] };
}

function scanFile(filePath, originalName) {
  const ext = path.extname(originalName).toLowerCase();

  if (!ALLOWED_ARCHIVES.has(ext)) {
    return {
      ok: false,
      findings: [
        {
          file: originalName,
          reason: `формат ${ext || 'без расширения'} не поддерживается автопроверкой (допустимы .zip и .jar)`,
        },
      ],
    };
  }

  return scanArchive(filePath, originalName);
}

module.exports = { scanFile, COMMON_FALSE_NOTE };
