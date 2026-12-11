// Display copy requested in the user's two reference screenshots, 2026-10-25.
// This document does not configure payments, draws, rewards or eligibility.
module.exports = {
  title: '渔家欢消费促销活动公示',
  rules: [
    { id: 'draw', icon: '/assets/activity-check.png', label: '10单成团开奖：', body: '9单未中奖、1单中奖，自愿参与' },
    { id: 'payment', icon: '/assets/activity-check.png', label: '支付：', body: '40%抵扣券＋60%现金，现金由随行付在线收取' },
    { id: 'unselected', icon: '/assets/activity-point.png', label: '未中奖：', body: '抵扣券退回账户；现金本单活动结束即退回随行付原账户，另发本单金额1%消费券' },
    { id: 'selected', icon: '/assets/activity-point.png', label: '中奖：', body: '得实物商品，现金支付部分3倍消费积分，参与平台周期消费券分配' },
    { id: 'leader', icon: '/assets/activity-point.png', label: '团长开团激励：', body: '开团商品单笔售价的5%，按60%消费券＋40%抵扣券发放' },
    { id: 'referral', icon: '/assets/activity-point.png', label: '推荐助力权益：', body: '未中奖会员的直推上级按订单金额2%得消费券60%＋抵扣券40%' }
  ],
  noteTitle: '特别说明',
  note: '所有券、积分仅平台内消费抵扣，不可提现！\n本活动仅为商品促销抽奖活动，非理财投资，无保本、固定收益承诺。',
  date: '2026.8.13–9.12'
};
