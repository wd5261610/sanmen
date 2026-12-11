/**
 * 分区运费（极兔「三门县」发件协议价，2026-12-04 起）。
 *
 * 为什么单独成模块：这张表是「区域 × 重量档」的二维价目，
 * 与旧模板的「按件 / 首重+续重」两个数根本不是一个模型，
 * 塞进 firstFee/extraFee 会算错（上海和新疆同一个价）。所以独立计价，
 * 旧模板保持原样继续可用，互不干扰。
 *
 * 协议原文（两侧数字不可改动，改动等于对不上快递账单）：
 *   一区 浙江、江苏、上海、安徽        3.5 / 4.5 / 5.5，续重 1
 *   二区 北京、河北、天津、福建、广东、河南、湖北、湖南、江西、山东
 *                                     3.5 / 4.5 / 5.5，续重 2.5
 *   三区 云南、贵州、四川、黑龙江、吉林、辽宁、陕西、山西、重庆、广西
 *                                     4 / 5 / 6，续重 3
 *   四区 甘肃、内蒙、青海、宁夏、海南    6 / 8 / 10，续重 4.5
 *   偏远 新疆、西藏  首重 1kg 12 元，续重 12 元/kg
 *   备注 北京 +1.5 元/票，上海 +1.5 元/票
 *        3 公斤以上 = 首重价 +（重量 − 1）× 续重，重量进位取整
 *
 * 计抛（长×宽×高÷8000）暂未实现：线上商品一条三围都没录，
 * 没有数据就算不出体积重。录了三围后在此处接入，取实重与体积重的较大值。
 */

const money = value => Math.round(Number(value || 0) * 100);

/** 内置价目（分）。后台可用 settings.freightZones 整体覆盖，调价不必改代码。 */
export const DEFAULT_ZONE_TABLE = {
  version: 'jitu-2026-12',
  zones: {
    zone1: { label: '一区', provinces: ['浙江', '江苏', '上海', '安徽'], tiers: [money(3.5), money(4.5), money(5.5)], extraPerKg: money(1) },
    zone2: { label: '二区', provinces: ['北京', '河北', '天津', '福建', '广东', '河南', '湖北', '湖南', '江西', '山东'], tiers: [money(3.5), money(4.5), money(5.5)], extraPerKg: money(2.5) },
    zone3: { label: '三区', provinces: ['云南', '贵州', '四川', '黑龙江', '吉林', '辽宁', '陕西', '山西', '重庆', '广西'], tiers: [money(4), money(5), money(6)], extraPerKg: money(3) },
    zone4: { label: '四区', provinces: ['甘肃', '内蒙古', '青海', '宁夏', '海南'], tiers: [money(6), money(8), money(10)], extraPerKg: money(4.5) },
    remote: { label: '偏远', provinces: ['新疆', '西藏'], tiers: [money(12)], extraPerKg: money(12) }
  },
  // 扶持派送费：这两地快递另收，票级加收，与重量无关。
  surcharges: { 北京: money(1.5), 上海: money(1.5) }
};

export const ZONE_VALUATION = 'zone';

/** 省份归一：只留前两个字，'黑龙江省'→'黑龙'、'内蒙古自治区'→'内蒙'、'上海市'→'上海'。 */
export function provinceCode(name) {
  const raw = String(name || '').replace(/[\s,，、]/g, '');
  if (!raw) return '';
  if (/^(北京|上海|天津|重庆)/.test(raw)) return raw.slice(0, 2);
  // 自治区全称先剥后缀，「新疆维吾尔自治区」直接取前两字是「新疆」，无需特殊处理，
  // 但「内蒙古自治区」取前两字是「内蒙」，也要与价目表写法对齐。
  return raw.slice(0, 2);
}

export function zoneTable(store) {
  const custom = store?.setting ? store.setting('freightZones') : null;
  const table = custom && custom.zones ? custom : DEFAULT_ZONE_TABLE;
  return { ...DEFAULT_ZONE_TABLE, ...table, zones: table.zones || DEFAULT_ZONE_TABLE.zones, surcharges: table.surcharges || DEFAULT_ZONE_TABLE.surcharges };
}

/** 省份 → 区。查不到（地址解析失败、境外）返回 ''，由调用方决定兜底还是报错。 */
export function zoneOfProvince(province, table = DEFAULT_ZONE_TABLE) {
  const code = provinceCode(province);
  if (!code) return '';
  for (const [key, zone] of Object.entries(table.zones)) {
    if ((zone.provinces || []).some(p => provinceCode(p) === code)) return key;
  }
  return '';
}

