/**
 * 后台「专区装修」：主题横幅（图片/视频）+ 左右两个爆款位。
 * 服务于两个专区，同一套交互、两套配置：
 *   - 好物优选 → settings.discoverDecor（商品按人民币报价）
 *   - 易货专区 → settings.barterDecor（商品按抵扣券报价，价格显示「券 X」）
 *
 * 为什么单独一页而不走通用设置表单：
 *   - 爆款位要**按名字搜商品再点选**，通用表单只能手填 ID 或在下拉里翻上千条；
 *   - 横幅要能**传视频并当场预览**，通用 image 字段只认图片；
 *   - 编辑者需要看见「现在实际生效的是手动指定还是自动兜底、还剩几天」。
 *
 * 数据落 settings.discoverDecor / settings.barterDecor（服务端 backend/discover-decor.mjs 解析）：
 *   { bannerType, bannerImage, bannerVideo, bannerPoster, slotA, slotB, slotsUpdatedAt }
 * `slotsUpdatedAt` 由服务端在「两个商品位真的变了」时写入，本页只读不改。
 */
const MAX_VIDEO_BYTES = 8 * 1024 * 1024;

const modeLabel = mode => ({ manual: '手动指定', auto: '自动上榜', missing: '已失效', duplicate: '重复' }[mode] || '');

/** 两个专区的文案与商品筛选口径 */
const SCOPES = {
  discover: {
    key: 'discoverDecor',
    label: '好物优选',
    area: 'discover',
    slots: ['左侧 · 每日推荐', '右侧 · 人气爆款'],
    placeholder: '搜商品名，例如：毛巾 / 洗发水',
    rankingEmpty: '近 {days} 天还没有已付款的好物优选订单，自动位暂时是空的',
    missHint: '但它不在好物优选的在售商品里（可能已下架或换了板块）'
  },
  barter: {
    key: 'barterDecor',
    label: '易货专区',
    area: 'barter',
    slots: ['左侧 · 易货优选', '右侧 · 热门兑换'],
    placeholder: '搜易货商品名，例如：海鲜 / 礼盒',
    rankingEmpty: '近 {days} 天还没有成交的易货订单，自动位暂时是空的',
    missHint: '但它不在易货专区的在售商品里（可能已下架或换了板块）'
  }
};

