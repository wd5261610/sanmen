import { fail } from './domain.mjs';
import { createFeieClient, feieConfigFromEnv } from './feie-client.mjs';
import { printDevices, savePrintDevice, removePrintDevice, testPrintDevice, markDeviceStatus, printDeviceView, printDeviceRoles, printPapers, printPaperLabel } from './print-devices.mjs';
import { printJobsOf, printJobView, printCopyNames, queueReprint, dispatchPrintJob, flushPrintQueue, queueDeliveryPrints } from './print-dispatch.mjs';

/**
 * 后台打印设备接口（仅 role=admin，server.mjs 已做统一鉴权与来源校验）
 *   GET    /api/platform/print/devices            设备列表（含 KEY 掩码）
 *   GET    /api/platform/print/meta               角色与纸型字典、飞鹅是否已配置
 *   POST   /api/platform/print/devices            新增
 *   PUT    /api/platform/print/devices/:id        修改
 *   DELETE /api/platform/print/devices/:id        删除
 *   POST   /api/platform/print/devices/:id/test   打一张测试页
 *   POST   /api/platform/print/devices/:id/status 查在线状态
 *   GET    /api/platform/print/jobs               打印任务（预留，P3 用）
 *
 * clientFactory 可注入，测试时替换成 mock 飞鹅客户端。
 */
export async function handlePrint(store, parts, url, method, input, actor, ok, clientFactory = () => createFeieClient(feieConfigFromEnv())) {
  const section = parts[3], id = parts[4], action = parts[5];
  if (parts.length > 6) fail('打印接口不存在', 404);
  if (method !== 'GET' && (!input || typeof input !== 'object' || Array.isArray(input))) fail('打印请求格式不正确');

  if (section === 'meta' && !id && method === 'GET') {
    const config = feieConfigFromEnv();
    ok({
      roles: Object.entries(printDeviceRoles).map(([key, label]) => ({ key, label, needsStore: key === 'store' })),
      papers: printPapers.map(paper => ({ key: paper, label: printPaperLabel[paper] || paper })),
      configured: Boolean(config.user && config.ukey) && !config.disabled,
      user: config.user || '',
      hint: config.disabled ? 'FHBOSS_FEIE=0，云打印已停用' : (config.user && config.ukey ? '' : '未配置 FHBOSS_FEIE_USER / FHBOSS_FEIE_UKEY，测试打印不可用'),
    });
    return;
  }

  if (section === 'devices' && !id) {
    if (method === 'GET') { ok(printDevices(store, { includeHidden: url.searchParams.get('all') === '1' }).map(printDeviceView)); return; }
    if (method === 'POST') { ok(savePrintDevice(store, '', input, actor)); return; }
  }

  if (section === 'devices' && id && !action) {
    if (method === 'PUT') { ok(savePrintDevice(store, id, input, actor)); return; }
    if (method === 'DELETE') { ok(removePrintDevice(store, id, actor)); return; }
  }

  if (section === 'devices' && id && action === 'test' && method === 'POST') {
    const result = await testPrintDevice(store, id, actor, clientFactory());
    ok({ taskId: result.taskId, device: result.device, bytes: Buffer.byteLength(result.content, 'utf8') });
    return;
  }

  if (section === 'devices' && id && action === 'status' && method === 'POST') {
    const device = store.get('printDevices', id);
    if (!device) fail('打印设备不存在', 404);
    const client = clientFactory();
    if (!client.enabled) fail('飞鹅云打印未配置：请在服务器 .env 填写 FHBOSS_FEIE_USER 与 FHBOSS_FEIE_UKEY', 503);
    const status = await client.printerStatus(device.sn);
    markDeviceStatus(store, id, status);
    ok({ ...status, device: printDeviceView(store.get('printDevices', id)) });
    return;
  }

  if (section === 'jobs' && !id && method === 'GET') {
    ok(printJobsOf(store, {
      orderId: url.searchParams.get('orderId') || '',
      status: url.searchParams.get('status') || '',
      limit: url.searchParams.get('limit') || 100,
    }));
    return;
  }

  // 巡检一次：补发待下发/失败的，回查已下发的。后台「立即重试」按钮用它，
  // 不必等 30 秒自动巡检。
  if (section === 'jobs' && id === 'retry' && !action && method === 'POST') {
    const summary = await flushPrintQueue(store, { client: clientFactory() });
    ok(summary);
    return;
  }

  // 补打：正常核销出的票已打过，这里只服务「卡纸、没纸、机器离线」的人工补救
  if (section === 'jobs' && id && action === 'reprint' && method === 'POST') {
    const source = store.get('printJobs', id);
    if (!source) fail('打印任务不存在', 404);
    const job = queueReprint(store, source, actor);
    const result = await dispatchPrintJob(store, job.id, { client: clientFactory() });
    store.audit(actor?.subject || 'admin', '补打' + (printCopyNames[source.copy] || '核销小票') + '（第 ' + job.printSeq + ' 次）', job.orderId);
    ok({ job: printJobView(store.get('printJobs', job.id)), ok: result.ok, error: result.error || '', reason: result.reason || '' });
    return;
  }

  // 按订单重新出配送单：发货那一刻如果机器没铺、纸卡住、或者换了一台机器，都靠这个补。
  // 幂等 —— 同一台机器上同一票面已经建过任务就不会重复建（换机器才会新建）。
  if (section === 'orders' && id && action === 'delivery' && method === 'POST') {
    const order = store.order(id);
    if (!order) fail('订单不存在', 404);
    if (order.fulfillment === 'pickup') fail('自提订单没有配送单，核销时出提货凭证', 409);
    if (!['receiving', 'commenting', 'completed'].includes(order.state)) fail('订单还没发货，请先点「发货」再补打配送单', 409);
    const { jobs, route } = queueDeliveryPrints(store, id, { actor });
    if (!jobs.length && route.missing.length) fail(route.missing.join('；'), 409);
    if (jobs.length) {
      const client = clientFactory();
      await flushPrintQueue(store, { client, limit: jobs.length });
      store.audit(actor?.subject || 'admin', '出配送单（结算单，' + jobs.length + ' 张）', id);
    }
    ok({
      created: jobs.length,
      device: route.device ? { id: route.device.id, name: route.device.name, role: route.device.role } : null,
      missing: route.missing,
      jobs: jobs.map(job => printJobView(store.get('printJobs', job.id))),
    });
    return;
  }

  fail('打印接口不存在', 404);
}
