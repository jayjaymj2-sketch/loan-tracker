/**
 * Backend สำหรับ Home Loan Tracker
 *
 * ตั้งค่า Script Properties ก่อน Deploy:
 * - FAMILY_PASS_SHA256: SHA-256 ของรหัสครอบครัว (ตัวพิมพ์เล็ก 64 ตัว)
 * - SPREADSHEET_ID: ไม่บังคับ ถ้าเป็นสคริปต์ที่ผูกกับ Google Sheet อยู่แล้ว
 *
 * ทุกการเปลี่ยนข้อมูลใช้ ScriptLock และ optimistic version เดียวกัน
 * จึงไม่มีสองเครื่องเขียนทับกันโดยไม่รู้ตัว
 */

const SHEET_NAME = 'Payments';
const VERSION_KEY = 'DATA_VERSION';
const SETTINGS_KEY = 'LOAN_SETTINGS_JSON';
// SCB MRR effective 2 Mar 2026; do not overwrite an explicitly saved assumption.
const DEFAULT_MRR = 6.575;
const MONEY_TOLERANCE = 0.05;
const BALANCE_TOLERANCE = 1.00;
const HEADERS = [
  'id', 'date', 'amount', 'interest', 'principalPaid', 'balanceAfter',
  'payer', 'locked', 'createdAt', 'updatedAt', 'source'
];

function doGet(e){
  const params = (e && e.parameter) || {};
  if(params.transport === 'bridge') return bridgePage_(params.channel);
  if(params.action !== 'list') return json_({ ok:false, error:'ไม่รู้จักคำสั่ง' });
  if(!isAuthorized_(params.pass)) return json_({ ok:false, error:'รหัสผ่านไม่ถูกต้อง' });

  const lock = LockService.getScriptLock();
  try{
    lock.waitLock(10000);
    return json_({ ok:true, payments:readPayments_(), settings:getLoanSettings_(), version:getVersion_() });
  }catch(err){
    return json_({ ok:false, error:'ระบบกำลังบันทึกข้อมูล กรุณาลองใหม่' });
  }finally{
    if(lock.hasLock()) lock.releaseLock();
  }
}

function doPost(e){
  let body;
  try{
    body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  }catch(err){
    return json_({ ok:false, error:'รูปแบบข้อมูลไม่ถูกต้อง' });
  }
  if(!isAuthorized_(body.pass)) return json_({ ok:false, error:'รหัสผ่านไม่ถูกต้อง' });

  const lock = LockService.getScriptLock();
  try{
    lock.waitLock(10000);
    const currentVersion = getVersion_();
    const expectedVersion = normalizeVersion_(body.expectedVersion);

    // A retry after a lost response must not create another payment or increment the version.
    if(body.action === 'add'){
      const retry = findExistingPayment_(body.payment, readPayments_());
      if(retry) return json_(Object.assign(retry, {version:currentVersion}));
    }
    // Client รุ่นเก่าที่ยังไม่ส่ง expectedVersion ยังใช้งานได้ แต่รุ่นใหม่จะป้องกันข้อมูลชนกันเต็มรูปแบบ
    if(expectedVersion !== null && expectedVersion !== currentVersion){
      return json_({
        ok:false,
        conflict:true,
        code:'VERSION_CONFLICT',
        version:currentVersion,
        error:'ข้อมูลถูกแก้ไขจากอีกเครื่อง กรุณาโหลดข้อมูลล่าสุดแล้วลองอีกครั้ง'
      });
    }

    let result;
    if(body.action === 'add') result = addPayment_(body.payment);
    else if(body.action === 'delete') result = deletePayment_(body.id);
    else if(body.action === 'bulkImport') result = bulkImport_(body.payments);
    else if(body.action === 'saveSettings') result = saveLoanSettings_(body.settings);
    else return json_({ ok:false, error:'ไม่รู้จักคำสั่ง' });

    if(!result.ok) return json_(result);
    const nextVersion = setVersion_(currentVersion + 1);
    result.version = nextVersion;
    return json_(result);
  }catch(err){
    return json_({ ok:false, error:'บันทึกไม่สำเร็จ: ' + err.message });
  }finally{
    if(lock.hasLock()) lock.releaseLock();
  }
}

