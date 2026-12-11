import { fail } from './domain.mjs';

const blank = value => value === undefined || value === null || value === '';
const decimal = value => typeof value === 'number' || typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim());
export function storeLocation(input, old = {}) {
  if (!Object.hasOwn(input, 'latitude') && !Object.hasOwn(input, 'longitude')) return { latitude: old.latitude ?? null, longitude: old.longitude ?? null, coordinateSystem: 'gcj02' };
  const { latitude, longitude } = input;
  if (blank(latitude) && blank(longitude)) return { latitude: null, longitude: null, coordinateSystem: 'gcj02' };
  if (blank(latitude) || blank(longitude) || !decimal(latitude) || !decimal(longitude)) fail('请同时填写有效的门店纬度和经度');
  const lat = Number(latitude), lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || input.coordinateSystem && input.coordinateSystem !== 'gcj02') fail('门店坐标不正确，请使用腾讯地图GCJ-02坐标');
  return { latitude: Number(lat.toFixed(6)), longitude: Number(lng.toFixed(6)), coordinateSystem: 'gcj02' };
}
