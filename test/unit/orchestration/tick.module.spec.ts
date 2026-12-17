import { Logger } from '@nestjs/common';
import { loadConfig } from '../../../src/config/app-config.js';
import { TickModule } from '../../../src/orchestration/tick.module.js';
import { testEnv } from '../../support/test-env.js';

// Los avisos del arranque en modo tick.
const tickEnv = {
  ...testEnv,
  EINVOICE_WORKER_ENABLED: 'false',
  EINVOICE_TICK_SECRET: 's'.repeat(32),
  SRI_CONNECT_TIMEOUT: '5s',
  SRI_READ_TIMEOUT: '20s',
};

function warningsWith(env: NodeJS.ProcessEnv): string[] {
  const warnings: string[] = [];
  const spy = vi.spyOn(Logger.prototype, 'warn').mockImplementation((message: unknown) => {
    warnings.push(String(message));
  });
  try {
    TickModule.register(loadConfig(env));
  } finally {
    spy.mockRestore();
  }
  return warnings;
}

it.each(['1000', '25000'])('avisa si EINVOICE_INLINE_BUDGET_MS (%s) no cubre una llamada al SRI', (budget) => {
  const warnings = warningsWith({ ...tickEnv, EINVOICE_INLINE_BUDGET_MS: budget });

  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('EINVOICE_INLINE_BUDGET_MS');
  expect(warnings[0]).toContain('25000 ms');
});

it('con un presupuesto que la cubre no avisa', () => {
  expect(warningsWith(tickEnv)).toEqual([]);
  expect(warningsWith({ ...tickEnv, EINVOICE_INLINE_BUDGET_MS: '25001' })).toEqual([]);
});

it('sin modo tick el presupuesto en segundo plano da igual: no avisa', () => {
  expect(warningsWith({ ...testEnv, EINVOICE_INLINE_BUDGET_MS: '1' })).toEqual([]);
});
