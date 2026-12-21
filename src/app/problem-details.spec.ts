import { BadRequestException, type ArgumentsHost } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { ApiExceptionFilter } from './http.js';

describe('ApiExceptionFilter Problem Details', () => {
  it('includes stable type URI, instance, and backwards-compatible fields', () => {
    const json = vi.fn();
    const status = vi.fn(() => ({ json, header: vi.fn() }));
    const host = {
      switchToHttp: () => ({
        getRequest: () => ({ originalUrl: '/v1/pools/123' }),
        getResponse: () => ({ status }),
      }),
    } as unknown as ArgumentsHost;

    const filter = new ApiExceptionFilter({
      reporter: { capture: vi.fn() },
    } as never);

    filter.catch(new BadRequestException({ error: 'VALIDATION', message: 'Invalid amount' }), host);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'https://sorobanpool.app/errors/validation',
        instance: '/v1/pools/123',
        error: 'VALIDATION',
        message: 'Invalid amount',
      }),
    );
  });
});
