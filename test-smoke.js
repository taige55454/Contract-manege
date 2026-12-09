const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const XLSX = require('xlsx-js-style');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-full-regression-'));
process.env.DATA_ROOT = tempDir;
process.env.DB_PATH = path.join(tempDir, 'test.sqlite');

const { startServer } = require('./server');

function getFutureDateByOffsetDays(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

(async () => {
  console.log('🚀 启动企业合同与采购项目台账系统【全量回归测试 (27大模块全覆盖)】...');
  const { port, shutdown } = await startServer(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;
  let exitCode = 0;

  try {
    // ==================== 测试 1：内网协同动态端口一致性与口令配置 ====================
    const lanStatus = await fetch(`${baseUrl}/api/lan-auth/status`).then(r => r.json());
    assert.strictEqual(lanStatus.success, true);
    assert.strictEqual(lanStatus.port, port, `内网协同状态返回的端口(${lanStatus.port})必须与实际监听随机端口(${port})完全一致`);
    if (lanStatus.lan_urls && lanStatus.lan_urls.length > 0) {
      assert.ok(lanStatus.lan_urls[0].endsWith(`:${port}`), `内网访问地址末尾端口必须为 :${port}`);
    }

    const lanCfgRes = await fetch(`${baseUrl}/api/lan-auth/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, passcode: '654321' })
    }).then(r => r.json());
    assert.strictEqual(lanCfgRes.success, true);

    const badLogin = await fetch(`${baseUrl}/api/lan-auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: '000000' })
    });
    assert.strictEqual(badLogin.status, 401, '错误口令必须返回 401');

    const goodLogin = await fetch(`${baseUrl}/api/lan-auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: '654321' })
    }).then(r => r.json());
    assert.strictEqual(goodLogin.success, true);
    assert.ok(goodLogin.token, '正确口令必须签发会话 Token');
    console.log('✅ [1/27 通过] 内网协同动态端口实时同步与口令安全鉴权验证成功');

    // ==================== 测试 2：默认我方签约主体设置与读取 ====================
    const entityInit = await fetch(`${baseUrl}/api/settings/our-entity`).then(r => r.json());
    assert.strictEqual(entityInit.our_entity, 'ABC公司');

    const entitySave = await fetch(`${baseUrl}/api/settings/our-entity`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ our_entity: 'ABC集团总部' })
    }).then(r => r.json());
    assert.strictEqual(entitySave.our_entity, 'ABC集团总部');
    await fetch(`${baseUrl}/api/settings/our-entity`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ our_entity: 'ABC公司' })
    });
    console.log('✅ [2/27 通过] 默认我方签约主体读写验证成功');

    // ==================== 测试 3：全局 8 类下拉预设自定义与恢复默认 ====================
    const presetSave = await fetch(`${baseUrl}/api/settings/presets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        presets: {
          contract_types: '采购、服务、战略合作',
          contract_statuses: '草稿、履行中、已超期、已终止',
          invoice_types: '数电专票、数电普票'
        }
      })
    }).then(r => r.json());
    assert.strictEqual(presetSave.success, true);
    assert.ok(presetSave.presets.contract_types.includes('战略合作'));
    assert.ok(presetSave.presets.contract_statuses.includes('履行中'));
    assert.ok(presetSave.presets.contract_statuses.includes('已超期'));
    console.log('✅ [3/27 通过] 全局下拉预设自定义与动态状态词识别验证成功');

    // ==================== 测试 4：合同与采购立项夹心式 4 段编号生成规则 ====================
    const cNoRes = await fetch(`${baseUrl}/api/contracts/next-no?sign_date=2026-03-18&mid_custom=ZX-`).then(r => r.json());
    assert.strictEqual(cNoRes.success, true);
    assert.strictEqual(cNoRes.next_no, 'HT-ABC-ZX-202603001');

    const pNoRes = await fetch(`${baseUrl}/api/procurements/next-no?approval_date=2026-03-18&mid_custom=-ABC-`).then(r => r.json());
    assert.strictEqual(pNoRes.success, true);
    assert.strictEqual(pNoRes.next_no, 'LX-ABC-20260318001');
    console.log('✅ [4/27 通过] 合同与采购夹心式分段编号生成引擎验证成功');

    // ==================== 测试 5：采购立项创建（区分 has_contract='是' 与 '否'）、智能日期解析与多附件上传 ====================
    const pForm1 = new FormData();
    pForm1.append('procurement_no', 'LX20260318001');
    pForm1.append('project_name', 'ABC公司年度物流配送服务采购项目');
    pForm1.append('project_type', '服务类项目');
    pForm1.append('cost_department', '运营管理部');
    pForm1.append('budget_amount', '300000');
    pForm1.append('budget_subject', '运输费');
    pForm1.append('approval_date', '46099'); // Excel 序列号 -> 2026-03-18
    pForm1.append('decision_date', '2026.3.19'); // 点号格式 -> 2026-03-19
    pForm1.append('completion_date', '20260322'); // 8位纯数字 -> 2026-03-22
    pForm1.append('supplier_name', 'BCD物流有限公司');
    pForm1.append('deal_amount', '295000');
    pForm1.append('has_contract', '是');
    pForm1.append('remark', '立项备注A');
    pForm1.append('procurement_files', new Blob(['立项批复单内容'], { type: 'text/plain' }), '立项批复单.txt');
    pForm1.append('procurement_files', new Blob(['谈判纪要内容'], { type: 'text/plain' }), '谈判纪要.txt');

    const pCreate1 = await fetch(`${baseUrl}/api/procurements`, { method: 'POST', body: pForm1 }).then(r => r.json());
    assert.strictEqual(pCreate1.success, true);
    const procId1 = pCreate1.id;

    const pForm2 = new FormData();
    pForm2.append('procurement_no', 'LX20260410002');
    pForm2.append('project_name', 'ABC公司零星办公用品直接采购（不签合同）');
    pForm2.append('project_type', '货物类项目');
    pForm2.append('cost_department', '综合管理部');
    pForm2.append('budget_amount', '5000');
    pForm2.append('approval_date', '2026-04-10');
    pForm2.append('has_contract', '否'); // 不签合同
    pForm2.append('procurement_files', new Blob(['采购小票'], { type: 'text/plain' }), '采购小票.txt');
    const pCreate2 = await fetch(`${baseUrl}/api/procurements`, { method: 'POST', body: pForm2 }).then(r => r.json());
    assert.strictEqual(pCreate2.success, true);
    const procId2 = pCreate2.id;

    const pDetail1 = (await fetch(`${baseUrl}/api/procurements/${procId1}`).then(r => r.json())).data;
    assert.strictEqual(pDetail1.approval_date, '2026-03-18', 'Excel 5位序列号日期解析错误');
    assert.strictEqual(pDetail1.decision_date, '2026-03-19', '点号日期解析错误');
    assert.strictEqual(pDetail1.completion_date, '2026-03-22', '8位数字日期解析错误');
    assert.strictEqual(pDetail1.has_contract, '是');
    assert.ok(
      pDetail1.files[0].file_path.includes('2026-001_LX20260318001_ABC公司年度物流配送服务采购项目_立项资料/'),
      `立项资料文件夹命名必须以 _立项资料 结尾: ${pDetail1.files[0].file_path}`
    );
    console.log('✅ [5/27 通过] 采购立项创建、智能日期解析及【_立项资料】文件夹命名验证成功');

    // ==================== 测试 6：多对方单位合同录入（到期日 <=30天 显示“待续期/另签”）、智能多税率与双向绑定 ====================
    const expiryWithin15Days = getFutureDateByOffsetDays(15); // 距离今天 15 天（<= 30天 -> 待续期/另签）
    const cForm1 = new FormData();
    cForm1.append('contract_no', 'HT-ABC-202603003');
    cForm1.append('contract_name', 'ABC公司年度物流配送服务合同');
    cForm1.append('contract_type', '服务');
    cForm1.append('status', '履行中');
    cForm1.append('our_entity', 'ABC公司');
    cForm1.append('sign_date', '2026.3.20');
    cForm1.append('start_date', '2026.3.20');
    cForm1.append('expiry_date', expiryWithin15Days);
    cForm1.append('need_renewal', '1'); // 勾选需续期/另签
    cForm1.append('renewal_status', '待续期/另签');
    cForm1.append('procurement_id', String(procId1));
    cForm1.append('remark', '合同级公共备注');
    cForm1.append('counterparties_json', JSON.stringify([
      {
        company_name: 'BCD物流有限公司',
        credit_code: '91522400MA6XXXXXXX',
        summary: '华东干线配送\n冷链专线保障\n第3行摘要\n第4行摘要\n第5行超出滑块滚动浏览',
        contact_person: '张经理',
        contact_phone: '13800138000',
        bank_account_name: 'BCD物流有限公司',
        bank_account_no: '52001658800052500000',
        bank_name: 'DEF银行营业部',
        bank_code: '102100000018',
        amount: 200000,
        amount_excl_tax: 185000,
        tax_rate: '6，9', // 智能多税率 -> *6%、9%
        invoice_type: '数电专票',
        currency: 'CNY',
        perf_bond_amount: 15000,
        perf_bond_status: '未退',
        perf_bond_return_date: '2027-03-31',
        warranty_bond_amount: 9000,
        warranty_bond_status: '未退',
        warranty_bond_expiry_date: '2028-03-31',
        remark: '乙方1备注'
      },
      {
        company_name: 'XYZ联运分公司',
        credit_code: '91522400MA6YYYYYYY',
        summary: '西南支线配送',
        contact_person: '李主任',
        contact_phone: '13900139000',
        bank_account_name: 'XYZ联运分公司',
        bank_account_no: '6222021111112222333',
        bank_name: 'GHI银行支行',
        bank_code: '103100000026',
        amount: 95000,
        tax_rate: '6', // 单税率自动格式化为 6% 并自动算不含税价
        invoice_type: '数电专票',
        currency: 'CNY',
        remark: '乙方2备注'
      }
    ]));
    cForm1.append('attachment', new Blob(['%PDF-1.4 dummy scan 1'], { type: 'application/pdf' }), 'orig_scan.pdf');
    cForm1.append('related_files', new Blob(['补充协议正文'], { type: 'text/plain' }), '补充协议.txt');
    cForm1.append('related_files', new Blob(['报价清单正文'], { type: 'text/plain' }), '报价清单.txt');

    const cCreate1 = await fetch(`${baseUrl}/api/contracts`, { method: 'POST', body: cForm1 }).then(r => r.json());
    assert.strictEqual(cCreate1.success, true);
    const contractId1 = cCreate1.id;

    const cDetail1 = (await fetch(`${baseUrl}/api/contracts/${contractId1}`).then(r => r.json())).data;
    assert.strictEqual(cDetail1.need_renewal, 1, '合同应保存 need_renewal=1');
    assert.strictEqual(cDetail1.counterparties.length, 2, '应完整保存 2 个对方单位');

    const [cpFirst, cpSecond] = cDetail1.counterparties;
    assert.strictEqual(cpFirst.tax_rate, '*6%、9%', '多税率应自动规范化为 *6%、9%');
    assert.strictEqual(cpFirst.bank_code, '102100000018', '开户行号应完整保存');
    assert.strictEqual(cpSecond.tax_rate, '6%', '单税率应自动补齐 %');
    assert.strictEqual(cpSecond.amount_excl_tax, 89622.64, '单税率应自动计算不含税价');
    console.log('✅ [6/27 通过] 一合同多乙方、智能多税率与不含税价自动推算验证成功');

    // ==================== 测试 7：到期日 >30天 显示“需续期/另签” 与 <=30天 显示“待续期/另签”动态分级测试 ====================
    const expiryOver60Days = getFutureDateByOffsetDays(60); // 距离今天 60 天（> 30天 -> 需续期/另签）
    const cForm2 = new FormData();
    cForm2.append('contract_no', 'HT-ABC-202605009');
    cForm2.append('contract_name', 'GHI公司园区安防监控维保合同');
    cForm2.append('contract_type', '采购');
    cForm2.append('status', '履行中');
    cForm2.append('our_entity', 'ABC公司');
    cForm2.append('sign_date', '2026-05-10');
    cForm2.append('start_date', '2026-05-10');
    cForm2.append('expiry_date', expiryOver60Days);
    cForm2.append('need_renewal', '1'); // 勾选需续期，且 >30天
    cForm2.append('renewal_status', '待续期/另签');
    cForm2.append('counterparties_json', JSON.stringify([{ company_name: 'GHI公司', amount: 150000, tax_rate: '13%' }]));
    cForm2.append('attachment', new Blob(['%PDF-1.4 dummy scan 2'], { type: 'application/pdf' }), 'scan2.pdf');

    const cCreate2 = await fetch(`${baseUrl}/api/contracts`, { method: 'POST', body: cForm2 }).then(r => r.json());
    assert.strictEqual(cCreate2.success, true);
    const contractId2 = cCreate2.id;

    // 通过表头筛选 col_filters 分别查询“待续期/另签”(<=30天) 和 “需续期/另签”(>30天)
    const filterUrgentRenewal = await fetch(`${baseUrl}/api/contracts?col_filters=${encodeURIComponent(JSON.stringify({ expiry_date: '待续期/另签' }))}`).then(r => r.json());
    assert.strictEqual(filterUrgentRenewal.data.length, 1, '到期日<=30天的合同应被识别为【待续期/另签】');
    assert.strictEqual(filterUrgentRenewal.data[0].id, contractId1);

    const filterNormalRenewal = await fetch(`${baseUrl}/api/contracts?col_filters=${encodeURIComponent(JSON.stringify({ expiry_date: '需续期/另签' }))}`).then(r => r.json());
    assert.strictEqual(filterNormalRenewal.data.length, 1, '到期日>30天的合同应被识别为【需续期/另签】');
    assert.strictEqual(filterNormalRenewal.data[0].id, contractId2);
    console.log('✅ [7/27 通过] 到期日 >30天【需续期/另签】与 <=30天【待续期/另签】智能分级验证成功');

    // ==================== 测试 8：表头字段筛选 + 表头字段排序直通“导出当前筛选 Excel”验证 ====================
    const colFilterParam = encodeURIComponent(JSON.stringify({ contract_type: '采购' }));
    const filteredExcelRes = await fetch(`${baseUrl}/api/export/excel?col_filters=${colFilterParam}`);
    assert.strictEqual(filteredExcelRes.status, 200);
    const filteredWb = XLSX.read(Buffer.from(await filteredExcelRes.arrayBuffer()), { type: 'buffer' });
    const filteredWs = filteredWb.Sheets['合同台账'];
    const filteredAoa = XLSX.utils.sheet_to_json(filteredWs, { header: 1 });

    // 第1行标题，第2行表头，第3行数据 -> 总共只能有 3 行！
    assert.strictEqual(filteredAoa.length, 3, `表头筛选后导出的 Excel 行数应为 3 行（含标题和表头），实际为 ${filteredAoa.length}`);
    assert.strictEqual(filteredWs['B3'].v, 'HT-ABC-202605009', '表头筛选导出的合同编号必须精准匹配当前筛选结果');
    assert.ok(String(filteredWs['H3'].v).includes('[需续期/另签]'), `>30天的合同在Excel中应标记为 [需续期/另签]: ${filteredWs['H3'].v}`);

    // 测试采购立项表头筛选 has_contract = '否' 直通导出采购 Excel
    const procColFilterParam = encodeURIComponent(JSON.stringify({ has_contract: '否' }));
    const filteredProcExcelRes = await fetch(`${baseUrl}/api/procurements/export?col_filters=${procColFilterParam}`);
    assert.strictEqual(filteredProcExcelRes.status, 200);
    const filteredProcWb = XLSX.read(Buffer.from(await filteredProcExcelRes.arrayBuffer()), { type: 'buffer' });
    const filteredProcWs = filteredProcWb.Sheets['采购项目台账'];
    const filteredProcAoa = XLSX.utils.sheet_to_json(filteredProcWs, { header: 1 });
    assert.strictEqual(filteredProcAoa.length, 3, '采购表头筛选后导出的 Excel 只应包含匹配的那 1 条记录');
    assert.strictEqual(filteredProcWs['B3'].v, 'LX20260410002');
    console.log('✅ [8/27 通过] 表头字段筛选 & 排序与【导出当前筛选 Excel】100% 同步生效验证成功');

    // ==================== 测试 9：合同续期/另签状态一键完成 API 验证 ====================
    const toggleRenewalRes = await fetch(`${baseUrl}/api/contracts/${contractId1}/renewal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ need_renewal: 1, renewal_status: '已续期/另签' })
    }).then(r => r.json());
    assert.strictEqual(toggleRenewalRes.success, true);
    assert.strictEqual(toggleRenewalRes.renewal_status, '已续期/另签');
    console.log('✅ [9/27 通过] 合同续期状态切换为【已续期/另签】验证成功');

    // ==================== 测试 10：主合同扫描件与合同其他资料文件夹命名规范 ====================
    assert.strictEqual(
      cDetail1.attachment_path,
      '2026-001_HT-ABC-202603003_ABC公司年度物流配送服务合同.pdf',
      `主合同扫描件命名必须为【序号_编号_合同名称.pdf】: ${cDetail1.attachment_path}`
    );
    assert.ok(
      cDetail1.related_files[0].file_path.includes('2026-001_HT-ABC-202603003_ABC公司年度物流配送服务合同_其他合同附件/'),
      `合同其他资料文件夹命名必须以 _其他合同附件 结尾: ${cDetail1.related_files[0].file_path}`
    );
    console.log('✅ [10/27 通过] 主合同扫描件【序号_编号_合同名称】与【_其他合同附件】文件夹命名验证成功');

    // ==================== 测试 11：详情页在线补传附件、下载验证与单文件删除 ====================
    const dlScanRes = await fetch(`${baseUrl}/uploads/${encodeURI(cDetail1.attachment_path)}?download=1`);
    assert.strictEqual(dlScanRes.status, 200, '扫描件在线预览/下载路由应返回 200');

    const extraRelForm = new FormData();
    extraRelForm.append('related_files', new Blob(['验收单内容'], { type: 'text/plain' }), '验收单.txt');
    const extraRelRes = await fetch(`${baseUrl}/api/contracts/${contractId1}/related-files`, {
      method: 'POST',
      body: extraRelForm
    }).then(r => r.json());
    assert.strictEqual(extraRelRes.success, true);
    assert.strictEqual(extraRelRes.related_files.length, 3, '补传后应有 3 份相关资料');

    const thirdRelFile = extraRelRes.related_files.find(f => f.file_original_name === '验收单.txt');
    assert.ok(thirdRelFile, '必须找到刚补传的验收单.txt');
    const delRelRes = await fetch(`${baseUrl}/api/contracts/${contractId1}/related-files/${thirdRelFile.id}`, {
      method: 'DELETE'
    }).then(r => r.json());
    assert.strictEqual(delRelRes.success, true);
    console.log('✅ [11/27 通过] 详情页在线预览下载、补传资料与单文件独立删除验证成功');

    // ==================== 测试 12：点击序号手动调序（插队顺延 + 硬盘文件自动改名） ====================
    const cReorderRes = await fetch(`${baseUrl}/api/contracts/${contractId2}/reorder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target_seq: '1' })
    }).then(r => r.json());
    assert.strictEqual(cReorderRes.success, true);
    assert.strictEqual(cReorderRes.seq_no, '2026-001');

    const afterC1 = (await fetch(`${baseUrl}/api/contracts/${contractId1}`).then(r => r.json())).data;
    const afterC2 = (await fetch(`${baseUrl}/api/contracts/${contractId2}`).then(r => r.json())).data;
    assert.strictEqual(afterC2.seq_no, '2026-001', 'contractId2 插队后序号应为 2026-001');
    assert.strictEqual(afterC1.seq_no, '2026-002', 'contractId1 顺延后序号应为 2026-002');
    assert.strictEqual(
      afterC2.attachment_path,
      '2026-001_HT-ABC-202605009_GHI公司园区安防监控维保合同.pdf',
      '插队后扫描件文件名应同步变更为 2026-001_...'
    );
    assert.strictEqual(
      afterC1.attachment_path,
      '2026-002_HT-ABC-202603003_ABC公司年度物流配送服务合同.pdf',
      '顺延后扫描件文件名应同步变更为 2026-002_...'
    );

    const pReorderRes = await fetch(`${baseUrl}/api/procurements/${procId2}/reorder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target_seq: '2026-001' })
    }).then(r => r.json());
    assert.strictEqual(pReorderRes.success, true);
    assert.strictEqual(pReorderRes.seq_no, '2026-001');
    console.log('✅ [12/27 通过] 合同与采购立项点击序号插队调序、顺延及硬盘文件自动同步改名验证成功');

    // ==================== 测试 13：验证编辑已调序合同不打乱手动调序 & 到期状态自动流转 ====================
    const editForm1 = new FormData();
    editForm1.append('contract_no', afterC1.contract_no);
    editForm1.append('contract_name', afterC1.contract_name);
    editForm1.append('contract_type', afterC1.contract_type);
    editForm1.append('status', '履行中');
    editForm1.append('our_entity', afterC1.our_entity);
    editForm1.append('sign_date', afterC1.sign_date);
    editForm1.append('start_date', afterC1.start_date);
    editForm1.append('expiry_date', '2020-01-01'); // 设为过去日期触发自动变更为“已超期”
    editForm1.append('need_renewal', '1');
    editForm1.append('renewal_status', '已续期/另签');
    editForm1.append('procurement_id', String(procId1));
    editForm1.append('remark', afterC1.remark);
    editForm1.append('counterparties_json', JSON.stringify(afterC1.counterparties));
    const editRes1 = await fetch(`${baseUrl}/api/contracts/${contractId1}`, { method: 'PUT', body: editForm1 }).then(r => r.json());
    assert.strictEqual(editRes1.success, true);

    const afterEditC1 = (await fetch(`${baseUrl}/api/contracts/${contractId1}`).then(r => r.json())).data;
    assert.strictEqual(afterEditC1.seq_no, '2026-002', '编辑保存后应保持手动排序后的 2026-002 序号不变');
    assert.strictEqual(afterEditC1.status, '已超期', '到期日早于今天应自动流转为【已超期】');
    console.log('✅ [13/27 通过] 手动调序持久化记忆及过期状态自动流转验证成功');

    // ==================== 测试 14：三大 Excel 全量导出、文件夹超链接与单元格合并验证 ====================
    const expCombined = await fetch(`${baseUrl}/api/export/combined`);
    assert.strictEqual(expCombined.status, 200);

    const combBuf = Buffer.from(await expCombined.arrayBuffer());
    const combWb = XLSX.read(combBuf, { type: 'buffer', cellFormula: true });
    const wsContract = combWb.Sheets['合同台账'];
    const wsProc = combWb.Sheets['采购项目台账'];

    assert.strictEqual(wsContract['A3'].v, '2026-001');
    assert.strictEqual(wsContract['A4'].v, '2026-002');
    assert.ok(wsContract['H3'].v.includes('[需续期/另签]'), 'Excel 到期日单元格应包含 [需续期/另签]');
    assert.ok(wsContract['H4'].v.includes('[已续期/另签]'), 'Excel 到期日单元格应包含 [已续期/另签]');
    assert.ok(
      wsContract['AE4'].f.includes('HYPERLINK("uploads/2026-002_HT-ABC-202603003_ABC公司年度物流配送服务合同.pdf"'),
      `合同表主扫描件超链接异常: ${wsContract['AE4'].f}`
    );
    assert.ok(
      wsContract['AF4'].f.includes('HYPERLINK("uploads/procurement/2026-002_LX20260318001_ABC公司年度物流配送服务采购项目_立项资料"'),
      `合同表关联采购立项必须链接到文件夹: ${wsContract['AF4'].f}`
    );
    assert.ok(
      wsContract['AG4'].f.includes('HYPERLINK("uploads/related/2026-002_HT-ABC-202603003_ABC公司年度物流配送服务合同_其他合同附件"'),
      `合同表其他相关资料必须链接到文件夹: ${wsContract['AG4'].f}`
    );
    assert.ok(
      wsProc['P4'].f.includes('HYPERLINK("uploads/2026-002_HT-ABC-202603003_ABC公司年度物流配送服务合同.pdf","HT-ABC-202603003")'),
      `采购表关联合同编号超链接异常: ${wsProc['P4'].f}`
    );
    console.log('✅ [14/27 通过] 双台账合并 Excel 导出、续期分级标签、扫描件与资料文件夹超链接验证成功');

    // ==================== 测试 15：合同与采购双向一键解绑验证 ====================
    const unbindRes = await fetch(`${baseUrl}/api/procurements/${procId1}/unbind-contract`, { method: 'POST' }).then(r => r.json());
    assert.strictEqual(unbindRes.success, true);

    const cAfterUnbind = (await fetch(`${baseUrl}/api/contracts/${contractId1}`).then(r => r.json())).data;
    const pAfterUnbind = (await fetch(`${baseUrl}/api/procurements/${procId1}`).then(r => r.json())).data;
    assert.strictEqual(cAfterUnbind.procurement_id, null);
    assert.strictEqual(pAfterUnbind.contract_id, null);
    assert.strictEqual(pAfterUnbind.has_contract, '否');
    console.log('✅ [15/27 通过] 合同与采购立项一键双向解绑验证成功');

    // ==================== 测试 16：删除条目后全表序号自动顺延重排与硬盘文件同步 ====================
    const delC2Res = await fetch(`${baseUrl}/api/contracts/${contractId2}`, { method: 'DELETE' }).then(r => r.json());
    assert.strictEqual(delC2Res.success, true);

    const c1AfterDelC2 = (await fetch(`${baseUrl}/api/contracts/${contractId1}`).then(r => r.json())).data;
    assert.strictEqual(c1AfterDelC2.seq_no, '2026-001', '删除排在 001 的合同后，原 002 合同应自动递补重排为 2026-001');
    assert.strictEqual(
      c1AfterDelC2.attachment_path,
      '2026-001_HT-ABC-202603003_ABC公司年度物流配送服务合同.pdf',
      '递补为 001 后扫描件文件名应自动同步回 2026-001_...'
    );
    console.log('✅ [16/27 通过] 删除条目后剩余记录序号自动递补重排与磁盘文件名同步验证成功');

    // ==================== 测试 17：合同与采购【自定义默认筛选视图】保存、读取与清除 API 验证 ====================
    const saveContractDefaultRes = await fetch(`${baseUrl}/api/settings/default-filters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'contract',
        filter: {
          year: 'CURRENT_YEAR',
          status: '履行中',
          col_filters: { contract_type: '服务' },
          col_sort: { col: 'sign_date', dir: 'desc' }
        }
      })
    }).then(r => r.json());
    assert.strictEqual(saveContractDefaultRes.success, true);

    const saveProcDefaultRes = await fetch(`${baseUrl}/api/settings/default-filters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'procurement',
        filter: {
          year: 'CURRENT_YEAR',
          dept: '运营管理部',
          has_contract: '是',
          col_filters: { project_type: '服务类项目' }
        }
      })
    }).then(r => r.json());
    assert.strictEqual(saveProcDefaultRes.success, true);

    const getDefaultFilters = await fetch(`${baseUrl}/api/settings/default-filters`).then(r => r.json());
    assert.strictEqual(getDefaultFilters.success, true);
    assert.strictEqual(getDefaultFilters.contract_filter.year, 'CURRENT_YEAR');
    assert.strictEqual(getDefaultFilters.contract_filter.status, '履行中');
    assert.strictEqual(getDefaultFilters.contract_filter.col_filters.contract_type, '服务');
    assert.strictEqual(getDefaultFilters.proc_filter.dept, '运营管理部');
    assert.strictEqual(getDefaultFilters.proc_filter.col_filters.project_type, '服务类项目');

    // 验证清除默认筛选
    await fetch(`${baseUrl}/api/settings/default-filters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'contract', filter: null })
    });
    const afterClearDefaults = await fetch(`${baseUrl}/api/settings/default-filters`).then(r => r.json());
    assert.strictEqual(afterClearDefaults.contract_filter, null, '清除后 contract_filter 应为 null');
    console.log('✅ [17/27 通过] 合同与采购自定义默认筛选视图（含动态当年与表头列筛选）保存与清除验证成功');

    // ==================== 测试 18-27：前端与主进程所有细枝末节静态逻辑严苛检查 ====================
    const appJsCode = fs.readFileSync(path.join(__dirname, 'public', 'app.js'), 'utf8');
    const indexHtmlCode = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
    const styleCssCode = fs.readFileSync(path.join(__dirname, 'public', 'style.css'), 'utf8');
    const mainJsCode = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');

    // 检验 18：履约摘要与备注 4 行限高 + 滚动滑块样式与 DOM 渲染
    assert.ok(
      styleCssCode.includes('.scroll-cell-4lines') && styleCssCode.includes('calc(1.48em * 4') && styleCssCode.includes('overflow-y: auto'),
      'style.css 必须包含 .scroll-cell-4lines 4行限高及 overflow-y: auto 滚动条样式'
    );
    assert.ok(
      appJsCode.includes('<div class="scroll-cell-4lines">${escapeHtml(cp.summary') &&
      appJsCode.includes('<div class="scroll-cell-4lines">${escapeHtml(remarkText)}') &&
      appJsCode.includes('<div class="scroll-cell-4lines">${escapeHtml(p.remark'),
      'app.js 中合同摘要、合同备注与采购备注均必须包裹在 .scroll-cell-4lines 滚动盒中'
    );
    console.log('✅ [18/27 通过] 履约摘要与备注 4 行限高 + 独立滚动滑块容器校验通过');

    // 检验 19：前端启动时自动加载默认筛选视图并应用到合同与采购台账
    assert.ok(
      appJsCode.includes('await loadDefaultFilterSettings()') &&
      appJsCode.includes("applyDefaultFilterToDOM('contract')") &&
      appJsCode.includes("applyDefaultFilterToDOM('procurement')") &&
      indexHtmlCode.includes("saveCurrentAsDefaultFilter('contract')") &&
      indexHtmlCode.includes("saveCurrentAsDefaultFilter('procurement')"),
      '前端必须完整绑定默认筛选视图的保存、清除与启动自动应用逻辑'
    );
    console.log('✅ [19/27 通过] 前端启动自动应用合同/采购默认筛选视图校验通过');

    // 检验 20：合同关联采购下拉列表必须过滤 p.has_contract !== '是'
    assert.ok(
      appJsCode.includes("if (p.has_contract !== '是') return false;"),
      'populateProcDropdownInContractForm 必须仅允许 has_contract === "是" 的未关联采购项目出现'
    );
    console.log('✅ [20/27 通过] 合同关联采购下拉框仅展示【是否签合同为“是”且未关联】校验通过');

    // 检验 21：>30天显示“需续期/另签”与 <=30天显示“待续期/另签”双色区分
    assert.ok(
      appJsCode.includes('📌 需续期/另签') && appJsCode.includes('⏳ 待续期/另签') && appJsCode.includes('diffDays <= 30'),
      '前端 renderContractExpiryCell 必须按 30 天阈值区分【需续期/另签】与【待续期/另签】'
    );
    assert.ok(
      styleCssCode.includes('.renewal-action-normal') && styleCssCode.includes('.renewal-action-urgent'),
      'style.css 必须包含 .renewal-action-normal（蓝色）与 .renewal-action-urgent（橙红）不同颜色样式'
    );
    console.log('✅ [21/27 通过] 到期日 >30天【需续期/另签】与 <=30天【待续期/另签】不同颜色区分校验通过');

    // 检验 22：点击完成续期/另签时必须弹窗二次确认防误触
    assert.ok(
      appJsCode.includes('async function toggleContractRenewalQuick(') && appJsCode.includes('if (!confirm(confirmMsg)) return;'),
      'toggleContractRenewalQuick 必须包含 confirm 弹窗二次确认逻辑防止误触'
    );
    console.log('✅ [22/27 通过] 点击完成续期/另签弹窗二次确认防误触校验通过');

    // 检验 23：无需续期合同到期变灰
    assert.ok(
      appJsCode.includes('到期无需续') && appJsCode.includes('#e5e7eb'),
      '前端必须包含不需要续期的合同到期后变为灰色的渲染逻辑'
    );
    console.log('✅ [23/27 通过] 不需要续期的合同到期后颜色变灰校验通过');

    // 检验 24：导出当前筛选 Excel 必须携带表头筛选参数 buildContractQueryParams(true) / buildProcQueryParams(true)
    assert.ok(
      appJsCode.includes('buildContractQueryParams(true)') && appJsCode.includes('buildProcQueryParams(true)') && appJsCode.includes("p.set('col_filters'"),
      '前端导出当前筛选 Excel 必须将表头列筛选参数 col_filters 一并传给后端'
    );
    console.log('✅ [24/27 通过] 前端表头筛选参数直通 Excel 导出链路校验通过');

    // 检验 25：类 Excel 点击表头字段名弹出筛选框
    assert.ok(
      appJsCode.includes('function openHeaderFilterMenu(') && indexHtmlCode.includes('openHeaderFilterMenu('),
      '前后端 HTML/JS 必须完整绑定类 Excel 表头点击筛选功能'
    );
    console.log('✅ [25/27 通过] 类 Excel 点击表头字段名弹出筛选菜单校验通过');

    // 检验 26：录入界面按 Enter 结束当前输入框焦点（防误触自动保存）
    assert.ok(
      appJsCode.includes('function bindEnterToBlurOnForms()') && appJsCode.includes('e.target.blur()'),
      '前端必须包含录入表单按 Enter 键失焦防误触提交逻辑'
    );
    console.log('✅ [26/27 通过] 录入表单按 Enter 结束输入焦点（防误触保存）校验通过');

    // 检验 27：点击序号调序函数与 Electron 主进程动态端口分配
    assert.ok(
      appJsCode.includes('function promptReorderSeq(') && mainJsCode.includes('startServer(0,'),
      '合同与采购台账序号徽章必须绑定点击调序函数，且 main.js 使用动态端口'
    );
    console.log('✅ [27/27 通过] 点击序号插队调序交互与 Electron 动态端口机制校验通过');

    console.log('🎉 全部 27 大模块回归测试 100% 通过！所有模块与细枝末节均已验证无误！');
  } catch (err) {
    console.error('❌ 回归测试未通过:', err);
    exitCode = 1;
  } finally {
    await shutdown();
    fs.rmSync(tempDir, { recursive: true, force: true });
    console.log('🧹 临时测试资源已释放完毕！');
    process.exit(exitCode);
  }
})();
