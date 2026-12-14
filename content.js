// content.js

// Если расширение только что было перезагружено — обновим страницу Binance.
// willReload === true значит эта загрузка временная: ни поллинг команд,
// ни автостарт мониторинга на ней запускать нельзя.
const willReload = performance.getEntriesByType("navigation")[0]?.type !== "reload";
if (willReload) {
    if (document.readyState === 'complete') {
        location.reload();
    } else {
        window.addEventListener('load', () => location.reload());
    }
}

// Добавление панели
fetch(chrome.runtime.getURL('panel.html'))
    .then(response => response.text())
    .then(html => {
        const div = document.createElement('div');
        div.innerHTML = html;
        document.body.prepend(div);
        initializePanel();
    });

let monitoringInterval = null;
let isMonitoring = false;
let resumeTimeout = null;
let selectorsValid = false;
let ui = null;

// Способ оплаты, который должен быть выбран в форме ордера
const PREFERRED_PAYMENT = 'Monobank';

// Куда возвращаться по команде /resume
const P2P_URL = 'https://p2p.binance.com/ru/trade/Monobank/USDT?fiat=UAH';

// У Binance-расширения свой бот (не общий с BingX), поэтому команды без префикса,
// а getUpdates читаем целиком — чужих сообщений в этом боте нет.
const TG_LONG_POLL_SEC = 25;
const TG_MAX_CMD_AGE_SEC = 120;
const TG_COMMANDS = {
    '/resume': 'resume',
    '/stop': 'stop',
    '/status': 'status',
    '/price': 'price',
    '/amount': 'amount',
    '/help': 'help',
    '/start': 'help'   // Telegram шлёт /start при первом открытии чата с ботом
};
// Меню по кнопке «/» в Telegram (setMyCommands)
const TG_MENU = [
    { command: 'status', description: 'Что сейчас происходит' },
    { command: 'resume', description: 'Вернуться к объявлениям и продолжить мониторинг' },
    { command: 'stop', description: 'Остановить мониторинг' },
    { command: 'price', description: 'Целевой курс: /price 46.20' },
    { command: 'amount', description: 'Сумма, UAH: /amount 1000 5000 (макс. можно не писать)' },
    { command: 'help', description: 'Список команд' }
];
const TG_HELP = [
    'Binance P2P:',
    '/status — что сейчас происходит',
    '/resume — вернуться к объявлениям и продолжить мониторинг',
    '/stop — остановить мониторинг',
    '/price 46.20 — целевой курс (не выше)',
    '/amount 1000 5000 — сумма от и до, UAH; /amount 1000 — от 1000 без верхней границы'
].join('\n');

const selectors = {
    row: 'tbody.bn-web-table-tbody > tr.bn-web-table-row:not(.AdvTableList__promoted-header-row):not(.AdvTableList__pin-to-top)',
    price: 'td[aria-colindex="2"] .headline5.text-primaryText',
    amount: 'td[aria-colindex="3"] .bn-flex.flex-wrap.body3 > div:first-child',
    // id дублируется в каждой строке таблицы, поэтому ищем всегда внутри строки
    buy: 'td[aria-colindex="5"] button#C2CofferList_btn_buy, td[aria-colindex="5"] button.bn-button__buy',
    // форма ордера раскрывается отдельной <tr> сразу после строки объявления
    orderForm: 'tr.bn-web-table-expanded-row',
    orderAmount: '#C2CofferBuy_amount_input',
    orderConfirm: 'button.bn-button__buy.data-size-large',
    // данные объявления — для уведомления в Telegram
    nickname: 'td[aria-colindex="1"] a.merchantName-nickname',
    stats: 'td[aria-colindex="1"] span.body3.text-secondaryText',
    available: 'td[aria-colindex="3"] > div > div.body3:first-child',
    amountMax: 'td[aria-colindex="3"] .bn-flex.flex-wrap.body3 > div:last-child',
    payment: 'td[aria-colindex="4"] .PaymentMethodItem__text',
    // способ оплаты внутри формы ордера (он же — пункты выпадающего списка)
    paymentItem: '.PaymentMethodItem__text'
};

function stopMonitoring(message) {
    isMonitoring = false;
    clearInterval(monitoringInterval);
    clearTimeout(resumeTimeout);
    monitoringInterval = null;
    resumeTimeout = null;
    if (ui) {
        ui.startBtn.disabled = false;
        ui.stopBtn.disabled = true;
        if (message) ui.statusSpan.textContent = message;
    }
}

function logOffer(index, price, amount, priceOk, amountOk, targetPrice, minAmount, maxAmount) {
    console.log(`[P2P Monitor] Объявление #${index + 1}:`);
    console.log(`  → Цена: ${price} (введено как ${targetPrice}) → ${priceOk ? 'OK ≤' : 'НЕ подходит >'}`);
    console.log(`  → Сумма: ${amount} (диапазон: ${minAmount} ${maxAmount ? '– ' + maxAmount : 'и больше'}) → ${amountOk ? 'OK' : 'НЕ подходит'}`);
    console.log('---');
}

