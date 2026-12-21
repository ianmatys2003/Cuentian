/**
 * Cuentian — Puente de Sincronización con Mercado Pago (Google Apps Script)
 * =========================================================================
 * Cómo configurarlo (tarda ~5 minutos, 100% gratis en tu cuenta de Google):
 *
 * 1. Creá una hoja de cálculo vacía en Google Sheets (ej. "Cuentian Sync").
 * 2. Abrí Extensiones -> Apps Script.
 * 3. Borrá el contenido inicial y pegá TODO este archivo. Guardá (Ctrl+S).
 * 4. En el menú izquierdo de Apps Script, abrí "Configuración del proyecto" (engranaje)
 *    -> bajá hasta "Propiedades de secuencia de comandos" -> "Agregar propiedad":
 *      - Propiedad 1:  MP_ACCESS_TOKEN   =  APP_USR-... (tu Access Token de Producción de MP)
 *      - Propiedad 2:  SYNC_SECRET       =  elegí una clave secreta tuya (ej. una frase larga)
 * 5. Arriba a la derecha, clic en "Implementar" -> "Nueva implementación":
 *      - Tipo: "Aplicación web"
 *      - Ejecutar como: "Yo"
 *      - Quién tiene acceso: "Cualquier persona" (la clave SYNC_SECRET protege el acceso)
 *    Copiá la URL de la aplicación web (termina en /exec).
 * 6. En el menú izquierdo, abrí "Activadores" (reloj) y creá 2 activadores por tiempo:
 *      - Función: requestMercadoPagoReport   -> Por tiempo -> Cada 4 horas
 *      - Función: collectMercadoPagoReports  -> Por tiempo -> Cada 30 minutos
 * 7. (Opcional) Corré manualmente `requestMercadoPagoReport` una vez desde el editor
 *    para aceptar permisos y generar el primer reporte.
 * 8. En Cuentian -> Ajustes (engranaje) -> "Sincronización · Mercado Pago":
 *    pegá la URL /exec y tu SYNC_SECRET -> "Guardar y probar".
 *
 * Al actualizar este archivo: pegá todo, guardá y después "Implementar" ->
 * "Administrar implementaciones" -> lápiz -> Versión: "Nueva versión" -> "Implementar".
 * Así se mantiene la misma URL.
 */

const SHEET_NAME = 'Pendientes';
const MP_BASE_URL = 'https://api.mercadopago.com';
const LOOKBACK_DAYS = 2; // Ventana mínima; se amplía sola si el puente estuvo cortado
const MAX_LOOKBACK_DAYS = 59; // MP admite hasta 60 días por reporte
const MAX_REPORTS_PER_RUN = 5;

const HEADERS = [
  'externalId',
  'source',
  'type',
  'date',
  'title',
  'amount',
  'paymentMethodType',
  'installments',
  'last4',
  'rawDescription',
  'status',
  'createdAt',
];

// Descripciones internas de Mercado Pago que se descartan automáticamente
const IGNORED_DESCRIPTIONS = {
  asset_management: true,     // Rendimientos diarios
  reserve_for_payment: true,  // Reserva interna temporal
  reserve_for_payout: true,   // Reserva interna temporal
};

// =============================================================================
// 1. WEB APP ENDPOINT (Consumido por Cuentian PWA vía GET para evitar CORS)
// =============================================================================

function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    const props = PropertiesService.getScriptProperties();
    const expectedSecret = (props.getProperty('SYNC_SECRET') || '').trim();

    if (!expectedSecret) {
      return jsonResponse({ ok: false, error: 'Falta configurar SYNC_SECRET en Propiedades del proyecto.' });
    }
    if ((params.secret || '').trim() !== expectedSecret) {
      return jsonResponse({ ok: false, error: 'Clave secreta inválida.' });
    }

    const action = (params.action || 'list').trim();

    if (action === 'ping') {
      const items = getPendingItems_();
      return jsonResponse({
        ok: true,
        count: items.length,
        lastReportFile: props.getProperty('LAST_REPORT_FILE') || null,
        health: getHealth_(),
        lastReportRequestedAt: props.getProperty('LAST_REPORT_REQUESTED_AT') || null,
      });
    }

    if (action === 'list') {
      return jsonResponse({
        ok: true,
        items: getPendingItems_(),
        health: getHealth_(),
        lastReportFile: props.getProperty('LAST_REPORT_FILE') || null,
      });
    }

    if (action === 'mark') {
      const id = (params.id || '').trim();
      const status = (params.status || '').trim();
      if (!id || (status !== 'approved' && status !== 'dismissed')) {
        return jsonResponse({ ok: false, error: 'Parámetros id/status inválidos.' });
      }
      const updated = markItemStatus_(id, status);
      return jsonResponse({ ok: true, updated: updated, id: id, status: status });
    }

    if (action === 'syncNow') {
      const collected = collectMercadoPagoReports();
      const requested = maybeRequestReportIfStale_(30); // Solo pide nuevo reporte si pasaron >=30 min
      return jsonResponse({
        ok: true,
        added: collected.added,
        requestedNewReport: requested,
        items: getPendingItems_(),
        health: getHealth_(),
        lastReportFile: props.getProperty('LAST_REPORT_FILE') || null,
      });
    }

    return jsonResponse({ ok: false, error: 'Acción no reconocida: ' + action });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function jsonResponse(payload) {
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}

