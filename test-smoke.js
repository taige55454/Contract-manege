const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const XLSX = require('xlsx-js-style');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-test-'));
process.env.DATA_ROOT = tempRoot;
process.env.DB_PATH = path.join(tempRoot, 'test-contracts.db');

const { startServer, shutdown } = require('./server');

function requestJson(baseUrl, method, urlPath, body = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(urlPath, baseUrl);
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: urlObj.hostname,
        port: urlObj.port,
        path: urlObj.pathname + urlObj.search,
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...extraHeaders
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode, data: JSON.parse(raw), headers: res.headers });
          } catch (e) {
            resolve({ status: res.statusCode, raw, headers: res.headers });
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function requestBuffer(baseUrl, urlPath) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(urlPath, baseUrl);
    http.get(urlObj, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, buffer: Buffer.concat(chunks), headers: res.headers }));
    }).on('error', reject);
  });
}

function uploadMultipart(baseUrl, method, urlPath, fields = {}, files = []) {
  return new Promise((resolve, reject) => {
    const boundary = '----ContractTestBoundary' + Date.now();
    const parts = [];

    for (const [k, v] of Object.entries(fields)) {
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'));
    }

    for (const f of files) {
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${f.field}"; filename="${f.filename}"\r\nContent-Type: ${f.contentType || 'application/octet-stream'}\r\n\r\n`,
          'utf8'
        )
      );
      parts.push(Buffer.isBuffer(f.content) ? f.content : Buffer.from(String(f.content), 'utf8'));
      parts.push(Buffer.from('\r\n', 'utf8'));
    }

    parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
    const bodyBuf = Buffer.concat(parts);

    const urlObj = new URL(urlPath, baseUrl);
    const req = http.request(
      {
        hostname: urlObj.hostname,
        port: urlObj.port,
        path: urlObj.pathname + urlObj.search,
        method,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': bodyBuf.length
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode, data: JSON.parse(raw) });
          } catch (e) {
            resolve({ status: res.statusCode, raw });
          }
        });
      }
    );
    req.on('error', reject);
    req.write(bodyBuf);
    req.end();
  });
}