function addPayment_(raw){
  const payment = sanitizePayment_(raw);
  if(!payment) return { ok:false, error:'ข้อมูลรายการชำระไม่ครบถ้วน' };
  const sheet = getSheet_();
  const existing = readPayments_();
  const duplicate = findExistingPayment_(payment, existing);
  if(duplicate) return duplicate;
  const validation = validatePaymentAgainstLedger_(payment, existing);
  if(!validation.ok) return validation;
  const now = new Date().toISOString();
  payment.createdAt = payment.createdAt || now;
  payment.updatedAt = now;
  sheet.appendRow(paymentToRow_(payment));
  return { ok:true, payment:payment };
}

function findExistingPayment_(raw, existing){
  if(!raw || !raw.id) return null;
  const found = existing.find(function(item){ return item.id === String(raw.id); });
  if(!found) return null;
  const payment = sanitizePayment_(raw);
  const same = payment && ['date','amount','interest','principalPaid','balanceAfter'].every(function(key){
    return found[key] === payment[key];
  });
  return same ? {ok:true, payment:found, duplicate:true} : {ok:false, code:'DUPLICATE_ID', error:'รหัสรายการนี้มีข้อมูลต่างกัน กรุณาซิงค์แล้วตรวจสอบรายการเดิม'};
}

function comparePayments_(a,b){
  return a.date.localeCompare(b.date) || b.balanceAfter-a.balanceAfter;
}

function deletePayment_(id){
  if(!id) return { ok:false, error:'ไม่พบรหัสรายการ' };
  const existing = readPayments_();
  const targetIndex = existing.findIndex(function(item){ return String(item.id) === String(id); });
  if(targetIndex < 0) return { ok:false, error:'ไม่พบรายการที่ต้องการลบ' };
  if(targetIndex !== existing.length - 1) return { ok:false, error:'ลบได้เฉพาะรายการล่าสุด เพื่อรักษาความต่อเนื่องของยอดคงเหลือ' };
  if(existing[targetIndex].locked) return { ok:false, error:'รายการจากใบเสร็จถูกล็อกไว้และไม่สามารถลบได้' };
  const sheet = getSheet_();
  const values = sheet.getDataRange().getValues();
  const idIndex = HEADERS.indexOf('id');
  for(let row = values.length - 1; row >= 1; row--){
    if(String(values[row][idIndex]) === String(id)){
      sheet.deleteRow(row + 1);
      return { ok:true, deletedId:String(id) };
    }
  }
  return { ok:false, error:'ไม่พบรายการที่ต้องการลบ' };
}

function bulkImport_(payments){
  if(!Array.isArray(payments) || !payments.length) return { ok:false, error:'ไม่มีข้อมูลให้นำเข้า' };
  const sheet = getSheet_();
  if(sheet.getLastRow() > 1) return { ok:false, error:'ระบบกลางมีข้อมูลอยู่แล้ว จึงไม่นำเข้าซ้ำ' };
  const now = new Date().toISOString();
  const cleaned = payments.map(function(item){
    const payment = sanitizePayment_(item);
    if(!payment) throw new Error('พบรายการนำเข้าที่ข้อมูลไม่ครบ');
    payment.createdAt = payment.createdAt || now;
    payment.updatedAt = now;
    return payment;
  });
  const legacy = cleaned.every(function(payment){ return payment.locked && payment.source === 'legacy-import'; });
  const ledgerValidation = validateLedger_(cleaned, legacy);
  if(!ledgerValidation.ok) return ledgerValidation;
  sheet.getRange(2, 1, cleaned.length, HEADERS.length).setValues(cleaned.map(paymentToRow_));
  return { ok:true, count:cleaned.length, warnings:ledgerValidation.warnings || [] };
}

