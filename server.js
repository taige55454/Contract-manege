const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const XLSX = require('xlsx-js-style');

const app = express();
const DEFAULT_PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
let activeListenPort = DEFAULT_PORT;

const DATA_ROOT = path.resolve(process.env.DATA_ROOT || __dirname);
const uploadDir = path.resolve(DATA_ROOT, 'uploads');
const relatedUploadDir = path.resolve(uploadDir, 'related');
const procurementUploadDir = path.resolve(uploadDir, 'procurement');
const tempUploadDir = path.resolve(uploadDir, '_temp');

/**
 * 智能解析数据库路径：
 * 1. 若仅存在 database.sqlite，则先复制一份为 contracts.db 再进行表结构升级与映射迁移，保留原文件不动作为安全备份；
 * 2. 若同时存在 database.sqlite 和刚生成的空白 contracts.db（<= 36KB 且无 WAL 写入），自动用旧库覆盖以便统一迁移。
 */
function resolveSmartDatabasePath() {
  if (process.env.DB_PATH) return path.resolve(process.env.DB_PATH);
  const legacyPath = path.resolve(DATA_ROOT, 'database.sqlite');
  const modernPath = path.resolve(DATA_ROOT, 'contracts.db');
  const hasLegacy = fs.existsSync(legacyPath);
  const hasModern = fs.existsSync(modernPath);

  if (hasLegacy && !hasModern) {
    try {
      fs.copyFileSync(legacyPath, modernPath);
      console.log('✅ 已自动将旧版 database.sqlite 复制升级为 contracts.db');
    } catch (e) {
      return legacyPath;
    }
  } else if (hasLegacy && hasModern) {
    try {
      const legacySize = fs.statSync(legacyPath).size;
      const modernSize = fs.statSync(modernPath).size;
      const walPath = `${modernPath}-wal`;
      const shmPath = `${modernPath}-shm`;
      if (legacySize > 0 && modernSize <= 36864 && legacySize > modernSize) {
        if (!fs.existsSync(walPath) || fs.statSync(walPath).size === 0) {
          fs.copyFileSync(legacyPath, modernPath);
          if (fs.existsSync(shmPath)) try { fs.unlinkSync(shmPath); } catch (e) {}
          if (fs.existsSync(walPath)) try { fs.unlinkSync(walPath); } catch (e) {}
        }
      }
    } catch (e) {}
  }
  return modernPath;
}

const dbPath = resolveSmartDatabasePath();

[uploadDir, relatedUploadDir, procurementUploadDir, tempUploadDir].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

