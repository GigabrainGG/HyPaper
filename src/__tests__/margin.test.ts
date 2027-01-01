import { describe, it, expect, vi } from 'vitest';

// Mock redis to prevent real connection during import
vi.mock('../store/redis.js', () => ({
  redis: {},
}));

import { calculateMaintenanceMargin, calculatePositionUnrealizedPnl } from '../engine/margin.js';

describe('margin calculations', () => {
  describe('calculatePositionUnrealizedPnl', () => {
    it('returns 0 for zero position', () => {
      expect(calculatePositionUnrealizedPnl('0', '50000', '51000')).toBe('0');
    });

    describe('long positions (szi > 0)', () => {
      it('calculates profit when price goes up', () => {
        // Long 1 BTC @ 50000, mark at 51000 → PnL = (51000-50000)*1 = 1000
        expect(calculatePositionUnrealizedPnl('1', '50000', '51000')).toBe('1000');
      });

      it('calculates loss when price goes down', () => {
        // Long 1 BTC @ 50000, mark at 49000 → PnL = (49000-50000)*1 = -1000
        expect(calculatePositionUnrealizedPnl('1', '50000', '49000')).toBe('-1000');
      });

      it('handles fractional sizes', () => {
        // Long 0.5 BTC @ 50000, mark at 52000 → PnL = (52000-50000)*0.5 = 1000
        expect(calculatePositionUnrealizedPnl('0.5', '50000', '52000')).toBe('1000');
      });

      it('returns 0 when mark equals entry', () => {
        expect(calculatePositionUnrealizedPnl('1', '50000', '50000')).toBe('0');
      });
    });

    describe('short positions (szi < 0)', () => {
      it('calculates profit when price goes down', () => {
        // Short 1 BTC @ 50000, mark at 49000 → PnL = (50000-49000)*1 = 1000
        expect(calculatePositionUnrealizedPnl('-1', '50000', '49000')).toBe('1000');
      });

      it('calculates loss when price goes up', () => {
        // Short 1 BTC @ 50000, mark at 51000 → PnL = (50000-51000)*1 = -1000
        expect(calculatePositionUnrealizedPnl('-1', '50000', '51000')).toBe('-1000');
      });

      it('handles fractional short sizes', () => {
        // Short 2.5 ETH @ 3000, mark at 2800 → PnL = (3000-2800)*2.5 = 500
        expect(calculatePositionUnrealizedPnl('-2.5', '3000', '2800')).toBe('500');
      });
    });

    describe('realistic trading scenarios', () => {
      it('large BTC long with small price movement', () => {
        // Long 10 BTC @ 97500, mark at 97510
        const pnl = calculatePositionUnrealizedPnl('10', '97500', '97510');
        expect(pnl).toBe('100');
      });

      it('small ETH short with big price drop', () => {
        // Short 0.1 ETH @ 3500, mark at 3000
        const pnl = calculatePositionUnrealizedPnl('-0.1', '3500', '3000');
        expect(pnl).toBe('50');
      });
    });
  });

  describe('calculateMaintenanceMargin', () => {
    const btc = [{ lowerBound: '0.0', maxLeverage: 40 }, { lowerBound: '150000000.0', maxLeverage: 20 }];

    it('is half the initial margin at max leverage', () => {
      expect(calculateMaintenanceMargin('100000', btc)).toEqual({ margin: '1250', rate: '0.0125' });
    });

    it('equals notional * rate - deduction above the first tier', () => {
      // HL: deduction = 150M * (0.025 - 0.0125) = 1,875,000
      expect(calculateMaintenanceMargin('200000000', btc)).toEqual({ margin: '3125000', rate: '0.025' });
    });
  });
});