async function updateNbuRate() {
    const span = document.getElementById('nbuRate');
    if (!span) return;
    try {
        const res = await fetch('https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?valcode=USD&json');
        const data = await res.json();
        const rate = data?.[0]?.rate;
        if (typeof rate === 'number') {
            span.textContent = `НБУ: ₴${rate.toFixed(2)}`;
        } else {
            span.textContent = 'НБУ: ошибка';
        }
    } catch (e) {
        span.textContent = 'НБУ: офлайн';
    }
}

// Binance рисует числа в локали страницы: "45,35" = 45.35, "1 234,56" = 1234.56,
// в англоязычной локали то же самое выглядит как "1,234.56". Слепое выкидывание запятых
// превращало "400,00 UAH" в 40000 — отсюда и ложные пики.
function parseLocaleNumber(text) {
    const s = String(text ?? '').replace(/[^\d.,]/g, '');
    if (!s) return NaN;

    const lastSep = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
    if (lastSep === -1) return parseFloat(s);

    const decimals = s.length - lastSep - 1;
    // Ровно 3 цифры после последнего разделителя (или ноль) — это разделитель
    // тысяч: "1,234" / "1.234" / "40 000,". Иначе — десятичная точка.
    if (decimals === 0 || decimals === 3) {
        return parseFloat(s.replace(/[.,]/g, ''));
    }

    const intPart  = s.slice(0, lastSep).replace(/[.,]/g, '');
    const fracPart = s.slice(lastSep + 1);
    return parseFloat(`${intPart || '0'}.${fracPart}`);
}

function detectDecimalSeparator(text) {
    const s = String(text ?? '').replace(/[^\d.,]/g, '');
    const lastSep = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
    if (lastSep === -1) return '.';
    const decimals = s.length - lastSep - 1;
    return (decimals === 0 || decimals === 3) ? '.' : s[lastSep];
}

// В поле ордера надо писать в той же локали, в какой Binance рисует лимиты
function formatAmountForInput(amount, sampleText) {
    const str = Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
    return detectDecimalSeparator(sampleText) === ',' ? str.replace('.', ',') : str;
}

// Поле контролируется React: пишем через нативный сеттер и сами шлём input/change
function setInputValue(input, value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    input.focus();
    if (setter) setter.call(input, value); else input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
}

function isButtonBlocked(btn) {
    return btn.disabled
        || btn.getAttribute('aria-disabled') === 'true'
        || btn.classList.contains('inactive');
}

// Форму Binance дорисовывает асинхронно, поэтому опрашиваем DOM до таймаута
function waitFor(getter, timeout = 5000, step = 100) {
    return new Promise(resolve => {
        const deadline = Date.now() + timeout;
        (function tick() {
            let value = null;
            try { value = getter(); } catch (e) { /* строку могло перерисовать */ }
            if (value) return resolve(value);
            if (Date.now() >= deadline) return resolve(null);
            setTimeout(tick, step);
        })();
    });
}

// ===== Telegram =====
// У Binance-расширения свой бот (не тот, что у p2p_bingx_monitor):
// токен и chat_id — только в telegram.config.json. В панель их не выводим:
// она встроена в страницу binance.com, и скрипты страницы видят её DOM.
function getStorage(keys) {
    return new Promise(resolve => chrome.storage.local.get(keys, resolve));
}

function setStorage(obj) {
    return new Promise(resolve => chrome.storage.local.set(obj, resolve));
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// telegram.config.json лежит в .gitignore: его может не быть — это норма.
let tgFileConfigPromise = null;
function loadTelegramFileConfig() {
    if (!tgFileConfigPromise) {
        tgFileConfigPromise = fetch(chrome.runtime.getURL('telegram.config.json'))
            .then(res => (res.ok ? res.json() : null))
            .then(cfg => ({
                token: String(cfg?.token || '').trim(),
                chatId: String(cfg?.chatId || '').trim()
            }))
            .catch(() => ({ token: '', chatId: '' }));
    }
    return tgFileConfigPromise;
}

async function tgGetConfig() {
    return loadTelegramFileConfig();
}

async function tgSend(text) {
    const { token, chatId } = await tgGetConfig();
    if (!token || !chatId) return { ok: false, reason: 'не заданы token/chat_id' };
    return tgSendWith(token, chatId, text);
}

// api.telegram.org отдаёт Access-Control-Allow-Origin: *, поэтому content script
// может стучаться туда напрямую, без service worker'а.
async function tgSendWith(token, chatId, text) {
    try {
        const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true })
        });
        const json = await res.json();
        if (!json.ok) console.warn('[P2P Monitor] TG sendMessage not ok:', json);
        return { ok: !!json.ok, reason: json.description || '' };
    } catch (e) {
        console.error('[P2P Monitor] TG send:', e);
        return { ok: false, reason: e.message };
    }
}