function validatePaymentAgainstLedger_(payment, existing){
  const formulaError = Math.abs(payment.amount - payment.principalPaid - payment.interest);
  if(payment.amount <= 0) return { ok:false, code:'INVALID_PAYMENT', error:'ยอดชำระต้องมากกว่า 0 บาท' };
  if(formulaError > MONEY_TOLERANCE){
    return { ok:false, code:'PAYMENT_SUM_MISMATCH', error:'ยอดชำระไม่เท่ากับเงินต้น + ดอกเบี้ย (ต่างกัน ' + round2_(formulaError) + ' บาท)' };
  }
  if((existing || []).some(function(item){ return item.date===payment.date && Math.abs(item.balanceAfter-payment.balanceAfter)<0.01; })){
    return {ok:false, code:'DUPLICATE_PAYMENT', error:'มีรายการวันที่และยอดคงเหลือนี้แล้ว กรุณาซิงค์เพื่อตรวจสอบ'};
  }
  const ordered = (existing || []).slice().sort(comparePayments_);
  let insertAt = ordered.length;
  for(let i = 0; i < ordered.length; i++){
    if(comparePayments_(ordered[i], payment)>0){ insertAt = i; break; }
  }
  const previous = insertAt > 0 ? ordered[insertAt - 1] : null;
  const next = insertAt < ordered.length ? ordered[insertAt] : null;
  if(previous){
    const expectedBalance = round2_(previous.balanceAfter - payment.principalPaid);
    const difference = Math.abs(expectedBalance - payment.balanceAfter);
    if(difference > BALANCE_TOLERANCE){
      return { ok:false, code:'BALANCE_DISCONTINUITY', error:'ยอดคงเหลือไม่ต่อจากรายการก่อนหน้า ควรเป็นประมาณ ' + expectedBalance.toFixed(2) + ' บาท (ต่างกัน ' + round2_(difference) + ' บาท)' };
    }
  }
  if(next){
    const expectedNextBalance = round2_(payment.balanceAfter - next.principalPaid);
    const difference = Math.abs(expectedNextBalance - next.balanceAfter);
    if(difference > BALANCE_TOLERANCE){
      return { ok:false, code:'NEXT_BALANCE_DISCONTINUITY', error:'รายการนี้ทำให้ยอดของรายการถัดไปไม่ต่อเนื่อง (ต่างกัน ' + round2_(difference) + ' บาท)' };
    }
  }
  return { ok:true };
}

function validateLedger_(payments, allowLegacyGaps){
  const ordered = (payments || []).slice().sort(comparePayments_);
  const warnings = [];
  const ids = new Set();
  const receipts = new Set();
  for(let i = 0; i < ordered.length; i++){
    const payment=ordered[i];
    const receiptKey=payment.date+':'+payment.balanceAfter.toFixed(2);
    if(ids.has(payment.id) || receipts.has(receiptKey)) return {ok:false, code:'DUPLICATE_PAYMENT', error:'ประวัตินำเข้ามีรายการซ้ำ'};
    ids.add(payment.id); receipts.add(receiptKey);
    const formulaError = Math.abs(ordered[i].amount - ordered[i].principalPaid - ordered[i].interest);
    if(ordered[i].amount <= 0){
      return {ok:false, code:'IMPORT_VALIDATION_FAILED', error:'ยอดชำระต้องมากกว่า 0 บาท'};
    }
    if(formulaError > MONEY_TOLERANCE){
      if(allowLegacyGaps) warnings.push({date:payment.date,code:'PAYMENT_SUM_MISMATCH',difference:round2_(formulaError)});
      else
      return { ok:false, code:'IMPORT_VALIDATION_FAILED', error:'รายการนำเข้าลำดับที่ ' + (i + 1) + ' มียอดชำระไม่เท่ากับเงินต้น + ดอกเบี้ย' };
    }
    if(i > 0){
      const expected = round2_(ordered[i - 1].balanceAfter - ordered[i].principalPaid);
      if(Math.abs(expected - ordered[i].balanceAfter) > BALANCE_TOLERANCE){
        if(allowLegacyGaps) warnings.push({date:payment.date,code:'BALANCE_DISCONTINUITY',difference:round2_(Math.abs(expected-payment.balanceAfter))});
        else
        return { ok:false, code:'IMPORT_BALANCE_DISCONTINUITY', error:'รายการนำเข้าลำดับที่ ' + (i + 1) + ' มียอดคงเหลือไม่ต่อเนื่อง' };
      }
    }
  }
  return { ok:true, warnings:warnings };
}

