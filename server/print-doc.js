/*! رضوان — قالب چاپ صورت‌جلسه (تک‌منبع مشترک)
   این فایل در سه جا استفاده می‌شود و هر تغییری در ظاهر چاپ باید فقط همین‌جا انجام شود:
     ۱) برنامهٔ دسکتاپ  → با <script src="../../server/print-doc.js"> (پیش‌نمایش چاپ/چاپ/ذخیرهٔ فایل)
     ۲) پنل وب مدیریت   → با /admin-assets/print-doc.js (چاپ و ذخیرهٔ فایل جلسه‌های کاربران)
     ۳) فایل‌های خروجی HTML که با همین قالب ساخته و روی هر سیستمی باز/چاپ می‌شوند
   بدون هیچ وابستگی بیرونی (فونت/Tahoma، لوگوی SVG درون‌خطی، بدون تصویر خارجی). */
(function (root) {
  'use strict';

  var FA_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

  function faNum(v) {
    return String(v == null ? '' : v).replace(/[0-9]/g, function (c) { return FA_DIGITS[+c]; });
  }
  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }
  function T(v) { return esc(faNum(v)); }
  function pct(v) {
    var n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(100, Math.round(n)));
  }
  function faPct(v) { return faNum(pct(v)) + '٪'; }

  /* برچسب‌های فارسی وضعیت‌ها (همان واژگان برنامه) */
  var MEETING_STATUS = { planned: 'برنامه‌ریزی‌شده', held: 'برگزارشده', held_late: 'با تأخیر', cancelled: 'لغوشده' };
  var AGENDA_STATUS = { open: 'مطرح نشده', presented: 'ارائه شد', approved: 'مصوب شد', rejected: 'رد شد', dropped: 'خارج شد', deferred: 'موکول به بعد' };
  var RESOLUTION_STATUS = { open: 'باز', in_progress: 'در جریان', done: 'انجام شد', cancelled: 'لغو شد' };
  var ATTENDEE_STATUS = { present: 'حاضر', absent: 'غایب', excused: 'معذور', late: 'با تأخیر' };

  function label(map, key) { return map[key] || map[String(key)] || String(key == null ? '' : key); }
  function meetingStatusLabel(s) { return label(MEETING_STATUS, s || 'planned'); }
  function resolutionStatusLabel(s) { return label(RESOLUTION_STATUS, s || 'open'); }
  function agendaStatusLabel(s) { return label(AGENDA_STATUS, s || 'open'); }
  function attendeeStatusLabel(s) { return label(ATTENDEE_STATUS, s || 'present'); }

  /* مسئولان یک مصوبه: پشتیبانی از owners[] چندمسئولی و owner/ownerId قدیمی */
  function ownerNames(r) {
    var out = [];
    if (r && Array.isArray(r.owners)) {
      r.owners.forEach(function (o) {
        if (!o) return;
        var name = typeof o === 'string' ? o : (o.name || '');
        name = String(name).trim();
        if (name && out.indexOf(name) === -1) out.push(name);
      });
    }
    if (!out.length && r) {
      var single = String(r.owner || '').trim();
      if (single) out.push(single);
    }
    return out;
  }
  function ownersText(r) { return ownerNames(r).join('، '); }

  /* نشان رضوان — همان لوگوی برنامه، درون‌خطی تا در فایل خروجی هم همیشه باشد */
  var LOGO_PATH = 'M511.06,533.44 L501.23,538.24 L491.51,548.78 L481.64,559.53 L471.63,568.38 L461.79,576.95 L452.53,586.74 L444.63,597.72 L438.99,609.45 L436.48,621.48 L437.93,633.40 L443.05,644.94 L450.77,655.95 L460.02,666.30 L469.71,675.85 L479.13,684.80 L488.52,694.25 L498.24,705.12 L508.47,714.30 L518.90,708.81 L528.71,700.31 L538.01,691.80 L547.01,683.05 L555.93,673.86 L564.98,664.01 L573.67,653.48 L580.93,642.39 L585.64,630.88 L586.71,619.09 L583.65,607.22 L577.35,595.64 L568.94,584.76 L559.54,574.96 L550.15,566.49 L540.85,558.19 L531.21,548.25 L521.15,538.11 Z M612.33,433.25 L600.73,436.62 L589.71,443.45 L579.39,452.55 L569.91,462.76 L561.41,472.89 L553.45,482.56 L544.77,492.42 L533.75,502.95 L532.49,513.32 L539.77,523.50 L547.64,533.71 L555.96,543.89 L564.75,553.95 L573.98,563.83 L583.67,573.34 L593.89,581.62 L604.72,587.54 L616.25,589.97 L628.52,587.87 L640.75,581.79 L651.53,573.48 L660.57,564.19 L669.12,554.42 L678.27,544.56 L687.99,534.77 L697.84,525.11 L706.02,514.97 L703.66,504.20 L694.70,494.28 L684.32,484.79 L675.02,475.00 L666.70,464.95 L657.84,455.10 L647.56,446.06 L636.22,438.76 L624.31,434.17 Z M402.32,433.21 L390.57,436.33 L379.31,442.91 L368.64,451.79 L358.66,461.78 L349.47,471.75 L340.63,481.20 L330.96,490.66 L320.42,500.64 L315.47,511.07 L319.83,521.27 L329.59,530.96 L340.49,540.60 L349.58,550.55 L357.89,560.55 L367.19,570.23 L377.92,578.87 L389.57,585.52 L401.62,589.21 L413.54,588.98 L424.93,584.59 L435.67,577.08 L445.62,567.61 L454.69,557.33 L462.85,547.28 L471.08,537.51 L480.74,527.56 L489.27,517.15 L489.83,506.52 L482.75,496.41 L472.48,486.55 L463.26,476.43 L455.53,466.11 L447.30,456.01 L437.41,446.73 L426.25,439.19 L414.37,434.37 Z M510.31,310.04 L500.36,315.38 L490.59,326.16 L480.89,336.90 L471.24,345.78 L461.75,354.47 L452.67,364.38 L444.80,375.41 L439.10,387.13 L436.50,399.10 L437.87,410.89 L442.91,422.27 L450.57,433.13 L459.78,443.36 L469.48,452.86 L478.96,461.79 L488.44,470.94 L498.25,480.81 L508.32,487.95 L518.41,487.09 L528.37,478.28 L538.17,467.07 L547.80,457.87 L557.25,449.84 L566.50,440.99 L574.99,430.73 L581.78,419.46 L585.91,407.63 L586.45,395.65 L583.12,383.89 L576.80,372.53 L568.50,361.77 L559.23,351.80 L549.84,342.66 L540.39,333.58 L530.61,323.52 L520.48,313.96 Z';

  function logoMarkup(cls) {
    return '<svg class="' + (cls || 'rp-logo') + '" viewBox="312 307 398 410" role="img" aria-label="نشان رضوان">' +
      '<defs><linearGradient id="rp-gold" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0" stop-color="#EFD083"/><stop offset=".45" stop-color="#D3A443"/><stop offset="1" stop-color="#A97A22"/>' +
      '</linearGradient></defs>' +
      '<path fill="url(#rp-gold)" fill-rule="evenodd" d="' + LOGO_PATH + '"/></svg>';
  }

  /* لوگوی سازمان (از «تنظیمات ← عنوان و لوگوی شرکت» بارگذاری می‌شود و به‌صورت data URL
     در ورک‌اسپیس ذخیره می‌گردد). اگر لوگویی تنظیم نشده باشد، هیچ لوگویی چاپ نمی‌شود
     (نشان برنامه به‌جای لوگوی سازمان چاپ نمی‌شود). */
  function logoBlock(ws) {
    var src = ws && ws.companyLogo ? String(ws.companyLogo) : '';
    if (!src) return '';
    if (!/^data:image\/(png|jpe?g|gif|webp|svg\+xml);base64,/i.test(src)) return '';
    return '<img class="rp-logo rp-logo-img" src="' + src.replace(/"/g, '&quot;') + '" alt="لوگوی سازمان">';
  }

  /* ---------- CSS قالب (همهٔ سلکتورها با پیشوند rp- تا با رابط برنامه تداخل نکند) ---------- */
  var CSS = [
    '@page { size: A4 portrait; margin: 12mm 12mm 14mm; }',
    '.rp-sheet, .rp-sheet * { box-sizing: border-box; }',
    '.rp-doc { background: #eef1f5; padding: 14px 10px 26px; }',
    '.rp-sheet {',
    '  width: 210mm; min-height: 297mm; margin: 0 auto; padding: 14mm 12mm 16mm;',
    '  background: #fff; color: #111; position: relative;',
    '  border: 1px solid #e2e5ea; border-radius: 2px;',
    '  box-shadow: 0 8px 30px rgba(0,0,0,.12);',
    '  font-family: Vazirmatn, IRANSans, Tahoma, "Segoe UI", sans-serif;',
    '  font-size: 9.5pt; line-height: 1.6; direction: rtl; text-align: right;',
    '  -webkit-print-color-adjust: exact; print-color-adjust: exact;',
    '}',
    /* سربرگ */
    '.rp-header { display: flex; align-items: center; gap: 10px; padding-bottom: 8px; border-bottom: 2px solid #111; position: relative; }',
    '.rp-header:after { content: ""; position: absolute; right: 0; left: 0; bottom: -4px; height: 2px; background: linear-gradient(90deg,#EFD083,#D3A443 45%,#A97A22); }',
    '.rp-logo { width: 52px; height: 52px; flex: 0 0 52px; display: block; }',
    '.rp-logo-img { object-fit: contain; }',
    '.rp-head-text { flex: 1; min-width: 0; }',
    '.rp-company { font-size: 9pt; font-weight: 700; color: #444; }',
    '.rp-head-text h1 { margin: 2px 0 0; font-size: 14pt; line-height: 1.3; }',
    '.rp-sub { margin-top: 2px; color: #666; font-size: 8.3pt; }',
    '.rp-stamp { text-align: left; color: #666; font-size: 7.6pt; line-height: 1.9; white-space: nowrap; }',
    /* متادیتا */
    '.rp-meta { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin: 16px 0 10px; break-inside: avoid; }',
    '.rp-meta > div { border: 1px solid #d9d9d9; border-radius: 7px; padding: 5px 7px; }',
    '.rp-meta b { display: block; color: #666; font-size: 7.2pt; font-weight: 500; margin-bottom: 1px; }',
    '.rp-meta span { display: block; font-size: 8.8pt; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    /* بخش‌ها */
    '.rp-section { margin-top: 11px; }',
    '.rp-section-head { display: flex; align-items: center; gap: 8px; margin: 0 0 6px; break-after: avoid; page-break-after: avoid; }',
    '.rp-section-head h2 { margin: 0; font-size: 10.5pt; font-weight: 800; }',
    '.rp-section-head:after { content: ""; flex: 1; height: 1px; background: #d9d9d9; }',
    '.rp-box { border: 1px solid #d9d9d9; border-radius: 8px; padding: 7px 9px; background: #f7f8fa; font-size: 9.2pt; white-space: pre-wrap; break-inside: avoid; }',
    /* جدول‌ها */
    '.rp-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 8.5pt; }',
    '.rp-table thead { display: table-header-group; }',
    '.rp-table th { background: #111; color: #fff; border: 1px solid #111; padding: 4px; font-weight: 700; text-align: center; vertical-align: middle; }',
    '.rp-table td { border: 1px solid #d9d9d9; padding: 4px 5px; vertical-align: top; word-break: break-word; }',
    '.rp-table tbody tr:nth-child(even) td { background: #fafafa; }',
    '.rp-table tr { break-inside: avoid; page-break-inside: avoid; }',
    '.rp-num { text-align: center; color: #666; }',
    '.rp-center { text-align: center; }',
    '.rp-desc { margin-top: 2px; font-size: 7.9pt; font-weight: 400; color: #4b5563; line-height: 1.6; white-space: pre-wrap; }',
    '.rp-att { margin-top: 2px; font-size: 7.6pt; color: #4b5563; line-height: 1.6; }',
    '.rp-att b { font-weight: 700; color: #374151; }',
    '.rp-att-list { margin: 0; padding: 0; list-style: none; }',
    '.rp-att-list li { display: flex; align-items: baseline; gap: 6px; padding: 3px 0; border-bottom: 1px dashed #e2e5ea; font-size: 8.4pt; }',
    '.rp-att-list li:last-child { border-bottom: 0; }',
    '.rp-att-list .rp-att-name { flex: 1; min-width: 0; word-break: break-word; }',
    '.rp-att-list .rp-att-meta { flex: 0 0 auto; color: #6b7280; font-size: 7.4pt; white-space: nowrap; }',
    '.rp-badge { display: inline-block; padding: 1px 6px; border: 1px solid #bbb; border-radius: 999px; font-size: 7.3pt; white-space: nowrap; }',
    '.rp-progress { height: 5px; background: #e9e9e9; border-radius: 99px; overflow: hidden; margin-bottom: 2px; }',
    '.rp-progress > i { display: block; height: 100%; background: #111; }',
    '.rp-progress-text { font-size: 7.2pt; color: #666; text-align: center; }',
    /* گروه اقدامات هر مصوبه */
    '.rp-action-group { border: 1px solid #d9d9d9; border-radius: 8px; margin: 6px 0; overflow: hidden; break-inside: avoid; page-break-inside: avoid; }',
    '.rp-action-head { display: flex; align-items: center; gap: 8px; padding: 5px 8px; background: #f7f8fa; border-bottom: 1px solid #d9d9d9; }',
    '.rp-ref { display: inline-block; padding: 1px 7px; border-radius: 999px; background: #111; color: #fff; font-size: 7.3pt; white-space: nowrap; flex: 0 0 auto; }',
    '.rp-ref-title { font-size: 8.5pt; font-weight: 700; color: #222; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.rp-action-table th { background: #444; border-color: #444; }',
    '.rp-none { padding: 6px 8px; color: #666; font-size: 8pt; font-style: italic; }',
    /* امضاها */
    '.rp-sigs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 7px; margin-top: 6px; break-inside: avoid; page-break-inside: avoid; }',
    '.rp-sig { border: 1px solid #d9d9d9; border-radius: 8px; padding: 7px; min-height: 58px; display: flex; flex-direction: column; justify-content: space-between; break-inside: avoid; page-break-inside: avoid; }',
    '.rp-sig-line { border-top: 1px dashed #999; margin: 6px 0 4px; }',
    '.rp-sig-name { text-align: center; font-size: 8.4pt; font-weight: 700; }',
    '.rp-sig-status { text-align: center; font-size: 7.3pt; color: #666; }',
    /* پانویس */
    '.rp-foot { margin-top: 14px; padding-top: 6px; border-top: 1px solid #e6e6e6; display: flex; justify-content: space-between; color: #777; font-size: 7.4pt; }',
    /* نوار ابزار فایل خروجی */
    '.rp-toolbar { position: sticky; top: 0; z-index: 5; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 8px 12px; background: #fff; border-bottom: 1px solid #e2e5ea; font-family: Vazirmatn, Tahoma, "Segoe UI", sans-serif; direction: rtl; }',
    '.rp-toolbar button { border: 1px solid #bbb; background: #fff; color: #111; border-radius: 8px; padding: 6px 11px; font: inherit; cursor: pointer; }',
    '.rp-toolbar button.rp-primary { background: #111; color: #fff; border-color: #111; }',
    '.rp-toolbar .rp-spacer { flex: 1; }',
    '.rp-toolbar label { display: flex; align-items: center; gap: 4px; font-size: 9pt; color: #333; cursor: pointer; white-space: nowrap; }',
    '.rp-hidden { display: none !important; }',
    /* چاپ */
    '@media print {',
    '  .rp-doc { background: #fff; padding: 0; }',
    '  .rp-toolbar { display: none !important; }',
    '  .rp-sheet { width: auto; min-height: auto; margin: 0; padding: 0; border: 0; box-shadow: none; }',
    /* سربرگ در چاپ جریان عادی دارد تا روی محتوا نیفتد؛ فاصلهٔ زیر آن هم حفظ می‌شود. */
    '  .rp-header { position: static; margin: 0 0 5mm; padding: 0 0 3mm; }',
    '  .rp-meta { margin-top: 0; }',
    '}',
    '@media (max-width: 900px) {',
    '  .rp-sheet { width: 100%; min-height: auto; margin: 0; padding: 12px; box-shadow: none; border: 0; }',
    '  .rp-meta { grid-template-columns: repeat(2, 1fr); }',
    '  .rp-sigs { grid-template-columns: repeat(2, 1fr); }',
    '}'
  ].join('\n');

  /* ---------- بخش‌های سند ---------- */
  function progress(v) {
    return '<div class="rp-progress"><i style="width:' + pct(v) + '%"></i></div>' +
      '<div class="rp-progress-text">' + faPct(v) + '</div>';
  }

  /* توضیحات زیر عنوان (دستور کار / مصوبه) — اگر خالی باشد چیزی چاپ نمی‌شود */
  function descLine(v) {
    var s = String(v == null ? '' : v).trim();
    if (!s) return '';
    return '<div class="rp-desc">' + T(s) + '</div>';
  }

  /* نام پیوست‌های یک آیتم (دستور کار / مصوبه / اقدام) — اگر پیوستی نباشد چیزی چاپ نمی‌شود */
  function attLine(list) {
    if (!list || !list.length) return '';
    var names = list.map(function (a) {
      return T((a && (a.name || a.fileName)) || 'پیوست');
    }).join('، ');
    return '<div class="rp-att"><b>📎 پیوست: </b>' + names + '</div>';
  }

  function typeName(ws, m) {
    var types = (ws && ws.meetingTypes) || [];
    for (var i = 0; i < types.length; i++) if (types[i] && types[i].id === m.meetingTypeId) return types[i].name || '';
    return '';
  }

  function secMinutes(m) {
    if (!m.minutes) return '';
    return '<section class="rp-section" data-rp-section="minutes">' +
      '<div class="rp-section-head"><h2>متن صورت‌جلسه</h2></div>' +
      '<div class="rp-box">' + T(m.minutes) + '</div></section>';
  }

  function secAgenda(m) {
    var rows = (m.agendas || []).map(function (a, i) {
      return '<tr>' +
        '<td class="rp-num">' + faNum(i + 1) + '</td>' +
        '<td>' + T(a.title || '') + descLine(a.note || a.description) + attLine(a.attachments) + '</td>' +
        '<td class="rp-center">' + T(a.presenter || '—') + '</td>' +
        '<td class="rp-center"><span class="rp-badge">' + T(agendaStatusLabel(a.status)) + '</span></td>' +
        '</tr>';
    }).join('');
    return '<section class="rp-section" data-rp-section="agenda">' +
      '<div class="rp-section-head"><h2>دستور کارها</h2></div>' +
      '<table class="rp-table"><colgroup><col style="width:6%"><col style="width:54%"><col style="width:17%"><col style="width:23%"></colgroup>' +
      '<thead><tr><th>#</th><th>عنوان دستور کار</th><th>ارائه‌دهنده</th><th>وضعیت</th></tr></thead>' +
      '<tbody>' + (rows || '<tr><td colspan="4" class="rp-center">دستور کاری ثبت نشده است.</td></tr>') + '</tbody>' +
      '</table></section>';
  }

  function secDecisions(m) {
    var rows = (m.resolutions || []).map(function (r, i) {
      return '<tr>' +
        '<td class="rp-num">' + faNum(i + 1) + '</td>' +
        '<td>' + T(r.title || '') + descLine(r.note || r.description) + attLine(r.attachments) + '</td>' +
        '<td class="rp-center">' + T(ownersText(r) || '—') + '</td>' +
        '<td class="rp-center">' + T(r.due || '—') + '</td>' +
        '<td class="rp-center"><span class="rp-badge">' + T(resolutionStatusLabel(r.status)) + '</span></td>' +
        '<td>' + progress(r.progress) + '</td>' +
        '</tr>';
    }).join('');
    return '<section class="rp-section" data-rp-section="decisions">' +
      '<div class="rp-section-head"><h2>مصوبات</h2></div>' +
      '<table class="rp-table"><colgroup><col style="width:6%"><col style="width:44%"><col style="width:16%"><col style="width:12%"><col style="width:10%"><col style="width:12%"></colgroup>' +
      '<thead><tr><th>#</th><th>عنوان</th><th>مسئول</th><th>مهلت</th><th>وضعیت</th><th>پیشرفت</th></tr></thead>' +
      '<tbody>' + (rows || '<tr><td colspan="6" class="rp-center">مصوبه‌ای ثبت نشده است.</td></tr>') + '</tbody>' +
      '</table></section>';
  }

  function secActions(m) {
    var groups = (m.resolutions || []).map(function (r, i) {
      var hist = (r.history || []);
      var rows = hist.map(function (h, hi) {
        return '<tr>' +
          '<td class="rp-num">' + faNum(hi + 1) + '</td>' +
          '<td>' + T(h.note || h.text || '—') + attLine(h.attachments) + '</td>' +
          '<td class="rp-center">' + T(h.actor || '—') + '</td>' +
          '<td class="rp-center">' + T(h.date || '—') + '</td>' +
          '<td>' + progress(h.progress) + '</td>' +
          '</tr>';
      }).join('');
      return '<div class="rp-action-group">' +
        '<div class="rp-action-head">' +
        '<span class="rp-ref">مصوبه ' + faNum(i + 1) + '</span>' +
        '<span class="rp-ref-title">' + T(r.title || '') + '</span>' +
        '</div>' +
        (hist.length
          ? '<table class="rp-table rp-action-table"><colgroup><col style="width:6%"><col style="width:46%"><col style="width:16%"><col style="width:14%"><col style="width:18%"></colgroup>' +
          '<thead><tr><th>#</th><th>شرح اقدام</th><th>اقدام‌کننده</th><th>تاریخ</th><th>پیشرفت</th></tr></thead>' +
          '<tbody>' + rows + '</tbody></table>'
          : '<div class="rp-none">اقدامی برای این مصوبه ثبت نشده است.</div>') +
        '</div>';
    }).join('');
    return '<section class="rp-section" data-rp-section="actions">' +
      '<div class="rp-section-head"><h2>اقدامات</h2></div>' +
      (groups || '<div class="rp-none">اقدامی ثبت نشده است.</div>') +
      '</section>';
  }

  function secSignatures(m) {
    var list = (m.attendees || []).filter(function (a) { return (a.status || 'present') !== 'absent'; });
    if (!list.length) return '';
    var items = list.map(function (a) {
      return '<div class="rp-sig">' +
        '<div class="rp-sig-line"></div>' +
        '<div class="rp-sig-name">' + T(a.name || '—') + '</div>' +
        '<div class="rp-sig-status">' + T(attendeeStatusLabel(a.status)) + '</div>' +
        '</div>';
    }).join('');
    return '<section class="rp-section" data-rp-section="signatures">' +
      '<div class="rp-section-head"><h2>امضای حاضران</h2></div>' +
      '<div class="rp-sigs">' + items + '</div></section>';
  }

  /* فهرست همهٔ پیوست‌های جلسه (سطح جلسه + دستور کارها + مصوبات + اقدامات) */
  function collectAttachments(m) {
    var out = [];
    function add(list, where) {
      (list || []).forEach(function (a) {
        if (!a) return;
        out.push({ name: (a.name || a.fileName || 'پیوست'), size: a.size || 0, where: where });
      });
    }
    add(m.attachments, 'جلسه');
    (m.agendas || []).forEach(function (a, i) {
      add(a && a.attachments, 'دستور کار ' + faNum(i + 1) + (a && a.title ? (' — ' + a.title) : ''));
    });
    (m.resolutions || []).forEach(function (r, i) {
      add(r && r.attachments, 'مصوبه ' + faNum(i + 1) + (r && r.title ? (' — ' + r.title) : ''));
      ((r && r.history) || []).forEach(function (h, hi) {
        add(h && h.attachments, 'اقدام مصوبه ' + faNum(i + 1) + ' #' + faNum(hi + 1));
      });
    });
    return out;
  }

  function sizeText(n) {
    n = Number(n) || 0;
    if (n <= 0) return '';
    if (n < 1024) return faNum(n) + ' بایت';
    if (n < 1024 * 1024) return faNum(Math.round(n / 1024)) + ' کیلوبایت';
    return faNum((Math.round(n / (1024 * 1024) * 10) / 10)) + ' مگابایت';
  }

  function secAttachments(m) {
    var list = collectAttachments(m);
    if (!list.length) return '';
    var items = list.map(function (a) {
      return '<li><span class="rp-att-name">📎 ' + T(a.name) + '</span>' +
        '<span class="rp-att-meta">' + T(a.where) + (a.size ? ' • ' + sizeText(a.size) : '') + '</span></li>';
    }).join('');
    return '<section class="rp-section" data-rp-section="attachments">' +
      '<div class="rp-section-head"><h2>پیوست‌ها</h2></div>' +
      '<div class="rp-box"><ul class="rp-att-list">' + items + '</ul></div></section>';
  }

  function headerBlock(m, ws, sub) {
    return '<header class="rp-header">' +
      logoBlock(ws) +
      '<div class="rp-head-text">' +
      ((ws && ws.companyTitle) ? '<div class="rp-company">' + T(ws.companyTitle) + '</div>' : '') +
      '<h1>' + T(m.title || 'صورت‌جلسه') + '</h1>' +
      (sub ? '<div class="rp-sub">' + T(sub) + '</div>' : '') +
      '</div>' +
      '<div class="rp-stamp">' + T(m.date || '') + '</div>' +
      '</header>';
  }

  function metaBlock(m, type, attendeeCount) {
    var cells = [];
    function push(k, v) { if (v !== undefined && v !== null && String(v).trim() !== '') cells.push([k, v]); }
    push('تاریخ', m.date);
    push('ساعت', (m.startTime || m.endTime) ? ((m.startTime || '—') + ' – ' + (m.endTime || '—')) : '');
    push('مکان', m.location);
    push('دبیر', m.secretary);
    push('وضعیت', meetingStatusLabel(m.status));
    push('نوع جلسه', type);
    push('شماره', m.number ? ('#' + m.number) : '');
    push('حاضران', attendeeCount ? faNum(attendeeCount) + ' نفر' : '');
    push('دلیل تأخیر', m.delayReason);
    if (!cells.length) return '';
    return '<section class="rp-meta">' + cells.map(function (c) {
      return '<div><b>' + T(c[0]) + '</b><span>' + T(c[1]) + '</span></div>';
    }).join('') + '</section>';
  }

  var ALL_SECTIONS = ['minutes', 'agenda', 'decisions', 'actions', 'attachments', 'signatures'];
  function sectionEnabled(opts, key) {
    if (!opts || !opts.sections) return true;
    var s = opts.sections;
    return s[key] === undefined ? true : !!s[key];
  }

  /* بدنهٔ برگه (بدون پوشش) — برای پیش‌نمایش درون برنامه و چاپ */
  function sheet(meeting, ws, opts) {
    opts = opts || {};
    var m = meeting || {};
    var type = opts.typeName !== undefined ? opts.typeName : typeName(ws, m);
    var sub = [];
    if (type) sub.push(type);
    if (m.number) sub.push('جلسه #' + faNum(m.number));
    sub.push(meetingStatusLabel(m.status));
    var attTotal = (m.attendees || []).length;
    var body =
      headerBlock(m, ws, sub.join(' • ')) +
      metaBlock(m, type, attTotal) +
      (sectionEnabled(opts, 'minutes') ? secMinutes(m) : '') +
      (sectionEnabled(opts, 'agenda') ? secAgenda(m) : '') +
      (sectionEnabled(opts, 'decisions') ? secDecisions(m) : '') +
      (sectionEnabled(opts, 'actions') ? secActions(m) : '') +
      (sectionEnabled(opts, 'attachments') ? secAttachments(m) : '') +
      (sectionEnabled(opts, 'signatures') ? secSignatures(m) : '');
    var foot = opts.footer === false ? '' :
      '<div class="rp-foot"><span>' + T((ws && ws.companyTitle) || '') + '</span>' +
      '<span>' + T(opts.footerNote || 'سامانهٔ رضوان — جلسه‌ساز') + '</span></div>';
    return '<div class="rp-sheet">' + body + foot + '</div>';
  }

  /* سند کامل و مستقل (فایل خروجی/ذخیره‌شده) */
  function fullDocument(meeting, ws, opts) {
    opts = opts || {};
    var m = meeting || {};
    var embed = '';
    if (opts.embeddedJson) {
      embed = '<script type="application/json" id="resa-data">' +
        String(opts.embeddedJson).replace(/</g, '\\u003c') + '<\/script>\n';
    }
    var keys = ALL_SECTIONS;
    var toggleLabels = { minutes: 'متن صورت‌جلسه', agenda: 'دستور کارها', decisions: 'مصوبات', actions: 'اقدامات', attachments: 'پیوست‌ها', signatures: 'امضاها' };
    var toggles = keys.map(function (k) {
      var on = sectionEnabled(opts, k) && sectionHasContent(meeting || {}, k);
      return '<label' + (on ? '' : ' class="rp-hidden"') + '><input type="checkbox" data-rp-toggle="' + k + '"' + (on ? ' checked' : '') + '> ' + toggleLabels[k] + '</label>';
    });
    return '<!doctype html>\n<html lang="fa" dir="rtl">\n<head>\n<meta charset="utf-8">\n' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
      '<title>' + esc((meeting && meeting.title) || 'صورت‌جلسه') + '</title>\n' +
      '<style>\n' + CSS + '\n</style>\n</head>\n<body>\n' +
      '<div class="rp-doc">\n' +
      '<div class="rp-toolbar">' +
      '<button class="rp-primary" onclick="window.print()">🖨 چاپ / ذخیرهٔ PDF</button>' +
      '<span class="rp-spacer"></span>' +
      toggles.join('') +
      '</div>\n' +
      sheet(meeting, ws, opts) + '\n' +
      '</div>\n' +
      embed +
      '<script>\n(function(){' +
      'var d=document.querySelector(".rp-doc");' +
      'd.addEventListener("change",function(e){' +
      'var k=e.target&&e.target.getAttribute&&e.target.getAttribute("data-rp-toggle");' +
      'if(!k)return;var s=d.querySelector("[data-rp-section=\'"+k+"\']");' +
      'if(s)s.classList.toggle("rp-hidden",!e.target.checked);' +
      '});' +
      '})();\n<\/script>\n</body>\n</html>';
  }

  function sectionHasContent(m, key) {
    if (key === 'minutes') return !!m.minutes;
    if (key === 'agenda') return !!(m.agendas && m.agendas.length);
    if (key === 'decisions') return !!(m.resolutions && m.resolutions.length);
    if (key === 'actions') return !!(m.resolutions && m.resolutions.some(function (r) { return r && r.history && r.history.length; }));
    if (key === 'attachments') return collectAttachments(m).length > 0;
    if (key === 'signatures') return !!(m.attendees && m.attendees.some(function (a) { return (a.status || 'present') !== 'absent'; }));
    return true;
  }

  var API = {
    css: function () { return CSS; },
    sheet: sheet,
    document: fullDocument,
    sectionHasContent: sectionHasContent,
    sections: ALL_SECTIONS.slice(),
    faNum: faNum,
    esc: esc,
    meetingStatusLabel: meetingStatusLabel,
    resolutionStatusLabel: resolutionStatusLabel,
    agendaStatusLabel: agendaStatusLabel,
    attendeeStatusLabel: attendeeStatusLabel,
    ownersText: ownersText,
    collectAttachments: collectAttachments
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  root.RezvanPrint = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
