import type { RowErrorReason } from './csv.ts';
import type { ItemProblemReason } from './plan.ts';
import type { PassOutcome, StatusSnapshot, SyncReport } from './status.ts';

const REFRESH_SEC = 30;
const MS_IN_SEC = 1000;
const SEC_IN_MIN = 60;
const MIN_IN_HOUR = 60;

export interface LiveFileInfo {
  path: string;
  modifiedAt: string | null;
}

export interface PageModel {
  snapshot: StatusSnapshot | null;
  file: LiveFileInfo;
  staleAfterMin: number;
  now: Date;
}

type Severity = 'good' | 'warn' | 'bad';

const OUTCOMES: Record<PassOutcome, { label: string; severity: Severity }> = {
  ok: { label: 'Успешно', severity: 'good' },
  unchanged: { label: 'Файл не менялся', severity: 'good' },
  dry_run: { label: 'Пробный проход (DRY_RUN)', severity: 'warn' },
  partial: { label: 'Частично', severity: 'warn' },
  unstable: { label: 'Файл записывается', severity: 'warn' },
  failed: { label: 'Ошибка', severity: 'bad' },
  stale: { label: 'Файл устарел или его нет', severity: 'bad' },
  needs_confirmation: { label: 'Ждёт подтверждения', severity: 'bad' },
};

const ROW_REASONS: Record<RowErrorReason, string> = {
  wrong_column_count: 'Неверное число колонок',
  empty_warehouse: 'Не указан склад',
  invalid_barcode: 'Баркод не из цифр',
  empty_amount: 'Пустой остаток',
  negative_amount: 'Отрицательный остаток',
  fractional_amount: 'Дробный остаток',
  invalid_amount: 'Остаток — не число',
  conflicting_duplicate: 'Баркод повторяется с разными остатками',
  duplicate_of_invalid: 'У этого баркода есть кривая строка',
};

const PROBLEM_REASONS: Record<ItemProblemReason, string> = {
  not_on_wb: 'Баркода нет в карточках WB',
  unknown_warehouse: 'Склад из файла не сопоставлен со складом WB',
  size_has_invalid_line: 'У размера кривая строка по другому баркоду',
  size_incomplete: 'В файле не все баркоды размера',
  rejected_by_wb: 'WB отклонил',
  batch_failed: 'Запрос не прошёл',
  not_applied: 'WB принял, но остаток не изменился',
};

const escapeHtml = (value: unknown): string =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

const formatTime = (iso: string | null): string => {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'medium' }).format(new Date(iso));
};

const formatAge = (fromIso: string | null, now: Date): string => {
  if (!fromIso) return '—';
  const totalMin = Math.floor((now.getTime() - new Date(fromIso).getTime()) / MS_IN_SEC / SEC_IN_MIN);
  if (totalMin < 1) return 'меньше минуты';
  const hours = Math.floor(totalMin / MIN_IN_HOUR);
  return hours > 0 ? `${hours} ч ${totalMin % MIN_IN_HOUR} мин` : `${totalMin} мин`;
};

const durationSec = (report: SyncReport): string =>
  ((new Date(report.finishedAt).getTime() - new Date(report.startedAt).getTime()) / MS_IN_SEC).toFixed(1);

const renderBanner = ({ snapshot, now }: PageModel): string => {
  if (!snapshot) {
    return '<section class="banner banner--warn" role="status"><p class="banner__title">Проходов ещё не было</p></section>';
  }
  const { outcome, message, finishedAt } = snapshot.lastCheck;
  const { label, severity } = OUTCOMES[outcome];
  return `<section class="banner banner--${severity}" role="${severity === 'bad' ? 'alert' : 'status'}">
    <p class="banner__title">${escapeHtml(label)}</p>
    <p class="banner__text">${escapeHtml(message)}</p>
    <p class="banner__meta">Последняя проверка: ${escapeHtml(formatTime(finishedAt))} МСК (${escapeHtml(formatAge(finishedAt, now))} назад)</p>
  </section>`;
};

const renderFile = ({ file, staleAfterMin, now }: PageModel): string => {
  const isStale = !file.modifiedAt || now.getTime() - new Date(file.modifiedAt).getTime() > staleAfterMin * SEC_IN_MIN * MS_IN_SEC;
  return `<section class="panel" aria-labelledby="file-title">
    <h2 class="panel__title" id="file-title">Файл выгрузки</h2>
    <dl class="facts">
      <div class="facts__item"><dt class="facts__label">Путь</dt><dd class="facts__value"><code>${escapeHtml(file.path)}</code></dd></div>
      <div class="facts__item"><dt class="facts__label">Изменён</dt><dd class="facts__value">${file.modifiedAt ? `${escapeHtml(formatTime(file.modifiedAt))} МСК` : 'файла нет'}</dd></div>
      <div class="facts__item"><dt class="facts__label">Возраст</dt><dd class="facts__value${isStale ? ' facts__value--bad' : ''}">${escapeHtml(formatAge(file.modifiedAt, now))} (порог ${staleAfterMin} мин)</dd></div>
    </dl>
  </section>`;
};