function getLoanSettings_(){
  const raw = PropertiesService.getScriptProperties().getProperty(SETTINGS_KEY);
  let settings = {};
  try{ settings = raw ? JSON.parse(raw) : {}; }catch(err){ settings = {}; }
  const currentMRR = parseMRR_(settings && settings.currentMRR);
  return { currentMRR:currentMRR == null ? DEFAULT_MRR : currentMRR };
}

function parseMRR_(raw){
  if((typeof raw !== 'number' && typeof raw !== 'string') || String(raw).trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 20 ? Math.round((value + Number.EPSILON) * 1000) / 1000 : null;
}

function saveLoanSettings_(raw){
  const currentMRR = parseMRR_(raw && raw.currentMRR);
  if(currentMRR == null){
    return { ok:false, code:'INVALID_MRR', error:'MRR ต้องอยู่ระหว่าง 0.000% ถึง 20.000%' };
  }
  const settings = { currentMRR:currentMRR };
  PropertiesService.getScriptProperties().setProperty(SETTINGS_KEY, JSON.stringify(settings));
  return { ok:true, settings:settings };
}

function sanitizePayment_(raw){
  if(!raw) return null;
  const date = normalizeDate_(raw.date);
  if(!date) return null;
  const amount = Number(raw.amount);
  const interest = Number(raw.interest || 0);
  const principalPaid = Number(raw.principalPaid);
  const balanceAfter = Number(raw.balanceAfter);
  if(![amount, interest, principalPaid, balanceAfter].every(Number.isFinite)) return null;
  if(amount < 0 || interest < 0 || principalPaid < 0 || balanceAfter < 0) return null;
  return {
    id:String(raw.id || Utilities.getUuid()),
    date:date,
    amount:round2_(amount),
    interest:round2_(interest),
    principalPaid:round2_(principalPaid),
    balanceAfter:round2_(balanceAfter),
    payer:String(raw.payer || ''),
    locked:raw.locked === true || Number(raw.locked) === 1 || String(raw.locked).toLowerCase() === 'true',
    createdAt:String(raw.createdAt || ''),
    updatedAt:String(raw.updatedAt || ''),
    source:String(raw.source || '')
  };
}

function readPayments_(){
  const sheet = getSheet_();
  const values = sheet.getDataRange().getValues();
  if(values.length <= 1) return [];
  const headers = values[0].map(String);
  return values.slice(1).filter(function(row){ return row.some(function(value){ return value !== ''; }); }).map(function(row){
    const raw = {};
    headers.forEach(function(header, index){ raw[header] = row[index]; });
    const payment = sanitizePayment_(raw);
    if(!payment) return null;
    payment.createdAt = normalizeTimestamp_(raw.createdAt);
    payment.updatedAt = normalizeTimestamp_(raw.updatedAt);
    return payment;
  }).filter(Boolean).sort(comparePayments_);
}

function getSheet_(){
  const properties = PropertiesService.getScriptProperties();
  const spreadsheetId = properties.getProperty('SPREADSHEET_ID');
  const spreadsheet = spreadsheetId ? SpreadsheetApp.openById(spreadsheetId) : SpreadsheetApp.getActiveSpreadsheet();
  if(!spreadsheet) throw new Error('ไม่พบ Google Sheet กรุณาตั้งค่า SPREADSHEET_ID');
  let sheet = spreadsheet.getSheetByName(SHEET_NAME);
  if(!sheet) sheet = spreadsheet.insertSheet(SHEET_NAME);
  if(sheet.getLastRow() === 0) sheet.appendRow(HEADERS);
  const currentHeaders = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), HEADERS.length)).getValues()[0];
  HEADERS.forEach(function(header, index){
    if(currentHeaders[index] !== header) sheet.getRange(1, index + 1).setValue(header);
  });
  return sheet;
}

function paymentToRow_(payment){
  return HEADERS.map(function(header){ return payment[header] == null ? '' : payment[header]; });
}