// =============================================================================
// 2. ACTIVADORES AUTOMÁTICOS DE MERCADO PAGO (release_report + payments/{id})
// =============================================================================

/** Guarda el último error de cada tarea para que Cuentian pueda avisar. */
function trackErrors_(key, task) {
  const props = PropertiesService.getScriptProperties();
  try {
    const result = task();
    props.deleteProperty(key);
    return result;
  } catch (err) {
    props.setProperty(key, String(err && err.message ? err.message : err).slice(0, 300));
    throw err;
  }
}

function getHealth_() {
  const props = PropertiesService.getScriptProperties();
  return {
    lastReportAt: props.getProperty('LAST_REPORT_CREATED_AT') || null,
    lastError: props.getProperty('LAST_ERROR_COLLECT') || props.getProperty('LAST_ERROR_REQUEST') || null,
  };
}

/**
 * Solicita a Mercado Pago un reporte CSV desde el último reporte procesado
 * (mínimo LOOKBACK_DAYS días). Programar cada 4 horas (o 1 vez al día).
 */
function requestMercadoPagoReport() {
  return trackErrors_('LAST_ERROR_REQUEST', requestReport_);
}

function requestReport_() {
  const token = getMpToken_();
  const now = new Date();
  const tz = 'America/Argentina/Buenos_Aires';
  const todayArt = Utilities.formatDate(now, tz, 'yyyy-MM-dd');
  // Máximo exacto permitido por MP: fin del día actual en Argentina (23:59:59-03:00 = 02:59:59Z del día siguiente)
  const end = new Date(todayArt + 'T23:59:59-03:00');
  const DAY_MS = 24 * 60 * 60 * 1000;
  let beginMs = end.getTime() - LOOKBACK_DAYS * DAY_MS;
  // Si hubo un corte, retomar un día antes del último reporte procesado
  const lastCreated = PropertiesService.getScriptProperties().getProperty('LAST_REPORT_CREATED_AT');
  const lastMs = lastCreated ? new Date(lastCreated).getTime() : NaN;
  if (!isNaN(lastMs)) beginMs = Math.min(beginMs, lastMs - DAY_MS);
  const begin = new Date(Math.max(beginMs, end.getTime() - MAX_LOOKBACK_DAYS * DAY_MS));

  const payload = {
    begin_date: begin.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    end_date: end.toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };

  const res = UrlFetchApp.fetch(MP_BASE_URL + '/v1/account/release_report', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });

  const code = res.getResponseCode();
  if (code < 200 || code >= 300) {
    throw new Error('Error solicitando reporte MP (' + code + '): ' + res.getContentText());
  }

  PropertiesService.getScriptProperties().setProperty('LAST_REPORT_REQUESTED_AT', now.toISOString());
  return JSON.parse(res.getContentText());
}