app.use(express.json({ limit: '30mb' }));
app.use(express.urlencoded({ extended: true, limit: '30mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ==================== 1. 工具与安全文件操作函数 ====================
function decodeFilename(name) {
  if (!name) return 'unnamed';
  try {
    const decoded = Buffer.from(name, 'latin1').toString('utf8');
    if (decoded.includes('\ufffd')) return name;
    return decoded;
  } catch (e) {
    return name;
  }
}

function sanitizeFilePart(str) {
  return String(str || '')
    .trim()
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || '未命名';
}

function getLocalTodayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function normalizeSmartDate(val) {
  const str = String(val ?? '').trim();
  if (!str) return '';
  if (/^\d{5}$/.test(str)) {
    const serial = parseInt(str, 10);
    if (serial >= 20000 && serial <= 80000) {
      const utcDays = serial - 25569;
      const d = new Date(utcDays * 86400 * 1000);
      if (!isNaN(d.getTime())) {
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
      }
    }
  }
  if (/^\d{8}$/.test(str)) {
    return `${str.slice(0, 4)}-${str.slice(4, 6)}-${str.slice(6, 8)}`;
  }
  const fullMatch = str.match(/^(\d{4})[-./年](\d{1,2})[-./月](\d{1,2})日?$/);
  if (fullMatch) {
    const [, yStr, mStr, dStr] = fullMatch;
    return `${yStr}-${String(parseInt(mStr, 10)).padStart(2, '0')}-${String(parseInt(dStr, 10)).padStart(2, '0')}`;
  }
  const shortMatch = str.match(/^(\d{1,2})[-./月](\d{1,2})日?$/);
  if (shortMatch) {
    const [, mStr, dStr] = shortMatch;
    const yyyy = new Date().getFullYear();
    return `${yyyy}-${String(parseInt(mStr, 10)).padStart(2, '0')}-${String(parseInt(dStr, 10)).padStart(2, '0')}`;
  }
  return str;
}

function formatSmartTaxRate(raw) {
  const str = String(raw ?? '').trim();
  if (!str) return '';
  if (str === '免税' || str === '0' || str === '0%') return str === '免税' ? '免税' : '0%';

  const hasLeadingStar = str.startsWith('*') || str.startsWith('＊');
  const tokens = str
    .replace(/^[＊*]+/, '')
    .split(/[,，、/／;；\s+]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  if (tokens.length === 0) return '';

  const formattedTokens = tokens.map((t) => {
    const clean = t.replace(/^[＊*]+/, '');
    if (/^\d+(\.\d+)?$/.test(clean)) return `${clean}%`;
    if (/^\d+(\.\d+)?%$/.test(clean)) return clean;
    return clean;
  });

  if (formattedTokens.length > 1 || hasLeadingStar) {
    return '*' + formattedTokens.join('、');
  }
  return formattedTokens.at(0);
}

function calcExclTaxAmount(amount, formattedTax) {
  const amt = Number(amount || 0);
  if (amt <= 0) return 0;
  if (!formattedTax || formattedTax.startsWith('*')) return 0;
  if (formattedTax === '免税' || formattedTax === '0%') return amt;
  const num = parseFloat(formattedTax.replace('%', ''));
  if (!isNaN(num) && num >= 0) {
    return Number((amt / (1 + num / 100)).toFixed(2));
  }
  return 0;
}

function getContractRenewalTagLabel(row) {
  if (Number(row.need_renewal || 0) !== 1) return '无需续期';
  if (row.renewal_status === '已续期/另签') return '已续期/另签';
  const exp = String(row.expiry_date || '').trim();
  if (!exp) return '需续期/另签';
  const today = getLocalTodayStr();
  const diffDays = Math.ceil((new Date(exp) - new Date(today)) / (86400 * 1000));
  if (!isNaN(diffDays) && diffDays <= 30) {
    return '待续期/另签';
  }
  return '需续期/另签';
}

function safeUnlink(absPath) {
  try {
    if (absPath && fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
      fs.unlinkSync(absPath);
    }
  } catch (e) {}
}

function safeRmdirIfEmpty(dirPath) {
  try {
    if (dirPath && fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()) {
      if (fs.readdirSync(dirPath).length === 0) fs.rmdirSync(dirPath);
    }
  } catch (e) {}
}

function safeMoveFile(srcPath, destPath) {
  if (!srcPath || !fs.existsSync(srcPath)) return false;
  if (srcPath === destPath) return true;
  const destDir = path.dirname(destPath);
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  try {
    fs.renameSync(srcPath, destPath);
    return true;
  } catch (err) {
    try {
      fs.copyFileSync(srcPath, destPath);
      safeUnlink(srcPath);
      return true;
    } catch (copyErr) {
      return false;
    }
  }
}

function cleanupReqTempFiles(req) {
  if (!req) return;
  if (req.file && req.file.path) safeUnlink(req.file.path);
  if (Array.isArray(req.files)) {
    req.files.forEach((f) => f && f.path && safeUnlink(f.path));
  } else if (req.files && typeof req.files === 'object') {
    Object.values(req.files).forEach((arr) => {
      if (Array.isArray(arr)) arr.forEach((f) => f && f.path && safeUnlink(f.path));
    });
  }
}

function sweepStaleTempFiles(maxAgeMs = 3600 * 1000) {
  try {
    if (!fs.existsSync(tempUploadDir)) return;
    const now = Date.now();
    for (const name of fs.readdirSync(tempUploadDir)) {
      const full = path.join(tempUploadDir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && now - st.mtimeMs >= maxAgeMs) {
          fs.unlinkSync(full);
        }
      } catch (e) {}
    }
  } catch (e) {}
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, tempUploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(decodeFilename(file.originalname || ''));
    cb(null, `tmp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`);
  }
});
const upload = multer({ storage, limits: { fileSize: 100 * 1024 * 1024 } });

// ==================== 2. 多引擎自适应 SQLite 驱动封装 ====================
let dbRun;
let dbGet;
let dbAll;
let dbClose;

function initSqliteDriver() {
  try {
    const BetterSqlite3 = require('better-sqlite3');
    const rawDb = new BetterSqlite3(dbPath);
    dbRun = async (sql, params = []) => {
      if (!params || params.length === 0) {
        const info = rawDb.prepare(sql).run();
        return { lastID: Number(info.lastInsertRowid || 0), changes: info.changes || 0 };
      }
      const info = rawDb.prepare(sql).run(...params);
      return { lastID: Number(info.lastInsertRowid || 0), changes: info.changes || 0 };
    };
    dbGet = async (sql, params = []) => {
      return params && params.length > 0
        ? rawDb.prepare(sql).get(...params)
        : rawDb.prepare(sql).get();
    };
    dbAll = async (sql, params = []) => {
      const rows = params && params.length > 0
        ? rawDb.prepare(sql).all(...params)
        : rawDb.prepare(sql).all();
      return rows || [];
    };
    dbClose = async () => {
      try { rawDb.close(); } catch (e) {}
    };
    return;
  } catch (e1) {}

  try {
    const sqlite3 = require('sqlite3').verbose();
    const rawDb = new sqlite3.Database(dbPath);
    dbRun = (sql, params = []) => new Promise((resolve, reject) => {
      rawDb.run(sql, params, function (err) {
        if (err) reject(err);
        else resolve({ lastID: this.lastID, changes: this.changes });
      });
    });
    dbGet = (sql, params = []) => new Promise((resolve, reject) => {
      rawDb.get(sql, params, (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });
    dbAll = (sql, params = []) => new Promise((resolve, reject) => {
      rawDb.all(sql, params, (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      });
    });
    dbClose = () => new Promise((resolve) => rawDb.close(() => resolve()));
    return;
  } catch (e2) {}

  try {
    const { DatabaseSync } = require('node:sqlite');
    const rawDb = new DatabaseSync(dbPath);
    dbRun = async (sql, params = []) => {
      if (!params || params.length === 0) {
        const info = rawDb.prepare(sql).run();
        return { lastID: Number(info.lastInsertRowid || 0), changes: Number(info.changes || 0) };
      }
      const info = rawDb.prepare(sql).run(...params);
      return { lastID: Number(info.lastInsertRowid || 0), changes: Number(info.changes || 0) };
    };
    dbGet = async (sql, params = []) => {
      return params && params.length > 0
        ? rawDb.prepare(sql).get(...params)
        : rawDb.prepare(sql).get();
    };
    dbAll = async (sql, params = []) => {
      const rows = params && params.length > 0
        ? rawDb.prepare(sql).all(...params)
        : rawDb.prepare(sql).all();
      return rows || [];
    };
    dbClose = async () => {
      try { rawDb.close(); } catch (e) {}
    };
    return;
  } catch (e3) {}

  try {
    const initSqlJs = require('sql.js');
    let sqlJsDb = null;
    const ensureSqlJs = async () => {
      if (sqlJsDb) return sqlJsDb;
      const SQL = await initSqlJs();
      if (fs.existsSync(dbPath)) {
        const fileBuf = fs.readFileSync(dbPath);
        sqlJsDb = new SQL.Database(fileBuf);
      } else {
        sqlJsDb = new SQL.Database();
      }
      return sqlJsDb;
    };
    const persistSqlJs = () => {
      if (!sqlJsDb) return;
      const data = sqlJsDb.export();
      fs.writeFileSync(dbPath, Buffer.from(data));
    };
    dbRun = async (sql, params = []) => {
      const d = await ensureSqlJs();
      d.run(sql, params);
      const idRes = d.exec('SELECT last_insert_rowid() AS id');
      const firstRes = idRes && idRes.at(0);
      const firstRow = firstRes && firstRes.values && firstRes.values.at(0);
      const lastID = (firstRow && firstRow.at(0)) || 0;
      persistSqlJs();
      return { lastID: Number(lastID), changes: 1 };
    };
    dbGet = async (sql, params = []) => {
      const rows = await dbAll(sql, params);
      return rows.at(0) || undefined;
    };
    dbAll = async (sql, params = []) => {
      const d = await ensureSqlJs();
      const stmt = d.prepare(sql);
      stmt.bind(params);
      const rows = [];
      while (stmt.step()) {
        rows.push(stmt.getAsObject());
      }
      stmt.free();
      return rows;
    };
    dbClose = async () => {
      if (sqlJsDb) {
        persistSqlJs();
        sqlJsDb.close();
        sqlJsDb = null;
      }
    };
    return;
  } catch (e4) {
    throw new Error('未找到可用的 SQLite 驱动！');
  }
}

initSqliteDriver();

const DEFAULT_CONTRACT_RULE = {
  prefix: 'HT-ABC-',
  default_mid: '',
  date_part: 'YYYYMM',
  seq_digits: 3,
  suffix: '',
  reset_yearly: true
};

const DEFAULT_PROC_RULE = {
  prefix: 'LX',
  default_mid: '',
  date_part: 'YYYYMMDD',
  seq_digits: 3,
  suffix: '',
  reset_yearly: true
};

const DEFAULT_PRESETS = {
  contract_types: ['采购', '服务', '销售', '框架', '其他'],
  contract_statuses: ['草稿', '生效中', '已到期', '已终止'],
  project_types: ['服务类项目', '货物类项目', '设备采购', '工程类项目', '其他'],
  cost_departments: ['综合管理部', '部门费用预算', '市场营销部', '运营管理部', '财务部', 'ABC分公司'],
  procurement_types: ['小额零星采购', '二级集中采购', '一级集中采购', '分散采购', '其他'],
  procurement_methods: ['合作谈判', '邀请竞争谈判', '公开竞争谈判', '邀请询比', '公开询比', '单一来源采购'],
  budget_subjects: ['办公费', '运输费', '其他固定资产采购', '日常安全费用', '其他外包项目', '租赁费', '中介费', '装修费', '其他福利费'],
  invoice_types: ['增值税专用发票', '增值税普通发票', '数电专票', '数电普票']
};

async function ensureColumns(tableName, colsMap) {
  const info = await dbAll(`PRAGMA table_info(${tableName})`);
  const existing = new Set(info.map((c) => c.name));
  for (const [col, def] of Object.entries(colsMap)) {
    if (!existing.has(col)) {
      await dbRun(`ALTER TABLE ${tableName} ADD COLUMN ${col} ${def}`);
    }
  }
}

/**
 * 辅助函数：从旧行记录中按多个候选字段名依次取值
 */
function pickFirstVal(obj, keys, fallback = '') {
  if (!obj) return fallback;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && String(obj[k]).trim() !== '') {
      return obj[k];
    }
  }
  return fallback;
}

/**
 * 智能异构数据库表结构迁移引擎：
 * 解决旧版 database.sqlite 与新版 contracts.db 表名、字段名不一致的问题：
 * 1. 自动扫描当前库以及同目录下 database.sqlite 中的所有表名；
 * 2. 若发现旧采购表（如 procurement_projects / procurement_items / projects 等），自动通过字段别名映射导入 procurements；
 * 3. 若发现旧采购附件表（如 procurement_project_files / project_files 等），自动导入 procurement_files；
 * 4. 若发现旧版合同对方单位子表（如 counterparties / contract_parties 等）或扁平字段，自动合成 counterparties_json。
 */
async function migrateAllLegacySchemasAndData() {
  if (process.env.DB_PATH) return;

  const migrateFromSchema = async (schemaPrefix) => {
    const pfx = schemaPrefix ? `${schemaPrefix}.` : '';
    const tablesRows = await dbAll(`SELECT name FROM ${pfx}sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`);
    const tableNames = tablesRows.map((t) => t.name);
    const tableSet = new Set(tableNames);

    // A. 迁移设置表 (settings / system_settings / app_settings)
    const oldSettingsTables = tableNames.filter((n) => /^(app_settings|settings|system_settings|config)$/i.test(n));
    for (const stTbl of oldSettingsTables) {
      if (!schemaPrefix && stTbl === 'app_settings') continue;
      try {
        const sRows = await dbAll(`SELECT * FROM ${pfx}${stTbl}`);
        for (const sr of sRows) {
          const k = pickFirstVal(sr, ['key', 'setting_key', 'name', 'config_key'], '');
          const v = pickFirstVal(sr, ['value', 'setting_value', 'val', 'config_value'], '');
          if (k) {
            await dbRun('INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)', [k, String(v)]);
          }
        }
      } catch (e) {}
    }

    // B. 迁移合同主表（当当前 contracts 表为空时，从外部旧库 contracts 迁移）
    const curContractCountRow = await dbGet('SELECT COUNT(*) AS cnt FROM contracts');
    if (Number(curContractCountRow?.cnt || 0) === 0 && tableSet.has('contracts') && schemaPrefix) {
      const oldContracts = await dbAll(`SELECT * FROM ${pfx}contracts ORDER BY id ASC`);
      for (const oc of oldContracts) {
        const cNo = String(pickFirstVal(oc, ['contract_no', 'no', 'code', 'contract_code'], '未编号')).trim();
        const cName = String(pickFirstVal(oc, ['contract_name', 'name', 'title'], '未命名合同')).trim();
        let cpJson = pickFirstVal(oc, ['counterparties_json', 'counterparties', 'parties_json'], '[]');
        if (typeof cpJson !== 'string') cpJson = JSON.stringify(cpJson);

        if (!cpJson || cpJson === '[]') {
          const flatCompany = pickFirstVal(oc, ['company_name', 'counterparty', 'party_b', 'supplier_name', 'vendor'], '');
          const flatAmount = Number(pickFirstVal(oc, ['amount', 'contract_amount', 'total_amount'], 0));
          if (flatCompany || flatAmount > 0) {
            cpJson = JSON.stringify([{
              company_name: flatCompany,
              credit_code: pickFirstVal(oc, ['credit_code', 'tax_id'], ''),
              summary: pickFirstVal(oc, ['summary', 'content', 'description'], ''),
              contact_person: pickFirstVal(oc, ['contact_person', 'contact'], ''),
              contact_phone: pickFirstVal(oc, ['contact_phone', 'phone', 'tel'], ''),
              bank_account_name: pickFirstVal(oc, ['bank_account_name', 'account_name'], ''),
              bank_account_no: pickFirstVal(oc, ['bank_account_no', 'account_no', 'bank_account'], ''),
              bank_name: pickFirstVal(oc, ['bank_name', 'bank'], ''),
              bank_code: pickFirstVal(oc, ['bank_code'], ''),
              amount: flatAmount,
              amount_excl_tax: Number(pickFirstVal(oc, ['amount_excl_tax', 'excl_tax_amount'], 0)),
              tax_rate: pickFirstVal(oc, ['tax_rate', 'tax'], ''),
              invoice_type: pickFirstVal(oc, ['invoice_type'], '增值税专用发票'),
              currency: pickFirstVal(oc, ['currency'], 'CNY'),
              perf_bond_amount: Number(pickFirstVal(oc, ['perf_bond_amount', 'performance_bond'], 0)),
              perf_bond_status: pickFirstVal(oc, ['perf_bond_status'], '无'),
              perf_bond_return_date: pickFirstVal(oc, ['perf_bond_return_date'], ''),
              warranty_bond_amount: Number(pickFirstVal(oc, ['warranty_bond_amount', 'warranty_bond'], 0)),
              warranty_bond_status: pickFirstVal(oc, ['warranty_bond_status'], '无'),
              warranty_bond_expiry_date: pickFirstVal(oc, ['warranty_bond_expiry_date'], ''),
              remark: ''
            }]);
          }
        }

        await dbRun(
          `INSERT OR IGNORE INTO contracts (
            id, seq_no, manual_rank, contract_no, contract_name, contract_type, our_entity,
            sign_date, start_date, expiry_date, status, need_renewal, renewal_status,
            procurement_id, attachment_path, remark, counterparties_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            oc.id,
            pickFirstVal(oc, ['seq_no', 'seq'], ''),
            oc.manual_rank ?? null,
            cNo,
            cName,
            pickFirstVal(oc, ['contract_type', 'type', 'category'], '采购'),
            pickFirstVal(oc, ['our_entity', 'party_a', 'our_company'], 'ABC公司'),
            normalizeSmartDate(pickFirstVal(oc, ['sign_date', 'signed_date', 'signing_date'], '')),
            normalizeSmartDate(pickFirstVal(oc, ['start_date', 'effective_date', 'begin_date'], '')),
            normalizeSmartDate(pickFirstVal(oc, ['expiry_date', 'end_date', 'expire_date'], '')),
            pickFirstVal(oc, ['status', 'state'], '生效中'),
            Number(pickFirstVal(oc, ['need_renewal'], 0)) ? 1 : 0,
            pickFirstVal(oc, ['renewal_status'], '无'),
            pickFirstVal(oc, ['procurement_id', 'project_id', 'proc_id'], null),
            pickFirstVal(oc, ['attachment_path', 'scan_file', 'main_file', 'file_path'], ''),
            pickFirstVal(oc, ['remark', 'notes', 'memo'], ''),
            cpJson,
            pickFirstVal(oc, ['created_at'], getLocalTodayStr())
          ]
        );
      }
    }

    // C. 检查是否有旧版独立乙方表 (counterparties / contract_counterparties / contract_parties)
    const partyTables = tableNames.filter((n) => /^(counterparties|contract_counterparties|contract_parties|parties)$/i.test(n));
    for (const ptTbl of partyTables) {
      try {
        const ptRows = await dbAll(`SELECT * FROM ${pfx}${ptTbl} ORDER BY id ASC`);
        const grouped = {};
        for (const r of ptRows) {
          const cid = r.contract_id;
          if (!cid) continue;
          if (!grouped[cid]) grouped[cid] = [];
          grouped[cid].push(r);
        }
        for (const [cid, list] of Object.entries(grouped)) {
          const curC = await dbGet('SELECT id, counterparties_json FROM contracts WHERE id = ?', [Number(cid)]);
          if (curC) {
            let existingArr = [];
            try { existingArr = JSON.parse(curC.counterparties_json || '[]'); } catch (e) {}
            const firstItem = existingArr.at(0);
            const isEmpty = !existingArr.length || (existingArr.length === 1 && !firstItem?.company_name && !firstItem?.amount);
            if (isEmpty) {
              await dbRun('UPDATE contracts SET counterparties_json = ? WHERE id = ?', [JSON.stringify(list), Number(cid)]);
            }
          }
        }
      } catch (e) {}
    }

    // D. 检查合同如果在旧版使用了单行扁平字段，但 counterparties_json 为空，则自动补齐
    const allContractsNow = await dbAll('SELECT * FROM contracts');
    for (const c of allContractsNow) {
      let arr = [];
      try { arr = JSON.parse(c.counterparties_json || '[]'); } catch (e) {}
      const firstParty = arr.at(0);
      const isBlank = !arr.length || (arr.length === 1 && !firstParty?.company_name && !firstParty?.amount && !firstParty?.summary);
      if (isBlank && (c.company_name || c.party_b || c.counterparty || c.amount)) {
        const patched = [{
          company_name: pickFirstVal(c, ['company_name', 'counterparty', 'party_b', 'supplier_name'], ''),
          credit_code: pickFirstVal(c, ['credit_code', 'tax_id'], ''),
          summary: pickFirstVal(c, ['summary', 'content'], ''),
          contact_person: pickFirstVal(c, ['contact_person', 'contact'], ''),
          contact_phone: pickFirstVal(c, ['contact_phone', 'phone'], ''),
          bank_account_name: pickFirstVal(c, ['bank_account_name', 'account_name'], ''),
          bank_account_no: pickFirstVal(c, ['bank_account_no', 'account_no'], ''),
          bank_name: pickFirstVal(c, ['bank_name', 'bank'], ''),
          bank_code: pickFirstVal(c, ['bank_code'], ''),
          amount: Number(pickFirstVal(c, ['amount', 'contract_amount'], 0)),
          amount_excl_tax: Number(pickFirstVal(c, ['amount_excl_tax'], 0)),
          tax_rate: pickFirstVal(c, ['tax_rate'], ''),
          invoice_type: pickFirstVal(c, ['invoice_type'], '增值税专用发票'),
          currency: pickFirstVal(c, ['currency'], 'CNY')
        }];
        await dbRun('UPDATE contracts SET counterparties_json = ? WHERE id = ?', [JSON.stringify(patched), c.id]);
      }
    }

    // E. 迁移合同其他附件表 (contract_related_files / contract_files / related_files / contract_attachments)
    const curRelFilesCount = await dbGet('SELECT COUNT(*) AS cnt FROM contract_related_files');
    if (Number(curRelFilesCount?.cnt || 0) === 0) {
      const relTables = tableNames.filter((n) => /^(contract_related_files|contract_files|related_files|contract_attachments)$/i.test(n));
      for (const rt of relTables) {
        if (!schemaPrefix && rt === 'contract_related_files') continue;
        try {
          const rfRows = await dbAll(`SELECT * FROM ${pfx}${rt} ORDER BY id ASC`);
          for (const rf of rfRows) {
            const cid = pickFirstVal(rf, ['contract_id', 'cid'], null);
            const fPath = pickFirstVal(rf, ['file_path', 'path', 'filename', 'url'], '');
            const fName = pickFirstVal(rf, ['file_original_name', 'original_name', 'originalname', 'file_name', 'name'], path.basename(fPath));
            if (cid && fPath) {
              await dbRun(
                'INSERT OR IGNORE INTO contract_related_files (id, contract_id, file_path, file_original_name, uploaded_at) VALUES (?, ?, ?, ?, ?)',
                [rf.id, cid, fPath, fName, pickFirstVal(rf, ['uploaded_at', 'created_at'], getLocalTodayStr())]
              );
            }
          }
        } catch (e) {}
      }
    }

    // F. 扫描并恢复采购项目立项表（支持旧表名：procurement_projects / procurement_items / procurements / projects 等）
    const curProcCountRow = await dbGet('SELECT COUNT(*) AS cnt FROM procurements');
    if (Number(curProcCountRow?.cnt || 0) === 0) {
      const candidateProcTables = tableNames.filter((n) => {
        if (!schemaPrefix && n === 'procurements') return false;
        if (/file|attach|setting|contract|party|sqlite/i.test(n)) return false;
        return /(procure|project|purchas|lixiang|item)/i.test(n);
      });

      for (const oldProcTbl of candidateProcTables) {
        try {
          const oldProcRows = await dbAll(`SELECT * FROM ${pfx}${oldProcTbl} ORDER BY id ASC`);
          if (!oldProcRows || oldProcRows.length === 0) continue;

          console.log(`🔄 发现历史采购立项表 [${pfx}${oldProcTbl}] 共 ${oldProcRows.length} 条记录，正在自动映射恢复...`);
          for (const op of oldProcRows) {
            const pNo = String(pickFirstVal(op, [
              'procurement_no', 'project_no', 'item_no', 'approval_no', 'lx_no', 'no', 'code', 'project_code'
            ], `LX-${op.id}`)).trim();

            const pName = String(pickFirstVal(op, [
              'project_name', 'procurement_name', 'name', 'item_name', 'title'
            ], '未命名采购项目')).trim();

            const pType = String(pickFirstVal(op, [
              'project_type', 'item_type', 'category', 'type'
            ], '服务类项目')).trim();

            const costDept = String(pickFirstVal(op, [
              'cost_department', 'department', 'dept', 'bear_dept', 'apply_dept', 'expense_department'
            ], '')).trim();

            const budgetAmt = Number(pickFirstVal(op, [
              'budget_amount', 'budget', 'estimate_amount', 'plan_amount'
            ], 0));

            const budgetSubj = String(pickFirstVal(op, [
              'budget_subject', 'subject', 'account_subject', 'budget_item', 'budget_category'
            ], '')).trim();

            const procType = String(pickFirstVal(op, [
              'procurement_type', 'purchase_type', 'proc_type', 'buy_type'
            ], '小额零星采购')).trim();

            const procMethod = String(pickFirstVal(op, [
              'procurement_method', 'purchase_method', 'method', 'proc_method', 'bidding_method'
            ], '')).trim();

            const approvalDate = normalizeSmartDate(pickFirstVal(op, [
              'approval_date', 'project_date', 'lixiang_date', 'apply_date', 'start_date'
            ], ''));

            const decisionDate = normalizeSmartDate(pickFirstVal(op, [
              'decision_date', 'decide_date', 'audit_date', 'bid_date'
            ], ''));

            const completionDate = normalizeSmartDate(pickFirstVal(op, [
              'completion_date', 'complete_date', 'finish_date', 'end_date', 'done_date'
            ], ''));

            const supplierName = String(pickFirstVal(op, [
              'supplier_name', 'supplier', 'vendor', 'winning_supplier', 'deal_supplier', 'company_name', 'counterparty'
            ], '')).trim();

            const dealAmt = Number(pickFirstVal(op, [
              'deal_amount', 'winning_amount', 'final_amount', 'contract_amount', 'amount'
            ], 0));

            const linkedCid = pickFirstVal(op, [
              'contract_id', 'linked_contract_id', 'cid'
            ], null);

            const manualCNo = String(pickFirstVal(op, [
              'contract_no_manual', 'contract_no', 'linked_contract_no', 'related_contract_no'
            ], '')).trim();

            const rawHasContract = pickFirstVal(op, [
              'has_contract', 'is_contract', 'sign_contract', 'need_contract'
            ], '');
            let hasContract = '否';
            if (
              rawHasContract === '是' ||
              rawHasContract === 1 ||
              rawHasContract === '1' ||
              rawHasContract === true ||
              rawHasContract === 'true' ||
              linkedCid ||
              manualCNo
            ) {
              hasContract = '是';
            }

            const remark = String(pickFirstVal(op, [
              'remark', 'notes', 'memo', 'description'
            ], '')).trim();

            await dbRun(
              `INSERT OR IGNORE INTO procurements (
                id, seq_no, manual_rank, procurement_no, project_name, project_type,
                cost_department, budget_amount, budget_subject, procurement_type, procurement_method,
                approval_date, decision_date, completion_date, supplier_name, deal_amount,
                has_contract, contract_id, contract_no_manual, remark, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                op.id,
                pickFirstVal(op, ['seq_no', 'seq'], ''),
                op.manual_rank ?? null,
                pNo,
                pName,
                pType,
                costDept,
                budgetAmt,
                budgetSubj,
                procType,
                procMethod,
                approvalDate,
                decisionDate,
                completionDate,
                supplierName,
                dealAmt,
                hasContract,
                linkedCid ? Number(linkedCid) : null,
                manualCNo,
                remark,
                pickFirstVal(op, ['created_at'], getLocalTodayStr())
              ]
            );

            // 若旧采购立项行自身带有单文件或 JSON 附件字段，也自动转入 procurement_files
            const inlineFile = pickFirstVal(op, ['file_path', 'attachment_path', 'attachment', 'files_json'], '');
            if (inlineFile) {
              try {
                const parsedArr = inlineFile.startsWith('[') ? JSON.parse(inlineFile) : [inlineFile];
                for (const item of parsedArr) {
                  const fp = typeof item === 'string' ? item : (item.file_path || item.path || '');
                  const fn = typeof item === 'string' ? path.basename(item) : (item.file_original_name || item.name || path.basename(fp));
                  if (fp) {
                    await dbRun(
                      'INSERT INTO procurement_files (procurement_id, file_path, file_original_name) VALUES (?, ?, ?)',
                      [op.id, fp, fn]
                    );
                  }
                }
              } catch (e) {}
            }
          }
          console.log(`✅ 已成功从 [${pfx}${oldProcTbl}] 恢复 ${oldProcRows.length} 条采购立项记录！`);
          break;
        } catch (err) {
          console.warn(`跳过表 ${oldProcTbl}:`, err.message);
        }
      }
    }

    // G. 扫描并恢复采购立项附件子表（如 procurement_project_files / project_files / procurement_attachments 等）
    const curProcFilesCount = await dbGet('SELECT COUNT(*) AS cnt FROM procurement_files');
    if (Number(curProcFilesCount?.cnt || 0) === 0) {
      const candidateProcFileTables = tableNames.filter((n) => {
        if (!schemaPrefix && n === 'procurement_files') return false;
        if (/contract/i.test(n)) return false;
        return /(procure|project|purchas|lixiang).*(file|attach|doc)/i.test(n);
      });

      for (const pfTbl of candidateProcFileTables) {
        try {
          const pfRows = await dbAll(`SELECT * FROM ${pfx}${pfTbl} ORDER BY id ASC`);
          for (const pf of pfRows) {
            const pid = pickFirstVal(pf, ['procurement_id', 'project_id', 'item_id', 'pid'], null);
            const fPath = pickFirstVal(pf, ['file_path', 'path', 'filename', 'url'], '');
            const fName = pickFirstVal(pf, ['file_original_name', 'original_name', 'originalname', 'file_name', 'name'], path.basename(fPath));
            if (pid && fPath) {
              await dbRun(
                'INSERT OR IGNORE INTO procurement_files (id, procurement_id, file_path, file_original_name, uploaded_at) VALUES (?, ?, ?, ?, ?)',
                [pf.id, Number(pid), fPath, fName, pickFirstVal(pf, ['uploaded_at', 'created_at'], getLocalTodayStr())]
              );
            }
          }
        } catch (e) {}
      }
    }
  };

  try {
    await dbRun('PRAGMA foreign_keys = OFF');

    // 第 1 步：先扫描当前正在使用的数据库文件内部是否有旧名字的表（针对已把 database.sqlite 改名为 contracts.db 的情况）
    await migrateFromSchema('');

    // 第 2 步：如果当前库里的 contracts 或 procurements 仍为空，继续扫描同目录及项目根目录下的 database.sqlite
    const cCnt = Number((await dbGet('SELECT COUNT(*) AS cnt FROM contracts'))?.cnt || 0);
    const pCnt = Number((await dbGet('SELECT COUNT(*) AS cnt FROM procurements'))?.cnt || 0);

    if (cCnt === 0 || pCnt === 0) {
      const externalDbPaths = [
        path.resolve(DATA_ROOT, 'database.sqlite'),
        path.resolve(__dirname, 'database.sqlite'),
        path.resolve(__dirname, 'contracts.db')
      ].filter((p) => p !== dbPath && fs.existsSync(p));

      for (const extPath of externalDbPaths) {
        try {
          const escaped = extPath.replace(/'/g, "''");
          await dbRun(`ATTACH DATABASE '${escaped}' AS legacy_db`);
          await migrateFromSchema('legacy_db');
          await dbRun('DETACH DATABASE legacy_db');
        } catch (e) {
          try { await dbRun('DETACH DATABASE legacy_db'); } catch (e2) {}
        }
      }
    }

    await dbRun('PRAGMA foreign_keys = ON');
  } catch (e) {
    try { await dbRun('PRAGMA foreign_keys = ON'); } catch (e2) {}
  }
}