// ===== Команды из Telegram =====
let tgOffset = null;
let commandLoopRunning = false;
let holdsPollLock = false;
// Если вкладка упала между выполнением команды и подтверждением offset,
// Telegram отдаст ту же команду ещё раз — помним, что уже выполнено
let handledIds = new Set();

async function loadHandledIds() {
    const { tgHandledIds } = await getStorage(['tgHandledIds']);
    handledIds = new Set(Array.isArray(tgHandledIds) ? tgHandledIds : []);
}

async function rememberHandled(id) {
    handledIds.add(id);
    const kept = [...handledIds].slice(-50);
    handledIds = new Set(kept);
    await setStorage({ tgHandledIds: kept });
}

async function tgPollUpdates(token, offset, timeoutSec) {
    const url = `https://api.telegram.org/bot${token}/getUpdates?offset=${offset}&timeout=${timeoutSec}`;
    const res = await fetch(url);
    const json = await res.json();
    if (!json.ok) {
        const err = new Error(json.description || 'getUpdates failed');
        err.errorCode = json.error_code;
        throw err;
    }
    return json.result;
}

// Если у бота настроен webhook, getUpdates молча не работает
async function tgDeleteWebhook(token) {
    try {
        await fetch(`https://api.telegram.org/bot${token}/deleteWebhook`, { method: 'POST' });
    } catch (e) {
        console.warn('[P2P Monitor] deleteWebhook:', e);
    }
}

// update_id у каждого бота свой: offset храним вместе с id бота, иначе после
// смены бота сохранённый offset от старого мог бы навсегда спрятать все апдейты.
const botIdOf = token => String(token).split(':')[0];

async function saveOffset(token, offset) {
    tgOffset = offset;
    await setStorage({ tgOffsetByBot: { bot: botIdOf(token), offset } });
}

async function tgEnsureOffset(token) {
    if (tgOffset !== null) return tgOffset;
    const { tgOffsetByBot } = await getStorage(['tgOffsetByBot']);
    if (tgOffsetByBot?.bot === botIdOf(token)) {
        tgOffset = tgOffsetByBot.offset;
        return tgOffset;
    }
    // Первый запуск с этим ботом: читаем с начала, старые команды отсеет TG_MAX_CMD_AGE_SEC
    tgOffset = 0;
    return tgOffset;
}

// Меню команд по кнопке «/» — один раз на бота
async function tgEnsureMenu(token) {
    const { tgMenuSetFor } = await getStorage(['tgMenuSetFor']);
    const key = `${botIdOf(token)}:${TG_MENU.map(c => c.command).join(',')}`;
    if (tgMenuSetFor === key) return;
    try {
        const res = await fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ commands: TG_MENU })
        });
        if ((await res.json()).ok) await setStorage({ tgMenuSetFor: key });
    } catch (e) {
        console.warn('[P2P Monitor] setMyCommands:', e);
    }
}

// Вкладок с Binance может быть несколько, а getUpdates раздаёт апдейты
// только одному читателю — поллит та вкладка, что успела взять лок.
async function acquirePollLock(pollToken) {
    const { tgPollLock: lock } = await getStorage(['tgPollLock']);
    // TTL чуть больше длинного опроса: владелец продлевает лок каждый цикл
    if (lock && lock.token !== pollToken && Date.now() - lock.ts < 40000) return false;
    await setStorage({ tgPollLock: { token: pollToken, ts: Date.now() } });
    holdsPollLock = true;
    return true;
}

// Уходя со страницы, отдаём лок сразу, иначе следующая ждала бы протухания
window.addEventListener('pagehide', () => {
    if (holdsPollLock) chrome.storage.local.remove('tgPollLock');
});

function buildStatusMessage() {
    const page = location.href.length > 90 ? location.href.slice(0, 90) + '…' : location.href;
    const val = el => (el?.value || '').trim() || '—';
    return [
        isMonitoring ? '▶️ Мониторинг идёт' : '⏸ Мониторинг не запущен',
        `Страница: ${page}`,
        `Фильтр: курс ≤ ${val(ui?.targetPriceInput)}, сумма ${val(ui?.minAmountInput)} – ${val(ui?.maxAmountInput)} UAH`,
        `Автозаполнение: ${ui?.autoFillInput?.checked ? 'вкл' : 'выкл'}` +
        `, автоподтверждение: ${ui?.autoConfirmInput?.checked ? 'вкл' : 'выкл'}`
    ].join('\n');
}

async function cmdResume() {
    const res = ui?.startMonitoring?.();
    if (res?.ok) {
        await tgSend(`▶️ Мониторинг возобновлён\n${res.summary}`);
        return;
    }
    // Мы не на странице объявлений (или таблица не отрисована) — уходим туда,
    // а стартуем уже после загрузки
    await setStorage({ p2pResumeOnLoad: true });
    await tgSend(`↩️ Возвращаюсь на страницу объявлений...\n(${res?.reason || 'панель ещё не готова'})`);
    location.href = P2P_URL;
}