function maybeRequestReportIfStale_(minMinutes) {
  const props = PropertiesService.getScriptProperties();
  const lastStr = props.getProperty('LAST_REPORT_REQUESTED_AT');
  if (lastStr) {
    const elapsedMin = (Date.now() - new Date(lastStr).getTime()) / 60000;
    if (elapsedMin < minMinutes) return false;
  }
  try {
    requestMercadoPagoReport();
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * Revisa si Mercado Pago terminó de generar algún reporte nuevo, descarga el CSV,
 * agrupa movimientos por SOURCE_ID, enriquece la descripción con /v1/payments/{id}
 * y agrega los movimientos nuevos a la hoja "Pendientes".
 * Programar cada 30 minutos.
 */
function collectMercadoPagoReports() {
  // Evita filas duplicadas si coinciden el activador y un "Sincronizar" manual
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { added: 0, fileName: null, busy: true };
  try {
    return trackErrors_('LAST_ERROR_COLLECT', collectReports_);
  } finally {
    lock.releaseLock();
  }
}

function collectReports_() {
  const token = getMpToken_();
  const props = PropertiesService.getScriptProperties();
  const lastProcessedFile = props.getProperty('LAST_REPORT_FILE') || '';

  const searchRes = UrlFetchApp.fetch(MP_BASE_URL + '/v1/account/release_report/search', {
    method: 'get',
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true,
  });

  if (searchRes.getResponseCode() < 200 || searchRes.getResponseCode() >= 300) {
    throw new Error('Error consultando reportes MP: ' + searchRes.getContentText());
  }

  const parsed = JSON.parse(searchRes.getContentText());
  const results = Array.isArray(parsed.results) ? parsed.results : [];

  // Filtrar reportes listos y ordenar del más reciente al más antiguo
  const readyList = results
    .filter(function (r) {
      return r && r.file_name && !/pending|processing|progress|error|fail|deleted/i.test(String(r.status || ''));
    })
    .sort(function (a, b) {
      const ta = a.date_created ? new Date(a.date_created).getTime() : 0;
      const tb = b.date_created ? new Date(b.date_created).getTime() : 0;
      if (tb !== ta) return tb - ta;
      return String(b.file_name || '').localeCompare(String(a.file_name || ''));
    });

  // Procesar todos los reportes posteriores al último, del más viejo al más nuevo
  const lastIdx = readyList.map(function (r) { return r.file_name; }).indexOf(lastProcessedFile);
  const queue = (lastIdx === -1 ? readyList.slice(0, 1) : readyList.slice(0, lastIdx))
    .reverse()
    .slice(0, MAX_REPORTS_PER_RUN);

  let added = 0;
  let fileName = lastProcessedFile || null;
  queue.forEach(function (report) {
    const csvRes = UrlFetchApp.fetch(
      MP_BASE_URL + '/v1/account/release_report/' + encodeURIComponent(report.file_name),
      {
        method: 'get',
        headers: { Authorization: 'Bearer ' + token },
        muteHttpExceptions: true,
      }
    );
    if (csvRes.getResponseCode() < 200 || csvRes.getResponseCode() >= 300) {
      throw new Error('Error descargando CSV MP: ' + csvRes.getContentText());
    }

    added += ingestReleaseReportCsv_(csvRes.getContentText('UTF-8'), token);
    fileName = report.file_name;
    props.setProperty('LAST_REPORT_FILE', fileName);
    if (report.date_created) props.setProperty('LAST_REPORT_CREATED_AT', report.date_created);
  });
  // Asegurar que las filas estén escritas antes de liberar el bloqueo
  SpreadsheetApp.flush();

  return { added: added, fileName: fileName };
}

// =============================================================================
// 3. PARSEO DEL CSV Y ENRIQUECIMIENTO CON /v1/payments/{SOURCE_ID}
// =============================================================================

function ingestReleaseReportCsv_(csvText, token) {
  const lines = String(csvText || '').split(/\r?\n/).filter(function (l) {
    return l && l.trim().length > 0;
  });
  if (lines.length < 2) return 0;

  const delimiter = lines[0].indexOf(';') !== -1 ? ';' : ',';
  const headerCols = lines[0].split(delimiter).map(function (c) {
    return c.replace(/^"|"$/g, '').trim();
  });

  const colIdx = {};
  headerCols.forEach(function (name, idx) {
    colIdx[name] = idx;
  });

  // Agrupar por SOURCE_ID para colapsar movimientos de múltiples patas (ej. credit_payment + payment)
  const grouped = {};
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(delimiter).map(function (c) {
      return c.replace(/^"|"$/g, '').trim();
    });

    const sourceId = cols[colIdx['SOURCE_ID']] || '';
    const desc = (cols[colIdx['DESCRIPTION']] || '').toLowerCase();
    if (!sourceId || IGNORED_DESCRIPTIONS[desc]) continue;

    const credit = parseFloat(cols[colIdx['NET_CREDIT_AMOUNT']] || '0') || 0;
    const debit = parseFloat(cols[colIdx['NET_DEBIT_AMOUNT']] || '0') || 0;
    const dateStr = cols[colIdx['DATE']] || cols[colIdx['TRANSACTION_APPROVAL_DATE']] || '';
    const pmType = cols[colIdx['PAYMENT_METHOD_TYPE']] || cols[colIdx['PAYMENT_METHOD']] || 'account_money';
    const csvCounterpart =
      cols[colIdx['PAYER_NAME']] ||
      cols[colIdx['COUNTERPART_NAME']] ||
      cols[colIdx['COUNTERPARTY']] ||
      cols[colIdx['COUNTERPART']] ||
      cols[colIdx['PAYER_EMAIL']] ||
      '';

    if (!grouped[sourceId]) {
      grouped[sourceId] = {
        sourceId: sourceId,
        net: 0,
        dateStr: dateStr,
        paymentMethodType: pmType,
        rawDescription: desc,
        csvCounterpart: csvCounterpart,
      };
    }

    grouped[sourceId].net += (credit - debit);
    if (!grouped[sourceId].csvCounterpart && csvCounterpart) {
      grouped[sourceId].csvCounterpart = csvCounterpart;
    }
    if (desc === 'payment') {
      grouped[sourceId].rawDescription = desc;
      if (pmType) grouped[sourceId].paymentMethodType = pmType;
    }
  }

  const sheet = getOrCreateSheet_();
  const existingIds = getExistingExternalIds_(sheet);
  const rowsToAppend = [];
  const nowIso = new Date().toISOString();

  Object.keys(grouped).forEach(function (sourceId) {
    const item = grouped[sourceId];
    const netRounded = Math.round(item.net * 100) / 100;
    // Ignorar operaciones que netean en 0
    if (Math.abs(netRounded) < 1) return;

    const externalId = 'mp-' + sourceId;
    if (existingIds[externalId]) return;

    const isExpense = netRounded < 0;
    const amount = Math.round(Math.abs(netRounded));
    const dateYmd = extractDateYmd_(item.dateStr);

    // Enriquecer título y detalles desde /v1/payments/{SOURCE_ID}
    const detail = fetchPaymentDetailSafe_(sourceId, token);
    const title = buildReadableTitle_(detail, item, isExpense);
    const pmType = (detail && detail.payment_type_id) || item.paymentMethodType || 'account_money';
    const installments = (detail && Number(detail.installments)) || 1;
    const last4 = (detail && detail.card && detail.card.last_four_digits) || '';

    rowsToAppend.push([
      externalId,
      'mercadopago',
      isExpense ? 'gasto' : 'ingreso',
      dateYmd,
      title,
      amount,
      pmType,
      installments,
      last4,
      item.rawDescription,
      'pending',
      nowIso,
    ]);
  });

  if (rowsToAppend.length > 0) {
    sheet.getRange(sheet.getLastRow() + 1, 1, rowsToAppend.length, HEADERS.length).setValues(rowsToAppend);
  }
  return rowsToAppend.length;
}

function fetchPaymentDetailSafe_(sourceId, token) {
  try {
    const res = UrlFetchApp.fetch(MP_BASE_URL + '/v1/payments/' + encodeURIComponent(sourceId), {
      method: 'get',
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true,
    });
    if (res.getResponseCode() >= 200 && res.getResponseCode() < 300) {
      return JSON.parse(res.getContentText());
    }
  } catch (e) {
    // Algunos SOURCE_ID (ej. transferencias bancarias) no existen en /v1/payments
  }
  return null;
}

function extractPayerName_(detail, item) {
  if (detail) {
    // 1. Transferencias bancarias / CVU / CBU (point_of_interaction.transaction_data.bank_info.payer)
    const poiPayer =
      detail.point_of_interaction &&
      detail.point_of_interaction.transaction_data &&
      detail.point_of_interaction.transaction_data.bank_info &&
      detail.point_of_interaction.transaction_data.bank_info.payer;
    if (poiPayer) {
      const longName = String(poiPayer.long_name || poiPayer.account_holder_name || '').trim();
      if (longName) return longName;
      const poiFull = [poiPayer.first_name, poiPayer.last_name].filter(Boolean).join(' ').trim();
      if (poiFull) return poiFull;
    }

    // 2. Payer estándar de /v1/payments/{id}
    const payer = detail.payer || {};
    const payerFull = [payer.first_name, payer.last_name].filter(Boolean).join(' ').trim();
    if (payerFull) return payerFull;

    // 3. additional_info.payer
    const addPayer = detail.additional_info && detail.additional_info.payer;
    if (addPayer) {
      const addFull = [addPayer.first_name, addPayer.last_name].filter(Boolean).join(' ').trim();
      if (addFull) return addFull;
    }

    // 4. Nickname o titular de tarjeta
    const nickname = String(payer.nickname || '').trim();
    if (nickname && !/^\d+$/.test(nickname)) return nickname;
    const holder = detail.card && detail.card.cardholder && String(detail.card.cardholder.name || '').trim();
    if (holder) return holder;

    // 5. Fallback por email (parte anterior a @ si parece un nombre legible)
    const email = String(payer.email || '').trim();
    if (email && email.indexOf('@') > 0) {
      const handle = email.split('@')[0].replace(/[._-]+/g, ' ').trim();
      if (handle && !/^\d+$/.test(handle) && !/^test/i.test(handle)) return handle;
    }
  }

  // 6. Fallback desde columnas del CSV (cuando /v1/payments/{id} no existe para transferencias CVU/CBU)
  const csvName = String((item && item.csvCounterpart) || '').trim();
  if (csvName) {
    if (csvName.indexOf('@') > 0) {
      const handle = csvName.split('@')[0].replace(/[._-]+/g, ' ').trim();
      if (handle) return handle;
    }
    return csvName;
  }
  return '';
}

function buildReadableTitle_(detail, item, isExpense) {
  const payerName = !isExpense ? extractPayerName_(detail, item) : '';
  if (detail) {
    const desc = (detail.description || '').trim();
    const isGenericDesc =
      !desc ||
      /^(varios|transferencia|transferencia recibida|transferencia de dinero|dinero recibido|ingreso de dinero|pago|cobro|alquileres|cuotas|expensas|facturas|haberes|honorarios|préstamos|prestamos|seguros)$/i.test(desc);

    if (!isExpense && payerName) {
      return isGenericDesc ? ('Transferencia de ' + payerName) : (payerName + ' · ' + desc);
    }
    if (desc) return desc;
    const poi = detail.point_of_interaction;
    if (poi && poi.business_info && poi.business_info.branch) {
      return String(poi.business_info.branch).trim();
    }
  }
  if (!isExpense && payerName) {
    return 'Transferencia de ' + payerName;
  }
  if (item.paymentMethodType === 'bank_transfer' || item.rawDescription === 'payout') {
    return isExpense ? 'Transferencia enviada (MP)' : 'Transferencia recibida (MP)';
  }
  return isExpense ? 'Pago Mercado Pago' : 'Ingreso Mercado Pago';
}

function extractDateYmd_(isoStr) {
  const m = String(isoStr || '').match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  const now = new Date();
  return Utilities.formatDate(now, 'America/Argentina/Buenos_Aires', 'yyyy-MM-dd');
}

// =============================================================================
// 4. HELPERS DE GOOGLE SHEETS
// =============================================================================

function getMpToken_() {
  const token = (PropertiesService.getScriptProperties().getProperty('MP_ACCESS_TOKEN') || '').trim();
  if (!token) {
    throw new Error('Falta configurar MP_ACCESS_TOKEN en Propiedades del proyecto.');
  }
  return token;
}

function getOrCreateSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
    sheet.setFrozenRows(1);
  } else if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function getExistingExternalIds_(sheet) {
  const map = {};
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return map;
  const vals = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  vals.forEach(function (r) {
    if (r[0]) map[String(r[0]).trim()] = true;
  });
  return map;
}

function getPendingItems_() {
  const sheet = getOrCreateSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const data = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues();
  const items = [];

  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    if (String(row[10] || '').trim() !== 'pending') continue;
    items.push({
      externalId: String(row[0] || ''),
      source: String(row[1] || 'mercadopago'),
      type: String(row[2] || 'gasto'),
      date: row[3] instanceof Date
        ? Utilities.formatDate(row[3], 'America/Argentina/Buenos_Aires', 'yyyy-MM-dd')
        : String(row[3] || ''),
      title: String(row[4] || 'Movimiento MP'),
      amount: Number(row[5]) || 0,
      paymentMethodType: String(row[6] || 'account_money'),
      installments: Number(row[7]) || 1,
      last4: String(row[8] || ''),
      rawDescription: String(row[9] || ''),
      status: 'pending',
    });
  }

  // Más recientes primero
  items.sort(function (a, b) {
    return String(b.date).localeCompare(String(a.date));
  });
  return items;
}

function markItemStatus_(externalId, newStatus) {
  const sheet = getOrCreateSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  const ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0] || '').trim() === externalId) {
      sheet.getRange(i + 2, 11).setValue(newStatus);
      return true;
    }
  }
  return false;
}