export function createDecorConsole({ api, esc, toast }) {
  const blank = () => ({
    decor: null, banner: null, promo: null, ranking: [], daysLeft: 0, freshDays: 7, windowDays: 30,
    results: { A: [], B: [] }, query: { A: '', B: '' }, busy: false
  });
  const states = { discover: blank(), barter: blank() };
  let current = 'discover';
  const conf = () => SCOPES[current];
  const state = () => states[current];

  const price = row => {
    if (!row) return '';
    if (row.priceLabel) return row.priceLabel;
    // 兜底：老接口没给 priceLabel 时按专区价格单位显示
    if (current === 'barter') return row.memberPrice !== undefined && row.memberPrice !== '' ? '券 ' + Number(row.memberPrice).toFixed(2) : '';
    return row.memberPrice !== undefined && row.memberPrice !== '' ? '¥' + Number(row.memberPrice).toFixed(2) : '';
  };

  async function load() {
    const data = await api('discover-decor?scope=' + current);
    Object.assign(state(), {
      decor: data.decor || {},
      banner: data.banner || {},
      promo: data.promo || {},
      ranking: data.ranking || [],
      daysLeft: data.daysLeft || 0,
      freshDays: data.freshDays || 7,
      windowDays: data.windowDays || 30
    });
  }

  const slotProduct = slot => {
    const hit = (state().promo?.items || []).find(item => item.id === slot);
    return hit ? { ...hit, mode: hit.slotMode } : null;
  };

  function productCard(row) {
    if (!row) return `<div class="decor-empty">还没有选商品</div>`;
    return `<div class="decor-picked">
      <img src="${esc(row.image || '')}" alt="">
      <div class="decor-picked-body">
        <strong>${esc(row.name || '')}</strong>
        <span class="muted">${esc(price(row))}${row.slotMode ? ' · ' + esc(modeLabel(row.slotMode)) : ''}</span>
      </div>
    </div>`;
  }

  function slotBlock(key, label) {
    const s = state();
    const id = s.decor?.['slot' + key] || '';
    const picked = id ? slotProduct(id) : null;
    const results = s.results[key] || [];
    return `<section class="decor-slot">
      <div class="decor-slot-head"><strong>${label}</strong>${id ? `<button type="button" data-decor-clear="${key}">清除</button>` : ''}</div>
      ${id && !picked ? `<div class="decor-empty">已填 ID <code>${esc(id)}</code>，${conf().missHint}</div>` : productCard(picked)}
      <div class="decor-search">
        <input data-decor-query="${key}" value="${esc(s.query[key] || '')}" placeholder="${conf().placeholder}">
        <span class="muted">${s.query[key] ? '输入即搜' : '按商品标题搜索'}</span>
      </div>
      ${results.length ? `<div class="decor-results">${results.map(row => `<button type="button" data-decor-pick="${key}" data-decor-id="${esc(row.id)}">
        <img src="${esc(row.image || '')}" alt=""><span>${esc(row.name || '')}</span><em>${esc(price(row))}</em>
      </button>`).join('')}</div>` : (s.query[key] ? '<div class="decor-empty">没搜到，换个关键词试试</div>' : '')}
    </section>`;
  }

  function html() {
    const s = state();
    const decor = s.decor || {};
    const banner = s.banner || {};
    const type = decor.bannerType === 'video' ? 'video' : 'image';
    const manual = s.promo?.source === 'manual';
    const status = manual
      ? `当前按<b>手动指定</b>展示，还剩 <b>${s.daysLeft}</b> 天；到期后自动换成近 ${s.windowDays} 天销量前二。`
      : `当前<b>自动</b>取近 ${s.windowDays} 天销量前二（还没有手动设置，或已超过 ${s.freshDays} 天没改过商品位）。`;
    const ranking = s.ranking.length
      ? s.ranking.map((row, index) => `<li><img src="${esc(row.image || '')}" alt=""><span>${index + 1}. ${esc(row.name || '')}</span><em>近 ${s.windowDays} 天 ${row.quantity} 件</em></li>`).join('')
      : `<li class="muted">${conf().rankingEmpty.replace('{days}', String(s.windowDays))}</li>`;

    return `<div id="discover-decor-page" data-decor-scope="${current}">
      <p class="muted" style="margin:0 0 12px">正在编辑：<b>${conf().label}</b> 的首屏（横幅 + 左右两个爆款位）。另一个专区在左侧菜单里单独进入。</p>
      <section class="panel form-card">
        <h3>主题横幅</h3>
        <p class="muted">选视频时用视频，图片作为未加载时的封面。视频建议 720p、15 秒内、8MB 以内（手机流量）。</p>
        <div class="decor-type">
          <button type="button" class="${type === 'image' ? 'active' : ''}" data-decor-type="image">图片</button>
          <button type="button" class="${type === 'video' ? 'active' : ''}" data-decor-type="video">视频</button>
        </div>
        <div class="form-grid">
          <label class="field wide">横幅图片
            <div class="image-input"><input id="decor-image" value="${esc(decor.bannerImage || '')}" placeholder="/assets/ 或 /uploads/ 路径"><button type="button" class="button" data-decor-upload="image">上传图片</button></div>
          </label>
          <label class="field wide">横幅视频（MP4，8MB 以内）
            <div class="image-input"><input id="decor-video" value="${esc(decor.bannerVideo || '')}" placeholder="上传后自动填入"><button type="button" class="button" data-decor-upload="video">上传视频</button></div>
          </label>
          <label class="field wide">视频封面（可选，视频未加载时显示）
            <div class="image-input"><input id="decor-poster" value="${esc(decor.bannerPoster || '')}" placeholder="不填就用上面的横幅图片"><button type="button" class="button" data-decor-upload="poster">上传封面</button></div>
          </label>
        </div>
        <div class="decor-preview">${banner.type === 'video'
          ? `<video src="${esc(banner.src || '')}" poster="${esc(banner.poster || '')}" controls playsinline></video>`
          : `<img src="${esc(banner.src || '')}" alt="">`}
          <small class="muted">小程序里实际显示的内容（视频自动静音循环播放，不显示控制条）</small>
        </div>
      </section>

      <section class="panel form-card">
        <h3>爆款双位</h3>
        <p class="info-line">${status}</p>
        <div class="decor-slots">${slotBlock('A', conf().slots[0])}${slotBlock('B', conf().slots[1])}</div>
        <div class="decor-ranking">
          <strong>当前自动榜（近 ${s.windowDays} 天已付件数）</strong>
          <ul>${ranking}</ul>
        </div>
        <div class="form-actions"><button class="button primary" type="button" data-decor-save ${s.busy ? 'disabled' : ''}>保存装修</button></div>
      </section>
    </div>`;
  }

  const page = () => document.querySelector('#discover-decor-page');
  async function refresh() {
    await load();
    const host = page();
    if (host) host.outerHTML = html();
  }

  /** 上传：图片和视频共用同一个接口，服务端按文件头识别，返回 { url, kind } */
  async function upload(file, field) {
    if (!file) return;
    if (file.size > MAX_VIDEO_BYTES) throw new Error(field === 'video' ? '视频需小于 8MB' : '图片需小于 8MB');
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const result = await api('upload', 'POST', { base64 });
    const target = { image: '#decor-image', video: '#decor-video', poster: '#decor-poster' }[field];
    const input = document.querySelector(target);
    if (input) input.value = result.url;
    toast(field === 'video' ? '视频已上传，记得保存' : '图片已上传，记得保存');
    await refresh();
  }

  function picker(field) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = field === 'video' ? 'video/mp4' : 'image/*';
    input.onchange = () => upload(input.files?.[0], field).catch(error => toast(error.message));
    input.click();
  }

  async function search(key) {
    const q = (state().query[key] || '').trim();
    if (!q) { state().results[key] = []; return; }
    try {
      const data = await api('entities/products?' + new URLSearchParams({ q, limit: 8, page: 1 }));
      // 只留本专区的在售商品：别的板块选进来也上不了这个位
      state().results[key] = (data.rows || []).filter(row => row.placement === conf().area && row.status === 'normal').slice(0, 8);
    } catch (error) { state().results[key] = []; toast(error.message); }
  }

  let searchTimer;
  document.addEventListener('input', event => {
    const input = event.target.closest('[data-decor-query]');
    if (!input) return;
    const key = input.dataset.decorQuery;
    state().query[key] = input.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => { await search(key); const host = page(); if (host) host.outerHTML = html(); }, 260);
  });

  document.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button || !page()) return;
    const s = state();
    try {
      if (button.dataset.decorType) {
        s.decor.bannerType = button.dataset.decorType;
        const host = page(); if (host) host.outerHTML = html();
        return;
      }
      if (button.dataset.decorUpload) { picker(button.dataset.decorUpload); return; }
      if (button.dataset.decorPick) {
        const key = button.dataset.decorPick;
        s.decor['slot' + key] = button.dataset.decorId;
        s.results[key] = [];
        s.query[key] = '';
        const host = page(); if (host) host.outerHTML = html();
        return;
      }
      if (button.dataset.decorClear) {
        s.decor['slot' + button.dataset.decorClear] = '';
        const host = page(); if (host) host.outerHTML = html();
        return;
      }
      if (button.dataset.decorSave) {
        s.busy = true;
        const payload = {
          bannerType: s.decor.bannerType === 'video' ? 'video' : 'image',
          bannerImage: document.querySelector('#decor-image')?.value.trim() || '',
          bannerVideo: document.querySelector('#decor-video')?.value.trim() || '',
          bannerPoster: document.querySelector('#decor-poster')?.value.trim() || '',
          slotA: s.decor.slotA || '',
          slotB: s.decor.slotB || ''
        };
        await api('settings/' + conf().key, 'PUT', payload);
        s.busy = false;
        toast('已保存，小程序 20 秒内生效');
        await refresh();
        return;
      }
    } catch (error) {
      s.busy = false;
      toast(error.message);
    }
  });

  return {
    render: async scope => {
      current = SCOPES[scope] ? scope : 'discover';
      states[current] = blank();
      await load();
      return html();
    }
  };
}

// 兼容旧引用名（app.mjs 早期版本用这个名字）
export const createDiscoverDecor = createDecorConsole;
