# Подписка «Безлимит» и ЮKassa

Бесплатно каждому посетителю даётся 5 конвертаций. После них можно оформить «Безлимит» за 199 ₽ в месяц с автопродлением и отменой в любой момент. Цена, период и лимит заданы в одном месте, `backend/billing/plan.mjs`, и его читают и сервер, и сайт.

## Как это устроено

- Счётчик бесплатных конвертаций ведёт сервер. Посетителя он узнаёт по подписанной cookie `wd_vid` (HttpOnly, SameSite=Lax, Secure). Дополнительно действует мягкий дневной предел на IP (`FREE_IP_DAILY`, по умолчанию 30). IP при этом хранится только в виде HMAC-хэша и не дольше 2 суток. Конвертация, которая закончилась ошибкой, в счёт не идёт.
- Конвертации в браузерном режиме сайт считает сам и показывает paywall после пятой.
- Оплата идёт через ЮKassa API v3. Первый платёж создаётся с `save_payment_method: true`, `capture: true` и подтверждением `redirect`.
  - Подписка включается только по `payment.succeeded`. Сервер не доверяет телу уведомления и перечитывает платёж из API.
  - Повторное уведомление ничего не меняет.
  - Если сумма или валюта не совпадают, платёж отклоняется.
- Продление происходит раз в месяц по сохранённому способу оплаты и в ту же дату. 31 января превращается в 28 февраля, затем в 28 марта.
  - Если списание не прошло, следующая попытка будет через сутки, всего не больше 3 попыток. Потом подписка закрывается.
  - Пока идут повторы, доступ сохраняется.
  - `permission_revoked` (клиент отозвал разрешение на списания) закрывает подписку сразу.
- После отмены автопродление отключается, а доступ сохраняется до конца оплаченного периода.
- Полный возврат (`refund.succeeded`) прекращает доступ.
- Ключ доступа вида `WD-XXXX-XXXX-XXXX` показывается после оплаты и указывается в назначении платежа. На другом устройстве его вводят в разделе «У меня есть подписка» на странице `/ru/subscription/`.
- Данные хранятся в JSON с атомарной записью: временный файл, fsync, rename, права 0600. Файл: `/var/lib/wase-download-billing/billing.json`. Рядом лежит `cookie-secret`, ключ подписи cookie, если не задан `BILLING_SECRET`.
- Пока ключей ЮKassa нет, всё работает, кроме самой оплаты: кнопка «Оплатить» показывает «Оплата подключается, попробуйте позже».

## Подключение ключей на сервере

1. Создать файл ключей. Владелец root, права 0600, в git не попадает:

   ```sh
   install -d -m 0755 /etc/wase-download
   install -m 0600 -o root -g root /dev/null /etc/wase-download/billing.env
   cat > /etc/wase-download/billing.env <<'EOF'
   YOOKASSA_SHOP_ID=123456
   YOOKASSA_SECRET_KEY=live_...
   # YOOKASSA_TEST=1   # для тестового магазина (ключ test_... включает тест сам)
   EOF
   ```

2. Юнит (`deploy/wase-download-api.service`, на проде это drop-in `/etc/systemd/system/wase-download-api.service.d/billing.conf`) уже подключает этот файл и папку данных:

   ```ini
   [Service]
   EnvironmentFile=-/etc/wase-download/billing.env
   StateDirectory=wase-download-billing
   StateDirectoryMode=0700
   Environment=BILLING_DATA_DIR=/var/lib/wase-download-billing
   ```

3. Применить: `systemctl daemon-reload && systemctl restart wase-download-api`. В журнале должна появиться строка `Billing: ЮKassa live mode` (или `test mode`). Посмотреть: `journalctl -u wase-download-api -n 20`.

nginx и остальные сервисы трогать не нужно: `/api/` уже проксируется на 127.0.0.1:5189.

## Настройки в личном кабинете ЮKassa

- **HTTP-уведомления**, URL: `https://wase.download/api/billing/yookassa/webhook`.
- **События:** `payment.succeeded`, `payment.canceled`, `refund.succeeded`.
- **Автоплатежи:** их включает менеджер ЮKassa по запросу. Без них `save_payment_method` не сработает и продлений не будет.
- **Адрес возврата** не задаётся: он передаётся в каждом платеже (`/<язык>/subscription/?paid=1`).

## Тестирование

1. Создать тестовый магазин в ЮKassa и записать его `shopId` и ключ `test_...` в `billing.env`, затем перезапустить API.
2. На сайте сделать 5 конвертаций. Должен появиться paywall. Нажать «Оформить», отметить согласие и нажать «Оплатить».
3. На странице ЮKassa оплатить тестовой картой `5555 5555 5555 4477` (срок любой в будущем, CVC любой). Другие карты и сценарии отказов описаны в документации ЮKassa: https://yookassa.ru/developers/payment-acceptance/testing-and-going-live/testing
4. После возврата на `/ru/subscription/?paid=1` страница сама опросит статус. Должны появиться «Подписка активна» и ключ доступа.
5. Проверить уведомления: в кабинете ЮKassa отправить тестовое уведомление. Ответ 200 означает, что всё в порядке. Ответ 400 `unknown_object` для несуществующего платежа тоже нормален.
6. Отмена, возобновление и ключ на другом устройстве проверяются на странице `/ru/subscription/`.

Локально без ЮKassa: `node --test tests/billing.test.mjs`. Это 18 тестов с подменённым HTTP ЮKassa: счётчик, cookie, уведомления, продления и повторы.

## Изменить цену или лимит

Нужно поправить `backend/billing/plan.mjs` (`priceRub`, `freeConversions`, `periodMonths`, `retryDays`), затем выполнить `npm run build`, выложить сайт через `scripts/release.sh` и перезапустить API. Тексты оферты и страницы «Тарифы» берут числа оттуда же. Действующих подписчиков нужно предупредить заранее: условия оферты требуют уведомления.

## Откат

```sh
rm /etc/systemd/system/wase-download-api.service.d/billing.conf
cp -a /opt/wase-download/backups/<время>/backend/. /opt/wase-download/backend/
systemctl daemon-reload && systemctl restart wase-download-api
ln -sfn releases/<предыдущий> /var/www/wase-download/current.tmp && mv -T /var/www/wase-download/current.tmp /var/www/wase-download/current
```

Данные подписок в `/var/lib/wase-download-billing` при откате не удаляются.
