export function productImagesField(images, esc, fieldClass = 'field', main = false) {
  const key = main ? 'mainImages' : 'detailImages', title = main ? '主图轮播（最多3张）' : '商品详情图片', limit = main ? 3 : 40;
  return `<div class="${fieldClass} wide product-media" data-product-media data-image-limit="${limit}" data-main-images="${main}"><span>${title}</span><input type="hidden" data-product-image-list name="${key}" value="${esc(JSON.stringify(images || []))}"><div class="product-media-list"></div><label class="button product-media-upload">＋ 上传${main ? '主图' : '详情图片'}<input type="file" ${main ? 'data-product-main-upload' : 'data-product-detail-upload'} accept="image/png,image/jpeg,image/webp" multiple></label><small>最多${limit}张，每张8MB以内；可排序或移除。${main ? '第一张作为列表封面，详情自动轮播；留空时显示上方宝贝主图。' : '按下方顺序显示。'}</small></div>`;
}
export const readProductImages = form => JSON.parse(form.elements.namedItem('detailImages')?.value || '[]');
export const productMainImagesField = (images, esc, fieldClass = 'field') => productImagesField(images, esc, fieldClass, true);
export const readProductMainImages = form => JSON.parse(form.elements.namedItem('mainImages')?.value || '[]');
function draw(host) {
  const rows = JSON.parse(host.querySelector('[data-product-image-list]').value || '[]');
  if (host.dataset.mainImages === 'true' && rows.length) host.closest('form').elements.namedItem('image').value = rows[0];
  const list = host.querySelector('.product-media-list'); list.replaceChildren();
  rows.forEach((url, index) => {
    const card = document.createElement('div'); card.className = 'product-media-item';
    const photo = document.createElement('img'); photo.src = url; photo.alt = (host.dataset.mainImages === 'true' ? '主图 ' : '详情图片 ') + (index + 1); card.append(photo);
    const actions = document.createElement('div');
    for (const [action, label, disabled] of [['up', '前移', index === 0], ['down', '后移', index === rows.length - 1], ['remove', '移除', false]]) {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = label; button.dataset.mediaAction = action; button.dataset.mediaIndex = index; button.disabled = disabled; actions.append(button);
    }
    card.append(actions); list.append(card);
  });
}
export function refreshProductImages(root) { root.querySelectorAll('[data-product-media]').forEach(draw); root.querySelectorAll('[data-sku-gallery]').forEach(drawSkuGallery); }
/**
 * 规格图集：一格规格一条，按 key 存一组图。
 * - mainImages（最多5张）：选中该档时顶部轮播整组换成这组图，第一张同时是封面（订单行取图）
 * - detailImages（最多20张）：选中该档时「产品详情」整块换成这组图
 * 没配主图回退商品主图、没配详情图回退商品详情图，都不会出现空白。
 */
