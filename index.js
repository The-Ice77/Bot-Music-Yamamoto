import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ZodError } from 'zod';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(rootDir, 'src');
const distEntry = path.join(rootDir, 'dist', 'index.js');
const tsconfigPath = path.join(rootDir, 'tsconfig.json');

function getLatestMtimeMs(targetPath) {
  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    return 0;
  }

  let latest = stat.mtimeMs;
  if (!stat.isDirectory()) {
    return latest;
  }

  let entries;
  try {
    entries = fs.readdirSync(targetPath, { withFileTypes: true });
  } catch {
    return latest;
  }

  for (const entry of entries) {
    const childMtime = getLatestMtimeMs(path.join(targetPath, entry.name));
    if (childMtime > latest) {
      latest = childMtime;
    }
  }

  return latest;
}

function needsBuild() {
  if (!fs.existsSync(distEntry)) {
    return true;
  }
  if (!fs.existsSync(srcDir)) {
    return false;
  }

  let distStat;
  try {
    distStat = fs.statSync(distEntry);
  } catch {
    return true;
  }

  const latestSourceMtime = Math.max(getLatestMtimeMs(srcDir), getLatestMtimeMs(tsconfigPath));
  return latestSourceMtime > distStat.mtimeMs;
}

if (needsBuild()) {
  const tscBin = path.join(rootDir, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!fs.existsSync(tscBin)) {
    process.stderr.write(
      'Compilador TypeScript não encontrado; execute "npm install --include=dev && npm run build"\n',
    );
    process.exit(1);
  }

  process.stdout.write('[boot] Compilando TypeScript...\n');
  const buildStart = Date.now();
  const result = spawnSync(process.execPath, [tscBin], {
    cwd: rootDir,
    stdio: 'inherit',
  });

  if (result.error || result.status !== 0) {
    if (result.error) {
      process.stderr.write(`Falha ao compilar TypeScript: ${result.error.message}\n`);
    } else if (result.signal) {
      process.stderr.write(
        `Compilação TypeScript interrompida pelo sinal ${result.signal} (possível limite de memória/OOM no container).\n`,
      );
    } else {
      process.stderr.write(`Compilação TypeScript falhou com código ${result.status}.\n`);
    }
    process.exit(result.status ?? 1);
  }

  const elapsedMs = Date.now() - buildStart;
  process.stdout.write(`[boot] Compilação TypeScript concluída em ${elapsedMs}ms.\n`);
}

process.stdout.write('[boot] Iniciando bot...\n');
const { main, formatStartupError } = await import(pathToFileURL(distEntry).href);

main().catch((error) => {
  if (!(error instanceof ZodError)) {
    process.stderr.write(`Falha fatal na inicialização: ${formatStartupError(error)}\n`);
  }
  process.exitCode = 1;
});
