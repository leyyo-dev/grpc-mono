import { readdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';

describe('package', () => {
  test('[grpc-t76] loads', async () => {
    assert.notEqual(await import('@leyyo/grpc'), undefined);
  });

  test('[grpc-t177] never depends on @leyyo/app-infra: no section of its package.json, no import of its code', () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as Record<string, unknown>;
    for (const section of [
      'dependencies',
      'peerDependencies',
      'optionalDependencies',
      'devDependencies',
    ]) {
      const names = Object.keys((pkg[section] as Record<string, string> | undefined) ?? {});
      assert.ok(!names.includes('@leyyo/app-infra'), section);
    }
    const src = new URL('../src/', import.meta.url);
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) =>
      f.endsWith('.ts'),
    );
    assert.ok(files.length > 0);
    for (const file of files) {
      assert.ok(!readFileSync(new URL(file, src), 'utf8').includes("'@leyyo/app-infra"), file);
    }
  });
});
