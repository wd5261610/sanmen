import { fail } from './domain.mjs';

// No provider is configured yet. These ports must never return fake payment
// instructions, success receipts, or credit balances before channel verification.
export const offlinePaymentStatus = () => ({ configured: false, provider: null, cashSettlement: 'unconfigured', withdrawal: 'unconfigured', notice: '第三方支付与打款接口待接入，当前不会发起真实收付款' });
export function createOfflineCashPayment() { fail('第三方支付接口尚未配置，当前未扣除任何券，也未发起现金收款', 503); }
export function releaseOfflineCashSettlement() { fail('现金沉淀及自动打款接口尚未配置', 503); }
export function payOfflineMerchantWithdrawal() { fail('商家提现打款接口尚未配置，审核通过后保留待打款，不会标记已付款', 503); }