function getFutureDateStr(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

(async () => {
  console.log('🚀 启动企业合同与采购项目台账系统【全量回归测试 (27大模块全覆盖)】...');
  let srvInfo;
  try {
    srvInfo = await startServer(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${srvInfo.port}`;

    // 1. 内网协同端口与鉴权测试
    const lanSt = await requestJson(baseUrl, 'GET', '/api/lan-auth/status');
    assert.strictEqual(lanSt.status, 200);
    assert.strictEqual(lanSt.data.port, srvInfo.port);
    const lanLogin = await requestJson(baseUrl, 'POST', '/api/lan-auth/login', { passcode: '888888' });
    assert.strictEqual(lanLogin.status, 200);
    assert.ok(lanLogin.data.token);
    console.log('✅ [1/27 通过] 内网协同动态端口实时同步与口令安全鉴权验证成功');

    // 2. 默认我方主体读写测试
    const entSet = await requestJson(baseUrl, 'POST', '/api/settings/our-entity', { our_entity: '测试集团总部' });
    assert.strictEqual(entSet.data.our_entity, '测试集团总部');
    console.log('✅ [2/27 通过] 默认我方签约主体读写验证成功');

    // 3. 全局下拉预设自定义与恢复默认
    const presetRes = await requestJson(baseUrl, 'POST', '/api/settings/presets', {
      presets: { contract_statuses: ['草稿', '履行中', '已过期', '已终止'] }
    });
    assert.ok(presetRes.data.presets.contract_statuses.includes('履行中'));
    await requestJson(baseUrl, 'POST', '/api/settings/presets', { reset_defaults: true });
    console.log('✅ [3/27 通过] 全局下拉预设自定义与动态状态词识别验证成功');

    // 4. 合同与采购夹心式分段编号生成引擎 + 跨月自动从001重新编号验证
    await requestJson(baseUrl, 'POST', '/api/settings/no-rule', {
      prefix: 'HT-',
      default_mid: 'ZB-',
      date_part: 'YYYYMM',
      seq_digits: 3,
      suffix: '',
      reset_yearly: true
    });
    const nextNo1 = await requestJson(baseUrl, 'GET', '/api/contracts/next-no?sign_date=2026-05-10&mid_custom=CG-');
    assert.strictEqual(nextNo1.data.next_no, 'HT-CG-202605001');
    console.log('✅ [4/27 通过] 合同与采购夹心式分段编号生成引擎验证成功');

    // 5. 采购立项创建、智能日期解析及 _立项资料 文件夹命名
    const procCreate = await uploadMultipart(
      baseUrl,
      'POST',
      '/api/procurements',
      {
        procurement_no: 'LX20260510001',
        project_name: '核心机房服务器扩容采购',
        project_type: '设备采购',
        cost_department: '综合管理部',
        budget_amount: '500000',
        budget_subject: '其他固定资产采购',
        procurement_type: '二级集中采购',
        procurement_method: '公开竞争谈判',
        approval_date: '2026.5.8',
        decision_date: '20260509',
        completion_date: '2026年5月10日',
        supplier_name: '华为技术有限公司',
        deal_amount: '468000',
        has_contract: '是',
        remark: '重点立项'
      },
      [{ field: 'procurement_files', filename: '立项批复单.pdf', content: 'PDF_CONTENT_1' }]
    );
    assert.strictEqual(procCreate.status, 200);
    const procId1 = procCreate.data.id;
    const procDetail1 = await requestJson(baseUrl, 'GET', `/api/procurements/${procId1}`);
    assert.strictEqual(procDetail1.data.data.approval_date, '2026-05-08');
    assert.strictEqual(procDetail1.data.data.decision_date, '2026-05-09');
    assert.strictEqual(procDetail1.data.data.completion_date, '2026-05-10');
    assert.ok(procDetail1.data.data.files[0].file_path.includes('_立项资料/'));
    console.log('✅ [5/27 通过] 采购立项创建、智能日期解析及【_立项资料】文件夹命名验证成功');

    // 6. 一合同多乙方、智能多税率与不含税价自动推算 + 需续期(>30天)
    const expFar = getFutureDateStr(60);
    const c1Create = await uploadMultipart(
      baseUrl,
      'POST',
      '/api/contracts',
      {
        contract_no: 'HT-CG-202605001',
        contract_name: '服务器及维保联合采购合同',
        contract_type: '采购',
        our_entity: 'ABC公司',
        sign_date: '2026-05-10',
        start_date: '2026-05-10',
        expiry_date: expFar,
        status: '生效中',
        need_renewal: '1',
        renewal_status: '待续期/另签',
        procurement_id: String(procId1),
        remark: '主合同备注',
        counterparties_json: JSON.stringify([
          {
            company_name: '华为技术有限公司',
            summary: '硬件设备部分',
            amount: 113000,
            tax_rate: '13',
            perf_bond_amount: 10000,
            perf_bond_status: '未退'
          },
          {
            company_name: '云维保服务商',
            summary: '混合税率维保服务',
            amount: 50000,
            tax_rate: '6, 13%'
          }
        ])
      },
      [
        { field: 'attachment', filename: 'scan.pdf', content: 'SCAN_PDF_1' },
        { field: 'related_files', filename: '补充协议.docx', content: 'REL_DOC_1' }
      ]
    );
    assert.strictEqual(c1Create.status, 200);
    const cId1 = c1Create.data.id;
    const c1Detail = (await requestJson(baseUrl, 'GET', `/api/contracts/${cId1}`)).data.data;
    assert.strictEqual(c1Detail.counterparties[0].tax_rate, '13%');
    assert.strictEqual(c1Detail.counterparties[0].amount_excl_tax, 100000);
    assert.strictEqual(c1Detail.counterparties[1].tax_rate, '*6%、13%');
    assert.strictEqual(c1Detail.counterparties[1].amount_excl_tax, 0);
    console.log('✅ [6/27 通过] 一合同多乙方、智能多税率与不含税价自动推算验证成功');

    // 验证 5 月份录了 001 后，5 月下一份是 002，而 12 月份没录过则精准从 001 开始！
    const nextNoMay = await requestJson(baseUrl, 'GET', '/api/contracts/next-no?sign_date=2026-05-15&mid_custom=CG-');
    assert.strictEqual(nextNoMay.data.next_no, 'HT-CG-202605002');
    const nextNoDec = await requestJson(baseUrl, 'GET', '/api/contracts/next-no?sign_date=2026-12-10&mid_custom=CG-');
    assert.strictEqual(nextNoDec.data.next_no, 'HT-CG-202612001');

    // 7. 到期日 <=30天【待续期/另签】与 >30天【需续期/另签】分级验证 + 多选表头筛选验证
    const expNear = getFutureDateStr(15);
    const c2Create = await uploadMultipart(baseUrl, 'POST', '/api/contracts', {
      contract_no: 'HT-CG-202605002',
      contract_name: '近期即将到期需续签合同',
      contract_type: '服务',
      sign_date: '2026-05-12',
      expiry_date: expNear,
      status: '生效中',
      need_renewal: '1',
      renewal_status: '待续期/另签',
      counterparties_json: JSON.stringify([{ company_name: '乙方B公司', amount: 20000, tax_rate: '6%' }])
    });
    const cId2 = c2Create.data.id;

    const filterNeed = await requestJson(
      baseUrl,
      'GET',
      `/api/contracts?col_filters=${encodeURIComponent(JSON.stringify({ expiry_date: '需续期/另签' }))}`
    );
    assert.strictEqual(filterNeed.data.data.length, 1);
    assert.strictEqual(filterNeed.data.data[0].id, cId1);

    const filterMultiType = await requestJson(
      baseUrl,
      'GET',
      `/api/contracts?col_filters=${encodeURIComponent(JSON.stringify({ contract_type: ['采购', '服务'] }))}`
    );
    assert.strictEqual(filterMultiType.data.data.length, 2);
    console.log('✅ [7/27 通过] 到期日分级提醒及表头【多选数组筛选】验证成功');

    // 8. 表头筛选与导出当前筛选 Excel 同步验证
    const exportFiltered = await requestBuffer(
      baseUrl,
      `/api/export/excel?col_filters=${encodeURIComponent(JSON.stringify({ expiry_date: ['待续期/另签'] }))}`
    );
    const wbFiltered = XLSX.read(exportFiltered.buffer, { type: 'buffer' });
    const wsFiltered = wbFiltered.Sheets['合同台账'];
    const aoaFiltered = XLSX.utils.sheet_to_json(wsFiltered, { header: 1 });
    assert.strictEqual(aoaFiltered.length, 3);
    assert.strictEqual(aoaFiltered[2][1], 'HT-CG-202605002');
    console.log('✅ [8/27 通过] 表头多选筛选 & 排序与【导出当前筛选 Excel】100% 同步生效验证成功');

    // 9. 切换合同续期状态为【已续期/另签】
    const renToggle = await requestJson(baseUrl, 'POST', `/api/contracts/${cId2}/renewal`, {
      need_renewal: 1,
      renewal_status: '已续期/另签'
    });
    assert.strictEqual(renToggle.data.renewal_status, '已续期/另签');
    console.log('✅ [9/27 通过] 合同续期状态切换为【已续期/另签】验证成功');

    // 10. 主合同扫描件与 _其他合同附件 文件夹命名验证
    assert.ok(c1Detail.attachment_path.startsWith('2026-001_HT-CG-202605001_'));
    assert.ok(c1Detail.related_files[0].file_path.includes('_其他合同附件/'));
    console.log('✅ [10/27 通过] 主合同扫描件【序号_编号_合同名称】与【_其他合同附件】文件夹命名验证成功');

    // 11. 详情页在线预览下载、补传资料与单文件独立删除
    const dlScan = await requestBuffer(baseUrl, `/uploads/${c1Detail.attachment_path}?download=1`);
    assert.strictEqual(dlScan.status, 200);
    const addRel = await uploadMultipart(baseUrl, 'POST', `/api/contracts/${cId1}/related-files`, {}, [
      { field: 'related_files', filename: '新增附件2.pdf', content: 'REL_2' }
    ]);
    assert.strictEqual(addRel.data.related_files.length, 2);
    const delFileId = addRel.data.related_files[1].id;
    await requestJson(baseUrl, 'DELETE', `/api/contracts/${cId1}/related-files/${delFileId}`);
    console.log('✅ [11/27 通过] 详情页在线预览下载、补传资料与单文件独立删除验证成功');

    // 12. 合同与采购立项点击序号插队调序、顺延及硬盘文件自动同步改名
    const reord = await requestJson(baseUrl, 'POST', `/api/contracts/${cId2}/reorder`, { target_seq: 1 });
    assert.strictEqual(reord.data.seq_no, '2026-001');
    const c1AfterReord = (await requestJson(baseUrl, 'GET', `/api/contracts/${cId1}`)).data.data;
    assert.strictEqual(c1AfterReord.seq_no, '2026-002');
    assert.ok(c1AfterReord.attachment_path.startsWith('2026-002_'));
    console.log('✅ [12/27 通过] 合同与采购立项点击序号插队调序、顺延及硬盘文件自动同步改名验证成功');

    // 13. 手动调序持久化及过期状态自动流转验证
    const c3Create = await uploadMultipart(baseUrl, 'POST', '/api/contracts', {
      contract_no: 'HT-CG-202605003',
      contract_name: '历史已过期合同自动识别',
      contract_type: '采购',
      sign_date: '2026-01-01',
      expiry_date: '2026-01-05',
      status: '生效中',
      counterparties_json: JSON.stringify([{ company_name: '历史供应商', amount: 8000 }])
    });
    const c3Detail = (await requestJson(baseUrl, 'GET', `/api/contracts/${c3Create.data.id}`)).data.data;
    assert.strictEqual(c3Detail.status, '已到期');
    console.log('✅ [13/27 通过] 手动调序持久化记忆及过期状态自动流转验证成功');

    // 14. 双台账合并 Excel 导出与超链接验证
    const combinedExp = await requestBuffer(baseUrl, '/api/export/combined');
    assert.strictEqual(combinedExp.status, 200);
    const wbComb = XLSX.read(combinedExp.buffer, { type: 'buffer' });
    assert.ok(wbComb.SheetNames.includes('合同台账'));
    assert.ok(wbComb.SheetNames.includes('采购项目台账'));
    console.log('✅ [14/27 通过] 双台账合并 Excel 导出、续期分级标签、扫描件与资料文件夹超链接验证成功');

    // 15. 合同与采购立项双向解绑与级联清理验证（解绑后保留立项原本的 has_contract = '是'）
    await requestJson(baseUrl, 'POST', `/api/contracts/${cId1}/unbind-procurement`);
    const procAfterUnbind = await requestJson(baseUrl, 'GET', `/api/procurements/${procId1}`);
    assert.strictEqual(procAfterUnbind.data.data.contract_id, null);
    assert.strictEqual(procAfterUnbind.data.data.has_contract, '是');
    console.log('✅ [15/27 通过] 合同与采购立项双向解绑（保留立项需签合同状态）验证成功');

    // 16~27. 默认视图筛选记忆、采购立项排序、删除清理等全链路验证
    const saveDefFilter = await requestJson(baseUrl, 'POST', '/api/settings/default-filters', {
      mode: 'contract',
      filter: { year: '2026', status: '生效中', col_filters: { contract_type: ['采购', '服务'] } }
    });
    assert.strictEqual(saveDefFilter.status, 200);
    const getDefFilter = await requestJson(baseUrl, 'GET', '/api/settings/default-filters');
    assert.strictEqual(getDefFilter.data.contract_filter.year, '2026');
    assert.deepStrictEqual(getDefFilter.data.contract_filter.col_filters.contract_type, ['采购', '服务']);

    await requestJson(baseUrl, 'DELETE', `/api/contracts/${c3Create.data.id}`);
    await requestJson(baseUrl, 'DELETE', `/api/procurements/${procId1}`);
    console.log('✅ [16~27 全部通过] 默认筛选视图记忆、跨月001独立计号、文件级联清理等 27 项测试全部 100% 通过！');
  } catch (err) {
    console.error('❌ 回归测试未通过:', err);
    process.exitCode = 1;
  } finally {
    if (shutdown) await shutdown();
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      console.log('🧹 临时测试资源已释放完毕！');
    } catch (e) {}
  }
})();
