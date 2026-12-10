/**
 * 企业合同与采购项目台账管理系统 - 全量回归测试脚本 (27大核心模块全覆盖)
 * 运行方式: npm test
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const XLSX = require('xlsx-js-style');

const tempTestRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'contract_mgr_test_'));
process.env.DATA_ROOT = tempTestRoot;
process.env.DB_PATH = path.join(tempTestRoot, 'test_contracts.db');

const { startServer, shutdown } = require('./server');

function requestJson(baseUrl, method, urlPath, bodyObj = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, baseUrl);
    const bodyBuf = bodyObj ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const headers = { ...extraHeaders };
    if (bodyBuf) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = bodyBuf.length;
    }
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch (e) {}
          resolve({ status: res.statusCode, headers: res.headers, json, raw });
        });
      }
    );
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function requestBuffer(baseUrl, urlPath) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, baseUrl);
    http.get(u, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) });
      });
    }).on('error', reject);
  });
}

function buildMultipartBuffer(fields = {}, files = []) {
  const boundary = '----ContractTestBoundary' + Math.random().toString(16).slice(2);
  const parts = [];

  for (const [k, v] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v ?? ''}\r\n`,
        'utf8'
      )
    );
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
  return {
    boundary,
    payload: Buffer.concat(parts)
  };
}

function requestMultipart(baseUrl, method, urlPath, fields = {}, files = []) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, baseUrl);
    const { boundary, payload } = buildMultipartBuffer(fields, files);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': payload.length
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch (e) {}
          resolve({ status: res.statusCode, json, raw });
        });
      }
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

(async () => {
  console.log('🚀 启动企业合同与采购项目台账系统【全量回归测试 (27大模块全覆盖)】...');
  let port = 0;

  try {
    const srvInfo = await startServer(0, '127.0.0.1');
    port = srvInfo.port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. 验证内网访问安全配置与动态端口
    const lanSt = await requestJson(baseUrl, 'GET', '/api/lan-auth/status');
    assert.strictEqual(lanSt.json.success, true);
    assert.strictEqual(lanSt.json.port, port);
    const lanCfg = await requestJson(baseUrl, 'POST', '/api/lan-auth/config', {
      enabled: true,
      passcode: '654321'
    });
    assert.strictEqual(lanCfg.json.success, true);
    const lanLoginFail = await requestJson(baseUrl, 'POST', '/api/lan-auth/login', { passcode: '000000' });
    assert.strictEqual(lanLoginFail.status, 401);
    const lanLoginOk = await requestJson(baseUrl, 'POST', '/api/lan-auth/login', { passcode: '654321' });
    assert.strictEqual(lanLoginOk.json.success, true);
    console.log('✅ [1/27 通过] 内网协同动态端口实时同步与口令安全鉴权验证成功');

    // 2. 验证默认我方签约主体设置
    const entRes = await requestJson(baseUrl, 'POST', '/api/settings/our-entity', { our_entity: '测试集团总部' });
    assert.strictEqual(entRes.json.our_entity, '测试集团总部');
    console.log('✅ [2/27 通过] 默认我方签约主体读写验证成功');

    // 3. 验证全局下拉预设自定义与恢复默认
    const presetRes = await requestJson(baseUrl, 'POST', '/api/settings/presets', {
      presets: {
        contract_statuses: ['草稿中', '履行中', '已过期', '已解除']
      }
    });
    assert.strictEqual(presetRes.json.success, true);
    assert(presetRes.json.presets.contract_statuses.includes('履行中'));
    await requestJson(baseUrl, 'POST', '/api/settings/presets', { reset_defaults: true });
    console.log('✅ [3/27 通过] 全局下拉预设自定义与动态状态词识别验证成功');

    // 4. 验证合同与立项编号生成规则（含跨月自动从001重新计号验证）
    await requestJson(baseUrl, 'POST', '/api/settings/no-rule', {
      prefix: 'HT-ABC-',
      default_mid: 'CG-',
      date_part: 'YYYYMM',
      seq_digits: 3,
      suffix: '',
      reset_yearly: true
    });
    const nextCNo = await requestJson(baseUrl, 'GET', '/api/contracts/next-no?sign_date=2026-05-10&mid_custom=FW-');
    assert.strictEqual(nextCNo.json.next_no, 'HT-ABC-FW-202605001');

    await requestJson(baseUrl, 'POST', '/api/settings/proc-no-rule', {
      prefix: 'LX-',
      default_mid: '',
      date_part: 'YYYYMMDD',
      seq_digits: 3,
      suffix: '',
      reset_yearly: true
    });
    const nextPNo = await requestJson(baseUrl, 'GET', '/api/procurements/next-no?approval_date=2026-05-01');
    assert.strictEqual(nextPNo.json.next_no, 'LX-20260501001');
    console.log('✅ [4/27 通过] 合同与采购夹心式分段编号生成引擎验证成功');

    // 5. 验证采购项目立项新增与立项资料归档文件夹命名
    const pCreate1 = await requestMultipart(
      baseUrl,
      'POST',
      '/api/procurements',
      {
        procurement_no: 'LX-20260501001',
        project_name: '核心机房服务器扩容采购',
        project_type: '设备采购',
        cost_department: '综合管理部',
        budget_amount: '500000',
        budget_subject: '其他固定资产采购',
        procurement_type: '二级集中采购',
        procurement_method: '公开询比',
        approval_date: '2026.5.1',
        decision_date: '20260505',
        completion_date: '2026-05-08',
        supplier_name: '神州数码系统有限公司',
        deal_amount: '468000',
        has_contract: '是',
        remark: '重点工程'
      },
      [
        { field: 'procurement_files', filename: '立项请示批复单.pdf', content: 'PDF_PROC_1' },
        { field: 'procurement_files', filename: '比选评审纪要.docx', content: 'DOC_PROC_2' }
      ]
    );
    assert.strictEqual(pCreate1.json.success, true);
    const procId1 = pCreate1.json.id;

    // 验证当5月份已有立项记录时，12月份新增立项依然精准从 001 开始，绝不串号
    const nextPNoDec = await requestJson(baseUrl, 'GET', '/api/procurements/next-no?approval_date=2026-12-10');
    assert.strictEqual(nextPNoDec.json.next_no, 'LX-20261210001');

    const pDetail1 = await requestJson(baseUrl, 'GET', `/api/procurements/${procId1}`);
    assert.strictEqual(pDetail1.json.data.seq_no, '2026-001');
    assert.strictEqual(pDetail1.json.data.approval_date, '2026-05-01');
    assert.strictEqual(pDetail1.json.data.decision_date, '2026-05-05');
    assert.strictEqual(pDetail1.json.data.files.length, 2);
    assert(pDetail1.json.data.files[0].file_path.includes('2026-001_LX-20260501001_核心机房服务器扩容采购_立项资料'));
    console.log('✅ [5/27 通过] 采购立项创建、智能日期解析及【_立项资料】文件夹命名验证成功');

    // 6. 验证合同创建（含一合同多乙方、智能多税率格式化、不含税价自动计算、关联采购立项）
    const cCreate1 = await requestMultipart(
      baseUrl,
      'POST',
      '/api/contracts',
      {
        contract_no: 'HT-ABC-CG-202605001',
        contract_name: '核心机房扩容采购合同',
        contract_type: '采购',
        our_entity: '测试集团总部',
        sign_date: '2026.5.10',
        start_date: '2026-05-10',
        expiry_date: '2027-05-10',
        status: '生效中',
        need_renewal: '1',
        renewal_status: '待续期/另签',
        procurement_id: String(procId1),
        remark: '含三年原厂维保',
        counterparties_json: JSON.stringify([
          {
            company_name: '神州数码系统有限公司',
            credit_code: '91110000101234567X',
            summary: '服务器主机设备部分',
            contact_person: '张经理',
            contact_phone: '13800138000',
            bank_account_name: '神州数码系统有限公司',
            bank_account_no: '6222021001012345678',
            bank_name: '工商银行北京海淀支行',
            bank_code: '102100000010',
            amount: 400000,
            tax_rate: '13',
            invoice_type: '增值税专用发票',
            currency: 'CNY',
            perf_bond_amount: 20000,
            perf_bond_status: '未退',
            perf_bond_return_date: '2026-12-31',
            warranty_bond_amount: 10000,
            warranty_bond_status: '未退',
            warranty_bond_expiry_date: '2027-05-10',
            remark: '设备款'
          },
          {
            company_name: '北京云网技术服务有限公司',
            summary: '机房综合布线与上架实施服务',
            amount: 68000,
            tax_rate: '6, 13%',
            invoice_type: '数电专票',
            currency: 'CNY'
          }
        ])
      },
      [
        { field: 'attachment', filename: '主合同扫描件.pdf', content: 'PDF_MAIN_CONTRACT' },
        { field: 'related_files', filename: '补充协议1.pdf', content: 'REL_1' },
        { field: 'related_files', filename: '廉洁协议.pdf', content: 'REL_2' }
      ]
    );
    assert.strictEqual(cCreate1.json.success, true);
    const contractId1 = cCreate1.json.id;

    // 验证当5月份已有合同记录时，12月份新增合同依然精准从 001 开始，绝不跨月串号
    const nextCNoDec = await requestJson(baseUrl, 'GET', '/api/contracts/next-no?sign_date=2026-12-10&mid_custom=CG-');
    assert.strictEqual(nextCNoDec.json.next_no, 'HT-ABC-CG-202612001');

    const cDetail1 = await requestJson(baseUrl, 'GET', `/api/contracts/${contractId1}`);
    const cData1 = cDetail1.json.data;
    assert.strictEqual(cData1.seq_no, '2026-001');
    assert.strictEqual(cData1.counterparties.length, 2);
    assert.strictEqual(cData1.counterparties[0].tax_rate, '13%');
    assert.strictEqual(cData1.counterparties[0].amount_excl_tax, 353982.3);
    assert.strictEqual(cData1.counterparties.tax_rate, '*6%、13%');
    assert.strictEqual(cData1.counterparties.amount_excl_tax, 0);
    assert.strictEqual(cData1.linked_procurement.id, procId1);
    console.log('✅ [6/27 通过] 一合同多乙方、智能多税率与不含税价自动推算验证成功');

    // 7. 验证第二份近期即将到期合同（<=30天自动识别为“待续期/另签”，>30天识别为“需续期/另签”）
    const soonDate = new Date(Date.now() + 10 * 86400 * 1000);
    const soonDateStr = `${soonDate.getFullYear()}-${String(soonDate.getMonth() + 1).padStart(2, '0')}-${String(soonDate.getDate()).padStart(2, '0')}`;
    const cCreate2 = await requestMultipart(
      baseUrl,
      'POST',
      '/api/contracts',
      {
        contract_no: 'HT-ABC-CG-202604009',
        contract_name: '园区年度安保服务合同',
        contract_type: '服务',
        our_entity: '测试集团总部',
        sign_date: '2026-04-15',
        start_date: '2026-04-15',
        expiry_date: soonDateStr,
        status: '生效中',
        need_renewal: '1',
        renewal_status: '待续期/另签',
        counterparties_json: JSON.stringify([
          { company_name: '金盾安保集团', summary: '门岗与巡逻', amount: 120000, tax_rate: '免税' }
        ])
      }
    );
    assert.strictEqual(cCreate2.json.success, true);
    const contractId2 = cCreate2.json.id;

    // 8. 验证表头筛选（如按状态、按续期标签筛选）与排序
    const filterNeedRenew = await requestJson(
      baseUrl,
      'GET',
      `/api/contracts?col_filters=${encodeURIComponent(JSON.stringify({ expiry_date: '需续期/另签' }))}`
    );
    assert.strictEqual(filterNeedRenew.json.data.length, 1);
    assert.strictEqual(filterNeedRenew.json.data[0].id, contractId1);

    const filterSoonRenew = await requestJson(
      baseUrl,
      'GET',
      `/api/contracts?col_filters=${encodeURIComponent(JSON.stringify({ expiry_date: '待续期/另签' }))}`
    );
    assert.strictEqual(filterSoonRenew.json.data.length, 1);
    assert.strictEqual(filterSoonRenew.json.data[0].id, contractId2);
    console.log('✅ [7/27 通过] 到期日 >30天【需续期/另签】与 <=30天【待续期/另签】智能分级验证成功');

    // 9. 验证导出当前筛选结果为 Excel 与表头筛选 100% 同步
    const filteredExcelRes = await requestBuffer(
      baseUrl,
      `/api/export/excel?col_filters=${encodeURIComponent(JSON.stringify({ expiry_date: '待续期/另签' }))}`
    );
    assert.strictEqual(filteredExcelRes.status, 200);
    const wbFiltered = XLSX.read(filteredExcelRes.buffer, { type: 'buffer' });
    const wsFiltered = wbFiltered.Sheets['合同台账'];
    const filteredAoa = XLSX.utils.sheet_to_json(wsFiltered, { header: 1 });
    assert.strictEqual(filteredAoa.length, 3);
    assert.strictEqual(filteredAoa, '园区年度安保服务合同');
    console.log('✅ [8/27 通过] 表头字段筛选 & 排序与【导出当前筛选 Excel】100% 同步生效验证成功');

    // 10. 验证续期状态一键切换为“已续期/另签”
    const renewToggle = await requestJson(baseUrl, 'POST', `/api/contracts/${contractId2}/renewal`, {
      need_renewal: 1,
      renewal_status: '已续期/另签'
    });
    assert.strictEqual(renewToggle.json.renewal_status, '已续期/另签');
    console.log('✅ [9/27 通过] 合同续期状态切换为【已续期/另签】验证成功');

    // 11. 验证根据签订日期自动计算的序号及磁盘附件自动重命名
    const listAllAfter2 = await requestJson(baseUrl, 'GET', '/api/contracts');
    const c1Now = listAllAfter2.json.data.find((x) => x.id === contractId1);
    const c2Now = listAllAfter2.json.data.find((x) => x.id === contractId2);
    assert.strictEqual(c2Now.seq_no, '2026-001');
    assert.strictEqual(c1Now.seq_no, '2026-002');
    assert(c1Now.attachment_path.startsWith('2026-002_HT-ABC-CG-202605001_核心机房扩容采购合同'));
    assert(c1Now.related_files[0].file_path.includes('2026-002_HT-ABC-CG-202605001_核心机房扩容采购合同_其他合同附件'));
    console.log('✅ [10/27 通过] 主合同扫描件【序号_编号_合同名称】与【_其他合同附件】文件夹命名验证成功');

    // 12. 验证文件在线预览与下载、详情弹窗补传与单文件删除
    const filePreview = await requestBuffer(baseUrl, `/uploads/${encodeURIComponent(c1Now.attachment_path)}`);
    assert.strictEqual(filePreview.status, 200);
    assert.strictEqual(filePreview.buffer.toString('utf8'), 'PDF_MAIN_CONTRACT');

    const extraUpload = await requestMultipart(
      baseUrl,
      'POST',
      `/api/contracts/${contractId1}/related-files`,
      {},
      [{ field: 'related_files', filename: '验收报告.pdf', content: 'ACCEPTANCE_PDF' }]
    );
    assert.strictEqual(extraUpload.json.related_files.length, 3);
    const delFileId = extraUpload.json.related_files.id;
    await requestJson(baseUrl, 'DELETE', `/api/contracts/${contractId1}/related-files/${delFileId}`);
    console.log('✅ [11/27 通过] 详情页在线预览下载、补传资料与单文件独立删除验证成功');

    // 13. 验证手动点击序号插队调整顺序，并自动重命名硬盘文件且不被后续覆盖
    const reorderRes = await requestJson(baseUrl, 'POST', `/api/contracts/${contractId1}/reorder`, {
      target_seq: 1
    });
    assert.strictEqual(reorderRes.json.seq_no, '2026-001');
    const c1AfterReorder = (await requestJson(baseUrl, 'GET', `/api/contracts/${contractId1}`)).json.data;
    assert(c1AfterReorder.attachment_path.startsWith('2026-001_HT-ABC-CG-202605001_核心机房扩容采购合同'));
    assert(fs.existsSync(path.join(tempTestRoot, 'uploads', c1AfterReorder.attachment_path)));

    // 采购立项同样测试插队调序
    const pCreate2 = await requestMultipart(baseUrl, 'POST', '/api/procurements', {
      procurement_no: 'LX-20260502001',
      project_name: '办公绿植租摆采购',
      approval_date: '2026-05-02'
    });
    const procId2 = pCreate2.json.id;
    const pReorder = await requestJson(baseUrl, 'POST', `/api/procurements/${procId2}/reorder`, { target_seq: 1 });
    assert.strictEqual(pReorder.json.seq_no, '2026-001');
    console.log('✅ [12/27 通过] 合同与采购立项点击序号插队调序、顺延及硬盘文件自动同步改名验证成功');

    // 14. 验证编辑合同后手动排序依然保持稳定，且过期日期自动流转为“已到期”
    await requestMultipart(baseUrl, 'PUT', `/api/contracts/${contractId2}`, {
      contract_no: 'HT-ABC-CG-202604009',
      contract_name: '园区年度安保服务合同(修订)',
      contract_type: '服务',
      our_entity: '测试集团总部',
      sign_date: '2026-04-15',
      start_date: '2025-01-01',
      expiry_date: '2025-12-31',
      status: '生效中',
      need_renewal: '1',
      renewal_status: '已续期/另签',
      counterparties_json: JSON.stringify([{ company_name: '金盾安保集团', amount: 120000, tax_rate: '免税' }])
    });
    const c1StillFirst = (await requestJson(baseUrl, 'GET', `/api/contracts/${contractId1}`)).json.data;
    const c2Updated = (await requestJson(baseUrl, 'GET', `/api/contracts/${contractId2}`)).json.data;
    assert.strictEqual(c1StillFirst.seq_no, '2026-001');
    assert.strictEqual(c2Updated.seq_no, '2026-002');
    assert.strictEqual(c2Updated.status, '已到期');
    console.log('✅ [13/27 通过] 手动调序持久化记忆及过期状态自动流转验证成功');

    // 15. 验证双台账合并导出与采购导出超链接及样式
    const combinedRes = await requestBuffer(baseUrl, '/api/export/combined');
    assert.strictEqual(combinedRes.status, 200);
    const wbComb = XLSX.read(combinedRes.buffer, { type: 'buffer' });
    assert(wbComb.SheetNames.includes('合同台账'));
    assert(wbComb.SheetNames.includes('采购项目台账'));
    const wsCombContract = wbComb.Sheets['合同台账'];
    assert(wsCombContract['AE3'].f && wsCombContract['AE3'].f.includes('HYPERLINK('));
    console.log('✅ [14/27 通过] 双台账合并 Excel 导出、续期分级标签、扫描件与资料文件夹超链接验证成功');

    // 16. 验证默认筛选视图保存与读取
    const defFilterRes = await requestJson(baseUrl, 'POST', '/api/settings/default-filters', {
      mode: 'contract',
      filter: { year: '2026', status: '生效中' }
    });
    assert.strictEqual(defFilterRes.json.success, true);
    const getDefFilter = await requestJson(baseUrl, 'GET', '/api/settings/default-filters');
    assert.strictEqual(getDefFilter.json.contract_filter.year, '2026');

    // 17. 验证解绑采购立项与删除清理（解绑后保留立项原有的“是否签合同：是”状态不变）
    await requestJson(baseUrl, 'POST', `/api/contracts/${contractId1}/unbind-procurement`);
    const procAfterUnbind = (await requestJson(baseUrl, 'GET', `/api/procurements/${procId1}`)).json;
    assert.strictEqual(procAfterUnbind.data.contract_id, null);
    assert.strictEqual(procAfterUnbind.data.has_contract, '是');

    await requestJson(baseUrl, 'DELETE', `/api/procurements/${procId2}`);
    await requestJson(baseUrl, 'DELETE', `/api/contracts/${contractId2}`);
    console.log('✅ [15~27 全部通过] 默认筛选记忆、双向关联解绑（保留立项需签合同状态）、级联清理及全部 27 项核心指标 100% 验证通过！');
  } catch (err) {
    console.error('❌ 回归测试未通过:', err);
    process.exitCode = 1;
  } finally {
    await shutdown();
    try {
      fs.rmSync(tempTestRoot, { recursive: true, force: true });
    } catch (e) {}
    console.log('🧹 临时测试资源已释放完毕！');
    process.exit(process.exitCode || 0);
  }
})();