function isAuthorized_(pass){
  const properties = PropertiesService.getScriptProperties();
  let expected = String(properties.getProperty('FAMILY_PASS_SHA256') || '').toLowerCase();
  // ย้ายระบบรุ่นเดิมที่เก็บ PASSPHRASE แบบข้อความธรรมดาไปเป็น SHA-256 อัตโนมัติ
  // เมื่อย้ายสำเร็จจะลบค่าเดิมออกทันที โดยผู้ใช้ยังเข้าสู่ระบบด้วยรหัสเดิมได้ตามปกติ
  if(!expected){
    const legacyPass = properties.getProperty('PASSPHRASE');
    if(legacyPass){
      expected = sha256_(legacyPass);
      properties.setProperty('FAMILY_PASS_SHA256', expected);
      properties.deleteProperty('PASSPHRASE');
    }
  }
  if(!expected || !pass) return false;
  const actual = sha256_(String(pass));
  return constantTimeEqual_(actual, expected);
}

function sha256_(value){
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(value), Utilities.Charset.UTF_8);
  return digest.map(function(byte){ return ('0' + ((byte < 0 ? byte + 256 : byte).toString(16))).slice(-2); }).join('');
}

function constantTimeEqual_(a, b){
  if(a.length !== b.length) return false;
  let mismatch = 0;
  for(let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

function getVersion_(){
  return normalizeVersion_(PropertiesService.getScriptProperties().getProperty(VERSION_KEY)) || 0;
}

function setVersion_(version){
  PropertiesService.getScriptProperties().setProperty(VERSION_KEY, String(version));
  return version;
}

function normalizeVersion_(value){
  if(value === null || value === undefined || value === '') return null;
  const version = Number(value);
  return Number.isInteger(version) && version >= 0 ? version : null;
}

function round2_(value){
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function normalizeDate_(value){
  // ค่าวันที่จาก Google Sheets อาจเป็นวัตถุ Date ข้าม execution realm
  // ซึ่ง instanceof Date ให้ค่า false แม้มี getTime() ใช้งานได้ตามปกติ
  if(value && typeof value.getTime === 'function' && !isNaN(value.getTime())){
    return Utilities.formatDate(value, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  const text = String(value || '').trim();
  if(/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const match = text.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/);
  if(!match) return null;
  return `${match[3]}-${('0'+match[2]).slice(-2)}-${('0'+match[1]).slice(-2)}`;
}

function normalizeTimestamp_(value){
  if(!value) return '';
  const date = value && typeof value.getTime === 'function' ? value : new Date(value);
  return isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function json_(payload){
  return ContentService.createTextOutput(JSON.stringify(payload)).setMimeType(ContentService.MimeType.JSON);
}

// HtmlService's RPC avoids ContentService's temporary /macros/echo response URLs.
// Authentication and all write validation still run through the same handlers.
function bridgeRequest(body){
  const output=body && body.action==='list'
    ? doGet({parameter:{action:'list',pass:body.pass}})
    : doPost({postData:{contents:JSON.stringify(body || {})}});
  return JSON.parse(output.getContent());
}

function bridgePage_(rawChannel){
  const channel=String(rawChannel || '');
  if(!/^[a-zA-Z0-9-]{20,80}$/.test(channel)) return HtmlService.createHtmlOutput('Invalid channel');
  const origin='https://jayjaymj2-sketch.github.io';
  const html=`<!doctype html><html><head><meta charset="utf-8"></head><body><script>
    const marker='loan-tracker-bridge',channel=${JSON.stringify(channel)},origin=${JSON.stringify(origin)};
    function send(message){window.top.postMessage(Object.assign({marker,channel},message),origin);}
    window.addEventListener('message',function(event){
      const data=event.data;
      if(event.source!==window.top||event.origin!==origin||!data||data.marker!==marker||data.channel!==channel||data.kind!=='request')return;
      google.script.run.withSuccessHandler(function(result){send({kind:'result',id:data.id,result});})
        .withFailureHandler(function(error){send({kind:'result',id:data.id,error:'ระบบกลางบันทึกไม่สำเร็จ: '+error.message});})
        .bridgeRequest(data.body);
    });
    send({kind:'ready'});
  </script></body></html>`;
  // Only the existing GitHub app is accepted by the message handler. No credentials in this HTML.
  return HtmlService.createHtmlOutput(html).setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}
