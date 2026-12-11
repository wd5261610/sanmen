/**
 * 横幅视频的自定义控件。
 *
 * 为什么不用原生 controls：原生控制条在 279rpx 高的横幅上会盖住画面、带出全屏和进度条，
 * 而且小程序原生控件样式不可改。这里的做法是盖一层透明点击层（video 是原生组件，
 * 部分机型收不到直接绑在 video 上的 tap），控件默认隐藏，点一下才出现，4 秒后自动收起。
 *
 * 用法：Page({ ...videoControls, data: { ...videoControls.data, ... } })
 * 页面 wxml 里 video 的 id 必须是 bannerVideo。
 */
const AUTO_HIDE_MS = 4000;
const VIDEO_ID = 'bannerVideo';

module.exports = {
  data: { bannerControls: false, bannerPlaying: true, bannerMuted: true },

  bannerVideo() {
    if (!this._bannerCtx) this._bannerCtx = wx.createVideoContext(VIDEO_ID, this);
    return this._bannerCtx;
  },

  // 点横幅本身：显示控件；已经显示时再点一下收起
  onBannerToggle() {
    if (this.data.bannerControls) this.hideBannerControls();
    else this.showBannerControls();
  },

  showBannerControls() {
    this.setData({ bannerControls: true });
    this.resetBannerHideTimer();
  },

  hideBannerControls() {
    this.clearBannerTimer();
    if (this.data.bannerControls) this.setData({ bannerControls: false });
  },

  resetBannerHideTimer() {
    this.clearBannerTimer();
    this._bannerHideTimer = setTimeout(() => {
      this._bannerHideTimer = null;
      if (this.data.bannerControls) this.setData({ bannerControls: false });
    }, AUTO_HIDE_MS);
  },

  clearBannerTimer() {
    if (this._bannerHideTimer) {
      clearTimeout(this._bannerHideTimer);
      this._bannerHideTimer = null;
    }
  },

  // 控件上的两个钮用 catchtap 拦过事件，否则点按钮会把控件一起关掉
  onBannerPlayToggle() {
    const ctx = this.bannerVideo();
    const playing = !this.data.bannerPlaying;
    if (playing) ctx.play();
    else ctx.pause();
    this.setData({ bannerPlaying: playing });
    this.resetBannerHideTimer();
  },

  onBannerMuteToggle() {
    const muted = !this.data.bannerMuted;
    this.setData({ bannerMuted: muted });
    // muted 是 video 的原生属性，只能靠数据绑定改；个别安卓机在暂停态改不生效，
    // 所以正在播放时再补一次 play()，从当前位置继续，不会重头播。
    if (this.data.bannerPlaying) this.bannerVideo().play();
    this.resetBannerHideTimer();
  },

  // 系统级暂停/播放（退到后台、来电）也要跟状态同步，否则图标会停在错的一侧
  onBannerPlay() { if (!this.data.bannerPlaying) this.setData({ bannerPlaying: true }); },
  onBannerPause() { if (this.data.bannerPlaying) this.setData({ bannerPlaying: false }); }
};
