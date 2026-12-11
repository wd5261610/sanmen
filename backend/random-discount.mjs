import { createHash } from 'node:crypto';

/**
 * 随机立减开关。
 *
 * 业务上不设开关（线上始终生效）。这个环境变量只为测试可复现而存在：
 * `tests/fixtures/commerce-app.mjs` 会把它置 0，避免每个金额断言都被
 * 「随机少 1–49 分」打成红；要验立减本身的测试显式置 1（见 tests/random-discount.test.mjs）。
 */
export function randomDiscountEnabled() {
  return process.env.FHBOSS_RANDOM_DISCOUNT !== '0';
}

/**
 * 随机立减金额（分）。
 *
 * 规则：在 1–49 分内均匀取值，且不超过现金应付减 1 分，保证用户实付至少 1 分。
 * 用 requestId 派生的哈希做种子，使「结算报价」和「实际下单」拿到同一个立减金额，
 * 避免页面显示减 0.23、提交后却变成 0.41。
 */
export function randomDiscountCentsFor(seed, cashCents) {
  if (!randomDiscountEnabled()) return 0;
  const cash = Number(cashCents);
  if (!seed || !Number.isSafeInteger(cash) || cash <= 1) return 0;
  const max = Math.min(49, cash - 1);
  if (max <= 0) return 0;
  const digest = createHash('sha256').update(String(seed)).digest();
  // 拒绝采样，避免取模带来的轻微分布偏差。
  const limit = Math.floor(0x100000000 / max) * max;
  let value = digest.readUInt32BE(0);
  if (value >= limit) {
    for (let offset = 4; offset + 4 <= digest.length; offset += 4) {
      value = digest.readUInt32BE(offset);
      if (value < limit) break;
    }
  }
  return (value % max) + 1;
}
