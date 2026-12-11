// Only page reads opt in; transactions are never retried here.
function cancel(page) {
  if (page.readRetryTimer != null && typeof clearTimeout === 'function') clearTimeout(page.readRetryTimer);
  page.readRetryTimer = null;
}
function start(page, reload) {
  page.readRecoveryVisible = true;
  page.readRetryAttempt = 0;
  if (!page.readNetworkListener && typeof wx.onNetworkStatusChange === 'function') {
    page.readNetworkListener = status => {
      if (status.isConnected && page.readRecoveryVisible && page.data.connectionError) { cancel(page); reload.call(page); }
    };
    wx.onNetworkStatusChange(page.readNetworkListener);
  }
}
function stop(page) {
  page.readRecoveryVisible = false;
  cancel(page);
  if (page.readNetworkListener && typeof wx.offNetworkStatusChange === 'function') { wx.offNetworkStatusChange(page.readNetworkListener); page.readNetworkListener = null; }
}
function failed(page, reload, error) {
  cancel(page);
  if (!page.readRecoveryVisible || error.networkRetryable === false || !(error.networkFailure || error.status >= 500) || typeof setTimeout !== 'function') return;
  const delay = Math.min(30000, 2000 * Math.pow(2, Math.min(page.readRetryAttempt || 0, 4)));
  page.readRetryAttempt = (page.readRetryAttempt || 0) + 1;
  page.readRetryTimer = setTimeout(() => { page.readRetryTimer = null; if (page.readRecoveryVisible) reload.call(page); }, delay);
}
function succeeded(page) { cancel(page); page.readRetryAttempt = 0; }
module.exports = { start, stop, cancel, failed, succeeded };
