const featuredServices = [
  { id: 'train', name: '火车票 抢票神器', provider: '飞猪旅行', image: '/assets/service-featured-train.png', providerIcon: '/assets/service-provider-fliggy.png' },
  { id: 'rewards', name: '领红包 抢好物', provider: '天天领', image: '/assets/service-featured-envelope.png', providerIcon: '/assets/service-provider-rewards.png' },
  // The reference clips this card; replace partial artwork and generic copy when complete source material is available.
  { id: 'tea', name: '免费茶饮', provider: '茶饮福利', image: '/assets/service-featured-tea-visible.png', providerIcon: '/assets/service-provider-tea.png', partialArtwork: true }
];
const lifeServices = [
  { id: 'health', name: '医疗健康', image: '/assets/service-health.png' },
  { id: 'citizen', name: '市民中心', image: '/assets/service-citizen.png' },
  { id: 'delivery', name: '我的快递', image: '/assets/service-delivery.png' },
  { id: 't3', name: 'T3出行', image: '/assets/service-t3.png' },
  { id: 'railway', name: '铁路12306', image: '/assets/service-railway.png' },
  { id: 'amap', name: '高德打车', image: '/assets/service-amap.png' },
  { id: 'traffic', name: '交警12123', image: '/assets/service-traffic.png' },
  { id: 'carpool', name: '顺风车', image: '/assets/service-carpool.png' },
  { id: 'employment', name: '就业', image: '/assets/service-employment.png' }
];
module.exports = { featuredServices, lifeServices };
