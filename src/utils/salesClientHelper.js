const { Readable } = require('stream');
const exceljs = require('exceljs');

function normalizeDealersList(rawDealers) {
  if (!rawDealers) return [];
  const list = Array.isArray(rawDealers)
    ? rawDealers
    : typeof rawDealers === 'string'
      ? rawDealers.split(/[,;\n]+/)
      : [];

  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function parseClientExtra(rawExtra) {
  if (!rawExtra) return {};
  if (typeof rawExtra === 'string') {
    try {
      const parsed = JSON.parse(rawExtra);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  if (typeof rawExtra === 'object' && !Array.isArray(rawExtra)) {
    return { ...rawExtra };
  }
  return {};
}

function extractDealersFromClient(clientRow) {
  if (!clientRow) return [];
  if (Array.isArray(clientRow.dealers)) {
    return normalizeDealersList(clientRow.dealers);
  }
  const extra = parseClientExtra(clientRow.extra);
  return normalizeDealersList(extra.dealers);
}

function mergeDealersIntoExtra(existingExtra, dealersInput) {
  const base = parseClientExtra(existingExtra);
  const dealers = normalizeDealersList(dealersInput);
  return { ...base, dealers };
}

function extractCellText(rawVal) {
  if (rawVal === null || rawVal === undefined) return '';
  let val = rawVal;
  if (typeof val === 'object') {
    if (val.result !== undefined) val = val.result;
    else if (val.text !== undefined) val = val.text;
    else if (Array.isArray(val.richText)) {
      val = val.richText.map((part) => part?.text || '').join('');
    }
  }
  if (val === null || val === undefined) return '';
  return String(val).trim();
}

function normalizeHeaderKey(headerText) {
  const h = extractCellText(headerText)
    .toLowerCase()
    .replace(/\*|\(optional\)|\(required\)/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

  if (h === 'name' || h === 'client name' || h === 'company name' || h === 'client') return 'name';
  if (h === 'phone' || h === 'phone number' || h === 'mobile' || h === 'contact' || h === 'contact number') return 'phone';
  if (h === 'client type' || h === 'type' || h === 'category') return 'clientType';
  if (h === 'location' || h === 'address' || h === 'city' || h === 'area') return 'location';
  if (h === 'assigned staff' || h === 'staff' || h === 'staffs' || h === 'staff ids' || h === 'staff phone') return 'assignedStaff';
  if (h === 'dealer' || h === 'dealers' || h === 'dealer name' || h === 'dealer names') return 'dealers';
  return null;
}

function parseDelimitedList(rawText) {
  const text = extractCellText(rawText);
  if (!text) return [];
  const seen = new Set();
  const out = [];
  for (const part of text.split(/[,;\n]+/)) {
    const clean = part.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

async function parseClientsSpreadsheetBuffer(buffer, originalName = '') {
  const workbook = new exceljs.Workbook();
  const isCsv = String(originalName || '').toLowerCase().endsWith('.csv');

  if (isCsv) {
    await workbook.csv.read(Readable.from([buffer]));
  } else {
    await workbook.xlsx.load(buffer);
  }

  const worksheet = workbook.getWorksheet(1);
  if (!worksheet) {
    return { rows: [], hasAssignedStaffCol: false, hasDealersCol: false };
  }

  const headerRow = worksheet.getRow(1);
  const colToField = {};
  let hasAssignedStaffCol = false;
  let hasDealersCol = false;

  headerRow.eachCell((cell, colNumber) => {
    const field = normalizeHeaderKey(cell.value);
    if (field) {
      colToField[colNumber] = field;
      if (field === 'assignedStaff') hasAssignedStaffCol = true;
      if (field === 'dealers') hasDealersCol = true;
    }
  });

  const rows = [];
  worksheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const record = {
      rowNumber,
      name: '',
      phone: '',
      clientType: '',
      location: '',
      assignedStaffRaw: '',
      dealersRaw: '',
    };
    let hasAnyValue = false;

    row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
      const field = colToField[colNumber];
      if (!field) return;
      const text = extractCellText(cell.value);
      if (!text) return;
      hasAnyValue = true;
      if (field === 'assignedStaff') record.assignedStaffRaw = text;
      else if (field === 'dealers') record.dealersRaw = text;
      else record[field] = text;
    });

    if (hasAnyValue) {
      rows.push(record);
    }
  });

  return { rows, hasAssignedStaffCol, hasDealersCol };
}

async function buildClientsTemplateWorkbook(sampleStaffIdentifier = '9876543210') {
  const workbook = new exceljs.Workbook();
  const sheet = workbook.addWorksheet('Clients Template');

  sheet.columns = [
    { header: 'Client Name *', key: 'name', width: 26 },
    { header: 'Phone', key: 'phone', width: 18 },
    { header: 'Client Type', key: 'clientType', width: 20 },
    { header: 'Location', key: 'location', width: 24 },
    { header: 'Assigned Staff', key: 'assignedStaff', width: 30 },
    { header: 'Dealers (Optional)', key: 'dealers', width: 32 },
  ];

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF125EC9' },
  };
  headerRow.height = 24;

  sheet.addRow({
    name: 'Sample Retail Client',
    phone: '9876543210',
    clientType: 'Retail',
    location: 'Jaipur, Rajasthan',
    assignedStaff: sampleStaffIdentifier || '9876543210',
    dealers: 'Amit, Sohit',
  });

  sheet.addRow({
    name: 'Sample Distributor',
    phone: '9123456789',
    clientType: 'Distributor',
    location: 'Delhi',
    assignedStaff: '',
    dealers: 'Rahul Traders',
  });

  const infoSheet = workbook.addWorksheet('Instructions');
  infoSheet.columns = [
    { header: 'Field', key: 'field', width: 24 },
    { header: 'Required', key: 'required', width: 14 },
    { header: 'Format / Notes', key: 'notes', width: 64 },
  ];
  infoSheet.getRow(1).font = { bold: true };
  infoSheet.addRows([
    { field: 'Client Name *', required: 'Yes', notes: 'Name of the client or company.' },
    { field: 'Phone', required: 'Optional', notes: 'Client mobile / contact number.' },
    { field: 'Client Type', required: 'Optional', notes: 'e.g., Retail, Distributor, Wholesale, Corporate.' },
    { field: 'Location', required: 'Optional', notes: 'City, area or full address (e.g., Jaipur, Rajasthan).' },
    { field: 'Assigned Staff', required: 'Optional', notes: 'Comma-separated Staff Phone, Staff ID, or Staff Name (e.g., 9876543210, ASIT MANDAL).' },
    { field: 'Dealers (Optional)', required: 'Optional', notes: 'Comma-separated Dealer names for this client (e.g., Amit, Sohit).' },
  ]);

  return workbook;
}

module.exports = {
  normalizeDealersList,
  parseClientExtra,
  extractDealersFromClient,
  mergeDealersIntoExtra,
  extractCellText,
  parseDelimitedList,
  parseClientsSpreadsheetBuffer,
  buildClientsTemplateWorkbook,
};