export const skuGalleryLimits = { mainImages: 5, detailImages: 20 };
export function skuGalleryField(sku, key, label) {
  const limit = skuGalleryLimits[key];
  const rows = key === 'mainImages'
    ? (Array.isArray(sku.mainImages) && sku.mainImages.length ? sku.mainImages : (sku.image ? [sku.image] : []))
    : (Array.isArray(sku.detailImages) ? sku.detailImages : []);
  return `<div class="sku-gallery" data-sku-gallery data-sku-key="${key}" data-sku-limit="${limit}"><span class="sku-gallery-label">${label}</span><input type="hidden" data-sku="${key}" value="${JSON.stringify(rows).replace(/"/g, '&quot;')}"><div class="sku-gallery-list"></div><label class="sku-gallery-add" title="上传该规格的${label}">＋ 上传${label}<input type="file" data-sku-gallery-upload accept="image/png,image/jpeg,image/webp" multiple></label></div>`;
}
export const skuMainImagesField = sku => skuGalleryField(sku, 'mainImages', '主图');
export const skuDetailImagesField = sku => skuGalleryField(sku, 'detailImages', '详情图');
export const skuDetailImageLimit = skuGalleryLimits.detailImages;
function skuGalleryRows(host) {
  const key = host.dataset.skuKey || 'detailImages';
  const input = host.querySelector(`input[data-sku="${key}"]`);
  try { return { key, input, rows: JSON.parse(input.value || '[]') }; } catch { return { key, input, rows: [] }; }
}
function drawSkuGallery(host) {
  const { rows } = skuGalleryRows(host);
  const list = host.querySelector('.sku-gallery-list'); list.replaceChildren();
  rows.forEach((url, index) => {
    const item = document.createElement('span'); item.className = 'sku-gallery-item';
    const photo = document.createElement('img'); photo.src = url; photo.alt = (host.dataset.skuKey === 'mainImages' ? '规格主图 ' : '规格详情图 ') + (index + 1); item.append(photo);
    const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '×'; remove.title = '移除这张'; remove.dataset.skuGalleryRemove = String(index); item.append(remove);
    list.append(item);
  });
}
// 主图组第一张就是封面：同步到 sku.image，订单行、列表都用它
function syncSkuCover(host) {
  if (host.dataset.skuKey !== 'mainImages') return;
  const row = host.closest('[data-sku-id]'); if (!row) return;
  const cover = row.querySelector('input[data-sku="image"]'); if (!cover) return;
  cover.value = skuGalleryRows(host).rows[0] || '';
}
let skuGalleryInstalled = false;
export function installSkuGalleries({ upload, toast }) {
  if (skuGalleryInstalled) return; skuGalleryInstalled = true;
  document.addEventListener('click', e => {
    const button = e.target.closest('[data-sku-gallery-remove]'); if (!button) return;
    // 防止同一次点击被重复处理（监听器意外叠加时会连删两张）
    if (button.dataset.skuGalleryDone) return; button.dataset.skuGalleryDone = '1';
    const host = button.closest('[data-sku-gallery]'), { input, rows } = skuGalleryRows(host);
    rows.splice(Number(button.dataset.skuGalleryRemove), 1);
    input.value = JSON.stringify(rows); drawSkuGallery(host); syncSkuCover(host);
  });
  document.addEventListener('change', async e => {
    const control = e.target.closest?.('[data-sku-gallery-upload]'); if (!control) return;
    const host = control.closest('[data-sku-gallery]'), { key, input } = skuGalleryRows(host);
    const files = [...(control.files || [])]; if (!files.length) return;
    const limit = Number(host.dataset.skuLimit) || 20, label = key === 'mainImages' ? '规格主图' : '规格详情图';
    const submit = control.form?.querySelector('[type="submit"]'), disabledBefore = submit?.disabled;
    try {
      if (input.value && !Array.isArray(JSON.parse(input.value || '[]'))) throw Error(label + '格式不正确');
      const rows = JSON.parse(input.value || '[]');
      if (rows.length + files.length > limit) throw Error('每档' + label + '最多' + limit + '张');
      if (files.some(file => file.size > 8 * 1024 * 1024)) throw Error('每张图片需小于8MB');
      control.disabled = true; if (submit) submit.disabled = true;
      for (const file of files) {
        const base64 = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result.split(',')[1]); reader.onerror = reject; reader.readAsDataURL(file); });
        const saved = await upload(base64); rows.push(saved.url); input.value = JSON.stringify(rows); drawSkuGallery(host);
      }
      syncSkuCover(host);
      toast(label + '已上传，请保存商品资料');
    } catch (error) { toast(error.message); }
    finally { control.disabled = false; control.value = ''; if (submit) submit.disabled = disabledBefore; }
  });
}
export const installSkuDetailImages = installSkuGalleries;
export function installProductImages({ upload, toast }) {
  document.addEventListener('click', e => {
    const button = e.target.closest('[data-media-action]'); if (!button) return;
    const host = button.closest('[data-product-media]'), input = host.querySelector('[data-product-image-list]'), rows = JSON.parse(input.value), index = Number(button.dataset.mediaIndex), action = button.dataset.mediaAction;
    if (action === 'remove') rows.splice(index, 1);
    else { const next = index + (action === 'up' ? -1 : 1); if (next < 0 || next >= rows.length) return; [rows[index], rows[next]] = [rows[next], rows[index]]; }
    input.value = JSON.stringify(rows); draw(host);
  });
  document.addEventListener('change', async e => {
    if (!e.target.matches('[data-product-detail-upload],[data-product-main-upload]')) return;
    const control = e.target, host = control.closest('[data-product-media]'), input = host.querySelector('[data-product-image-list]');
    const files = [...control.files]; if (!files.length) return;
    const submit = control.form?.querySelector('[type="submit"]'); const disabledBefore = submit?.disabled;
    try {
      const rows = JSON.parse(input.value);
      const limit = Number(host.dataset.imageLimit);
      if (rows.length + files.length > limit) throw Error('图片最多' + limit + '张');
      if (files.some(file => file.size > 8 * 1024 * 1024)) throw Error('每张图片需小于8MB');
      control.disabled = true; if (submit) submit.disabled = true;
      for (const file of files) {
        const base64 = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result.split(',')[1]); reader.onerror = reject; reader.readAsDataURL(file); });
        const saved = await upload(base64); rows.push(saved.url); input.value = JSON.stringify(rows); draw(host);
      }
      toast('图片已上传，请保存商品资料');
    } catch (error) { toast(error.message); }
    finally { control.disabled = false; control.value = ''; if (submit) submit.disabled = disabledBefore; }
  });
}
