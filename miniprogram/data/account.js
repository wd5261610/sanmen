// Reference-only display data. Replace with authenticated backend responses before enabling account services.
const profile = { name: 'Lai Shangjun', memberId: '9673854021', level: '普通会员', mall: '渔洲易选' };
const balances = [
  { id: 'electronic', value: '213.57', label: '可用抵扣券余额' },
  { id: 'consumption', value: '0.00', label: '可用消费券余额' },
  { id: 'reportingPoints', value: '0.00', label: '算力积分' },
  { id: 'quota', value: '0.00', label: '消费积分' }
];
const orderStates = [
  { id: 'unpaid', name: '待支付', image: '/assets/account-order-unpaid.png', count: 2 },
  { id: 'shipping', name: '待发货', image: '/assets/account-order-shipping.png' },
  { id: 'receiving', name: '待收货', image: '/assets/account-order-receiving.png' },
  { id: 'aftersales', name: '退货/售后', image: '/assets/account-order-aftersales.png' }
];
const activityStats = [
  { id: 'teams', value: 10, name: '10单成团' },
  { id: 'pending', value: 9, name: '未中奖' },
  { id: 'won', value: 1, name: '中奖' }
];
const promotions = [
  { id: 'share', name: '分享好友', image: '/assets/account-share.png' },
  { id: 'friends', name: '我的好友', image: '/assets/account-friends.png' }
];
const merchantServices = [
  { id: 'stores', name: '门店列表', image: '/assets/account-merchant-join.png' },
  { id: 'linked', name: '我的门店', image: '/assets/account-merchant-linked.png' },
  { id: 'shop', name: '经营指引', image: '/assets/account-merchant-guide.png' }
];
// 更多服务只保留 4 项：地址管理、开票服务、提交反馈、客服中心。
// 银行卡、注册执照、业务申诉、查看评论、帮助服务、合同签署已隐藏（数据与页面仍在，
// 需要恢复时把对应条目加回即可，不要改动其他页面）。
const moreServices = [
  { id: 'address', name: '地址管理', image: '/assets/account-address.png' },
  { id: 'invoice', name: '开票服务', image: '/assets/account-invoice.png' },
  { id: 'feedback', name: '提交反馈', image: '/assets/account-feedback.png' },
  { id: 'support', name: '客服中心', image: '/assets/account-support.png' }
];
module.exports = { profile, balances, orderStates, activityStats, promotions, merchantServices, moreServices };