// Команда из TG_COMMANDS; 'unknown' — что-то со слэшем, но не наше;
// null — обычный текст (команды только со слэшем).
function classifyMessage(text) {
    const word = text.toLowerCase().split(/[\s@]/)[0];
    if (TG_COMMANDS[word]) return TG_COMMANDS[word];
    if (word.startsWith('/')) return 'unknown';
    return null;
}

const parseNum = s => parseFloat(String(s).replace(/\s/g, '').replace(',', '.'));

// Меняем поле панели так же, как это сделал бы пользователь: через событие input
// срабатывает сохранение в chrome.storage. Фильтр мониторинга фиксируется при старте,
// поэтому если он идёт — перезапускаем с новыми значениями.
function applyPanelValues(values) {
    for (const [el, v] of values) {
        el.value = v;
        el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (!isMonitoring) return 'Мониторинг не запущен — значения применятся при /resume.';
    const res = ui.startMonitoring();
    return res.ok ? `Мониторинг перезапущен.\n${res.summary}` : `⚠️ Перезапустить не удалось: ${res.reason}`;
}

async function cmdPrice(text) {
    if (!ui?.targetPriceInput) return tgSend('⚠️ Панель на этой странице не загружена.');
    const arg = text.split(/\s+/)[1];
    if (arg === undefined) return tgSend(`Сейчас курс ≤ ${ui.targetPriceInput.value || '—'}\nПоменять: /price 46.20`);
    const price = parseNum(arg);
    if (!Number.isFinite(price) || price < 10 || price > 200) {
        return tgSend(`Не понял курс «${arg}». Пример: /price 46.20`);
    }
    const note = applyPanelValues([[ui.targetPriceInput, String(price)]]);
    return tgSend(`✅ Курс: не выше ${price}\n${note}`);
}

async function cmdAmount(text) {
    if (!ui?.minAmountInput) return tgSend('⚠️ Панель на этой странице не загружена.');
    const [, a, b] = text.split(/\s+/);
    if (a === undefined) {
        return tgSend(`Сейчас сумма ${ui.minAmountInput.value || '—'} – ${ui.maxAmountInput.value || 'без верхней границы'} UAH\n` +
            'Поменять: /amount 1000 5000 или /amount 1000');
    }
    const min = parseNum(a);
    const max = b === undefined ? null : parseNum(b);
    if (!Number.isFinite(min) || min <= 0 || (max !== null && (!Number.isFinite(max) || max < min))) {
        return tgSend(`Не понял сумму «${text.split(/\s+/).slice(1).join(' ')}». Пример: /amount 1000 5000`);
    }
    const note = applyPanelValues([
        [ui.minAmountInput, String(min)],
        [ui.maxAmountInput, max === null ? '' : String(max)]
    ]);
    return tgSend(`✅ Сумма: ${min}${max === null ? ' и выше' : ` – ${max}`} UAH\n${note}`);
}

async function handleTelegramCommand(action, text) {
    switch (action) {
        case 'price':
            return cmdPrice(text);
        case 'amount':
            return cmdAmount(text);
        case 'resume':
            return cmdResume();
        case 'stop':
            stopMonitoring('Остановлено командой из Telegram');
            return tgSend('⏹ Мониторинг остановлен.');
        case 'status':
            return tgSend(buildStatusMessage());
        case 'help':
            return tgSend(TG_HELP);
        default:
            return tgSend(`Не знаю команду «${text}».\n\n${TG_HELP}`);
    }
}

async function telegramCommandLoop() {
    if (commandLoopRunning) return;
    commandLoopRunning = true;
    const pollToken = Math.random().toString(36).slice(2);
    let webhookCleared = false;
    await loadHandledIds();

    // eslint-disable-next-line no-constant-condition
    while (true) {
        try {
            const { token, chatId } = await tgGetConfig();
            if (!token || !chatId) { await sleep(15000); continue; }
            if (!await acquirePollLock(pollToken)) { await sleep(5000); continue; }

            if (!webhookCleared) {
                await tgDeleteWebhook(token);
                await tgEnsureMenu(token);
                webhookCleared = true;
            }

            const offset = await tgEnsureOffset(token);
            // Бот только наш, поэтому обычный long poll: ответ приходит сразу,
            // как только написали, а в тишине соединение висит до 25 секунд.
            const updates = await tgPollUpdates(token, offset, TG_LONG_POLL_SEC);

            for (const u of updates) {
                // Подтверждаем всё подряд: чужих читателей у бота нет.
                // Сообщения не из нашего чата игнорируем — писать боту может кто угодно.
                await saveOffset(token, u.update_id + 1);
                const msg = u.message;
                const text = (msg?.text || '').trim();
                if (!text || String(msg.chat?.id) !== String(chatId)) continue;
                // Команды, пролежавшие в очереди (вкладка была закрыта), не выполняем
                const ageSec = Date.now() / 1000 - (msg.date || 0);
                if (ageSec > TG_MAX_CMD_AGE_SEC) {
                    console.log('[P2P Monitor] TG: пропускаю старую команду', text, Math.round(ageSec) + 'с');
                    continue;
                }

                const action = classifyMessage(text);
                if (action === null) continue;
                if (handledIds.has(u.update_id)) continue;
                await rememberHandled(u.update_id);

                console.log('[P2P Monitor] TG команда:', text);
                await handleTelegramCommand(action, text);
            }
        } catch (e) {
            // 409 = кто-то ещё читает этого бота. Не шумим и уступаем.
            const conflict = e.errorCode === 409;
            if (!conflict) console.warn('[P2P Monitor] TG poll:', e.message || e);
            await sleep(conflict ? 30000 : 5000);
        }
    }
}

// После перехода на страницу объявлений поднимаем мониторинг сами
async function resumeAfterNavigation() {
    const { p2pResumeOnLoad } = await getStorage(['p2pResumeOnLoad']);
    if (!p2pResumeOnLoad) return;
    await setStorage({ p2pResumeOnLoad: false });

    const table = await waitFor(() => document.querySelector(selectors.row), 20000);
    if (!table) {
        await tgSend('⚠️ Вернулся на страницу объявлений, но таблица так и не загрузилась');
        return;
    }

    const res = ui.startMonitoring();
    await tgSend(res.ok
        ? `▶️ Мониторинг возобновлён\n${res.summary}`
        : `⚠️ Не удалось возобновить: ${res.reason}`);
}

// Снимок строки делаем до клика: после него React перерисовывает таблицу
function collectOfferInfo(row) {
    const clean = el => el?.textContent.trim().replace(/\s+/g, ' ') || '';
    const all = sel => [...new Set(
        Array.from(row.querySelectorAll(sel)).map(clean).filter(Boolean)
    )];
    const nickEl = row.querySelector(selectors.nickname);

    return {
        nickname: clean(nickEl) || '—',
        link: nickEl?.href || '',
        price: clean(row.querySelector(selectors.price)),
        available: clean(row.querySelector(selectors.available)),
        limitMin: clean(row.querySelector(selectors.amount)),
        limitMax: clean(row.querySelector(selectors.amountMax)),
        stats: all(selectors.stats),
        methods: all(selectors.payment)
    };
}

function buildOrderMessage({ ok, offer, criteria, filledAmount, reason, paymentUsed }) {
    const fmt = n => Number(n).toLocaleString('uk-UA');
    const range = criteria.maxAmount
        ? `${fmt(criteria.minAmount)} – ${fmt(criteria.maxAmount)} UAH`
        : `от ${fmt(criteria.minAmount)} UAH`;

    const lines = [
        ok ? '🟢 Binance P2P: ордер создан автоматически'
           : '🔴 Binance P2P: ордер НЕ создан',
        '',
        'Мои фильтры:',
        `• курс: не выше ${fmt(criteria.targetPrice)} UAH`,
        `• сумма: ${range}`,
        '',
        'Объявление:',
        `• продавец: ${offer.nickname}`,
        ...(offer.stats.length ? [`• репутация: ${offer.stats.join(' · ')}`] : []),
        `• курс: ${offer.price} UAH`,
        `• лимиты: ${offer.limitMin.replace(/\s*UAH\s*$/, '')} – ${offer.limitMax}`,
        `• доступно: ${offer.available}`,
        `• оплата: ${offer.methods.join(', ') || '—'}`,
        ...(offer.link ? [`• профиль: ${offer.link}`] : []),
        ''
    ];

    if (ok) {
        lines.push(`Сумма ордера: ${filledAmount} UAH`);
        if (paymentUsed) lines.push(`Способ оплаты: ${paymentUsed}`);
    } else {
        lines.push(
            `Причина: ${reason}`,
            filledAmount
                ? `Сумма вписана в форму: ${filledAmount} UAH, но подтверждение не прошло`
                : 'Сумма в форму не вписана',
            'Мониторинг остановлен — нужно вмешаться вручную.'
        );
    }

    lines.push(`Время: ${new Date().toLocaleString('ru-RU')}`, '', 'Продолжить мониторинг: /resume');
    return lines.join('\n');
}

// Уведомляем только в режиме автоподтверждения: в остальных случаях
// пользователь сидит у экрана и всё видит в статусе панели.
async function notifyTelegram(payload, statusSpan) {
    if (!ui?.autoConfirmInput?.checked) return;
    const res = await tgSend(buildOrderMessage(payload));
    if (!res.ok && statusSpan) {
        statusSpan.textContent += ` (Telegram: ${res.reason || 'не отправлено'} ❌)`;
    }
}

function paymentText(el) {
    return (el?.getAttribute('aria-labelledby') || el?.textContent || '').trim().replace(/\s+/g, ' ');
}

// В форме способ оплаты выбран за нас: если это не Monobank — открываем список
// и переключаем. Не получилось — ордер не подтверждаем.
async function ensurePaymentMethod(form, wanted, offer) {
    const wantedRe = new RegExp(wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

    const firstItem = await waitFor(() => form.querySelector(selectors.paymentItem), 3000);
    if (!firstItem) {
        // Блока нет вовсе. Если у объявления единственный способ оплаты и это
        // нужный нам — выбирать нечего, идём дальше; иначе не рискуем.
        const rowMethods = offer?.methods || [];
        const only = rowMethods.length === 1 ? rowMethods[0] : '';
        if (only && wantedRe.test(only)) return { ok: true, current: only };
        return {
            ok: false,
            reason: `блок способа оплаты в форме не найден (у объявления: ${rowMethods.join(', ') || '—'})`
        };
    }

    // Список может открыться порталом внутри формы, поэтому «выбранный» способ
    // читаем строго из его собственного блока
    const host = firstItem.closest('.rounded-2l') || form;
    const selectedEl = () => (host.isConnected ? host : form).querySelector(selectors.paymentItem);

    const current = paymentText(selectedEl());
    if (wantedRe.test(current)) return { ok: true, current };

    const opener = selectedEl()?.closest('.cursor-pointer') || null;
    if (!opener) {
        return { ok: false, reason: `в объявлении только «${current}», переключить на ${wanted} нельзя` };
    }

    const before = new Set(document.querySelectorAll(selectors.paymentItem));
    opener.click();

    const option = await waitFor(() => {
        const chip = selectedEl();
        const matches = Array.from(document.querySelectorAll(selectors.paymentItem))
            .filter(el => el !== chip && wantedRe.test(paymentText(el)));
        // сначала то, что появилось после клика, иначе — любой видимый пункт
        return matches.find(el => !before.has(el))
            || matches.find(el => el.offsetParent !== null)
            || null;
    }, 3000);

    if (!option) {
        console.warn('[P2P Monitor] Способы оплаты в DOM:',
            Array.from(document.querySelectorAll(selectors.paymentItem)).map(paymentText));
        return { ok: false, reason: `${wanted} нет в списке способов оплаты (было выбрано «${current}»)` };
    }

    option.click();

    const applied = await waitFor(() => wantedRe.test(paymentText(selectedEl())) || null, 3000);
    return applied
        ? { ok: true, current: paymentText(selectedEl()) }
        : { ok: false, reason: `клик по ${wanted} не переключил способ оплаты (осталось «${paymentText(selectedEl())}»)` };
}

async function autoFillOrder({ buyBtn, rowKey, amount, sampleText, statusSpan, offer, criteria }) {
    buyBtn.click();

    const form = await waitFor(() => {
        // React мог перерисовать строку — ищем её заново по data-row-key
        const row = rowKey
            ? document.querySelector(`tr[data-row-key="${CSS.escape(rowKey)}"]`)
            : null;
        const next = row?.nextElementSibling;
        const candidate = next?.matches(selectors.orderForm)
            ? next
            : document.querySelector(selectors.orderForm);
        // Сама <tr> появляется раньше своего содержимого: ждём поле суммы,
        // иначе следующие шаги читают полупустую форму
        return candidate?.querySelector(selectors.orderAmount) ? candidate : null;
    });

    if (!form) {
        statusSpan.textContent = 'Форма ордера не открылась ❌';
        await notifyTelegram({ ok: false, offer, criteria, reason: 'форма ордера не открылась' }, statusSpan);
        return;
    }

    // Сначала способ оплаты: его переключение перерисовывает форму и может
    // сбросить уже введённую сумму
    const payment = await ensurePaymentMethod(form, PREFERRED_PAYMENT, offer);
    if (!payment.ok && ui?.autoConfirmInput?.checked) {
        statusSpan.textContent = `Ордер не создан: ${payment.reason} ❌`;
        await notifyTelegram({ ok: false, offer, criteria, reason: payment.reason }, statusSpan);
        return;
    }

    const input = await waitFor(() => form.querySelector(selectors.orderAmount));
    if (!input) {
        statusSpan.textContent = 'Поле суммы в форме не найдено ❌';
        await notifyTelegram({ ok: false, offer, criteria, reason: 'поле суммы в форме не найдено' }, statusSpan);
        return;
    }

    const filled = formatAmountForInput(amount, sampleText);
    setInputValue(input, filled);

    if (!ui?.autoConfirmInput?.checked) {
        statusSpan.textContent = payment.ok
            ? `Форма заполнена: ${filled} UAH — подтвердите вручную`
            : `Форма заполнена: ${filled} UAH, но ${payment.reason} — проверьте оплату вручную`;
        return;
    }

    const confirmBtn = await waitFor(() => {
        const btn = form.querySelector(selectors.orderConfirm);
        return btn && !isButtonBlocked(btn) ? btn : null;
    });

    if (!confirmBtn) {
        statusSpan.textContent = `Форма заполнена: ${filled} UAH — кнопка подтверждения неактивна ❌`;
        await notifyTelegram({
            ok: false, offer, criteria, filledAmount: filled,
            paymentUsed: payment.current,
            reason: 'кнопка подтверждения так и не стала активной'
        }, statusSpan);
        return;
    }

    confirmBtn.click();
    statusSpan.textContent = `Ордер подтверждён: ${filled} UAH`;
    await notifyTelegram({
        ok: true, offer, criteria, filledAmount: filled, paymentUsed: payment.current
    }, statusSpan);
}

function playBeep() {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const oscillator = ctx.createOscillator();
    const gainNode = ctx.createGain();

    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(880, ctx.currentTime); // 880 Hz
    gainNode.gain.setValueAtTime(0.2, ctx.currentTime); // громкость

    oscillator.connect(gainNode);
    gainNode.connect(ctx.destination);

    oscillator.start();
    oscillator.stop(ctx.currentTime + 0.5); // полсекунды
}

function runMonitoringStep(targetPrice, minAmount, maxAmount, statusSpan) {
    const rows = Array.from(document.querySelectorAll(selectors.row)).slice(0, 5);

    let found = false;

    for (let i = 0; i < rows.length; i++) {
        const priceEl     = rows[i].querySelector(selectors.price);
        const amountEl    = rows[i].querySelector(selectors.amount);
        const amountMaxEl = rows[i].querySelector(selectors.amountMax);
        if (!priceEl || !amountEl) continue;

        const price  = parseLocaleNumber(priceEl.textContent);
        const amount = parseLocaleNumber(amountEl.textContent);

        if (isNaN(price) || isNaN(amount)) {
            continue;
        }

        // Верхний лимит объявления; если его нет — считаем, что он равен нижнему
        const offerTop = parseLocaleNumber(amountMaxEl?.textContent);
        const offerMax = !isNaN(offerTop) && offerTop > amount ? offerTop : amount;

        // Берём по максимуму: сколько позволяет объявление, но не больше моего потолка
        const hasUserMax = !!maxAmount && !isNaN(maxAmount) && maxAmount > 0;
        const orderAmount = Math.max(amount, hasUserMax ? Math.min(maxAmount, offerMax) : offerMax);

        const priceOk = price <= targetPrice;

        let amountOk;
        if (!maxAmount || isNaN(maxAmount) || maxAmount <= 0) {
            amountOk = amount >= minAmount;
        } else {
            amountOk = amount >= minAmount && amount <= maxAmount;
        }

        // ← Вот ключевой лог
        // logOffer(i, price, amount, priceOk, amountOk, targetPrice, minAmount, maxAmount);

        if (priceOk && amountOk) {
            statusSpan.textContent =
                `Найдено: ₴${price.toFixed(2)}, ордер на ${orderAmount} UAH (лимиты ${amount} – ${offerMax})`;
            playBeep();

            if (ui?.autoFillInput?.checked) {
                const buyBtn = rows[i].querySelector(selectors.buy);
                if (buyBtn && !isButtonBlocked(buyBtn)) {
                    // дальше работаем с формой ордера — мониторить таблицу уже нечего
                    stopMonitoring(`Оформляем ордер: ₴${price.toFixed(2)}, ${orderAmount} UAH`);
                    autoFillOrder({
                        buyBtn,
                        rowKey: rows[i].getAttribute('data-row-key'),
                        amount: orderAmount,
                        sampleText: amountEl.textContent,
                        statusSpan,
                        offer: collectOfferInfo(rows[i]),
                        criteria: { targetPrice, minAmount, maxAmount }
                    });
                    return;
                }
                statusSpan.textContent += ' — кнопка «Купить» не найдена ❌';
            }

            clearInterval(monitoringInterval);
            resumeTimeout = setTimeout(() => {
                if (isMonitoring) {
                    statusSpan.textContent = 'Продолжаем мониторинг...';
                    monitoringInterval = setInterval(
                        () => runMonitoringStep(targetPrice, minAmount, maxAmount, statusSpan),
                        1000
                    );
                }
            }, 10000);

            found = true;
            break;
        }
    }

    if (!found) {
        // console.log('[P2P Monitor] Подходящих предложений в топ-5 нет');
    }
}

function initializePanel() {
    const startBtn = document.getElementById('startMonitoring');
    const stopBtn = document.getElementById('stopMonitoring');
    const checkBtn = document.getElementById('checkSelectors');
    const targetPriceInput = document.getElementById('targetPrice');
    const orderAmountInput = document.getElementById('orderAmount');
    const statusSpan = document.getElementById('status');
    const toggleBtn = document.getElementById('toggleCollapse');
    const panel = document.querySelector('.monitoring-panel');

    const runSelectorCheck = () => {
        const rows = document.querySelectorAll(selectors.row);
        let validCount = 0;
        rows.forEach(row => {
            if (row.querySelector(selectors.price) && row.querySelector(selectors.amount)) {
                validCount++;
            }
        });
        selectorsValid = validCount > 0;
        return validCount;
    };

    checkBtn.onclick = () => {
        const validCount = runSelectorCheck();
        statusSpan.textContent = selectorsValid
            ? `Селекторы найдены ✅ (строк: ${validCount})`
            : 'Селекторы не найдены ❌';
    };

    const minAmountInput = document.getElementById('minAmount');
    const maxAmountInput = document.getElementById('maxAmount');
    const autoFillInput = document.getElementById('autoFill');
    const autoConfirmInput = document.getElementById('autoConfirm');
    const tgTestBtn = document.getElementById('testTelegram');
    const tgStatusSpan = document.getElementById('telegramStatus');

    ui = {
        startBtn, stopBtn, statusSpan, autoFillInput, autoConfirmInput,
        targetPriceInput, minAmountInput, maxAmountInput
    };

    const syncAutoConfirm = () => {
        autoConfirmInput.disabled = !autoFillInput.checked;
    };

    const STORAGE_KEY = 'p2pMonitorInputs';
    chrome.storage.local.get(STORAGE_KEY, (data) => {
        const saved = data?.[STORAGE_KEY];
        if (saved) {
            if (saved.targetPrice != null) targetPriceInput.value = saved.targetPrice;
            if (saved.minAmount != null) minAmountInput.value = saved.minAmount;
            if (saved.maxAmount != null) maxAmountInput.value = saved.maxAmount;
            if (saved.autoFill != null) autoFillInput.checked = !!saved.autoFill;
            if (saved.autoConfirm != null) autoConfirmInput.checked = !!saved.autoConfirm;
        }
        syncAutoConfirm();
    });

    const persistInputs = () => {
        chrome.storage.local.set({
            [STORAGE_KEY]: {
                targetPrice: targetPriceInput.value,
                minAmount: minAmountInput.value,
                maxAmount: maxAmountInput.value,
                autoFill: autoFillInput.checked,
                autoConfirm: autoConfirmInput.checked
            }
        });
    };
    [targetPriceInput, minAmountInput, maxAmountInput].forEach(el => {
        el.addEventListener('input', persistInputs);
    });
    autoFillInput.addEventListener('change', () => {
        syncAutoConfirm();
        persistInputs();
    });
    autoConfirmInput.addEventListener('change', persistInputs);
    syncAutoConfirm();

    // Раньше токен можно было ввести в панели — подчищаем остатки из storage
    chrome.storage.local.remove(['telegramToken', 'telegramChatId']);
    loadTelegramFileConfig().then(({ token, chatId }) => {
        tgStatusSpan.textContent = token && chatId ? 'TG: настроен' : 'TG: нет telegram.config.json';
    });

    tgTestBtn.onclick = async () => {
        const { token, chatId } = await tgGetConfig();
        if (!token || !chatId) {
            tgStatusSpan.textContent = 'Нет token/chatId в telegram.config.json';
            return;
        }
        tgStatusSpan.textContent = 'Отправляем...';
        const res = await tgSendWith(token, chatId, 'P2P Monitor: тестовое сообщение ✅');
        let bot = '';
        try {
            const me = await (await fetch(`https://api.telegram.org/bot${token}/getMe`)).json();
            if (me.ok) bot = ` @${me.result.username}`;
        } catch (e) { /* имя бота — только для красоты */ }
        tgStatusSpan.textContent = res.ok ? `TG${bot} ✅` : `TG${bot} ❌ ${res.reason}`;
    };

    const startMonitoring = () => {
        runSelectorCheck();
        if (!selectorsValid) {
            return { ok: false, reason: 'таблица объявлений на странице не найдена' };
        }

        const targetPrice = parseFloat(targetPriceInput.value.replace(',', '.'));
        const minAmount   = parseFloat(minAmountInput.value.replace(',', ''));
        const maxRaw      = maxAmountInput.value.replace(',', '');
        const maxAmount   = maxRaw.trim() !== '' ? parseFloat(maxRaw) : null;

        if (isNaN(targetPrice) || isNaN(minAmount) || minAmount <= 0) {
            return { ok: false, reason: 'некорректные курс или минимальная сумма' };
        }

        clearInterval(monitoringInterval);
        clearTimeout(resumeTimeout);
        isMonitoring = true;
        startBtn.disabled = true;
        stopBtn.disabled = false;
        statusSpan.textContent = 'Мониторинг запущен...';

        monitoringInterval = setInterval(
            () => runMonitoringStep(targetPrice, minAmount, maxAmount, statusSpan),
            1000
        );

        return {
            ok: true,
            summary: `Фильтр: курс ≤ ${targetPrice}, сумма ${minAmount}`
                + (maxAmount ? ` – ${maxAmount}` : ' и выше') + ' UAH'
        };
    };
    ui.startMonitoring = startMonitoring;

    startBtn.onclick = () => {
        const res = startMonitoring();
        if (!res.ok) statusSpan.textContent = `Не запущено: ${res.reason}`;
    };

    stopBtn.onclick = () => stopMonitoring('Мониторинг остановлен.');

    if (toggleBtn && panel) {
        toggleBtn.onclick = () => {
            const collapsed = panel.classList.toggle('collapsed');
            toggleBtn.title = collapsed ? 'Развернуть' : 'Свернуть';
        };
    }

    updateNbuRate();
    setInterval(updateNbuRate, 60 * 60 * 1000);

    if (!willReload) {
        resumeAfterNavigation();
        telegramCommandLoop();
    }
}
