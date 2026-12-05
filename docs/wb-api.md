# API учебного WB: результаты разведки

Дата: 05.12.2026. Только чтение. Повторить: `npm run explore` (нужен `.env` с `WB_TOKEN`).
Скрипт пишет в `docs/explore/` (в `.gitignore`): `summary.json`, `calls.json` (все запросы с заголовками ответа и телами), `stocks-before.json` (снимок остатков «Основного склада» до любых записей).

Документация dev.wildberries.ru из автоматического клиента не открывается (HTTP 498), OpenAPI-схему учебный WB не отдаёт. Всё ниже — по реальным ответам.

## Авторизация

Заголовок `Authorization: <JWT>` без `Bearer`. Один токен работает для всех трёх хостов.

## Методы

| Метод | Ответ | Заметки |
|---|---|---|
| `GET {common}/ping` (и `/ping` на других хостах) | `200 {"TS":"…","Status":"OK"}` | проверка токена и адреса |
| `GET {marketplace}/api/v3/warehouses` | `200 [{name, officeId, id, cargoType, deliveryType, isDeleting, isProcessing}]` | лимит очень маленький: после 1 запроса `remaining=0` |
| `POST {content}/content/v2/get/cards/list` | `200 {cards:[…], cursor:{updatedAt, nmID, total}}` | пагинация курсором, `limit` 100; конец, когда `total < limit` |
| `POST {marketplace}/api/v3/stocks/{warehouseId}` (чтение) | `200 {"stocks":[{"chrtId":…, "amount":…}]}` | тело `{"chrtIds":[…]}`; с `{"skus":[…]}` → `400 {"code":"IncorrectRequestBody","message":"Incorrect required body"}` |
| `PUT {marketplace}/api/v3/stocks/{warehouseId}` (запись) | — | ещё не вызывали; по аналогии с чтением ожидаем `{"stocks":[{"chrtId":…, "amount":…}]}` |

**Вывод: остатки работают по `chrtId`, не по баркоду.** Нужно сопоставление баркод → `chrtId` из карточек: `cards[].sizes[].chrtID` и `cards[].sizes[].skus[]`.

## Склады

```json
[
  {"name":"Склад Люберцы","officeId":573,"id":517449,"cargoType":1,"deliveryType":1},
  {"name":"Основной склад","officeId":639,"id":843941,"cargoType":1,"deliveryType":1}
]
```

Наш — «Основной склад», `id=843941`. «Склад Люберцы» (517449) — чужой проект, не трогаем и не читаем.

## Лимиты и 429

- На каждом ответе `x-ratelimit-remaining`. Лимиты разные по методам: ping ~100, cards/list ~5, warehouses и stocks — 1 запрос (`x-ratelimit-limit: 1`).
- Чтение остатков пачками по 1000 подряд даёт 429 на второй пачке.
- Ответ 429, `content-type: application/problem+json`:
  - заголовки `x-ratelimit-limit: 1`, `x-ratelimit-reset: 1`, `x-ratelimit-retry: 1` (секунды);
  - тело: `{"title":"too many requests","detail":"limited by marketplace","code":"","requestId":"…","origin":"ag-marketplace","status":429,"statusText":"Too Many Requests","timestamp":"…"}`.
- После ожидания `x-ratelimit-retry` секунд повтор проходит.
- **Вывод для п. 3 ТЗ (20 потоков):** параллельность на этом методе невозможна в принципе: лимит 1 запрос в окне. Последовательно с ожиданием по `x-ratelimit-retry`.

## Данные кабинета vs `stocks.csv`

| | |
|---|---|
| Карточек | 582 |
| Размеров (`chrtId`) | 2904 |
| Баркодов на WB | 2934 |
| Размеров с двумя баркодами | **30** |
| Уникальных баркодов в CSV | 3035 |
| Совпало с WB | 2915 |
| **Есть в CSV, нет на WB** | **120** (6 из них с остатком 0; кривые строки сюда не входят) |
| Есть на WB, нет в CSV | 19 |
| Остатков на складе > 0 / = 0 | 2775 / 159 |

### Размеры с двумя баркодами (ловушка)

У 30 размеров по два баркода, **оба есть в CSV, с разными остатками**, а на WB у размера один остаток. Чтение остатков возвращает такой `chrtId` дважды (по записи на баркод) с одинаковым значением. Текущий остаток на WB ни в одном из 30 случаев не равен сумме значений из CSV.

Пример: `chrtId 376261630`, баркоды `2069623859103` = 81 и `2088578736451` = 48 в CSV, на WB 104.

Вопрос владельцу: см. `docs/decisions.md`, п. 12.