/**
 * 单区计费（分）。重量进位取整只在「超过 3kg」那一段生效，
 * 3kg 以内按档取价，不做进位——协议表格把 0-1、1-2、2-3 分成三档，
 * 2.4kg 落在第三档 5.5 元，而不是按 3kg 再算续重。
 */
export function zoneFreightCents(zoneKey, weightKg, table = DEFAULT_ZONE_TABLE) {
  const zone = table.zones[zoneKey];
  if (!zone) return 0;
  const weight = Math.max(0.01, Number(weightKg) || 0);
  const tiers = zone.tiers || [];
  if (zoneKey === 'remote' || tiers.length === 1) {
    // 偏远只有一档首重：12 元含首 1kg，之后每 kg（进位）加 12。
    return tiers[0] + Math.max(0, Math.ceil(weight) - 1) * zone.extraPerKg;
  }
  if (weight <= 1) return tiers[0];
  if (weight <= 2) return tiers[1];
  if (weight <= 3) return tiers[2];
  return tiers[2] + (Math.ceil(weight) - 1) * zone.extraPerKg;
}

/** 票级加收（北京/上海）。按收货省份，不按商品。 */
export function surchargeCents(province, table = DEFAULT_ZONE_TABLE) {
  return Number((table.surcharges || {})[provinceCode(province)] || 0);
}

/**
 * 统一运费入口：下单与报价必须都走这里。
 * 以前 domain.mjs 与 consumption-checkout.mjs 各写一遍首重公式，
 * 任何一边改动都会出现「报价 8 元、下单 10 元」，这里收口成一个函数。
 *
 * @param store
 * @param template freight 模板
 * @param {{ province?: string, weightKg: number, subtotalCents?: number, fallbackZone?: string }} input
 * @returns {{ cents: number, zone: string, province: string, billableKg: number, surcharge: number }}
 */
export function freightFor(store, template, input = {}) {
  const subtotal = Number(input.subtotalCents || 0);
  const weight = Math.max(0.01, Number(input.weightKg) || 1);
  const table = zoneTable(store);
  if (template?.valuation !== ZONE_VALUATION) {
    // 旧模板（按件 / 首重续重）原样保留，好物优选等代发商品仍在用。
    if (template?.freeAbove > 0 && subtotal >= money(template.freeAbove)) return { cents: 0, zone: '', province: input.province || '', billableKg: weight, surcharge: 0 };
    const units = weight;
    const firstUnits = Number(template?.firstUnits) || 1;
    const extraUnits = Math.max(1, Number(template?.extraUnits) || 1);
    const cents = money(template?.firstFee) + Math.ceil(Math.max(0, units - firstUnits) / extraUnits) * money(template?.extraFee);
    return { cents, zone: '', province: input.province || '', billableKg: weight, surcharge: 0 };
  }
  if (template.freeAbove > 0 && subtotal >= money(template.freeAbove)) {
    return { cents: 0, zone: '', province: input.province || '', billableKg: weight, surcharge: 0 };
  }
  // 结算/报价一定带地址；列表卡片没地址，用一区（发货地浙江，本地件）兜底展示「起」价。
  const zone = zoneOfProvince(input.province, table) || (input.fallbackZone && table.zones[input.fallbackZone] ? input.fallbackZone : 'zone1');
  const base = zoneFreightCents(zone, weight, table);
  const surcharge = surchargeCents(input.province, table);
  return { cents: base + surcharge, zone, province: input.province || '', billableKg: weight, surcharge };
}

/** 展示用：单件按一区的运费（列表「配送 ¥X 起」）。 */
export function fromFreightCents(store, template, product) {
  if (!template) return 0;
  const weight = Math.max(0.01, Number(product?.weight) || 1);
  return freightFor(store, template, { weightKg: weight, subtotalCents: 0, fallbackZone: 'zone1' }).cents;
}

/** 易货：运费按 1 元 = 3 券折算，向上取整到分，避免平台承担零头。 */
export const BARTER_YUAN_TO_UNITS = 3;
export function barterFreightCents(centsYuan) {
  return Math.ceil(Math.max(0, Number(centsYuan) || 0) * BARTER_YUAN_TO_UNITS);
}
