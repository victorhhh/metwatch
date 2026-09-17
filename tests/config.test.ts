import { describe, expect, test } from 'bun:test';
import { resolveConfig } from '../src/core/config.ts';
import { DEFAULT_CONFIG } from '../src/types/config.types.ts';

describe('resolveConfig', () => {
  test('empty object yields defaults without warnings', () => {
    expect(resolveConfig({})).toEqual({ config: DEFAULT_CONFIG, warnings: [] });
  });

  test('non-object root falls back to defaults', () => {
    const { config, warnings } = resolveConfig([1, 2]);
    expect(config).toEqual(DEFAULT_CONFIG);
    expect(warnings).toHaveLength(1);
  });

  test('valid values are applied and panels merged', () => {
    const { config, warnings } = resolveConfig({
      refreshInterval: 1000,
      maxProcesses: 20,
      watchedProcesses: [{ name: 'node', label: 'Node' }],
      managedProcesses: [{ name: 'api', command: 'bun', args: ['run', 'api.ts'], inspect: true }],
      panels: { disk: false },
    });
    expect(warnings).toEqual([]);
    expect(config.refreshInterval).toBe(1000);
    expect(config.maxProcesses).toBe(20);
    expect(config.watchedProcesses).toEqual([{ name: 'node', label: 'Node' }]);
    expect(config.managedProcesses).toEqual([
      { name: 'api', command: 'bun', args: ['run', 'api.ts'], autoRestart: true, inspect: true },
    ]);
    expect(config.panels).toMatchObject({ disk: false, cpu: true });
  });

  test('invalid values are dropped with warnings', () => {
    const { config, warnings } = resolveConfig({
      refreshInterval: 'fast',
      maxProcesses: -1,
      managedProcesses: [{ name: 'bad' }, { name: 'ok', command: 'node' }],
      panels: { disk: 'no', bogus: true },
    });
    expect(config.refreshInterval).toBe(DEFAULT_CONFIG.refreshInterval);
    expect(config.maxProcesses).toBe(DEFAULT_CONFIG.maxProcesses);
    expect(config.managedProcesses.map(d => d.name)).toEqual(['ok']);
    expect(config.panels.disk).toBe(true);
    expect(warnings).toHaveLength(5);
  });

  test('refreshInterval below the minimum is raised', () => {
    const { config, warnings } = resolveConfig({ refreshInterval: 100 });
    expect(config.refreshInterval).toBe(500);
    expect(warnings).toHaveLength(1);
  });
});