async function initDatabase() {
  try {
    await dbRun('PRAGMA foreign_keys = ON');
    await dbRun('PRAGMA journal_mode = WAL');
    await dbRun('PRAGMA synchronous = NORMAL');
    await dbRun('PRAGMA busy_timeout = 5000');
  } catch (e) {}

  await dbRun(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS procurements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seq_no TEXT DEFAULT '',
      manual_rank INTEGER DEFAULT NULL,
      procurement_no TEXT NOT NULL,
      project_name TEXT NOT NULL,
      project_type TEXT DEFAULT '服务类项目',
      cost_department TEXT DEFAULT '',
      budget_amount REAL DEFAULT 0,
      budget_subject TEXT DEFAULT '',
      procurement_type TEXT DEFAULT '小额零星采购',
      procurement_method TEXT DEFAULT '',
      approval_date TEXT DEFAULT '',
      decision_date TEXT DEFAULT '',
      completion_date TEXT DEFAULT '',
      supplier_name TEXT DEFAULT '',
      deal_amount REAL DEFAULT 0,
      has_contract TEXT DEFAULT '否',
      contract_id INTEGER DEFAULT NULL,
      contract_no_manual TEXT DEFAULT '',
      remark TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    )
  `);

  await ensureColumns('procurements', {
    seq_no: "TEXT DEFAULT ''",
    manual_rank: 'INTEGER DEFAULT NULL',
    cost_department: "TEXT DEFAULT ''",
    budget_subject: "TEXT DEFAULT ''",
    procurement_type: "TEXT DEFAULT '小额零星采购'",
    procurement_method: "TEXT DEFAULT ''",
    decision_date: "TEXT DEFAULT ''",
    completion_date: "TEXT DEFAULT ''",
    supplier_name: "TEXT DEFAULT ''",
    deal_amount: 'REAL DEFAULT 0',
    has_contract: "TEXT DEFAULT '否'",
    contract_id: 'INTEGER DEFAULT NULL',
    contract_no_manual: "TEXT DEFAULT ''",
    remark: "TEXT DEFAULT ''"
  });

  await dbRun(`
    CREATE TABLE IF NOT EXISTS procurement_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      procurement_id INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      file_original_name TEXT NOT NULL,
      uploaded_at TEXT DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY(procurement_id) REFERENCES procurements(id) ON DELETE CASCADE
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS contracts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seq_no TEXT DEFAULT '',
      manual_rank INTEGER DEFAULT NULL,
      contract_no TEXT NOT NULL,
      contract_name TEXT NOT NULL,
      contract_type TEXT DEFAULT '采购',
      our_entity TEXT DEFAULT 'ABC公司',
      sign_date TEXT DEFAULT '',
      start_date TEXT DEFAULT '',
      expiry_date TEXT DEFAULT '',
      status TEXT DEFAULT '生效中',
      need_renewal INTEGER DEFAULT 0,
      renewal_status TEXT DEFAULT '无',
      procurement_id INTEGER DEFAULT NULL,
      attachment_path TEXT DEFAULT '',
      remark TEXT DEFAULT '',
      counterparties_json TEXT DEFAULT '[]',
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    )
  `);

  await ensureColumns('contracts', {
    seq_no: "TEXT DEFAULT ''",
    manual_rank: 'INTEGER DEFAULT NULL',
    our_entity: "TEXT DEFAULT 'ABC公司'",
    sign_date: "TEXT DEFAULT ''",
    start_date: "TEXT DEFAULT ''",
    expiry_date: "TEXT DEFAULT ''",
    status: "TEXT DEFAULT '生效中'",
    need_renewal: 'INTEGER DEFAULT 0',
    renewal_status: "TEXT DEFAULT '无'",
    procurement_id: 'INTEGER DEFAULT NULL',
    attachment_path: "TEXT DEFAULT ''",
    remark: "TEXT DEFAULT ''",
    counterparties_json: "TEXT DEFAULT '[]'"
  });

  await dbRun(`
    CREATE TABLE IF NOT EXISTS contract_related_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contract_id INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      file_original_name TEXT NOT NULL,
      uploaded_at TEXT DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY(contract_id) REFERENCES contracts(id) ON DELETE CASCADE
    )
  `);

  await dbRun('CREATE INDEX IF NOT EXISTS idx_contracts_proc_id ON contracts(procurement_id)');
  await dbRun('CREATE INDEX IF NOT EXISTS idx_contract_rel_cid ON contract_related_files(contract_id)');
  await dbRun('CREATE INDEX IF NOT EXISTS idx_proc_files_pid ON procurement_files(procurement_id)');
  await dbRun('CREATE INDEX IF NOT EXISTS idx_proc_cid ON procurements(contract_id)');

  // 执行跨版本表结构与历史数据全自动迁移
  await migrateAllLegacySchemasAndData();

  const defaultEntity = await getSetting('our_entity', null);
  if (defaultEntity === null) await setSetting('our_entity', 'ABC公司');

  const cRule = await getSetting('contract_no_rule', null);
  if (!cRule) await setSetting('contract_no_rule', JSON.stringify(DEFAULT_CONTRACT_RULE));

  const pRule = await getSetting('proc_no_rule', null);
  if (!pRule) await setSetting('proc_no_rule', JSON.stringify(DEFAULT_PROC_RULE));

  const presets = await getSetting('dropdown_presets', null);
  if (!presets) await setSetting('dropdown_presets', JSON.stringify(DEFAULT_PRESETS));

  const lanCfg = await getSetting('lan_security', null);
  if (!lanCfg) {
    await setSetting('lan_security', JSON.stringify({
      enabled: true,
      passcode: '888888',
      token_secret: crypto.randomBytes(16).toString('hex')
    }));
  }

  sweepStaleTempFiles(0);
  await recomputeAllContractSeqAndFiles();
  await recomputeAllProcurementSeqAndFiles();
}

async function getSetting(key, fallback = null) {
  const row = await dbGet('SELECT value FROM app_settings WHERE key = ?', [key]);
  return row ? row.value : fallback;
}

async function setSetting(key, value) {
  await dbRun(
    'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, String(value)]
  );
}

// ==================== 3. 内网协同访问控制中间件 ====================
function isLocalhostRequest(req) {
  const ip = req.ip || req.connection?.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function getLanIpUrls(port) {
  const nets = os.networkInterfaces();
  const urls = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return urls;
}

async function getLanSecurityConfig() {
  try {
    const raw = await getSetting('lan_security', '{}');
    const parsed = JSON.parse(raw);
    return {
      enabled: parsed.enabled !== false,
      passcode: parsed.passcode ?? '888888',
      token_secret: parsed.token_secret || 'default_secret_key'
    };
  } catch (e) {
    return { enabled: true, passcode: '888888', token_secret: 'default_secret_key' };
  }
}

function makeLanToken(cfg) {
  return crypto.createHmac('sha256', cfg.token_secret).update(`lan:${cfg.passcode}`).digest('hex');
}

function isTokenEqualSafe(tokenA, tokenB) {
  const a = Buffer.from(String(tokenA || ''), 'utf8');
  const b = Buffer.from(String(tokenB || ''), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

app.use(async (req, res, next) => {
  if (isLocalhostRequest(req)) return next();
  if (req.path.startsWith('/api/lan-auth/')) return next();
  if (!req.path.startsWith('/api/') && !req.path.startsWith('/uploads/')) return next();

  const cfg = await getLanSecurityConfig();
  if (!cfg.enabled) {
    return res.status(403).json({ success: false, message: '主机已关闭局域网协同访问' });
  }
  if (!cfg.passcode) return next();

  const expected = makeLanToken(cfg);
  const clientToken = req.headers['x-lan-token'] || req.query.token || '';
  if (isTokenEqualSafe(clientToken, expected)) return next();

  return res.status(401).json({ success: false, message: '需要验证内网访问口令' });
});

app.get('/api/lan-auth/status', async (req, res) => {
  const cfg = await getLanSecurityConfig();
  const isLocal = isLocalhostRequest(req);
  const expected = makeLanToken(cfg);
  const clientToken = req.headers['x-lan-token'] || req.query.token || '';
  const authorized = isLocal || !cfg.passcode || isTokenEqualSafe(clientToken, expected);

  res.json({
    success: true,
    is_localhost: isLocal,
    enabled: cfg.enabled,
    locked: Boolean(cfg.passcode),
    authorized,
    passcode: isLocal ? cfg.passcode : undefined,
    port: activeListenPort,
    lan_urls: getLanIpUrls(activeListenPort)
  });
});

app.post('/api/lan-auth/login', async (req, res) => {
  const cfg = await getLanSecurityConfig();
  if (!cfg.enabled) return res.status(403).json({ success: false, message: '主机已关闭内网访问' });
  const input = String(req.body.passcode || '').trim();
  if (cfg.passcode && input !== cfg.passcode) {
    return res.status(401).json({ success: false, message: '访问口令不正确' });
  }
  res.json({ success: true, token: makeLanToken(cfg) });
});

app.post('/api/lan-auth/config', async (req, res) => {
  if (!isLocalhostRequest(req)) {
    return res.status(403).json({ success: false, message: '仅主机可修改内网协同配置' });
  }
  const current = await getLanSecurityConfig();
  const updated = {
    enabled: Boolean(req.body.enabled),
    passcode: String(req.body.passcode ?? '').trim(),
    token_secret: current.token_secret
  };
  await setSetting('lan_security', JSON.stringify(updated));
  res.json({ success: true, token: makeLanToken(updated) });
});

// ==================== 4. 附件在线预览与下载路由 ====================
app.get('/uploads/*', (req, res) => {
  const relPath = req.params[0] || '';
  const absPath = path.resolve(uploadDir, relPath);
  const relToUpload = path.relative(uploadDir, absPath);
  if (
    !relToUpload ||
    relToUpload.startsWith('..') ||
    path.isAbsolute(relToUpload) ||
    !fs.existsSync(absPath) ||
    !fs.statSync(absPath).isFile()
  ) {
    return res.status(404).send('文件不存在');
  }
  const downloadName = sanitizeFilePart(req.query.filename || path.basename(absPath));
  if (req.query.download === '1') {
    return res.download(absPath, downloadName);
  }
  res.sendFile(absPath);
});

// ==================== 5. 序号计算、手动插队调序与文件归档重命名核心引擎 ====================
function extractYearFromRecord(dateStr, noStr, createdAtStr) {
  const d = String(dateStr || '').trim();
  if (/^\d{4}/.test(d)) return d.slice(0, 4);
  const noMatch = String(noStr || '').match(/(20\d{2})/);
  if (noMatch) return noMatch.at(1);
  const cMatch = String(createdAtStr || '').match(/(20\d{2})/);
  if (cMatch) return cMatch.at(1);
  return String(new Date().getFullYear());
}

function extractTrailingNumber(noStr) {
  const m = String(noStr || '').match(/(\d+)(?!.*\d)/);
  return m ? parseInt(m.at(1), 10) : 999999;
}

function buildContractFolderBase(seqNo, contractNo, contractName) {
  return `${sanitizeFilePart(seqNo)}_${sanitizeFilePart(contractNo)}_${sanitizeFilePart(contractName)}`;
}

function buildProcFolderName(seqNo, procNo, projectName) {
  return `${sanitizeFilePart(seqNo)}_${sanitizeFilePart(procNo)}_${sanitizeFilePart(projectName)}_立项资料`;
}

async function syncSingleContractFilesOnDisk(contractRow, newSeqNo) {
  const baseName = buildContractFolderBase(newSeqNo, contractRow.contract_no, contractRow.contract_name);

  if (contractRow.attachment_path) {
    const oldAbs = path.join(uploadDir, contractRow.attachment_path);
    const ext = path.extname(contractRow.attachment_path) || '.pdf';
    const newRel = `${baseName}${ext}`;
    const newAbs = path.join(uploadDir, newRel);
    if (contractRow.attachment_path !== newRel) {
      if (fs.existsSync(oldAbs)) {
        safeMoveFile(oldAbs, newAbs);
      }
      await dbRun('UPDATE contracts SET attachment_path = ? WHERE id = ?', [newRel, contractRow.id]);
    }
  }

  const relFiles = await dbAll('SELECT * FROM contract_related_files WHERE contract_id = ? ORDER BY id ASC', [contractRow.id]);
  if (relFiles.length > 0) {
    const targetFolderRel = `related/${baseName}_其他合同附件`;
    const targetFolderAbs = path.join(uploadDir, targetFolderRel);
    if (!fs.existsSync(targetFolderAbs)) fs.mkdirSync(targetFolderAbs, { recursive: true });

    const oldDirs = new Set();
    for (const rf of relFiles) {
      const oldAbs = path.join(uploadDir, rf.file_path);
      oldDirs.add(path.dirname(oldAbs));
      const fileName = path.basename(rf.file_path);
      const newRel = `${targetFolderRel}/${fileName}`;
      const newAbs = path.join(uploadDir, newRel);
      if (rf.file_path !== newRel) {
        if (fs.existsSync(oldAbs)) {
          safeMoveFile(oldAbs, newAbs);
        }
        await dbRun('UPDATE contract_related_files SET file_path = ? WHERE id = ?', [newRel, rf.id]);
      }
    }
    oldDirs.forEach((d) => {
      if (d !== targetFolderAbs) safeRmdirIfEmpty(d);
    });
  }
}

async function recomputeAllContractSeqAndFiles() {
  const rows = await dbAll('SELECT * FROM contracts');
  const byYear = {};
  for (const r of rows) {
    const y = extractYearFromRecord(r.sign_date, r.contract_no, r.created_at);
    if (!byYear[y]) byYear[y] = [];
    byYear[y].push(r);
  }

  for (const [year, list] of Object.entries(byYear)) {
    list.sort((a, b) => {
      const ra = a.manual_rank !== null && a.manual_rank !== undefined ? Number(a.manual_rank) : null;
      const rb = b.manual_rank !== null && b.manual_rank !== undefined ? Number(b.manual_rank) : null;
      if (ra !== null && rb !== null && ra !== rb) return ra - rb;
      if (ra !== null && rb === null) return -1;
      if (ra === null && rb !== null) return 1;

      const da = a.sign_date || '9999-99-99';
      const dbDate = b.sign_date || '9999-99-99';
      if (da !== dbDate) return da.localeCompare(dbDate);
      const na = extractTrailingNumber(a.contract_no);
      const nb = extractTrailingNumber(b.contract_no);
      if (na !== nb) return na - nb;
      return a.id - b.id;
    });

    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const newSeq = `${year}-${String(i + 1).padStart(3, '0')}`;
      if (item.seq_no !== newSeq) {
        await dbRun('UPDATE contracts SET seq_no = ? WHERE id = ?', [newSeq, item.id]);
      }
      await syncSingleContractFilesOnDisk({ ...item, seq_no: newSeq }, newSeq);
    }
  }
}

async function syncSingleProcurementFilesOnDisk(procRow, newSeqNo) {
  const pFiles = await dbAll('SELECT * FROM procurement_files WHERE procurement_id = ? ORDER BY id ASC', [procRow.id]);
  if (pFiles.length === 0) return;

  const folderName = buildProcFolderName(newSeqNo, procRow.procurement_no, procRow.project_name);
  const targetFolderRel = `procurement/${folderName}`;
  const targetFolderAbs = path.join(uploadDir, targetFolderRel);
  if (!fs.existsSync(targetFolderAbs)) fs.mkdirSync(targetFolderAbs, { recursive: true });

  const oldDirs = new Set();
  for (const pf of pFiles) {
    const oldAbs = path.join(uploadDir, pf.file_path);
    oldDirs.add(path.dirname(oldAbs));
    const fileName = path.basename(pf.file_path);
    const newRel = `${targetFolderRel}/${fileName}`;
    const newAbs = path.join(uploadDir, newRel);
    if (pf.file_path !== newRel) {
      if (fs.existsSync(oldAbs)) {
        safeMoveFile(oldAbs, newAbs);
      }
      await dbRun('UPDATE procurement_files SET file_path = ? WHERE id = ?', [newRel, pf.id]);
    }
  }
  oldDirs.forEach((d) => {
    if (d !== targetFolderAbs) safeRmdirIfEmpty(d);
  });
}

async function recomputeAllProcurementSeqAndFiles() {
  const rows = await dbAll('SELECT * FROM procurements');
  const byYear = {};
  for (const r of rows) {
    const y = extractYearFromRecord(r.approval_date, r.procurement_no, r.created_at);
    if (!byYear[y]) byYear[y] = [];
    byYear[y].push(r);
  }

  for (const [year, list] of Object.entries(byYear)) {
    list.sort((a, b) => {
      const ra = a.manual_rank !== null && a.manual_rank !== undefined ? Number(a.manual_rank) : null;
      const rb = b.manual_rank !== null && b.manual_rank !== undefined ? Number(b.manual_rank) : null;
      if (ra !== null && rb !== null && ra !== rb) return ra - rb;
      if (ra !== null && rb === null) return -1;
      if (ra === null && rb !== null) return 1;

      const da = a.approval_date || '9999-99-99';
      const dbDate = b.approval_date || '9999-99-99';
      if (da !== dbDate) return da.localeCompare(dbDate);
      const na = extractTrailingNumber(a.procurement_no);
      const nb = extractTrailingNumber(b.procurement_no);
      if (na !== nb) return na - nb;
      return a.id - b.id;
    });

    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const newSeq = `${year}-${String(i + 1).padStart(3, '0')}`;
      if (item.seq_no !== newSeq) {
        await dbRun('UPDATE procurements SET seq_no = ? WHERE id = ?', [newSeq, item.id]);
      }
      await syncSingleProcurementFilesOnDisk({ ...item, seq_no: newSeq }, newSeq);
    }
  }
}

async function reorderEntitySequence(tableName, id, targetPositionInput) {
  const row = await dbGet(`SELECT * FROM ${tableName} WHERE id = ?`, [id]);
  if (!row) throw new Error('未找到对应记录');

  const dateCol = tableName === 'contracts' ? 'sign_date' : 'approval_date';
  const noCol = tableName === 'contracts' ? 'contract_no' : 'procurement_no';
  const year = extractYearFromRecord(row[dateCol], row[noCol], rCreated(row));

  let targetNum = parseInt(String(targetPositionInput || '').replace(/^\d{4}-/, ''), 10);
  if (isNaN(targetNum) || targetNum < 1) targetNum = 1;

  const allRows = await dbAll(`SELECT * FROM ${tableName}`);
  const yearList = allRows.filter((r) => extractYearFromRecord(r[dateCol], r[noCol], r.created_at) === year);

  yearList.sort((a, b) => {
    return String(a.seq_no || '').localeCompare(String(b.seq_no || ''), 'zh-CN', { numeric: true }) || (a.id - b.id);
  });

  const currentIdx = yearList.findIndex((r) => r.id === Number(id));
  if (currentIdx === -1) return;

  const [movedItem] = yearList.splice(currentIdx, 1);
  const insertIdx = Math.min(Math.max(0, targetNum - 1), yearList.length);
  yearList.splice(insertIdx, 0, movedItem);

  for (let i = 0; i < yearList.length; i++) {
    await dbRun(`UPDATE ${tableName} SET manual_rank = ? WHERE id = ?`, [i + 1, yearList[i].id]);
  }

  if (tableName === 'contracts') {
    await recomputeAllContractSeqAndFiles();
  } else {
    await recomputeAllProcurementSeqAndFiles();
  }
}

function rCreated(row) {
  return row ? row.created_at : '';
}

// ==================== 6. 系统设置与智能编号生成 API ====================
let lastExpiryCheckDate = '';

app.get('/api/settings/our-entity', async (req, res) => {
  const val = await getSetting('our_entity', 'ABC公司');
  res.json({ success: true, our_entity: val });
});

app.post('/api/settings/our-entity', async (req, res) => {
  const val = String(req.body.our_entity || '').trim() || 'ABC公司';
  await setSetting('our_entity', val);
  res.json({ success: true, our_entity: val });
});

app.get('/api/settings/presets', async (req, res) => {
  try {
    const raw = await getSetting('dropdown_presets', JSON.stringify(DEFAULT_PRESETS));
    const parsed = { ...DEFAULT_PRESETS, ...JSON.parse(raw) };
    res.json({ success: true, presets: parsed });
  } catch (e) {
    res.json({ success: true, presets: DEFAULT_PRESETS });
  }
});

app.post('/api/settings/presets', async (req, res) => {
  if (req.body.reset_defaults) {
    await setSetting('dropdown_presets', JSON.stringify(DEFAULT_PRESETS));
    lastExpiryCheckDate = '';
    return res.json({ success: true, presets: DEFAULT_PRESETS });
  }
  const incoming = req.body.presets || {};
  const merged = { ...DEFAULT_PRESETS };
  for (const key of Object.keys(DEFAULT_PRESETS)) {
    if (Array.isArray(incoming[key])) {
      const cleaned = incoming[key].map((s) => String(s || '').trim()).filter(Boolean);
      if (cleaned.length > 0) merged[key] = Array.from(new Set(cleaned));
    } else if (typeof incoming[key] === 'string') {
      const cleaned = incoming[key].split(/[\r\n,，、;；]+/).map((s) => s.trim()).filter(Boolean);
      if (cleaned.length > 0) merged[key] = Array.from(new Set(cleaned));
    }
  }
  await setSetting('dropdown_presets', JSON.stringify(merged));
  lastExpiryCheckDate = '';
  res.json({ success: true, presets: merged });
});

app.get('/api/settings/default-filters', async (req, res) => {
  try {
    const cRaw = await getSetting('default_contract_filter', 'null');
    const pRaw = await getSetting('default_proc_filter', 'null');
    res.json({
      success: true,
      contract_filter: JSON.parse(cRaw || 'null'),
      proc_filter: JSON.parse(pRaw || 'null')
    });
  } catch (e) {
    res.json({ success: true, contract_filter: null, proc_filter: null });
  }
});

app.post('/api/settings/default-filters', async (req, res) => {
  try {
    const mode = req.body.mode === 'procurement' ? 'procurement' : 'contract';
    const settingKey = mode === 'procurement' ? 'default_proc_filter' : 'default_contract_filter';
    const filterObj = req.body.filter || null;
    await setSetting(settingKey, JSON.stringify(filterObj));
    res.json({ success: true, mode, filter: filterObj });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

function formatDateSegment(dateStr, formatType) {
  const norm = normalizeSmartDate(dateStr) || getLocalTodayStr();
  const [yyyy, mm, dd] = norm.split('-');
  switch (formatType) {
    case 'YYYY': return `${yyyy}`;
    case 'YYYY-': return `${yyyy}-`;
    case 'YYYYMM': return `${yyyy}${mm}`;
    case 'YYYYMM-': return `${yyyy}${mm}-`;
    case 'YYYYMMDD': return `${yyyy}${mm}${dd}`;
    case 'YYYYMMDD-': return `${yyyy}${mm}${dd}-`;
    default: return '';
  }
}

/**
 * 智能生成下一个合同/立项编号：
 * - 当配置了 prefix / mid / datePart（如 HT-ABC-202612）时，严格匹配当前周期前缀 headStr，
 *   确保进入新月份（如 12 月）或新日期未录过数据时，严格从 001 开始编号！
 * - 仅当无任何前缀与日期段（纯数字流水）时，才按末尾数字顺延。
 */
async function generateNextFormattedNo(tableName, noCol, dateCol, rule, targetDateStr, customMid) {
  const dateNorm = normalizeSmartDate(targetDateStr) || getLocalTodayStr();
  const year = dateNorm.slice(0, 4);
  const prefix = String(rule.prefix ?? '');
  const mid = customMid !== undefined ? String(customMid) : String(rule.default_mid ?? '');
  const datePart = formatDateSegment(dateNorm, rule.date_part);
  const digits = Number(rule.seq_digits ?? 3);
  const suffix = String(rule.suffix ?? '');

  if (digits <= 0) {
    return {
      prefix,
      mid_custom: mid,
      date_part: datePart,
      seq_part: '',
      suffix,
      next_no: `${prefix}${mid}${datePart}${suffix}`
    };
  }

  const allRows = await dbAll(`SELECT ${noCol} AS no, ${dateCol} AS dt, created_at FROM ${tableName}`);
  let maxSeq = 0;
  const headStr = `${prefix}${mid}${datePart}`;

  for (const r of allRows) {
    const recYear = extractYearFromRecord(r.dt, r.no, r.created_at);
    if (rule.reset_yearly && recYear !== year) continue;

    const noVal = String(r.no || '').trim();
    if (!noVal) continue;

    // 1. 若存在前缀或日期段（headStr 非空），严格匹配当前周期前缀，不跨月/跨日误抓历史尾号
    if (headStr) {
      if (noVal.startsWith(headStr)) {
        const rest = suffix && noVal.endsWith(suffix)
          ? noVal.slice(headStr.length, -suffix.length)
          : noVal.slice(headStr.length);
        const m = rest.match(/^(\d+)/);
        if (m) {
          const n = parseInt(m.at(1), 10);
          if (!isNaN(n) && n > maxSeq) maxSeq = n;
        }
      }
      continue;
    }

    // 2. 仅当没有任何前缀与日期段（headStr 为空，纯数字流水号模式）时，提取末尾数字顺延
    const tailMatch = noVal.match(/(\d+)(?!.*\d)/);
    if (tailMatch) {
      const tailStr = tailMatch.at(1);
      const numVal = parseInt(
        tailStr.length > digits + 2 ? tailStr.slice(-digits) : tailStr,
        10
      );
      if (!isNaN(numVal) && numVal < 100000 && numVal > maxSeq) {
        maxSeq = numVal;
      }
    }
  }

  const seqPart = String(maxSeq + 1).padStart(digits, '0');
  return {
    prefix,
    mid_custom: mid,
    date_part: datePart,
    seq_part: seqPart,
    suffix,
    next_no: `${prefix}${mid}${datePart}${seqPart}${suffix}`
  };
}

app.get('/api/settings/no-rule', async (req, res) => {
  const raw = await getSetting('contract_no_rule', JSON.stringify(DEFAULT_CONTRACT_RULE));
  const rule = { ...DEFAULT_CONTRACT_RULE, ...JSON.parse(raw) };
  const preview = await generateNextFormattedNo('contracts', 'contract_no', 'sign_date', rule, getLocalTodayStr(), rule.default_mid);
  res.json({ success: true, rule, next_no: preview.next_no });
});

app.post('/api/settings/no-rule', async (req, res) => {
  const rule = {
    prefix: String(req.body.prefix ?? ''),
    default_mid: String(req.body.default_mid ?? ''),
    date_part: String(req.body.date_part ?? 'YYYYMM'),
    seq_digits: Number(req.body.seq_digits ?? 3),
    suffix: String(req.body.suffix ?? ''),
    reset_yearly: Boolean(req.body.reset_yearly)
  };
  await setSetting('contract_no_rule', JSON.stringify(rule));
  res.json({ success: true, rule });
});

app.get('/api/contracts/next-no', async (req, res) => {
  const raw = await getSetting('contract_no_rule', JSON.stringify(DEFAULT_CONTRACT_RULE));
  const rule = { ...DEFAULT_CONTRACT_RULE, ...JSON.parse(raw) };
  const signDate = req.query.sign_date || getLocalTodayStr();
  const midCustom = req.query.mid_custom !== undefined ? req.query.mid_custom : rule.default_mid;
  const result = await generateNextFormattedNo('contracts', 'contract_no', 'sign_date', rule, signDate, midCustom);
  res.json({ success: true, ...result });
});

app.get('/api/settings/proc-no-rule', async (req, res) => {
  const raw = await getSetting('proc_no_rule', JSON.stringify(DEFAULT_PROC_RULE));
  const rule = { ...DEFAULT_PROC_RULE, ...JSON.parse(raw) };
  const preview = await generateNextFormattedNo('procurements', 'procurement_no', 'approval_date', rule, getLocalTodayStr(), rule.default_mid);
  res.json({ success: true, rule, next_no: preview.next_no });
});

app.post('/api/settings/proc-no-rule', async (req, res) => {
  const rule = {
    prefix: String(req.body.prefix ?? ''),
    default_mid: String(req.body.default_mid ?? ''),
    date_part: String(req.body.date_part ?? 'YYYYMMDD'),
    seq_digits: Number(req.body.seq_digits ?? 3),
    suffix: String(req.body.suffix ?? ''),
    reset_yearly: Boolean(req.body.reset_yearly)
  };
  await setSetting('proc_no_rule', JSON.stringify(rule));
  res.json({ success: true, rule });
});

app.get('/api/procurements/next-no', async (req, res) => {
  const raw = await getSetting('proc_no_rule', JSON.stringify(DEFAULT_PROC_RULE));
  const rule = { ...DEFAULT_PROC_RULE, ...JSON.parse(raw) };
  const approvalDate = req.query.approval_date || getLocalTodayStr();
  const midCustom = req.query.mid_custom !== undefined ? req.query.mid_custom : rule.default_mid;
  const result = await generateNextFormattedNo('procurements', 'procurement_no', 'approval_date', rule, approvalDate, midCustom);
  res.json({ success: true, ...result });
});

// ==================== 7. 合同状态过期动态识别与批量预加载 ====================
async function getDynamicStatusPairFromPresets() {
  try {
    const raw = await getSetting('dropdown_presets', JSON.stringify(DEFAULT_PRESETS));
    const parsed = JSON.parse(raw);
    const list = parsed.contract_statuses || DEFAULT_PRESETS.contract_statuses;
    const activeLabel = list.find((s) => /生效|履行|执行|正常|进行/.test(s)) || '生效中';
    const expiredLabel = list.find((s) => /到期|过期|期满|超期|逾期/.test(s)) || '已到期';
    return { activeLabel, expiredLabel };
  } catch (e) {
    return { activeLabel: '生效中', expiredLabel: '已到期' };
  }
}

async function autoRefreshExpiredContractStatuses(force = false) {
  const today = getLocalTodayStr();
  if (!force && lastExpiryCheckDate === today) return;
  const { activeLabel, expiredLabel } = await getDynamicStatusPairFromPresets();
  const rows = await dbAll("SELECT id, status, expiry_date FROM contracts WHERE expiry_date != ''");
  for (const r of rows) {
    const isCurrentlyActive = /生效|履行|执行|正常|进行/.test(r.status);
    const isCurrentlyExpired = /到期|过期|期满|超期|逾期/.test(r.status);
    if (r.expiry_date < today && isCurrentlyActive && r.status !== expiredLabel) {
      await dbRun('UPDATE contracts SET status = ? WHERE id = ?', [expiredLabel, r.id]);
    } else if (r.expiry_date >= today && isCurrentlyExpired && r.status !== activeLabel) {
      await dbRun('UPDATE contracts SET status = ? WHERE id = ?', [activeLabel, r.id]);
    }
  }
  lastExpiryCheckDate = today;
}

function normalizeCounterpartiesArray(rawJson) {
  let arr = [];
  try {
    arr = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  } catch (e) {
    arr = [];
  }
  if (!Array.isArray(arr) || arr.length === 0) {
    arr = [{ company_name: '' }];
  }
  return arr.map((cp) => {
    const amount = Number(cp.amount || 0);
    const taxRate = formatSmartTaxRate(cp.tax_rate);
    let amountExcl = Number(cp.amount_excl_tax || 0);
    if (!amountExcl && amount > 0 && !taxRate.startsWith('*')) {
      amountExcl = calcExclTaxAmount(amount, taxRate);
    }
    const perfAmt = Number(cp.perf_bond_amount || 0);
    const warAmt = Number(cp.warranty_bond_amount || 0);
    return {
      company_name: String(cp.company_name || cp.party_b || cp.counterparty || '').trim(),
      credit_code: String(cp.credit_code || cp.tax_id || '').trim(),
      summary: String(cp.summary || cp.content || '').trim(),
      contact_person: String(cp.contact_person || cp.contact || '').trim(),
      contact_phone: String(cp.contact_phone || cp.phone || '').trim(),
      bank_account_name: String(cp.bank_account_name || cp.account_name || '').trim(),
      bank_account_no: String(cp.bank_account_no || cp.account_no || '').trim(),
      bank_name: String(cp.bank_name || cp.bank || '').trim(),
      bank_code: String(cp.bank_code || '').trim(),
      amount,
      amount_excl_tax: amountExcl,
      tax_rate: taxRate,
      invoice_type: String(cp.invoice_type || '增值税专用发票').trim(),
      currency: String(cp.currency || 'CNY').trim() || 'CNY',
      perf_bond_amount: perfAmt,
      perf_bond_status: perfAmt > 0 ? (cp.perf_bond_status === '已退' ? '已退' : '未退') : '无',
      perf_bond_return_date: normalizeSmartDate(cp.perf_bond_return_date),
      warranty_bond_amount: warAmt,
      warranty_bond_status: warAmt > 0 ? (cp.warranty_bond_status === '已退' ? '已退' : '未退') : '无',
      warranty_bond_expiry_date: normalizeSmartDate(cp.warranty_bond_expiry_date),
      remark: String(cp.remark || '').trim()
    };
  });
}

async function hydrateContractRow(row) {
  if (!row) return null;
  const counterparties = normalizeCounterpartiesArray(row.counterparties_json);
  const relatedFiles = await dbAll('SELECT * FROM contract_related_files WHERE contract_id = ? ORDER BY id ASC', [row.id]);
  let linkedProcurement = null;
  if (row.procurement_id) {
    const p = await dbGet('SELECT * FROM procurements WHERE id = ?', [row.procurement_id]);
    if (p) {
      const pFiles = await dbAll('SELECT * FROM procurement_files WHERE procurement_id = ? ORDER BY id ASC', [p.id]);
      linkedProcurement = { ...p, files: pFiles };
    }
  }
  return {
    ...row,
    need_renewal: Number(row.need_renewal || 0),
    renewal_status: row.renewal_status || (Number(row.need_renewal || 0) ? '待续期/另签' : '无'),
    counterparties,
    related_files: relatedFiles,
    linked_procurement: linkedProcurement
  };
}

async function hydrateContractRowsBatch(rows) {
  if (!rows || rows.length === 0) return [];
  const allRelFiles = await dbAll('SELECT * FROM contract_related_files ORDER BY id ASC');
  const allProcs = await dbAll('SELECT * FROM procurements');
  const allProcFiles = await dbAll('SELECT * FROM procurement_files ORDER BY id ASC');

  const relMap = new Map();
  for (const rf of allRelFiles) {
    if (!relMap.has(rf.contract_id)) relMap.set(rf.contract_id, []);
    relMap.get(rf.contract_id).push(rf);
  }

  const procFilesMap = new Map();
  for (const pf of allProcFiles) {
    if (!procFilesMap.has(pf.procurement_id)) procFilesMap.set(pf.procurement_id, []);
    procFilesMap.get(pf.procurement_id).push(pf);
  }

  const procMap = new Map();
  for (const p of allProcs) {
    procMap.set(p.id, { ...p, files: procFilesMap.get(p.id) || [] });
  }

  return rows.map((row) => ({
    ...row,
    need_renewal: Number(row.need_renewal || 0),
    renewal_status: row.renewal_status || (Number(row.need_renewal || 0) ? '待续期/另签' : '无'),
    counterparties: normalizeCounterpartiesArray(row.counterparties_json),
    related_files: relMap.get(row.id) || [],
    linked_procurement: row.procurement_id ? (procMap.get(row.procurement_id) || null) : null
  }));
}

async function hydrateProcurementRow(row) {
  if (!row) return null;
  const files = await dbAll('SELECT * FROM procurement_files WHERE procurement_id = ? ORDER BY id ASC', [row.id]);
  let linkedContract = null;
  if (row.contract_id) {
    linkedContract = await dbGet('SELECT id, seq_no, contract_no, contract_name, attachment_path FROM contracts WHERE id = ?', [row.contract_id]);
  } else {
    linkedContract = await dbGet('SELECT id, seq_no, contract_no, contract_name, attachment_path FROM contracts WHERE procurement_id = ?', [row.id]);
  }
  return {
    ...row,
    files,
    linked_contract: linkedContract || null
  };
}

async function hydrateProcurementRowsBatch(rows) {
  if (!rows || rows.length === 0) return [];
  const allProcFiles = await dbAll('SELECT * FROM procurement_files ORDER BY id ASC');
  const allContracts = await dbAll('SELECT id, seq_no, contract_no, contract_name, attachment_path, procurement_id FROM contracts');

  const procFilesMap = new Map();
  for (const pf of allProcFiles) {
    if (!procFilesMap.has(pf.procurement_id)) procFilesMap.set(pf.procurement_id, []);
    procFilesMap.get(pf.procurement_id).push(pf);
  }

  const contractByIdMap = new Map();
  const contractByProcIdMap = new Map();
  for (const c of allContracts) {
    const summary = {
      id: c.id,
      seq_no: c.seq_no,
      contract_no: c.contract_no,
      contract_name: c.contract_name,
      attachment_path: c.attachment_path
    };
    contractByIdMap.set(c.id, summary);
    if (c.procurement_id) contractByProcIdMap.set(c.procurement_id, summary);
  }

  return rows.map((row) => {
    const linkedContract = (row.contract_id && contractByIdMap.get(row.contract_id)) ||
                           contractByProcIdMap.get(row.id) ||
                           null;
    return {
      ...row,
      files: procFilesMap.get(row.id) || [],
      linked_contract: linkedContract
    };
  });
}

function extractContractColValuesServer(row, col) {
  const parties = (row.counterparties && row.counterparties.length > 0) ? row.counterparties : [{}];
  switch (col) {
    case 'seq_no': return [row.seq_no || ''];
    case 'contract_no': return [row.contract_no || ''];
    case 'contract_name': return [row.contract_name || ''];
    case 'contract_type': return [row.contract_type || ''];
    case 'our_entity': return [row.our_entity || ''];
    case 'sign_date': return [row.sign_date || ''];
    case 'start_date': return [row.start_date || ''];
    case 'expiry_date': {
      const tags = [row.expiry_date || ''];
      tags.push(getContractRenewalTagLabel(row));
      return tags.filter(Boolean);
    }
    case 'status': return [row.status || ''];
    case 'summary': return parties.map((p) => p.summary || '').filter(Boolean);
    case 'company_name': return parties.map((p) => p.company_name || '').filter(Boolean);
    case 'contact_person': return parties.map((p) => p.contact_person || '').filter(Boolean);
    case 'bank_name': return parties.map((p) => p.bank_name || '').filter(Boolean);
    case 'tax_rate': return parties.map((p) => formatSmartTaxRate(p.tax_rate) || '').filter(Boolean);
    case 'invoice_type': return parties.map((p) => p.invoice_type || '').filter(Boolean);
    case 'currency': return parties.map((p) => p.currency || 'CNY').filter(Boolean);
    case 'perf_bond_status': return parties.map((p) => Number(p.perf_bond_amount || 0) > 0 ? (p.perf_bond_status || '未退') : '无');
    case 'warranty_bond_status': return parties.map((p) => Number(p.warranty_bond_amount || 0) > 0 ? (p.warranty_bond_status || '未退') : '无');
    case 'remark': return [row.remark, ...parties.map((p) => p.remark)].filter(Boolean);
    default: return [String(row[col] ?? '')];
  }
}

function extractProcColValuesServer(row, col) {
  return [String(row[col] ?? '').trim() || '-'];
}

async function queryFilteredContracts(query = {}) {
  await autoRefreshExpiredContractStatuses(false);
  const rows = await dbAll('SELECT * FROM contracts');
  const hydrated = await hydrateContractRowsBatch(rows);

  if (query.mode === 'all') {
    return hydrated.sort((a, b) => String(a.seq_no).localeCompare(String(b.seq_no), 'zh-CN', { numeric: true }));
  }

  const noKw = String(query.no || '').trim().toLowerCase();
  const cpKw = String(query.counterparty || '').trim().toLowerCase();
  const year = String(query.year || '').trim();
  const type = String(query.type || '').trim();
  const status = String(query.status || '').trim();
  const dateField = ['sign_date', 'start_date', 'expiry_date'].includes(query.date_field) ? query.date_field : 'sign_date';
  const dateFrom = normalizeSmartDate(query.date_from);
  const dateTo = normalizeSmartDate(query.date_to);

  let colFilters = {};
  if (query.col_filters) {
    try {
      colFilters = typeof query.col_filters === 'string' ? JSON.parse(query.col_filters) : query.col_filters;
    } catch (e) {
      colFilters = {};
    }
  }

  let list = hydrated.filter((c) => {
    if (noKw) {
      const hitNo = String(c.contract_no || '').toLowerCase().includes(noKw) ||
                    String(c.contract_name || '').toLowerCase().includes(noKw) ||
                    String(c.seq_no || '').toLowerCase().includes(noKw) ||
                    String(c.remark || '').toLowerCase().includes(noKw);
      if (!hitNo) return false;
    }
    if (cpKw) {
      const hitCp = c.counterparties.some((cp) =>
        String(cp.company_name || '').toLowerCase().includes(cpKw) ||
        String(cp.summary || '').toLowerCase().includes(cpKw) ||
        String(cp.contact_person || '').toLowerCase().includes(cpKw) ||
        String(cp.bank_name || '').toLowerCase().includes(cpKw) ||
        String(cp.remark || '').toLowerCase().includes(cpKw)
      );
      if (!hitCp) return false;
    }
    if (year) {
      const recYear = extractYearFromRecord(c.sign_date, c.contract_no, c.created_at);
      if (recYear !== year) return false;
    }
    if (type && c.contract_type !== type) return false;
    if (status && c.status !== status) return false;
    if (dateFrom && (!c[dateField] || c[dateField] < dateFrom)) return false;
    if (dateTo && (!c[dateField] || c[dateField] > dateTo)) return false;

    for (const [col, filterVal] of Object.entries(colFilters || {})) {
      if (!filterVal) continue;
      const vals = extractContractColValuesServer(c, col);
      const matched = vals.some((v) => v === filterVal || String(v).toLowerCase().includes(String(filterVal).toLowerCase()));
      if (!matched) return false;
    }

    return true;
  });

  const colSortBy = String(query.col_sort_by || '').trim();
  const colSortDir = query.col_sort_dir === 'desc' ? -1 : 1;

  if (colSortBy) {
    list.sort((a, b) => {
      const va = (extractContractColValuesServer(a, colSortBy).at(0) || '');
      const vb = (extractContractColValuesServer(b, colSortBy).at(0) || '');
      return String(va).localeCompare(String(vb), 'zh-CN', { numeric: true }) * colSortDir;
    });
  } else {
    const sortBy = query.sort_by || 'seq_no';
    const sortOrder = query.sort_order === 'desc' ? -1 : 1;
    list.sort((a, b) => {
      if (sortBy === 'amount') {
        const sumA = a.counterparties.reduce((s, x) => s + Number(x.amount || 0), 0);
        const sumB = b.counterparties.reduce((s, x) => s + Number(x.amount || 0), 0);
        return (sumA - sumB) * sortOrder;
      }
      const va = String(a[sortBy] || '');
      const vb = String(b[sortBy] || '');
      return va.localeCompare(vb, 'zh-CN', { numeric: true }) * sortOrder;
    });
  }

  return list;
}

async function queryFilteredProcurements(query = {}) {
  const rows = await dbAll('SELECT * FROM procurements');
  const hydrated = await hydrateProcurementRowsBatch(rows);

  if (query.mode === 'all') {
    return hydrated.sort((a, b) => String(a.seq_no).localeCompare(String(b.seq_no), 'zh-CN', { numeric: true }));
  }

  const kw = String(query.kw || '').trim().toLowerCase();
  const year = String(query.year || '').trim();
  const type = String(query.type || '').trim();
  const dept = String(query.dept || '').trim().toLowerCase();
  const hasContract = String(query.has_contract || '').trim();

  let colFilters = {};
  if (query.col_filters) {
    try {
      colFilters = typeof query.col_filters === 'string' ? JSON.parse(query.col_filters) : query.col_filters;
    } catch (e) {
      colFilters = {};
    }
  }

  let list = hydrated.filter((p) => {
    if (kw) {
      const hit = [p.seq_no, p.procurement_no, p.project_name, p.supplier_name, p.budget_subject, p.remark, p.cost_department]
        .some((f) => String(f || '').toLowerCase().includes(kw));
      if (!hit) return false;
    }
    if (year) {
      const recYear = extractYearFromRecord(p.approval_date, p.procurement_no, p.created_at);
      if (recYear !== year) return false;
    }
    if (type && p.project_type !== type) return false;
    if (dept && !String(p.cost_department || '').toLowerCase().includes(dept)) return false;
    if (hasContract && p.has_contract !== hasContract) return false;

    for (const [col, filterVal] of Object.entries(colFilters || {})) {
      if (!filterVal) continue;
      const vals = extractProcColValuesServer(p, col);
      const matched = vals.some((v) => v === filterVal || String(v).toLowerCase().includes(String(filterVal).toLowerCase()));
      if (!matched) return false;
    }

    return true;
  });

  const colSortBy = String(query.col_sort_by || '').trim();
  const colSortDir = query.col_sort_dir === 'desc' ? -1 : 1;

  if (colSortBy) {
    list.sort((a, b) => {
      const va = (extractProcColValuesServer(a, colSortBy).at(0) || '');
      const vb = (extractProcColValuesServer(b, colSortBy).at(0) || '');
      return String(va).localeCompare(String(vb), 'zh-CN', { numeric: true }) * colSortDir;
    });
  } else {
    const sortOrder = query.sort_order === 'desc' ? -1 : 1;
    list.sort((a, b) => String(a.seq_no).localeCompare(String(b.seq_no), 'zh-CN', { numeric: true }) * sortOrder);
  }
  return list;
}

// ==================== 8. Excel 专业样式导出引擎与路由 ====================
const BORDER_THIN = {
  top: { style: 'thin', color: { rgb: 'CBD5E1' } },
  bottom: { style: 'thin', color: { rgb: 'CBD5E1' } },
  left: { style: 'thin', color: { rgb: 'CBD5E1' } },
  right: { style: 'thin', color: { rgb: 'CBD5E1' } }
};

function makeCellStyle({ bold = false, sz = 10, color = '1E293B', fill = null, alignH = 'center', alignV = 'center', wrap = true, numFmt = null, underline = false } = {}) {
  const st = {
    font: { name: '微软雅黑', sz, bold, color: { rgb: color }, underline },
    alignment: { horizontal: alignH, vertical: alignV, wrapText: wrap },
    border: BORDER_THIN
  };
  if (fill) st.fill = { patternType: 'solid', fgColor: { rgb: fill } };
  if (numFmt) st.numFmt = numFmt;
  return st;
}

function buildContractWorksheet(contractsList) {
  const headers = [
    '序号', '合同编号', '合同名称', '合同类型', '我方签约主体', '签订日期', '履约开始日', '合同到期日', '合同状态',
    '履约摘要', '对方单位名称', '统一社会信用代码', '联系人', '联系电话', '收款账户名称', '收款银行账号', '开户银行', '开户行号',
    '含税金额(元)', '不含税价(元)', '税率', '发票类型', '币种',
    '履约保证金(元)', '保证金状态', '保证金应退日期', '质保金(元)', '质保金状态', '质保金到期日期',
    '备注', '主合同扫描件', '关联采购立项', '其他相关资料'
  ];

  const aoa = [
    ['企业合同管理台账'],
    headers
  ];
  const merges = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: headers.length - 1 } }
  ];

  const leftMergeCols = Array.from({ length: 9 }, (_, idx) => idx);
  const rightMergeCols = Array.from({ length: 3 }, (_, idx) => idx + 30);

  let currentRow = 2;
  const rowMeta = [];

  contractsList.forEach((c, cIdx) => {
    const parties = c.counterparties && c.counterparties.length > 0 ? c.counterparties : [{}];
    const span = parties.length;
    const startRow = currentRow;
    const endRow = currentRow + span - 1;
    const isZebra = cIdx % 2 === 1;

    if (span > 1) {
      for (const colIdx of [...leftMergeCols, ...rightMergeCols]) {
        merges.push({ s: { r: startRow, c: colIdx }, e: { r: endRow, c: colIdx } });
      }
    }

    const scanRel = c.attachment_path ? `uploads/${c.attachment_path}`.replace(/\\/g, '/') : '';
    let procFolderRel = '';
    if (c.linked_procurement) {
      if (c.linked_procurement.files && c.linked_procurement.files.length > 0) {
        const firstProcFile = c.linked_procurement.files.at(0);
        procFolderRel = path.posix.dirname(`uploads/${firstProcFile.file_path}`.replace(/\\/g, '/'));
      } else {
        procFolderRel = `uploads/procurement/${buildProcFolderName(c.linked_procurement.seq_no, c.linked_procurement.procurement_no, c.linked_procurement.project_name)}`;
      }
    }
    let relFolderRel = '';
    if (c.related_files && c.related_files.length > 0) {
      const firstRelFile = c.related_files.at(0);
      relFolderRel = path.posix.dirname(`uploads/${firstRelFile.file_path}`.replace(/\\/g, '/'));
    }

    const renewalTag = Number(c.need_renewal) === 1 ? ` [${getContractRenewalTagLabel(c)}]` : '';
    const expiryCellText = c.expiry_date ? `${c.expiry_date}${renewalTag}` : '';

    parties.forEach((cp) => {
      const remarkCombined = [cp.remark, c.remark].filter(Boolean).join('\n');
      const rowArr = [
        c.seq_no || '',
        c.contract_no || '',
        c.contract_name || '',
        c.contract_type || '',
        c.our_entity || '',
        c.sign_date || '',
        c.start_date || '',
        expiryCellText,
        c.status || '',
        cp.summary || '',
        cp.company_name || '',
        cp.credit_code || '',
        cp.contact_person || '',
        cp.contact_phone || '',
        cp.bank_account_name || '',
        cp.bank_account_no || '',
        cp.bank_name || '',
        cp.bank_code || '',
        Number(cp.amount || 0),
        Number(cp.amount_excl_tax || 0),
        formatSmartTaxRate(cp.tax_rate) || '',
        cp.invoice_type || '',
        cp.currency || 'CNY',
        Number(cp.perf_bond_amount || 0),
        cp.perf_bond_status || '无',
        cp.perf_bond_return_date || '',
        Number(cp.warranty_bond_amount || 0),
        cp.warranty_bond_status || '无',
        cp.warranty_bond_expiry_date || '',
        remarkCombined,
        scanRel ? '打开主合同扫描件' : '未上传',
        c.linked_procurement ? `${c.linked_procurement.procurement_no} (打开立项文件夹)` : '未关联',
        c.related_files && c.related_files.length > 0 ? `打开其他资料文件夹(${c.related_files.length}份)` : '无'
      ];
      aoa.push(rowArr);
      rowMeta.push({
        isZebra,
        scanRel,
        procFolderRel,
        procNoText: c.linked_procurement ? `${c.linked_procurement.procurement_no} (打开立项文件夹)` : '',
        relFolderRel,
        relText: c.related_files && c.related_files.length > 0 ? `打开其他资料文件夹(${c.related_files.length}份)` : ''
      });
      currentRow++;
    });
  });

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!merges'] = merges;
  ws['!cols'] = [
    { wch: 11 }, { wch: 19 }, { wch: 26 }, { wch: 10 }, { wch: 16 }, { wch: 12 }, { wch: 12 }, { wch: 22 }, { wch: 10 },
    { wch: 28 }, { wch: 24 }, { wch: 21 }, { wch: 10 }, { wch: 14 }, { wch: 22 }, { wch: 23 }, { wch: 22 }, { wch: 16 },
    { wch: 15 }, { wch: 15 }, { wch: 12 }, { wch: 16 }, { wch: 8 },
    { wch: 15 }, { wch: 11 }, { wch: 14 }, { wch: 15 }, { wch: 11 }, { wch: 14 },
    { wch: 22 }, { wch: 18 }, { wch: 26 }, { wch: 24 }
  ];

  const rowsHeights = [{ hpt: 34 }, { hpt: 28 }];
  for (let i = 2; i < aoa.length; i++) {
    const rowData = aoa.at(i) || [];
    const summaryText = String(rowData.at(9) || '');
    const remarkText = String(rowData.at(29) || '');
    const lines = Math.max(
      1,
      summaryText.split('\n').length,
      Math.ceil(summaryText.length / 18),
      remarkText.split('\n').length
    );
    rowsHeights.push({ hpt: Math.min(120, Math.max(24, lines * 16 + 8)) });
  }
  ws['!rows'] = rowsHeights;

  for (let c = 0; c < headers.length; c++) {
    const titleRef = XLSX.utils.encode_cell({ r: 0, c });
    if (!ws[titleRef]) ws[titleRef] = { t: 's', v: '' };
    ws[titleRef].s = makeCellStyle({ bold: true, sz: 15, color: 'FFFFFF', fill: '1E3A8A' });

    const headRef = XLSX.utils.encode_cell({ r: 1, c });
    if (!ws[headRef]) ws[headRef] = { t: 's', v: headers.at(c) };
    ws[headRef].s = makeCellStyle({ bold: true, sz: 10, color: '1E293B', fill: 'E2E8F0' });
  }

  const leftAlignCols = new Set(Array.of(2, 9, 10, 14, 16, 29));
  const moneyCols = new Set(Array.of(18, 19, 23, 26));

  for (let r = 2; r < aoa.length; r++) {
    const meta = rowMeta.at(r - 2);
    const bg = meta.isZebra ? 'F8FAFC' : 'FFFFFF';

    for (let c = 0; c < headers.length; c++) {
      const ref = XLSX.utils.encode_cell({ r, c });
      if (!ws[ref]) ws[ref] = { t: 's', v: '' };

      if (c === 30 && meta.scanRel) {
        ws[ref] = {
          t: 's',
          f: `HYPERLINK("${meta.scanRel}","打开主合同扫描件")`,
          v: '打开主合同扫描件',
          s: makeCellStyle({ color: '2563EB', fill: bg, underline: true })
        };
        continue;
      }
      if (c === 31 && meta.procFolderRel) {
        ws[ref] = {
          t: 's',
          f: `HYPERLINK("${meta.procFolderRel}","${meta.procNoText}")`,
          v: meta.procNoText,
          s: makeCellStyle({ color: '7C3AED', fill: bg, underline: true })
        };
        continue;
      }
      if (c === 32 && meta.relFolderRel) {
        ws[ref] = {
          t: 's',
          f: `HYPERLINK("${meta.relFolderRel}","${meta.relText}")`,
          v: meta.relText,
          s: makeCellStyle({ color: '0284C7', fill: bg, underline: true })
        };
        continue;
      }

      if (moneyCols.has(c)) {
        ws[ref].t = 'n';
        ws[ref].s = makeCellStyle({ fill: bg, alignH: 'right', numFmt: '#,##0.00' });
      } else {
        ws[ref].s = makeCellStyle({
          fill: bg,
          alignH: leftAlignCols.has(c) ? 'left' : 'center'
        });
      }
    }
  }

  return ws;
}

function buildProcurementWorksheet(procList) {
  const headers = [
    '序号', '采购立项编号', '采购项目名称', '立项类型', '费用承担部门',
    '预算金额(元)', '预算科目', '采购类型', '采购方式',
    '立项批复日期', '采购决策日期', '采购完成日期', '成交供应商', '成交金额(元)',
    '是否签合同', '对应合同编号', '备注', '立项相关资料'
  ];

  const aoa = [
    ['企业采购项目立项台账'],
    headers
  ];

  const rowMeta = [];
  procList.forEach((p, idx) => {
    let procFolderRel = '';
    if (p.files && p.files.length > 0) {
      const firstFile = p.files.at(0);
      procFolderRel = path.posix.dirname(`uploads/${firstFile.file_path}`.replace(/\\/g, '/'));
    }
    const contractScanRel = p.linked_contract?.attachment_path
      ? `uploads/${p.linked_contract.attachment_path}`.replace(/\\/g, '/')
      : '';
    const contractNoText = p.linked_contract?.contract_no || p.contract_no_manual || '';

    aoa.push([
      p.seq_no || '',
      p.procurement_no || '',
      p.project_name || '',
      p.project_type || '',
      p.cost_department || '',
      Number(p.budget_amount || 0),
      p.budget_subject || '',
      p.procurement_type || '',
      p.procurement_method || '',
      p.approval_date || '',
      p.decision_date || '',
      p.completion_date || '',
      p.supplier_name || '',
      Number(p.deal_amount || 0),
      p.has_contract || '否',
      contractNoText,
      p.remark || '',
      procFolderRel ? `打开立项资料文件夹(${p.files.length}份)` : '未上传'
    ]);

    rowMeta.push({
      isZebra: idx % 2 === 1,
      procFolderRel,
      procFolderText: procFolderRel ? `打开立项资料文件夹(${p.files.length}份)` : '',
      contractScanRel,
      contractNoText
    });
  });

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: headers.length - 1 } }];
  ws['!cols'] = [
    { wch: 11 }, { wch: 19 }, { wch: 28 }, { wch: 14 }, { wch: 16 },
    { wch: 15 }, { wch: 18 }, { wch: 15 }, { wch: 15 },
    { wch: 13 }, { wch: 13 }, { wch: 13 }, { wch: 24 }, { wch: 15 },
    { wch: 11 }, { wch: 20 }, { wch: 22 }, { wch: 25 }
  ];

  const rowsHeights = [{ hpt: 34 }, { hpt: 28 }];
  for (let i = 2; i < aoa.length; i++) rowsHeights.push({ hpt: 24 });
  ws['!rows'] = rowsHeights;

  for (let c = 0; c < headers.length; c++) {
    const titleRef = XLSX.utils.encode_cell({ r: 0, c });
    if (!ws[titleRef]) ws[titleRef] = { t: 's', v: '' };
    ws[titleRef].s = makeCellStyle({ bold: true, sz: 15, color: 'FFFFFF', fill: '4C1D95' });

    const headRef = XLSX.utils.encode_cell({ r: 1, c });
    if (!ws[headRef]) ws[headRef] = { t: 's', v: headers.at(c) };
    ws[headRef].s = makeCellStyle({ bold: true, sz: 10, color: '1E293B', fill: 'EDE9FE' });
  }

  const procLeftAlignCols = new Set(Array.of(2, 12, 16));

  for (let r = 2; r < aoa.length; r++) {
    const meta = rowMeta.at(r - 2);
    const bg = meta.isZebra ? 'F8FAFC' : 'FFFFFF';
    for (let c = 0; c < headers.length; c++) {
      const ref = XLSX.utils.encode_cell({ r, c });
      if (!ws[ref]) ws[ref] = { t: 's', v: '' };

      if (c === 15 && meta.contractScanRel && meta.contractNoText) {
        ws[ref] = {
          t: 's',
          f: `HYPERLINK("${meta.contractScanRel}","${meta.contractNoText}")`,
          v: meta.contractNoText,
          s: makeCellStyle({ color: '2563EB', fill: bg, underline: true })
        };
        continue;
      }
      if (c === 17 && meta.procFolderRel) {
        ws[ref] = {
          t: 's',
          f: `HYPERLINK("${meta.procFolderRel}","${meta.procFolderText}")`,
          v: meta.procFolderText,
          s: makeCellStyle({ color: '7C3AED', fill: bg, underline: true })
        };
        continue;
      }

      if (c === 5 || c === 13) {
        ws[ref].t = 'n';
        ws[ref].s = makeCellStyle({ fill: bg, alignH: 'right', numFmt: '#,##0.00' });
      } else {
        ws[ref].s = makeCellStyle({
          fill: bg,
          alignH: procLeftAlignCols.has(c) ? 'left' : 'center'
        });
      }
    }
  }

  return ws;
}

app.get('/api/export/excel', async (req, res) => {
  try {
    const list = await queryFilteredContracts(req.query);
    const wb = XLSX.utils.book_new();
    const ws = buildContractWorksheet(list);
    XLSX.utils.book_append_sheet(wb, ws, '合同台账');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(`企业合同台账_${getLocalTodayStr()}.xlsx`)}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
    if (typeof global.gc === 'function') setImmediate(() => { try { global.gc(); } catch (e) {} });
  } catch (err) {
    res.status(500).send('导出失败: ' + err.message);
  }
});

app.get('/api/procurements/export', async (req, res) => {
  try {
    const list = await queryFilteredProcurements(req.query);
    const wb = XLSX.utils.book_new();
    const ws = buildProcurementWorksheet(list);
    XLSX.utils.book_append_sheet(wb, ws, '采购项目台账');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(`企业采购立项台账_${getLocalTodayStr()}.xlsx`)}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
    if (typeof global.gc === 'function') setImmediate(() => { try { global.gc(); } catch (e) {} });
  } catch (err) {
    res.status(500).send('导出失败: ' + err.message);
  }
});

app.get('/api/export/combined', async (req, res) => {
  try {
    const contractsList = await queryFilteredContracts({ mode: 'all' });
    const procList = await queryFilteredProcurements({ mode: 'all' });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, buildContractWorksheet(contractsList), '合同台账');
    XLSX.utils.book_append_sheet(wb, buildProcurementWorksheet(procList), '采购项目台账');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(`企业合同与采购项目总台账_${getLocalTodayStr()}.xlsx`)}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
    if (typeof global.gc === 'function') setImmediate(() => { try { global.gc(); } catch (e) {} });
  } catch (err) {
    res.status(500).send('导出失败: ' + err.message);
  }
});

// ==================== 9. 合同 CRUD 与附件、调序、续期状态管理 API ====================
app.get('/api/contracts', async (req, res) => {
  try {
    const data = await queryFilteredContracts(req.query);
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/api/contracts/:id', async (req, res) => {
  const row = await dbGet('SELECT * FROM contracts WHERE id = ?', [req.params.id]);
  if (!row) return res.status(404).json({ success: false, message: '合同不存在' });
  res.json({ success: true, data: await hydrateContractRow(row) });
});

const contractUploadMiddleware = upload.fields([
  { name: 'attachment', maxCount: 1 },
  { name: 'related_files', maxCount: 30 }
]);

async function storeContractUploadedFiles(contractId, filesObj) {
  const row = await dbGet('SELECT * FROM contracts WHERE id = ?', [contractId]);
  if (!row) return;
  const baseName = buildContractFolderBase(row.seq_no || 'TEMP', row.contract_no, row.contract_name);

  if (filesObj?.attachment && filesObj.attachment.length > 0) {
    const f = filesObj.attachment.at(0);
    if (row.attachment_path) safeUnlink(path.join(uploadDir, row.attachment_path));
    const ext = path.extname(decodeFilename(f.originalname)) || '.pdf';
    const newRel = `${baseName}${ext}`;
    safeMoveFile(f.path, path.join(uploadDir, newRel));
    await dbRun('UPDATE contracts SET attachment_path = ? WHERE id = ?', [newRel, contractId]);
  }

  if (filesObj?.related_files?.length > 0) {
    const folderRel = `related/${baseName}_其他合同附件`;
    const folderAbs = path.join(uploadDir, folderRel);
    if (!fs.existsSync(folderAbs)) fs.mkdirSync(folderAbs, { recursive: true });

    for (const rf of filesObj.related_files) {
      const origName = sanitizeFilePart(decodeFilename(rf.originalname));
      let destName = origName;
      if (fs.existsSync(path.join(folderAbs, destName))) {
        const ext = path.extname(origName);
        const stem = path.basename(origName, ext);
        destName = `${stem}_${Date.now().toString().slice(-4)}${ext}`;
      }
      const relPath = `${folderRel}/${destName}`;
      safeMoveFile(rf.path, path.join(uploadDir, relPath));
      await dbRun(
        'INSERT INTO contract_related_files (contract_id, file_path, file_original_name) VALUES (?, ?, ?)',
        [contractId, relPath, origName]
      );
    }
  }
}

/**
 * 双向同步合同与采购立项关联：
 * 当解绑或改绑时，仅清空原立项的 contract_id 与自动带入的合同号，保留原立项的 has_contract（是否签合同）状态不变！
 */
async function syncBidirectionalContractProcurement(contractId, contractNo, newProcId) {
  await dbRun(
    "UPDATE procurements SET contract_id = NULL, contract_no_manual = '' WHERE contract_id = ? AND id != ?",
    [contractId, newProcId || 0]
  );
  if (newProcId) {
    await dbRun('UPDATE contracts SET procurement_id = NULL WHERE procurement_id = ? AND id != ?', [newProcId, contractId]);
    await dbRun(
      "UPDATE procurements SET contract_id = ?, has_contract = '是', contract_no_manual = ? WHERE id = ?",
      [contractId, contractNo, newProcId]
    );
  }
}

app.post('/api/contracts', contractUploadMiddleware, async (req, res) => {
  try {
    const b = req.body;
    const contractNo = String(b.contract_no || '').trim();
    const contractName = String(b.contract_name || '').trim();
    if (!contractNo || !contractName) {
      cleanupReqTempFiles(req);
      return res.status(400).json({ success: false, message: '合同编号与合同名称不能为空' });
    }

    const signDate = normalizeSmartDate(b.sign_date);
    const startDate = normalizeSmartDate(b.start_date);
    const expiryDate = normalizeSmartDate(b.expiry_date);
    const counterparties = normalizeCounterpartiesArray(b.counterparties_json);
    const procId = b.procurement_id ? Number(b.procurement_id) : null;

    let status = String(b.status || '生效中').trim();
    const today = getLocalTodayStr();
    const { activeLabel, expiredLabel } = await getDynamicStatusPairFromPresets();
    if (expiryDate && expiryDate < today && /生效|履行|执行|正常|进行/.test(status)) {
      status = expiredLabel;
    } else if (expiryDate && expiryDate >= today && /到期|过期|期满|超期|逾期/.test(status)) {
      status = activeLabel;
    }

    const needRenewal = Number(b.need_renewal) === 1 ? 1 : 0;
    const renewalStatus = needRenewal
      ? (b.renewal_status === '已续期/另签' ? '已续期/另签' : '待续期/另签')
      : '无';

    const insertRes = await dbRun(
      `INSERT INTO contracts (
        contract_no, contract_name, contract_type, our_entity,
        sign_date, start_date, expiry_date, status,
        need_renewal, renewal_status,
        procurement_id, remark, counterparties_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        contractNo,
        contractName,
        b.contract_type || '采购',
        b.our_entity || 'ABC公司',
        signDate,
        startDate,
        expiryDate,
        status,
        needRenewal,
        renewalStatus,
        procId,
        String(b.remark || '').trim(),
        JSON.stringify(counterparties)
      ]
    );

    const newId = insertRes.lastID;
    await syncBidirectionalContractProcurement(newId, contractNo, procId);
    await storeContractUploadedFiles(newId, req.files);
    await recomputeAllContractSeqAndFiles();

    res.json({ success: true, id: newId });
  } catch (err) {
    cleanupReqTempFiles(req);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.put('/api/contracts/:id', contractUploadMiddleware, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await dbGet('SELECT * FROM contracts WHERE id = ?', [id]);
    if (!existing) {
      cleanupReqTempFiles(req);
      return res.status(404).json({ success: false, message: '合同不存在' });
    }

    const b = req.body;
    const contractNo = String(b.contract_no || '').trim();
    const contractName = String(b.contract_name || '').trim();
    if (!contractNo || !contractName) {
      cleanupReqTempFiles(req);
      return res.status(400).json({ success: false, message: '合同编号与合同名称不能为空' });
    }

    const signDate = normalizeSmartDate(b.sign_date);
    const startDate = normalizeSmartDate(b.start_date);
    const expiryDate = normalizeSmartDate(b.expiry_date);
    const counterparties = normalizeCounterpartiesArray(b.counterparties_json);
    const procId = b.procurement_id ? Number(b.procurement_id) : null;

    let status = String(b.status || existing.status).trim();
    const today = getLocalTodayStr();
    const { activeLabel, expiredLabel } = await getDynamicStatusPairFromPresets();
    if (expiryDate && expiryDate < today && /生效|履行|执行|正常|进行/.test(status)) {
      status = expiredLabel;
    } else if (expiryDate && expiryDate >= today && /到期|过期|期满|超期|逾期/.test(status)) {
      status = activeLabel;
    }

    const needRenewal = b.need_renewal !== undefined ? (Number(b.need_renewal) === 1 ? 1 : 0) : Number(existing.need_renewal || 0);
    const renewalStatus = needRenewal
      ? (b.renewal_status === '已续期/另签' ? '已续期/另签' : '待续期/另签')
      : '无';

    await dbRun(
      `UPDATE contracts SET
        contract_no = ?, contract_name = ?, contract_type = ?, our_entity = ?,
        sign_date = ?, start_date = ?, expiry_date = ?, status = ?,
        need_renewal = ?, renewal_status = ?,
        procurement_id = ?, remark = ?, counterparties_json = ?
       WHERE id = ?`,
      [
        contractNo,
        contractName,
        b.contract_type || '采购',
        b.our_entity || 'ABC公司',
        signDate,
        startDate,
        expiryDate,
        status,
        needRenewal,
        renewalStatus,
        procId,
        String(b.remark ?? existing.remark ?? '').trim(),
        JSON.stringify(counterparties),
        id
      ]
    );

    await syncBidirectionalContractProcurement(id, contractNo, procId);
    await storeContractUploadedFiles(id, req.files);
    await recomputeAllContractSeqAndFiles();

    res.json({ success: true, id });
  } catch (err) {
    cleanupReqTempFiles(req);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/contracts/:id/reorder', async (req, res) => {
  try {
    const id = Number(req.params.id);
    await reorderEntitySequence('contracts', id, req.body.target_seq);
    const updated = await dbGet('SELECT seq_no FROM contracts WHERE id = ?', [id]);
    res.json({ success: true, seq_no: updated?.seq_no });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/contracts/:id/renewal', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const row = await dbGet('SELECT * FROM contracts WHERE id = ?', [id]);
    if (!row) return res.status(404).json({ success: false, message: '合同不存在' });

    const needRenewal = req.body.need_renewal !== undefined ? (Number(req.body.need_renewal) === 1 ? 1 : 0) : Number(row.need_renewal || 0);
    const renewalStatus = needRenewal
      ? (req.body.renewal_status === '已续期/另签' ? '已续期/另签' : '待续期/另签')
      : '无';

    await dbRun('UPDATE contracts SET need_renewal = ?, renewal_status = ? WHERE id = ?', [needRenewal, renewalStatus, id]);
    res.json({ success: true, need_renewal: needRenewal, renewal_status: renewalStatus });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.delete('/api/contracts/:id', async (req, res) => {
  const id = Number(req.params.id);
  const row = await dbGet('SELECT * FROM contracts WHERE id = ?', [id]);
  if (!row) return res.status(404).json({ success: false, message: '合同不存在' });

  if (row.attachment_path) safeUnlink(path.join(uploadDir, row.attachment_path));
  const relFiles = await dbAll('SELECT * FROM contract_related_files WHERE contract_id = ?', [id]);
  const dirs = new Set();
  for (const rf of relFiles) {
    const abs = path.join(uploadDir, rf.file_path);
    dirs.add(path.dirname(abs));
    safeUnlink(abs);
  }
  dirs.forEach((d) => safeRmdirIfEmpty(d));

  await dbRun("UPDATE procurements SET contract_id = NULL, contract_no_manual = '' WHERE contract_id = ?", [id]);
  await dbRun('DELETE FROM contract_related_files WHERE contract_id = ?', [id]);
  await dbRun('DELETE FROM contracts WHERE id = ?', [id]);
  await recomputeAllContractSeqAndFiles();

  res.json({ success: true });
});

app.post('/api/contracts/:id/attachment', upload.single('attachment'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!req.file) return res.status(400).json({ success: false, message: '未选择文件' });
    await storeContractUploadedFiles(id, { attachment: [req.file] });
    const updated = await dbGet('SELECT attachment_path FROM contracts WHERE id = ?', [id]);
    res.json({ success: true, attachment_path: updated.attachment_path });
  } catch (err) {
    cleanupReqTempFiles(req);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/contracts/:id/related-files', upload.array('related_files', 30), async (req, res) => {
  try {
    const id = Number(req.params.id);
    await storeContractUploadedFiles(id, { related_files: req.files || [] });
    const list = await dbAll('SELECT * FROM contract_related_files WHERE contract_id = ? ORDER BY id ASC', [id]);
    res.json({ success: true, related_files: list });
  } catch (err) {
    cleanupReqTempFiles(req);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.delete('/api/contracts/:id/related-files/:fileId', async (req, res) => {
  const rf = await dbGet('SELECT * FROM contract_related_files WHERE id = ? AND contract_id = ?', [req.params.fileId, req.params.id]);
  if (rf) {
    const abs = path.join(uploadDir, rf.file_path);
    safeUnlink(abs);
    safeRmdirIfEmpty(path.dirname(abs));
    await dbRun('DELETE FROM contract_related_files WHERE id = ?', [rf.id]);
  }
  res.json({ success: true });
});

/**
 * 合同侧解除立项绑定：保留立项原有的 has_contract 状态不变，仅清空关联 ID 与同步合同号
 */
app.post('/api/contracts/:id/unbind-procurement', async (req, res) => {
  const id = Number(req.params.id);
  const row = await dbGet('SELECT * FROM contracts WHERE id = ?', [id]);
  if (row && row.procurement_id) {
    await dbRun("UPDATE procurements SET contract_id = NULL, contract_no_manual = '' WHERE id = ?", [row.procurement_id]);
  }
  await dbRun('UPDATE contracts SET procurement_id = NULL WHERE id = ?', [id]);
  await dbRun("UPDATE procurements SET contract_id = NULL, contract_no_manual = '' WHERE contract_id = ?", [id]);
  res.json({ success: true });
});

// ==================== 10. 采购立项 CRUD 与资料、调序管理 API ====================
app.get('/api/procurements', async (req, res) => {
  try {
    const data = await queryFilteredProcurements(req.query);
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get('/api/procurements/:id', async (req, res) => {
  const row = await dbGet('SELECT * FROM procurements WHERE id = ?', [req.params.id]);
  if (!row) return res.status(404).json({ success: false, message: '采购立项不存在' });
  res.json({ success: true, data: await hydrateProcurementRow(row) });
});

async function storeProcurementUploadedFiles(procId, filesArr) {
  if (!filesArr || filesArr.length === 0) return;
  const row = await dbGet('SELECT * FROM procurements WHERE id = ?', [procId]);
  if (!row) return;
  const folderName = buildProcFolderName(row.seq_no || 'TEMP', row.procurement_no, row.project_name);
  const folderRel = `procurement/${folderName}`;
  const folderAbs = path.join(uploadDir, folderRel);
  if (!fs.existsSync(folderAbs)) fs.mkdirSync(folderAbs, { recursive: true });

  for (const f of filesArr) {
    const origName = sanitizeFilePart(decodeFilename(f.originalname));
    let destName = origName;
    if (fs.existsSync(path.join(folderAbs, destName))) {
      const ext = path.extname(origName);
      const stem = path.basename(origName, ext);
      destName = `${stem}_${Date.now().toString().slice(-4)}${ext}`;
    }
    const relPath = `${folderRel}/${destName}`;
    safeMoveFile(f.path, path.join(uploadDir, relPath));
    await dbRun(
      'INSERT INTO procurement_files (procurement_id, file_path, file_original_name) VALUES (?, ?, ?)',
      [procId, relPath, origName]
    );
  }
}

app.post('/api/procurements', upload.array('procurement_files', 30), async (req, res) => {
  try {
    const b = req.body;
    const procNo = String(b.procurement_no || '').trim();
    const projName = String(b.project_name || '').trim();
    if (!procNo || !projName) {
      cleanupReqTempFiles(req);
      return res.status(400).json({ success: false, message: '立项编号与项目名称不能为空' });
    }

    const contractId = b.contract_id ? Number(b.contract_id) : null;
    const hasContract = contractId ? '是' : (b.has_contract || '否');

    const insertRes = await dbRun(
      `INSERT INTO procurements (
        procurement_no, project_name, project_type, cost_department,
        budget_amount, budget_subject, procurement_type, procurement_method,
        approval_date, decision_date, completion_date, supplier_name,
        deal_amount, has_contract, contract_id, contract_no_manual, remark
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        procNo,
        projName,
        b.project_type || '服务类项目',
        b.cost_department || '',
        Number(b.budget_amount || 0),
        b.budget_subject || '',
        b.procurement_type || '小额零星采购',
        b.procurement_method || '',
        normalizeSmartDate(b.approval_date),
        normalizeSmartDate(b.decision_date),
        normalizeSmartDate(b.completion_date),
        b.supplier_name || '',
        Number(b.deal_amount || 0),
        hasContract,
        contractId,
        b.contract_no_manual || '',
        b.remark || ''
      ]
    );

    const newId = insertRes.lastID;
    if (contractId) {
      await dbRun('UPDATE contracts SET procurement_id = ? WHERE id = ?', [newId, contractId]);
    }
    await storeProcurementUploadedFiles(newId, req.files || []);
    await recomputeAllProcurementSeqAndFiles();

    res.json({ success: true, id: newId });
  } catch (err) {
    cleanupReqTempFiles(req);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.put('/api/procurements/:id', upload.array('procurement_files', 30), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await dbGet('SELECT * FROM procurements WHERE id = ?', [id]);
    if (!existing) {
      cleanupReqTempFiles(req);
      return res.status(404).json({ success: false, message: '采购立项不存在' });
    }

    const b = req.body;
    const procNo = String(b.procurement_no || '').trim();
    const projName = String(b.project_name || '').trim();
    if (!procNo || !projName) {
      cleanupReqTempFiles(req);
      return res.status(400).json({ success: false, message: '立项编号与项目名称不能为空' });
    }

    const contractId = b.contract_id ? Number(b.contract_id) : null;
    const hasContract = contractId ? '是' : (b.has_contract || '否');

    await dbRun(
      `UPDATE procurements SET
        procurement_no = ?, project_name = ?, project_type = ?, cost_department = ?,
        budget_amount = ?, budget_subject = ?, procurement_type = ?, procurement_method = ?,
        approval_date = ?, decision_date = ?, completion_date = ?, supplier_name = ?,
        deal_amount = ?, has_contract = ?, contract_id = ?, contract_no_manual = ?, remark = ?
       WHERE id = ?`,
      [
        procNo,
        projName,
        b.project_type || '服务类项目',
        b.cost_department || '',
        Number(b.budget_amount || 0),
        b.budget_subject || '',
        b.procurement_type || '小额零星采购',
        b.procurement_method || '',
        normalizeSmartDate(b.approval_date),
        normalizeSmartDate(b.decision_date),
        normalizeSmartDate(b.completion_date),
        b.supplier_name || '',
        Number(b.deal_amount || 0),
        hasContract,
        contractId,
        b.contract_no_manual || '',
        b.remark || '',
        id
      ]
    );

    await dbRun('UPDATE contracts SET procurement_id = NULL WHERE procurement_id = ? AND id != ?', [id, contractId || 0]);
    if (contractId) {
      await dbRun('UPDATE contracts SET procurement_id = ? WHERE id = ?', [id, contractId]);
    }

    await storeProcurementUploadedFiles(id, req.files || []);
    await recomputeAllProcurementSeqAndFiles();

    res.json({ success: true, id });
  } catch (err) {
    cleanupReqTempFiles(req);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/procurements/:id/reorder', async (req, res) => {
  try {
    const id = Number(req.params.id);
    await reorderEntitySequence('procurements', id, req.body.target_seq);
    const updated = await dbGet('SELECT seq_no FROM procurements WHERE id = ?', [id]);
    res.json({ success: true, seq_no: updated?.seq_no });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.delete('/api/procurements/:id', async (req, res) => {
  const id = Number(req.params.id);
  const pFiles = await dbAll('SELECT * FROM procurement_files WHERE procurement_id = ?', [id]);
  const dirs = new Set();
  for (const pf of pFiles) {
    const abs = path.join(uploadDir, pf.file_path);
    dirs.add(path.dirname(abs));
    safeUnlink(abs);
  }
  dirs.forEach((d) => safeRmdirIfEmpty(d));

  await dbRun('UPDATE contracts SET procurement_id = NULL WHERE procurement_id = ?', [id]);
  await dbRun('DELETE FROM procurement_files WHERE procurement_id = ?', [id]);
  await dbRun('DELETE FROM procurements WHERE id = ?', [id]);
  await recomputeAllProcurementSeqAndFiles();

  res.json({ success: true });
});

app.post('/api/procurements/:id/files', upload.array('procurement_files', 30), async (req, res) => {
  try {
    const id = Number(req.params.id);
    await storeProcurementUploadedFiles(id, req.files || []);
    const files = await dbAll('SELECT * FROM procurement_files WHERE procurement_id = ? ORDER BY id ASC', [id]);
    res.json({ success: true, files });
  } catch (err) {
    cleanupReqTempFiles(req);
    res.status(500).json({ success: false, message: err.message });
  }
});

app.delete('/api/procurements/:id/files/:fileId', async (req, res) => {
  const pf = await dbGet('SELECT * FROM procurement_files WHERE id = ? AND procurement_id = ?', [req.params.fileId, req.params.id]);
  if (pf) {
    const abs = path.join(uploadDir, pf.file_path);
    safeUnlink(abs);
    safeRmdirIfEmpty(path.dirname(abs));
    await dbRun('DELETE FROM procurement_files WHERE id = ?', [pf.id]);
  }
  res.json({ success: true });
});

/**
 * 采购立项侧解除合同绑定：保留立项原有的 has_contract 状态不变，仅清空关联 ID 与同步合同号
 */
app.post('/api/procurements/:id/unbind-contract', async (req, res) => {
  const id = Number(req.params.id);
  await dbRun('UPDATE contracts SET procurement_id = NULL WHERE procurement_id = ?', [id]);
  await dbRun("UPDATE procurements SET contract_id = NULL, contract_no_manual = '' WHERE id = ?", [id]);
  res.json({ success: true });
});

// ==================== 11. 服务启动与优雅退出封装 ====================
let serverInstance = null;

async function startServer(port = DEFAULT_PORT, host = HOST) {
  await initDatabase();
  return new Promise((resolve, reject) => {
    const srv = app.listen(port, host, () => {
      serverInstance = srv;
      const addr = srv.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      activeListenPort = actualPort;
      console.log(`✅ 台账服务已启动: http://127.0.0.1:${actualPort}`);
      resolve({ server: srv, port: actualPort, shutdown });
    });
    srv.on('error', reject);
  });
}

async function shutdown() {
  if (serverInstance) {
    await new Promise((r) => serverInstance.close(r));
    serverInstance = null;
  }
  if (dbClose) {
    await dbClose();
  }
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('服务启动失败:', err);
    process.exit(1);
  });
}

module.exports = { app, startServer, shutdown };