const renderSync = (report: SyncReport | null): string => {
  if (!report) {
    return '<section class="panel" aria-labelledby="sync-title"><h2 class="panel__title" id="sync-title">Последняя отправка</h2><p>Отправок ещё не было.</p></section>';
  }
  const { counts } = report;
  const facts: Array<[string, string | number, boolean?]> = [
    ['Когда', `${formatTime(report.finishedAt)} МСК, ${durationSec(report)} с`],
    ['Итог', OUTCOMES[report.outcome].label],
    ['Склады', report.warehouses.length > 0 ? report.warehouses.map((w) => `${w.name} (${w.id})`).join(', ') : '—'],
    ['Строк в файле', counts.fileRows],
    ['Размеров к сверке', counts.sizesPlanned],
    ['Уже совпадали с WB', counts.alreadyActual],
    ['Отправлено', counts.sent],
    ['Обновлено', counts.applied],
    ['Не прошло (товары)', counts.problems, counts.problems > 0],
    ['Кривых строк в файле', counts.rowErrors, counts.rowErrors > 0],
  ];
  return `<section class="panel" aria-labelledby="sync-title">
    <h2 class="panel__title" id="sync-title">Последняя отправка${report.dryRun ? ' (DRY_RUN — в WB ничего не записано)' : ''}</h2>
    <p class="panel__text">${escapeHtml(report.message)}</p>
    <dl class="facts">${facts.map(([label, value, bad]) => `
      <div class="facts__item"><dt class="facts__label">${escapeHtml(label)}</dt><dd class="facts__value${bad ? ' facts__value--bad' : ''}">${escapeHtml(value)}</dd></div>`).join('')}
    </dl>
  </section>`;
};

const renderTable = (id: string, title: string, headers: string[], rows: string[][]): string => {
  if (rows.length === 0) return '';
  return `<section class="panel" aria-labelledby="${id}">
    <h2 class="panel__title" id="${id}">${escapeHtml(title)}: ${rows.length}</h2>
    <div class="table-wrap">
      <table class="table">
        <thead><tr>${headers.map((h) => `<th class="table__head" scope="col">${escapeHtml(h)}</th>`).join('')}</tr></thead>
        <tbody>${rows.map((cells) => `<tr>${cells.map((c) => `<td class="table__cell">${escapeHtml(c)}</td>`).join('')}</tr>`).join('')}</tbody>
      </table>
    </div>
  </section>`;
};

const renderFailures = (report: SyncReport | null): string => {
  if (!report) return '';
  return [
    renderTable('problems-title', 'Не прошло: товары', ['Склад', 'Баркоды', 'chrtId', 'Причина', 'Подробности'],
      report.problems.map((p) => [p.warehouse ?? '—', p.barcodes.join(', ') || '—', p.chrtId === null ? '—' : String(p.chrtId), PROBLEM_REASONS[p.reason], p.detail ?? ''])),
    renderTable('rows-title', 'Не прошло: строки файла (пропущены, на WB не тронуты)', ['Строка', 'Склад', 'Содержимое', 'Причина'],
      report.rowErrors.map((e) => [String(e.line), e.warehouse || '—', e.raw, ROW_REASONS[e.reason]])),
  ].join('');
};

const STYLES = `
  :root { color-scheme: light; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; color: #1a1a1a; background: #f5f5f4; }
  body { margin: 0; }
  .page { max-width: 1100px; margin: 0 auto; padding: 24px 16px 48px; }
  .page__title { font-size: 1.5rem; margin: 0 0 16px; }
  .page__footer { color: #4a4a4a; font-size: .875rem; margin-top: 24px; }
  .banner { border-radius: 8px; padding: 16px 20px; margin-bottom: 16px; border-left: 6px solid; }
  .banner--good { background: #e7f5ea; border-color: #1e7b34; }
  .banner--warn { background: #fff5db; border-color: #9a6700; }
  .banner--bad { background: #fde8e8; border-color: #b42318; }
  .banner__title { font-weight: 700; font-size: 1.125rem; margin: 0 0 4px; }
  .banner__text { margin: 0 0 4px; }
  .banner__meta { margin: 0; color: #4a4a4a; font-size: .875rem; }
  .panel { background: #fff; border-radius: 8px; padding: 16px 20px; margin-bottom: 16px; box-shadow: 0 1px 2px rgb(0 0 0 / .08); }
  .panel__title { font-size: 1.125rem; margin: 0 0 12px; }
  .panel__text { margin: 0 0 12px; }
  .facts { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px 24px; margin: 0; }
  .facts__label { color: #4a4a4a; font-size: .875rem; }
  .facts__value { margin: 0; font-weight: 600; }
  .facts__value--bad { color: #b42318; }
  .table-wrap { overflow-x: auto; max-height: 480px; overflow-y: auto; }
  .table { border-collapse: collapse; width: 100%; font-size: .875rem; }
  .table__head { position: sticky; top: 0; background: #f0f0ef; text-align: left; padding: 8px; }
  .table__cell { border-top: 1px solid #e5e5e4; padding: 6px 8px; vertical-align: top; word-break: break-word; }
`;

export const renderPage = (model: PageModel): string => {
  const lastSync = model.snapshot?.lastSync ?? null;
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="${REFRESH_SEC}">
  <title>Остатки WB — статус</title>
  <style>${STYLES}</style>
</head>
<body>
  <main class="page">
    <h1 class="page__title">Остатки WB: статус синхронизации</h1>
    ${renderBanner(model)}
    ${renderFile(model)}
    ${renderSync(lastSync)}
    ${renderFailures(lastSync)}
    <footer class="page__footer">Страница обновляется каждые ${REFRESH_SEC} с. Данные в JSON: <a href="/status.json">/status.json</a></footer>
  </main>
</body>
</html>`;
};
