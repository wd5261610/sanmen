const text = (key, label, extra = {}) => ({ key, label, type: 'text', ...extra });
const number = (key, label, extra = {}) => ({ key, label, type: 'number', min: 0, ...extra });
const select = (key, label, options, extra = {}) => ({ key, label, type: 'select', options, ...extra });
const status = select('status', '状态', { normal: '正常', hidden: '隐藏' });
export const schemas = {
  memberRequests: { title: '会员申请与反馈', columns: ['name', 'type', 'contact', 'status', 'reply', 'createdAt'], fields: [text('name', '会员姓名', { required: true }), text('memberId', '会员内部ID', { required: true }), select('type', '申请类型', { feedback: '意见反馈', appeal: '业务申诉', join: '商户入驻', license: '执照咨询', invoice: '开票申请', bank: '银行资料登记', contract: '合同资料登记' }), text('orderId', '关联订单'), text('content', '申请内容', { required: true, type: 'textarea' }), text('contact', '联系方式', { required: true }), select('status', '处理状态', { pending: '待处理', processing: '处理中', completed: '已完成', rejected: '已拒绝' }), text('reply', '回复内容', { type: 'textarea' })] },
  products: { title: '宝贝', columns: ['image', 'name', 'category', 'memberPrice', 'stock', 'paymentRatio', 'status'], fields: [text('name', '宝贝标题', { required: true }), text('subtitle', '副标题'), text('category', '商品类目', { required: true }), text('brand', '宝贝品牌'), select('placement', '前端展示位置', { home: '首页礼盒', discover: '好物优选', catalog: '专区商品' }), text('categories', '专区 ID（逗号分隔）'), number('weigh', '排序权重'), select('selfPickup', '是否自提', { no: '否', yes: '是' }), select('pickupDisabled', '配送方式', { allow: '允许自提', no: '仅支持配送' }), text('image', '宝贝主图', { type: 'image', required: true }), text('description', '商品描述', { type: 'textarea' }), text('content', '商品详情', { type: 'textarea' }), number('retailPrice', '原价 / 零售价'), number('memberPrice', '自提价（配送价 = 自提价 + 运费）'), number('purchasePrice', '进货价'), number('settlementPrice', '结算价'), number('pv', 'PV'), number('deduction', '抵扣额'), number('electronicPercent', '抵扣券比例（历史字段，仅供存量订单退款核对；新单按让利比例派生，勿再填写）', { integer: true, min: 0, max: 100, default: 50 }), number('consumptionPercent', '消费券比例（%，仅特惠套餐；与抵扣券合计不超过100）', { integer: true, min: 0, max: 100, default: 0 }), number('boostPercentXfq', '直推奖转消费券（%，仅特惠套餐；两段合计不超过30）', { integer: true, min: 0, max: 30, default: 0 }), number('boostPercentCny', '直推奖转抵扣券（%，仅特惠套餐；两段合计不超过30）', { integer: true, min: 0, max: 30, default: 0 }), number('rebateBps', '让利比例（基点，500–3500，即 5%–35%；好物优选与自营专区通用，抵扣券比例恒等于其一半）', { integer: true, min: 0, max: 3500, default: 1000 }), number('points', '积分'), number('stock', '库存', { integer: true }), number('weight', '重量（kg）'), text('sn', '产品编码'), text('freightId', '运费模板 ID'), select('status', '上架状态', { normal: '出售中', hidden: '仓库中', pending: '审核中' })] },
  categories: { title: '类目', columns: ['image', 'name', 'scope', 'parentId', 'weigh', 'status'], fields: [text('name', '类目名称', { required: true }), text('parentId', '上级类目 ID'), select('scope', '类目范围', { catalog: '首页专区', region: '特产地区', discover: '好物优选', store: '线下门店' }), text('image', '类目图片', { type: 'image' }), number('weigh', '排序权重'), status] },
  brands: { title: '品牌', columns: ['image', 'name', 'category', 'status'], fields: [text('name', '品牌名称', { required: true }), text('category', '品牌类目'), text('image', '品牌图片', { type: 'image' }), status] },
  pages: { title: '店铺装修', columns: ['name', 'position', 'image', 'status'], fields: [text('name', '页面 / 横幅名称', { required: true }), select('position', '展示位置', { home: '首页横幅', discover: '优选横幅', custom: '自定义单页' }), text('image', '横幅图片', { type: 'image' }), text('content', '页面内容', { type: 'textarea' }), text('categoryId', '跳转专区 ID'), number('weigh', '排序权重'), status] },
  groupProducts: { title: '拼团商品', columns: ['name', 'productId', 'groupPrice', 'teamSize', 'status'], fields: [text('name', '拼团商品名称', { required: true }), text('productId', '宝贝 ID', { required: true }), number('groupPrice', '拼团价格'), number('teamSize', '成团人数', { integer: true, min: 2 }), number('validHours', '成团时限（小时）'), number('purchaseLimit', '限购数量', { integer: true }), text('ladderRules', '阶梯规则说明', { type: 'textarea' }), status] },
  groups: { title: '拼团记录', columns: ['name', 'productId', 'leader', 'joined', 'teamSize', 'status'], fields: [text('name', '拼团编号', { required: true }), text('productId', '拼团商品 ID'), text('leader', '团长'), number('joined', '已参团人数', { integer: true }), number('teamSize', '成团人数', { integer: true }), text('endAt', '截止时间', { type: 'datetime-local' }), select('status', '拼团状态', { pending: '拼团中', success: '已成团', failed: '未成团' })] },
  videos: { title: '种草内容', columns: ['image', 'name', 'type', 'views', 'status'], fields: [text('name', '内容标题', { required: true }), select('type', '内容类型', { video: '短视频', new: '宝贝上新', want: '种草', show: '买家秀' }), text('image', '封面图片', { type: 'image' }), text('videoUrl', '视频地址'), text('productId', '关联宝贝 ID'), text('content', '内容描述', { type: 'textarea' }), number('views', '浏览量', { integer: true }), status] },
  activities: { title: '活动', columns: ['name', 'type', 'startAt', 'endAt', 'status'], fields: [text('name', '活动名称', { required: true }), select('type', '活动类型', { baxian: '渔家乐', direct: '厂家直销', postage: '包邮优惠', discount: '满减', flash: '秒杀', subsidy: '补贴活动', rewards: '逛店集福' }), text('startAt', '开始时间', { type: 'datetime-local' }), text('endAt', '结束时间', { type: 'datetime-local' }), text('content', '活动规则', { type: 'textarea' }), text('productId', '关联宝贝 ID'), status] },
  coupons: { title: '优惠券', columns: ['name', 'type', 'value', 'minimum', 'quantity', 'status'], fields: [text('name', '优惠券名称', { required: true }), select('type', '优惠类型', { reduction: '满减券', discount: '折扣券', postage: '包邮券' }), number('value', '面额 / 折扣（折扣填 1–10）'), number('minimum', '最低消费金额'), number('quantity', '发行数量', { integer: true }), text('endAt', '失效时间', { type: 'datetime-local' }), status] },
  freight: { title: '运费模板', columns: ['name', 'valuation', 'firstFee', 'freeAbove', 'status'], fields: [text('name', '模板名称', { required: true }), select('valuation', '计价方式', { piece: '按件数', weight: '按重量（kg）', zone: '按分区+重量（极兔协议价）' }), number('firstUnits', '首件 / 首重', { min: 1 }), number('firstFee', '首费（分区计价时忽略）'), number('extraUnits', '续件 / 续重', { min: 1 }), number('extraFee', '续费（分区计价时忽略）'), number('freeAbove', '满额包邮（0 为不启用）'), status] },
  members: { title: '会员', columns: ['name', 'memberId', 'level', 'electronic', 'consumption', 'points', 'status'], fields: [text('name', '会员姓名', { required: true }), text('memberId', '会员 ID', { required: true }), text('level', '会员级别'), number('electronic', '抵扣券余额'), number('consumption', '消费券余额'), number('points', '积分'), status] },
  stores: { title: '线下门店', columns: ['image', 'name', 'categoryId', 'address', 'rating', 'status'], fields: [text('name', '门店名称', { required: true }), text('categoryId', '商家类目 ID', { required: true }), text('image', '门店图片', { type: 'image' }), text('city', '所在城市'), text('address', '详细地址'), text('phone', '联系电话'), number('rating', '评分（0–5）', { max: 5 }), number('averagePrice', '人均价格'), number('distance', '参考距离（km）'), status] },
  services: { title: '便民服务', columns: ['image', 'name', 'group', 'appId', 'status'], fields: [text('name', '服务名称', { required: true }), select('group', '展示区域', { featured: '精选服务', life: '生活服务' }), text('provider', '服务提供商'), text('image', '服务图片', { type: 'image' }), text('providerIcon', '品牌图标', { type: 'image' }), text('appId', '外部小程序 AppID'), text('path', '小程序跳转路径'), text('description', '服务说明', { type: 'textarea' }), number('weigh', '排序权重'), status] },
  announcements: { title: '公告', columns: ['name', 'scope', 'updatedAt', 'status'], fields: [text('name', '公告标题', { required: true }), select('scope', '公告位置', { home: '首页今日公告', discover: '好物优选商城头条' }, { required: true, default: 'home' }), text('content', '公告正文', { type: 'textarea', required: true }), status] },
  reviews: { title: '评论', columns: ['name', 'productId', 'score', 'content', 'status'], fields: [text('name', '评论人', { required: true }), text('productId', '商品 ID'), number('score', '评分', { max: 5 }), text('content', '评论内容', { type: 'textarea', required: true }), text('reply', '商家回复', { type: 'textarea' }), status] },
  withdrawals: { title: '提现记录', columns: ['name', 'amount', 'status', 'createdAt'], fields: [text('name', '备注 / 本地申请人', { required: true }), number('amount', '申请金额'), select('status', '记录状态', { pending: '待处理', rejected: '已拒绝' }), text('content', '说明（仅本地记录，无出款）', { type: 'textarea' })] },
  promotionServiceAgreements: { title: '推广服务协议', columns: ['name', 'memberId', 'version', 'signedAt', 'status'], fields: [text('name', '会员姓名', { required: true }), text('memberId', '会员记录 ID', { required: true }), text('version', '协议版本', { required: true, default: 'v1' }), text('signedAt', '签署时间', { type: 'datetime-local', required: true }), select('status', '协议状态', { signed: '已签署', terminated: '已终止' }), text('content', '备注', { type: 'textarea' })] },
  promotionServiceRecords: { title: '推广服务记录', columns: ['name', 'memberId', 'serviceType', 'occurredAt', 'status'], fields: [text('name', '服务人姓名', { required: true }), text('memberId', '会员记录 ID', { required: true }), select('serviceType', '服务类型', { training: '培训', coaching: '带教', support: '答疑与运营支持', promotion: '活动宣导', compliance: '合规督导' }), text('occurredAt', '服务发生时间', { type: 'datetime-local', required: true }), text('targetMember', '服务对象会员 ID'), text('content', '服务内容（须可倒查）', { type: 'textarea', required: true }), select('status', '记录状态', { normal: '有效', void: '已作废' })] },
  referralRewards: { title: '推广奖励流水', columns: ['orderId', 'memberId', 'relation', 'amountCents', 'status'], fields: [text('orderId', '订单号', { required: true, readOnly: true }), text('memberId', '会员记录 ID', { readOnly: true }), select('relation', '关系', { direct: '直推', indirect: '间接' }, { readOnly: true }), number('amountCents', '金额（分）', { readOnly: true }), number('reversedCents', '已追回（分）', { readOnly: true }), number('outstandingCents', '待追回（分）', { readOnly: true }), select('status', '状态', { issued: '已发放', pending: '挂账待解锁', skipped: '未发放', reversed: '已冲回', reversing: '待追回（余额不足）', void: '已作废' }, { readOnly: true }), text('reason', '原因', { type: 'textarea', readOnly: true }), text('outstandingNote', '待追回说明', { type: 'textarea', readOnly: true })] },
  // 好物优选平台留存台账：让利一分为二后的资金去向留痕，供商家对账与平台利润报表使用。
  // 恒等式：买家实付（现金 + 消费券） = 商家结算现金 + 平台留存 + 未使用券权益 + 直推消费券备付。
  // 买家选「全部现金」时没用掉的那部分券权益仍是实收现金，计为「未使用券权益」归平台留存。
  // ⚠️ 这是**分账口径**，不是收款流水：全券支付的订单「买家微信实付现金」为 0（详见 buyerVoucherCents），
  //    商家那一行是按让利比例算出的应得结算款，不代表当期真有现金过账。
  //    真实的在线收款金额请查「渠道实收」流水（ledger）与订单的 wechatPayment 实收记录。
  // 特惠套餐模板：一个礼盒商品（placement=gifts）配一张模板，决定送出几张旅游券、每张券含什么。
  // 商品没绑模板时**不发放任何旅游券**——不含旅游服务的套餐不该凭空发券，否则会员拿着码去酒店核不了。
  // 改模板只影响**之后付款**的订单，已生成的权益包是快照，不会被追溯改动。
  //
  // 权益明细 `itemLines` 是「5 张餐券分两处核」的落点，一行一项，格式「类型,数量,核销点,单价分」：
  //     hotel-bed,2,海景度假酒店,30000
  //     meal,4,海景度假酒店,5000
  //     meal,1,渔家小馆,4000
  //     fishing,1,渔船码头
  // 第三列留空 = 不限核销点（按场所类型默认）；填了 = 只在这些场所能核，别家扫同一张码也核不了。
  // 第四列是该权益的结算单价（分），留空回落核销点的缺省价。价格挂在这一行而不是场所上，
  // 因为同一个酒店在不同套餐里的价可以不同，挂场所就只能择一。
  // 整段留空时退回 bedNights / mealCount / fishingCount 三件套，历史模板行为不变。
  packageTemplates: { title: '套餐模板', columns: ['name', 'ticketCount', 'bedNights', 'mealCount', 'fishingCount', 'validDays', 'status'], fields: [text('name', '模板名称', { required: true }), number('ticketCount', '旅游券张数（每单几张，可分给不同人）', { integer: true, min: 1, max: 20, default: 4, required: true }), text('itemLines', '每张券的权益明细（一行一项：类型,数量,核销点,单价分；类型写 hotel-bed / meal / fishing；核销点与单价可留空）', { type: 'textarea' }), number('bedNights', '每张券床位晚数（未填明细时生效）', { integer: true, min: 0, max: 30, default: 2, required: true }), number('mealCount', '每张券餐券张数（未填明细时生效）', { integer: true, min: 0, max: 50, default: 5, required: true }), number('fishingCount', '每张券捕鱼券张数（未填明细时生效）', { integer: true, min: 0, max: 10, default: 1, required: true }), number('validDays', '有效期（天，从付款日算起）', { integer: true, min: 1, max: 3650, default: 365, required: true }), status] },
  // 核销点：酒店前台 / 酒店餐厅 / 渔船码头 / 总仓 / 门店。
  // `allowedKinds` 留空时按场所类型取默认范围（酒店只核床位、餐厅只核餐券、码头只核捕鱼券），
  // 填了就按填的来（例如某家餐厅同时能核床位）。
  packageVenues: { title: '核销点', columns: ['name', 'type', 'allowedKinds', 'settlePriceCents', 'phone', 'status'], fields: [text('name', '核销点名称', { required: true }), select('type', '场所类型', { hotel: '度假酒店', restaurant: '餐厅', boat: '渔船码头', warehouse: '总仓', store: '门店' }), text('allowedKinds', '可核权益（hotel-bed,meal,fishing 逗号分隔；留空按场所类型默认）'), number('settlePriceCents', '缺省结算单价（分/次；模板明细里没填单价时才用这个）', { integer: true }), text('address', '地址', { required: true }), text('phone', '联系电话', { required: true }), select('status', '状态', { normal: '启用', hidden: '停用' })] },
  referralPlatformRetention: { title: '优选平台留存台账', columns: ['orderId', 'saleCents', 'retentionCents', 'status', 'postedAt'], fields: [text('orderId', '订单号', { required: true, readOnly: true }), text('buyerMemberId', '买家会员 ID', { readOnly: true }), text('shopId', '店铺 ID', { readOnly: true }), number('saleCents', '商品售价（分）', { readOnly: true }), number('rebateBps', '让利比例（基点）', { readOnly: true }), number('rebateCents', '让利总额（分）', { readOnly: true }), number('voucherCents', '买家券抵扣（分）', { readOnly: true }), number('poolCents', '推广奖励池（分）', { readOnly: true }), number('directCents', '直推消费券（分）', { readOnly: true }), number('indirectMeasureCents', '间推计量值（分）', { readOnly: true }), number('retentionCents', '平台留存现金（分）', { readOnly: true }), number('unusedVoucherCents', '未使用券权益（分）', { readOnly: true }), number('platformCents', '平台留存合计（分）', { readOnly: true }), number('merchantCashCents', '商家结算现金（分）', { readOnly: true }), number('buyerCashCents', '买家微信实付现金（分）', { readOnly: true }), number('buyerVoucherCents', '买家实付消费券（分）', { readOnly: true }), number('buyerElectronicCents', '买家实付抵扣券（分）', { readOnly: true }), select('status', '状态', { posted: '已入账', reversed: '已冲回' }, { readOnly: true }), text('postedAt', '入账时间', { type: 'datetime-local', readOnly: true }), text('reversedAt', '冲回时间', { type: 'datetime-local', readOnly: true }), text('reason', '原因', { type: 'textarea', readOnly: true })] }
};
schemas.memberRequests.fields.push(text('details','补充资料与图片（只读）',{type:'textarea',readOnly:true}));
schemas.products.fields.push(text('shopId', '所属店铺 ID', { default: 'local-main', required: true }));
const productPlacement = schemas.products.fields.find(field => field.key === 'placement');
productPlacement.label = '所属专区 / 展示位置';
productPlacement.options.savings = '自营专区';
productPlacement.options.gifts = '特惠套餐';
productPlacement.options.barter = '易货专区';
// 易货专区专用：归属商户与商家报价。商户列表由中台「易货交易」维护，后台表单动态拉取。
schemas.products.fields.push(select('barterMerchantId', '归属易货商户', { '': '（非易货商品留空）' }, { optionsKind: 'barterMerchants', optionsLabel: 'name' }));
// 特产地区：只在自营专区有意义，选填。选项由后台「类目管理」中 scope=特产地区 的记录动态提供，
// 新增地区不必改代码。（后台 schema 接口会把它换成真实下拉选项，见 server.mjs 的 schemasWithRegions）
schemas.products.fields.push(select('regionId', '所属特产地区（仅自营专区）', { '': '（不归属任何地区）' }, { optionsKind: 'regions', optionsLabel: 'name' }));
schemas.products.columns.splice(schemas.products.columns.indexOf('memberPrice'), 0, 'regionId');
schemas.products.fields.push(number('proposedPriceYuan', '商家报价（元，易货专区必填）', { min: 0 }));
schemas.products.fields.splice(schemas.products.fields.findIndex(field => field.key === 'image') + 1, 0, text('mainImages', '主图轮播（最多3张）', { type: 'images' }));
schemas.products.fields.push(text('detailImages', '商品详情图片', { type: 'images' }));
// 特惠套餐专用：绑定一张套餐模板，决定这张单送出几张旅游券、每张券含什么。
// 留空则按缺省模板（4 张券 / 2 晚床位 / 5 餐券 / 1 捕鱼券 / 365 天）生成，方便先卖再说。
schemas.products.fields.push(select('packageTemplateId', '套餐模板（仅特惠套餐）', { '': '（未绑定模板：不发放旅游券）' }, { optionsKind: 'packageTemplates', optionsLabel: 'name' }));
schemas.members.fields.push(text('inviterId', '邀请人会员记录 ID'), text('tenantId', '所属平台 ID', { default: 'local-platform', required: true }), number('quota', '消费积分'), number('merchantWallet', '商家余额'));
schemas.members.fields.push(text('phone','手机号'),text('memo','会员备注',{type:'textarea'}));
// 会员身份：普通会员 / 商家会员。商家会员由「名下有在售商品」自动判定，后台也可手动设置。
// 编号（memberId）不动，商家标识只在展示层追加金色徽标。
// 券桶随身份切换（2026-11-29 v2）：升级商家会员 → 易货专用券并入通用券；改回普通会员 → 按当前余额 50/50 重拆。
schemas.members.fields.push(select('memberType', '会员类型（可手动设置；升级商家会员会把易货专用券并入通用券，改回普通会员按当前余额对半拆分）', { normal: '普通会员', merchant: '商家会员' }, { default: 'normal', required: true }));
schemas.members.columns.splice(schemas.members.columns.indexOf('level'), 0, 'memberType');
// 抵扣券分桶（2026-11-29）：普通会员入账时 50% 进易货专用、50% 进通用；商家会员全进通用。
// 两桶之和恒等于「抵扣券余额」，只在 postAccountExact 里维护，后台不可直接改。
schemas.members.fields.push(number('electronicBarter', '易货专用抵扣券（只能易货专区使用）', { readOnly: true }), number('electronicGeneral', '通用抵扣券（除易货以外板块可用）', { readOnly: true }));
schemas.members.columns.splice(schemas.members.columns.indexOf('electronic') + 1, 0, 'electronicBarter', 'electronicGeneral');
schemas.members.fields.push(number('reportingPoints', '算力积分', { readOnly: true }));
schemas.members.columns.splice(schemas.members.columns.indexOf('points'), 0, 'reportingPoints');
// 专用科目（2026-11-30）：加速积分不进抵扣券总额，不参与任何商品支付，
// 只能由唯一出口使用（下级成交时的直推加速）。拉新专项券当天晚上已下线，
// 首批 20000 恢复为普通抵扣券，后台不再出现该列。
schemas.members.fields.push(
  number('accelPoints', '加速积分（只能兑成消费券）', { readOnly: true })
);
schemas.members.columns.splice(schemas.members.columns.indexOf('reportingPoints') + 1, 0, 'accelPoints');
// 消费资格：平台只对「被老会员推荐进来」的会员开放消费。
// root 只属于总账号「渔洲易选」；pending 只能浏览不能下单；active 才是可消费会员。
schemas.members.fields.push(select('consumerStatus', '消费资格', { active: '已激活（可消费）', pending: '未激活（仅可浏览）', root: '平台总账号' }, { default: 'active', required: true }));
schemas.members.columns.splice(schemas.members.columns.indexOf('status'), 0, 'consumerStatus');
for(const f of schemas.members.fields)if(['electronic','consumption','quota','merchantWallet','points'].includes(f.key)){f.readOnly=true;f.label+='（账户调整中维护）';}
export const settingSchemas = {
  activity: { title: '活动公示', fields: [text('period', '活动时间（填什么，小程序活动公示就显示什么，如 2026.8.13–9.12）', { required: true })] },
  shop: { title: '店铺资料', fields: [text('shopname', '店铺名称', { required: true }), text('avatar', '店铺头像', { type: 'image' }), text('keywords', '店铺关键字'), text('description', '店铺描述', { type: 'textarea' }), text('servicePhone', '客服电话'), select('businessStatus', '营业状态', { open: '营业中', rest: '休息中', closed: '已停业' }), text('hours', '营业时间'), text('city', '店铺所在地'), text('address', '详细地址'), text('bio', '店铺简介', { type: 'textarea' })] },
  config: { title: '店铺配置', fields: [select('categoryStyle', '店铺类目样式', { large: '一级类目 · 大图', grid: '一级类目 · 九宫格', nested: '多级类目' }), select('freightStrategy', '运费组合策略', { sum: '运费叠加', min: '以最低结算', max: '以最高结算' }), select('expressProvider', '取号服务商', { wechat: '微信快递接口（服务端取号）', fhd: '风火递（推单打单，需配 FHD_PID / FHD_PSECRET）' }), text('fhdMerchantId', '风火递商户编号（绑定后自动填）'), text('fhdMerchantName', '风火递商户名称'), number('deliveryStockDelayMinutes', '配送备货单延时（分钟；付款后满这么久仍未取消才出备货单，默认 10，0 = 立即出）', { integer: true, min: 0, max: 180, default: 10 }), text('welcome', 'IM 欢迎消息'), text('sendName', '寄件人姓名'), text('sendPhone', '寄件联系电话'), text('sendAddress', '寄件地址'), text('returnName', '退货联系人'), text('returnPhone', '退货联系电话'), text('returnAddress', '退货地址')] },
  // 好物优选首屏：主题横幅（图片/视频二选一）+ 爆款双位（左右各一个商品）。
  // 后台用独立页面 admin/discover-decor.mjs 填（要能搜商品、传视频），这里只承担校验与读写；
  // slotsUpdatedAt 由服务端在保存时比对写入，不出现在表单里。
  discoverDecor: { title: '好物优选装修', fields: [select('bannerType', '横幅类型', { image: '图片', video: '视频' }), text('bannerImage', '横幅图片', { type: 'image' }), text('bannerVideo', '横幅视频（MP4，8MB 以内）'), text('bannerPoster', '视频封面（视频未加载时显示）', { type: 'image' }), text('slotA', '左侧爆款位商品 ID'), text('slotB', '右侧爆款位商品 ID')] },
  // 易货专区首屏：与好物优选同一套结构（横幅图片/视频 + 左右两个易货商品位），
  // 由 backend/discover-decor.mjs 以 scope='barter' 解析，后台页同样是「专区装修」。
  barterDecor: { title: '易货专区装修', fields: [select('bannerType', '横幅类型', { image: '图片', video: '视频' }), text('bannerImage', '横幅图片', { type: 'image' }), text('bannerVideo', '横幅视频（MP4，8MB 以内）'), text('bannerPoster', '视频封面（视频未加载时显示）', { type: 'image' }), text('slotA', '左侧爆款位商品 ID'), text('slotB', '右侧爆款位商品 ID')] }
};
export const menu = [
  { title: '控制台', icon: 'dashboard', items: [['dashboard', '控制台']] },
  { title: '交易管理', icon: 'orders', items: [['orders', '商品订单'], ['groupOrders', '拼团订单'], ['reviews', '评论管理'], ['refunds', '退款管理']] },
  { title: '宝贝管理', icon: 'goods', items: [['publish', '发布宝贝'], ['products', '出售中的宝贝'], ['stock', '仓库中的宝贝']] },
  { title: '类目管理', icon: 'categories', items: [['categories', '类目管理']] },
  // 品牌管理（brands）2026-11-22 起不开放入口：品牌名录只是建库种子，未与商品 brand 文本关联，小程序也不展示品牌。
  // 以后要做多品牌运营时，把 ['brands', '品牌管理'] 加回下面的 items 即可，表结构与后台页面都还在。
  { title: '店铺管理', icon: 'shop', items: [['pages', '装修店铺'], ['discoverDecor', '好物优选装修'], ['barterDecor', '易货专区装修'], ['attachments', '图片空间'], ['shop', '店铺资料']] },
  { title: '阶梯拼团', icon: 'groups', items: [['groupProducts', '商品列表'], ['groups', '拼团管理'], ['groupOrders', '订单管理']] },
  { title: '种草短视频', icon: 'video', items: [['videos', '种草短视频']] },
  // 活动管理：早期原型的资料表，从未接入业务（小程序不读、下单结算与开奖都不用）。
  // 2026-11-22 隐藏入口并清理了种子数据，表结构与后台页面都还在；
  // 以后要恢复，把 ['activities','活动管理'] 加回一个分组即可。
  { title: '营销活动', icon: 'coupon', items: [['coupons', '满折减包邮券']] },
  { title: '物流运费', icon: 'logistics', items: [['freight', '运费模板']] },
  { title: '财务管理', icon: 'finance', items: [['ledger', '商家对账单'], ['withdrawals', '商家提现']] },
  { title: '店铺配置', icon: 'settings', items: [['config', '店铺配置']] },
  { title: '小程序管理', icon: 'phone', items: [['members', '会员管理'], ['stores', '线下门店'], ['services', '便民服务'], ['announcements', '新闻公告'], ['audit', '操作日志']] },
  { title: '推广服务', icon: 'coupon', items: [['promotionServiceAgreements', '推广服务协议'], ['promotionServiceRecords', '推广服务记录'], ['referralRewards', '推广奖励流水'], ['referralPlatformRetention', '优选平台留存台账']] }
];
export const orderStates = { unpaid: '待支付', shipping: '待发货', receiving: '待收货', commenting: '待评论', completed: '已完成', cancelled: '已取消', refunded: '已退款', group_pending: '拼团待开奖', group_lost: '未中奖已退回' };
menu[menu.length - 1].items.push(['memberRequests', '会员申请与反馈']);
// 特惠套餐：模板与核销点走通用表格页，核销账号与对账是独立页面（admin/packages.mjs）。
menu.push({ title: '特惠套餐', icon: 'coupon', items: [['packageTemplates', '套餐模板'], ['packageVenues', '核销点'], ['packageConsole', '核销对账与账号']] });
const groupMenu=menu.find(g=>g.title==='阶梯拼团');
groupMenu.title='渔家乐抽奖';groupMenu.items=[['groupWorkbench','抽奖工作台']];
