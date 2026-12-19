// Q Learning Workspace, 2026-12-17. Extend the vendored Q2 distribution only.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const tmp = mkdtempSync(join(tmpdir(), 'q-siwc-build-'));
execFileSync('tar', ['-xf', resolve('vendor/siwc-local-0.1.0-q2.tgz'), '-C', tmp]);
function patch(file, from, to) {
  const path = join(tmp, 'package/dist', file);
  const source = readFileSync(path, 'utf8');
  if (!source.includes(from)) throw new Error('Unexpected Q2 content in ' + file);
  writeFileSync(path, '// Modified by Q Learning Workspace 2026-12-17: optional reasoning effort.\n' + source.replace(from, to));
}
patch('responses.js', 'model: options.model,', `model: options.model,
            ...(options.reasoningEffort ? { reasoning: { effort: options.reasoningEffort } } : {}),`);
patch('models.js', 'result.push({ slug: model.slug, displayName: model.display_name });', `const levels = model.supported_reasoning_levels ?? model.supported_reasoning_efforts;
        const efforts = Array.isArray(levels)
            ? levels.map(level => typeof level === "string" ? level : level?.effort).filter(e => typeof e === "string")
            : undefined;
        result.push({ slug: model.slug, displayName: model.display_name,
            ...(efforts ? { reasoningEfforts: efforts } : {}) });`);
patch('types.d.ts', 'displayName: string;', 'displayName: string;\n    reasoningEfforts?: string[];');
patch('types.d.ts', 'imageUrls?: string[];', 'imageUrls?: string[];\n    reasoningEffort?: string;');
execFileSync('tar', ['-czf', resolve('vendor/siwc-local-0.1.0-q3.tgz'), '-C', tmp, 'package']);
