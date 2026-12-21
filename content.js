// content.js
//
// Telegram-бота опрашивает background.js (service worker). Здесь — только страница:
// панель, мониторинг таблицы, автозаполнение ордера, страница ордера (чат, «оплатил»,
// «отменить») и «удалённые руки» — снимок открытого окна Binance с кнопками для Telegram.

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
let myTabId = null;       // сообщает background в ответ на hello; нужен для кнопок /screen
let orderFlowBusy = false; // идёт автозаполнение — не мешаем ему восстановлением

// Способ оплаты, который должен быть выбран в форме ордера
const PREFERRED_PAYMENT = 'Monobank';

const ORDER_RE = /fiatOrderDetail|orderNo=/i;
const isOrderPage = () => ORDER_RE.test(location.href);
const pageKind = () => (isOrderPage() ? 'order' : /\/trade\//i.test(location.pathname) ? 'list' : 'other');

// Объявление, на котором споткнулись, не трогаем столько времени
const SKIP_AD_MS = 10 * 60 * 1000;
// Не больше стольких автовозвратов за 10 минут — иначе что-то сломано, зовём человека
const MAX_RECOVERIES = 6;

// Окно Binance с текстом такого рода — объявление ушло, ордер не создан.
// Такие закрываем сами и возвращаемся к мониторингу.
// Тексты Binance: «Объявление отключено. Пожалуйста, выберите другое объявление.»,
// «Объявление офлайн или недоступно…», «Цена изменилась…», «Недостаточно активов для приема ордеров».
const AD_GONE_RE = /офлайн|offline|отключен|другое объявление|another ad|недоступ|unavailable|не доступ|изменил|изменен|changed|updated|не найден|not found|закрыт|продан|sold|недостаточн|insufficient|лимит|limit|истек|expired|не удалось|failed|ошибк|error|try again|повтор|оновл|обнов|refresh|не соответств|requirement|не можете|cannot|can't|unable|занят|busy/i;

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
    paymentItem: '.PaymentMethodItem__text',
    // модальные окна Binance (bn-modal) и всё, что честно помечено как диалог
    dialog: '[role="dialog"], [role="alertdialog"], .bn-modal-wrap, .bn-modal, .bn-dialog'
};

// Кнопки на странице ордера ищем по тексту: он переживает редизайны.
// Тексты — из переводов самого Binance (bin.bnbstatic.com/api/i18n/-/web/cms/<lang>/c2c-ui):
//   c2c-ui-orderDetail-btn-transferred   RU «Оплачено, далее»   EN «Transferred, Notify Seller»
//   c2c-ui-orderDetail-buy-step-1-message RU «Переведено, далее» EN «Transferred and Notify Seller»
//   c2c-ui-fiatorder-tansferNext          RU «Оплатить ордер»    EN «Transferred，Next»
//   c2c-ui-orderDetail-btn-cancel-order   RU «Отменить ордер»    EN «Cancel Order»
// «Переведено» без «далее» — это статус ордера, а не кнопка, поэтому без него.
const PAID_RE = /оплачено,?\s*далее|переведено,?\s*далее|оплатить ордер|уведомить продавца|transferred[,，\s]*(and\s*)?(notify seller|next)|сплачено,?\s*далі|переказано,?\s*далі|повідомити продавця/i;
const CANCEL_RE = /^(отменить ордер|скасувати ордер|cancel order)$/i;

function stopMonitoring(message) {
    const was = isMonitoring;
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
    if (was) bg({ type: 'state', monitoring: false });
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

// Поле контролируется React: пишем через нативный сеттер (input или textarea)
// и сами шлём input/change
function setInputValue(input, value) {
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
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

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function getStorage(keys) {
    return new Promise(resolve => chrome.storage.local.get(keys, resolve));
}

function setStorage(obj) {
    return new Promise(resolve => chrome.storage.local.set(obj, resolve));
}

// ===== Связь с background.js =====
function bg(msg) {
    return new Promise(resolve => {
        try {
            chrome.runtime.sendMessage(msg, res => {
                void chrome.runtime.lastError;   // фон перезапускается — не страшно
                resolve(res || null);
            });
        } catch (e) {
            // Расширение перезагрузили, а эту страницу — ещё нет
            resolve(null);
        }
    });
}

// Все сообщения в Telegram уходят через фон: токен страница не видит
async function tgSend(text, keyboard) {
    const res = await bg({ type: 'tg_send', text, keyboard });
    return res || { ok: false, reason: 'расширение недоступно — перезагрузите страницу' };
}

const btn = (text, data) => ({ text, callback_data: data });
const KB_RESUME = [[btn('▶️ Продолжить мониторинг', 'c:resume'), btn('📊 Статус', 'c:status')]];

// ===== DOM-утилиты для «удалённых рук» =====
function isVisible(el) {
    if (!el?.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) !== 0;
}

const inPanel = el => !!el.closest('.monitoring-panel');

function cleanText(text, max = 1500) {
    const s = String(text || '')
        .split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean)
        .join('\n');
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

const labelOf = el => cleanText(
    el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || el.value || '', 60
).replace(/\n/g, ' ');

// Открытое модальное окно Binance (верхнее), кроме формы ордера и списка способов оплаты
function findBlockingDialog() {
    const all = Array.from(document.querySelectorAll(selectors.dialog)).filter(el =>
        isVisible(el)
        && !inPanel(el)
        && !el.querySelector(selectors.orderAmount)
        && !el.querySelector(selectors.paymentItem)
        && (el.innerText || '').trim()
    );
    // .bn-modal-wrap > .bn-modal > [role=dialog] — берём внешний
    const outer = all.filter(el => !all.some(o => o !== el && o.contains(el)));
    return outer[outer.length - 1] || null;
}

function visibleButtons(scope) {
    const list = Array.from(scope.querySelectorAll('button, [role="button"], a.bn-button'))
        .filter(el => isVisible(el) && !inPanel(el));
    // кнопка внутри кнопки — оставляем внешнюю
    return list.filter(el => !list.some(o => o !== el && o.contains(el)));
}

function findButtonByText(re, scope = document) {
    const hits = visibleButtons(scope).filter(el => re.test(labelOf(el)));
    // самый короткий текст — самый точный матч
    hits.sort((a, b) => labelOf(a).length - labelOf(b).length);
    return hits[0] || null;
}

// Закрыть окно «объявление недоступно» и т.п. Только «безопасными» кнопками:
// «Подтвердить»/«Купить» здесь могли бы создать ордер, который мы считаем несостоявшимся.
const SAFE_CLOSE_RE = /^(ок|ok|окей|понятно|зрозуміло|got it|закрыть|закрити|close|обновить|оновити|refresh|назад|back|отмена|скасувати|cancel)$/i;

async function dismissDialog(dlg) {
    const ok = visibleButtons(dlg).find(el => SAFE_CLOSE_RE.test(labelOf(el)))
        || dlg.querySelector('[aria-label*="close" i], .bn-modal-close, .bn-modal-close-icon');
    if (ok) ok.click();
    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
    return waitFor(() => !isVisible(dlg) || null, 2000);
}

// ===== Снимок экрана для Telegram: текст окна + его кнопки/галочки =====
let uiSnap = { id: 0, els: [] };

function snapshotControls(scope, limit) {
    const items = [];
    const seen = new Set();
    const push = (el, kind, label, extra = {}) => {
        if (!el || seen.has(el) || items.length >= limit) return;
        seen.add(el);
        items.push({ el, kind, label: label || '(без подписи)', ...extra });
    };

    // Галочки и радио: родной input у Binance обычно спрятан, кликаем по обёртке
    scope.querySelectorAll('input[type="checkbox"], input[type="radio"], [role="checkbox"], [role="radio"]').forEach(inp => {
        const holder = inp.closest('label') || (isVisible(inp) ? inp : inp.parentElement);
        if (!holder || !isVisible(holder) || inPanel(holder)) return;
        const isRadio = inp.type === 'radio' || inp.getAttribute('role') === 'radio';
        const checked = inp.checked === true
            || inp.getAttribute('aria-checked') === 'true'
            || /checked/i.test(holder.className || '');
        const text = labelOf(holder.tagName === 'LABEL' ? holder : (holder.parentElement || holder));
        push(isVisible(inp) ? inp : holder, isRadio ? 'radio' : 'check', text, { checked, owner: holder });
    });

    visibleButtons(scope).forEach(el => {
        if (items.some(i => i.owner?.contains(el))) return;
        const label = labelOf(el);
        if (!label) return;
        push(el, 'button', label, { disabled: isButtonBlocked(el) });
    });
    return items;
}

function chatRoot() {
    const input = findChatInput();
    return input ? findChatList(input)?.parentElement || null : null;
}

let lastShownDialog = null;   // окно, которое уже ушло в Telegram

function buildSnapshot(header = '') {
    const dlg = findBlockingDialog();
    let scope = dlg;
    let title;
    if (dlg) {
        lastShownDialog = dlg;
        title = `🪟 Окно Binance:\n${cleanText(dlg.innerText, 1500)}`;
    } else if (isOrderPage()) {
        scope = orderContainer() || document.body;
        title = '🧾 Страница ордера, открытых окон нет. Кнопки на странице:';
    } else {
        return {
            text: `${header ? header + '\n\n' : ''}Открытых окон Binance нет.\nСтраница: ${location.href.slice(0, 120)}`,
            keyboard: [[btn('🔄 Обновить', 'c:screen'), btn('📊 Статус', 'c:status')]]
        };
    }

    const chat = !dlg ? chatRoot() : null;
    const items = snapshotControls(scope, dlg ? 16 : 12).filter(i => !chat || !chat.contains(i.el));
    uiSnap = { id: (uiSnap.id + 1) % 10000, els: items.map(i => i.el) };

    const keyboard = items.map((it, idx) => {
        const mark = it.kind === 'check' ? (it.checked ? '☑️ ' : '⬜ ')
            : it.kind === 'radio' ? (it.checked ? '🔘 ' : '⚪ ')
            : it.disabled ? '🚫 ' : '👉 ';
        return [btn(mark + it.label.slice(0, 50), `u:${myTabId}:${uiSnap.id}:${idx}`)];
    });
    keyboard.push([btn('🔄 Обновить', 'c:screen')]);

    return {
        text: `${header ? header + '\n\n' : ''}${title}${items.length ? '' : '\n(кнопок не нашёл)'}`,
        keyboard
    };
}

async function clickFromSnapshot(snap, idx) {
    const el = snap === uiSnap.id ? uiSnap.els[idx] : null;
    if (!el?.isConnected) {
        return buildSnapshot('⚠️ Экран уже поменялся — вот актуальный:');
    }
    const label = labelOf(el) || 'элемент';
    if (isButtonBlocked(el)) {
        return buildSnapshot(`🚫 «${label}» сейчас неактивна (часто сначала нужно поставить галочку).`);
    }
    el.click();
    await sleep(1200);
    return buildSnapshot(`✅ Нажал «${label}»`);
}

// ===== Удалённые команды (из background.js) =====
function buildStatusMessage() {
    const page = location.href.length > 90 ? location.href.slice(0, 90) + '…' : location.href;
    const val = el => (el?.value || '').trim() || '—';
    const lines = [
        isMonitoring ? '▶️ Мониторинг идёт' : '⏸ Мониторинг не запущен',
        `Страница: ${page}`,
        `Фильтр: курс ≤ ${val(ui?.targetPriceInput)}, сумма ${val(ui?.minAmountInput)} – ${val(ui?.maxAmountInput)} UAH`,
        `Автозаполнение: ${ui?.autoFillInput?.checked ? 'вкл' : 'выкл'}` +
        `, автоподтверждение: ${ui?.autoConfirmInput?.checked ? 'вкл' : 'выкл'}`
    ];
    if (orderMode) {
        lines.push(`Ордер: ${orderMode.orderNo || '?'}, чат: ${orderMode.relay ? 'подключён' : 'не найден'}`);
    }
    if (findBlockingDialog()) lines.push('🪟 На экране открыто окно Binance — /screen');
    return lines.join('\n');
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

function cmdPrice(text) {
    const arg = text.split(/\s+/)[1];
    if (arg === undefined) return { text: `Сейчас курс ≤ ${ui.targetPriceInput.value || '—'}\nПоменять: /price 46.20` };
    const price = parseNum(arg);
    if (!Number.isFinite(price) || price < 10 || price > 200) {
        return { text: `Не понял курс «${arg}». Пример: /price 46.20` };
    }
    const note = applyPanelValues([[ui.targetPriceInput, String(price)]]);
    return { text: `✅ Курс: не выше ${price}\n${note}` };
}

function cmdAmount(text) {
    const [, a, b] = text.split(/\s+/);
    if (a === undefined) {
        return {
            text: `Сейчас сумма ${ui.minAmountInput.value || '—'} – ${ui.maxAmountInput.value || 'без верхней границы'} UAH\n` +
                'Поменять: /amount 1000 5000 или /amount 1000'
        };
    }
    const min = parseNum(a);
    const max = b === undefined ? null : parseNum(b);
    if (!Number.isFinite(min) || min <= 0 || (max !== null && (!Number.isFinite(max) || max < min))) {
        return { text: `Не понял сумму «${text.split(/\s+/).slice(1).join(' ')}». Пример: /amount 1000 5000` };
    }
    const note = applyPanelValues([
        [ui.minAmountInput, String(min)],
        [ui.maxAmountInput, max === null ? '' : String(max)]
    ]);
    return { text: `✅ Сумма: ${min}${max === null ? ' и выше' : ` – ${max}`} UAH\n${note}` };
}

// /resume, когда вкладка уже на списке: запускаемся на месте, если страница в порядке.
// Иначе background уведёт вкладку на список и запустит мониторинг после загрузки.
function tryResumeInPlace() {
    if (pageKind() !== 'list') return { ok: false, reason: 'вкладка не на странице объявлений' };
    if (orderFlowBusy) return { ok: false, reason: 'идёт оформление ордера' };
    if (findBlockingDialog()) return { ok: false, reason: 'на странице висело окно Binance' };
    if (document.querySelector(selectors.orderForm)) return { ok: false, reason: 'была раскрыта форма ордера' };
    const res = ui.startMonitoring();
    return res.ok ? { ok: true, text: `▶️ Мониторинг возобновлён\n${res.summary}` } : res;
}

async function confirmOrderAction(kind) {
    const b = findOrderButton(kind);
    if (!b) return buildSnapshot(`Кнопку «${kind === 'paid' ? 'оплачено' : 'отменить'}» не нашёл. Вот что есть на экране:`);
    const what = kind === 'paid'
        ? 'Продавец получит уведомление, что вы перевели деньги. Делайте это только после реального перевода.'
        : 'Ордер будет отменён. Если вы уже перевели деньги — НЕ отменяйте.';
    return {
        text: `Нажать «${labelOf(b)}» в ордере ${orderMode?.orderNo || ''}?\n${what}`,
        keyboard: [[
            btn(kind === 'paid' ? '✅ Да, я оплатил' : '❌ Да, отменить', kind === 'paid' ? 'y:paid' : 'y:cancel'),
            btn('Нет', 'n')
        ]]
    };
}

async function doOrderAction(kind) {
    const b = findOrderButton(kind);
    if (!b) return buildSnapshot('⚠️ Кнопка пропала со страницы. Вот что сейчас на экране:');
    if (isButtonBlocked(b)) return buildSnapshot(`🚫 «${labelOf(b)}» неактивна. Вот что на экране:`);
    const label = labelOf(b);
    b.click();
    // Binance почти всегда переспрашивает окном (галочка + «Подтвердить») —
    // его кнопки придут следующим сообщением, нажимать их можно прямо из Telegram
    await waitFor(() => findBlockingDialog(), 2500);
    await sleep(300);
    return buildSnapshot(`✅ Нажал «${label}».`);
}

async function handleCommand(msg) {
    if (!ui) return { text: '⚠️ Панель на этой странице ещё не загрузилась, попробуйте через пару секунд.' };
    await ui.ready;
    switch (msg.action) {
        case 'status':
            return { text: buildStatusMessage(), keyboard: KB_RESUME };
        case 'stop':
            stopMonitoring('Остановлено командой из Telegram');
            return { text: '⏹ Мониторинг остановлен.', keyboard: [[btn('▶️ Продолжить', 'c:resume')]] };
        case 'price':
            return cmdPrice(msg.text);
        case 'amount':
            return cmdAmount(msg.text);
        case 'resume_try':
            return tryResumeInPlace();
        case 'screen':
            return buildSnapshot();
        case 'ui_click':
            return clickFromSnapshot(msg.snap, msg.idx);
        case 'order':
            return orderSummaryMessage();
        case 'paid':
        case 'cancel':
            return confirmOrderAction(msg.action);
        case 'paid_do':
        case 'cancel_do':
            return doOrderAction(msg.action === 'paid_do' ? 'paid' : 'cancel');
        case 'chat':
            return chatHistoryMessage();
        case 'msg':
            return sendChatText(msg.text);
        case 'chat_file':
            return sendChatFile(msg.file, msg.caption);
        default:
            return { text: `Неизвестное действие: ${msg.action}` };
    }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type !== 'cmd') return false;
    handleCommand(msg).then(sendResponse, e => sendResponse({ text: `⚠️ Ошибка на странице: ${e.message}` }));
    return true;
});

// ===== Объявления, на которых споткнулись =====
let skipAds = {};

async function loadSkipAds() {
    const { p2pSkipAds } = await getStorage(['p2pSkipAds']);
    const now = Date.now();
    skipAds = Object.fromEntries(Object.entries(p2pSkipAds || {}).filter(([, until]) => until > now));
}

async function skipAd(key) {
    if (!key) return;
    skipAds[key] = Date.now() + SKIP_AD_MS;
    await setStorage({ p2pSkipAds: skipAds });
}

// Защита от цикла «поймал — не вышло — вернулся — поймал то же самое»
async function takeRecoveryBudget() {
    const { p2pRecoveries = [] } = await getStorage(['p2pRecoveries']);
    const recent = p2pRecoveries.filter(ts => Date.now() - ts < 10 * 60 * 1000);
    if (recent.length >= MAX_RECOVERIES) return false;
    recent.push(Date.now());
    await setStorage({ p2pRecoveries: recent });
    return true;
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

function buildOrderMessage({ ok, offer, criteria, filledAmount, reason, paymentUsed, recovering }) {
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
                ? `Сумма вписана в форму: ${filledAmount} UAH, но ордер не открылся`
                : 'Сумма в форму не вписана',
            recovering
                ? '↩️ Объявление пропускаю на 10 мин, возвращаюсь к списку — мониторинг продолжится сам.'
                : 'Мониторинг остановлен — нужно вмешаться.'
        );
    }

    lines.push(`Время: ${new Date().toLocaleString('ru-RU')}`);
    return lines.join('\n');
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

// Ордер не получился. Если виновато само объявление (ушло, сменилось, нет Monobank) —
// пропускаем его и возвращаемся к мониторингу. Если Binance показал окно, которое
// мы не узнаём, ничего не нажимаем: шлём его в Telegram с кнопками.
async function onOrderFailed({ reason, dialog, adProblem, offer, criteria, rowKey, filledAmount, paymentUsed, statusSpan, auto }) {
    const dialogText = dialog ? cleanText(dialog.innerText, 400).replace(/\n/g, ' ') : '';
    const fullReason = dialogText ? `${reason}: «${dialogText}»` : reason;

    if (dialog && !AD_GONE_RE.test(dialogText)) {
        statusSpan.textContent = `Binance показал окно — нужно решение: ${dialogText.slice(0, 80)}`;
        const snap = buildSnapshot('🟡 Binance P2P: после попытки ордера открылось окно, которое я не узнаю. Ничего не нажимал.');
        snap.keyboard.push(...KB_RESUME);
        await tgSend(snap.text, snap.keyboard);
        return;
    }

    if (adProblem) await skipAd(rowKey);
    if (dialog) {
        await dismissDialog(dialog);
        await sleep(800);
    }
    // Если после всего Binance всё-таки открыл ордер — никуда не уходим
    if (isOrderPage()) {
        statusSpan.textContent = 'Ордер всё-таки создан';
        await tgSend(`🟢 Binance P2P: после окна «${dialogText || reason}» ордер всё-таки открылся.`);
        return;
    }

    // Автовозврат: при автоподтверждении (человека рядом нет) или если Binance
    // прямо сказал, что объявление недоступно
    const recovering = adProblem && (auto || !!dialog) && await takeRecoveryBudget();
    statusSpan.textContent = `Ордер не создан: ${fullReason.slice(0, 120)} ❌${recovering ? ' — возвращаюсь к списку' : ''}`;

    if (auto || recovering) {
        const text = buildOrderMessage({ ok: false, offer, criteria, reason: fullReason, filledAmount, paymentUsed, recovering })
            + (adProblem && !recovering && (auto || dialog) ? '\n\n⚠️ Слишком много неудачных попыток за 10 минут — остановился.' : '');
        await tgSend(text, recovering ? null : KB_RESUME);
    }

    if (recovering) {
        // Полная перезагрузка списка надёжнее, чем закрывать форму и чистить состояние React
        await bg({ type: 'resume_self' });
    }
}

async function autoFillOrder({ buyBtn, rowKey, amount, sampleText, statusSpan, offer, criteria }) {
    orderFlowBusy = true;
    try {
        await autoFillOrderInner({ buyBtn, rowKey, amount, sampleText, statusSpan, offer, criteria });
    } finally {
        orderFlowBusy = false;
    }
}

async function autoFillOrderInner({ buyBtn, rowKey, amount, sampleText, statusSpan, offer, criteria }) {
    const auto = !!ui?.autoConfirmInput?.checked;
    const fail = (reason, extra = {}) =>
        onOrderFailed({ reason, offer, criteria, rowKey, statusSpan, auto, ...extra });

    buyBtn.click();

    const opened = await waitFor(() => {
        // Вместо формы может выскочить «объявление в офлайн-режиме» и т.п.
        const dialog = findBlockingDialog();
        if (dialog) return { dialog };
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
        return candidate?.querySelector(selectors.orderAmount) ? { form: candidate } : null;
    }, 6000);

    if (!opened) return fail('форма ордера не открылась', { adProblem: true });
    if (opened.dialog) return fail('вместо формы Binance показал окно', { dialog: opened.dialog, adProblem: true });
    const form = opened.form;

    // Сначала способ оплаты: его переключение перерисовывает форму и может
    // сбросить уже введённую сумму
    const payment = await ensurePaymentMethod(form, PREFERRED_PAYMENT, offer);
    if (!payment.ok && auto) {
        return fail(payment.reason, { adProblem: true, dialog: findBlockingDialog() });
    }

    const input = await waitFor(() => form.querySelector(selectors.orderAmount));
    if (!input) return fail('поле суммы в форме не найдено', { adProblem: true, dialog: findBlockingDialog() });

    const filled = formatAmountForInput(amount, sampleText);
    setInputValue(input, filled);

    if (!auto) {
        statusSpan.textContent = payment.ok
            ? `Форма заполнена: ${filled} UAH — подтвердите вручную`
            : `Форма заполнена: ${filled} UAH, но ${payment.reason} — проверьте оплату вручную`;
        return;
    }

    const confirmBtn = await waitFor(() => {
        const b = form.querySelector(selectors.orderConfirm);
        return b && !isButtonBlocked(b) ? b : null;
    });

    if (!confirmBtn) {
        return fail('кнопка подтверждения так и не стала активной', {
            adProblem: true, filledAmount: filled, paymentUsed: payment.current, dialog: findBlockingDialog()
        });
    }

    confirmBtn.click();
    statusSpan.textContent = `Подтверждаю ордер: ${filled} UAH...`;

    // Успех = Binance увёл на страницу ордера. Окно вместо этого = отказ.
    const outcome = await waitFor(() => {
        if (isOrderPage()) return { order: true };
        const dialog = findBlockingDialog();
        return dialog ? { dialog } : null;
    }, 12000, 150);

    if (outcome?.order) {
        statusSpan.textContent = `Ордер создан: ${filled} UAH`;
        await tgSend(buildOrderMessage({
            ok: true, offer, criteria, filledAmount: filled, paymentUsed: payment.current
        }));
        return;
    }
    if (outcome?.dialog) {
        return fail('Binance не принял ордер', {
            dialog: outcome.dialog, adProblem: true, filledAmount: filled, paymentUsed: payment.current
        });
    }

    // Ни страницы ордера, ни окна. Возможно, ордер всё же создан — автоматом
    // ничего не делаем, чтобы не купить дважды.
    statusSpan.textContent = `Нажал «Купить», но страница ордера не открылась — проверьте вручную ⚠️`;
    const snap = buildSnapshot(
        '🟡 Binance P2P: нажал подтверждение ордера, но за 12 с не открылась ни страница ордера, ни окно с ошибкой.\n' +
        `Сумма: ${filled} UAH, продавец: ${offer.nickname}, курс: ${offer.price}.\n` +
        'Проверьте в приложении Binance, есть ли активный ордер, прежде чем продолжать.'
    );
    snap.keyboard.push(...KB_RESUME);
    await tgSend(snap.text, snap.keyboard);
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
    const now = Date.now();

    for (let i = 0; i < rows.length; i++) {
        const rowKey = rows[i].getAttribute('data-row-key');
        if (rowKey && skipAds[rowKey] > now) continue;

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
                        rowKey,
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
            return;
        }
    }
}

// ===== Страница ордера =====
let orderMode = null;   // { orderNo, relay }

function orderNoFromUrl() {
    try {
        const u = new URL(location.href);
        return u.searchParams.get('orderNo') || (u.pathname.match(/(\d{10,})/) || [])[1] || '';
    } catch (e) {
        return '';
    }
}

function findOrderButton(kind) {
    const dlg = findBlockingDialog();
    const scope = orderContainer() || document;
    const b = findButtonByText(kind === 'paid' ? PAID_RE : CANCEL_RE, scope);
    // Кнопки внутри открытого окна — это уже не «кнопка на странице»
    return b && !(dlg && dlg.contains(b)) ? b : null;
}

// Левая часть страницы ордера: сумма, реквизиты, кнопки — без чата и без нашей панели
// Проверено на живой странице ордера (2026-12-21): левая колонка — div.pc:w-[588px],
// в ней подпись «Номер ордера». Поднимаемся от неё, пока следующий предок не захватит чат.
function findTextElement(re) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
        if (re.test(n.textContent.trim()) && !inPanel(n.parentElement)) return n.parentElement;
    }
    return null;
}

function orderContainer() {
    const anchor = findTextElement(/^(Номер ордера|Номер ордеру|Order number)$/i)
        || findButtonByText(PAID_RE) || findButtonByText(CANCEL_RE);
    if (!anchor) return null;
    const chatInput = findChatInput();
    let el = anchor;
    while (el.parentElement && el.parentElement !== document.body) {
        const p = el.parentElement;
        if ((chatInput && p.contains(chatInput)) || p.querySelector('.monitoring-panel')) break;
        if ((p.innerText || '').length > 5000) break;
        el = p;
    }
    return el;
}

function orderSummaryMessage(header = '') {
    const box = orderContainer();
    // После деталей ордера Binance рисует рекламу («Получайте награды…», «Конвертируйте…»)
    // На активном ордере после кнопок идёт «FAQ по P2P-торговле», а заголовок иногда
    // приходит непереведённым ключом вида «c2c-ui-orderDetail-pay-within-v2» — убираем
    const cutAds = t => t
        .split(/\n(?=Получайте награды|Отримуйте винагороди|Earn rewards|Конвертируйте|Конвертуйте|Convert |FAQ)/)[0]
        .split('\n').filter(l => !/^\s*c2c[-_][\w-]+\s*$/i.test(l)).join('\n');
    const text = box
        ? cleanText(cutAds(box.innerText), 3000)
        : cleanText(document.querySelector('main')?.innerText || '', 2500) || '(не удалось прочитать страницу ордера)';
    const keyboard = [
        [btn('💸 Я оплатил', 'c:paid'), btn('❌ Отменить ордер', 'c:cancel')],
        [btn('💬 Чат', 'c:chat'), btn('🪟 Экран', 'c:screen'), btn('🔄 Обновить', 'c:order')]
    ];
    return {
        text: `${header || `🧾 Ордер ${orderMode?.orderNo || orderNoFromUrl()}`}\n\n${text}\n\n` +
            'Напишите сюда текст — он уйдёт продавцу в чат. Фото/файл — тоже.',
        keyboard
    };
}

async function enterOrderMode() {
    const orderNo = orderNoFromUrl();
    if (orderMode && orderMode.orderNo === orderNo) return;
    leaveOrderMode();
    const mode = { orderNo, relay: null, timer: null };
    orderMode = mode;

    // Ждём, пока страница дорисуется: кнопки ордера или поле чата
    await waitFor(() => findButtonByText(PAID_RE) || findButtonByText(CANCEL_RE) || findChatInput(), 20000, 300);
    if (orderMode !== mode) return;

    // Один раз на ордер: при перезагрузке страницы не повторяемся
    const { p2pNotifiedOrders = [] } = await getStorage(['p2pNotifiedOrders']);
    if (!orderNo || !p2pNotifiedOrders.includes(orderNo)) {
        const summary = orderSummaryMessage(`🧾 Открыт ордер ${orderNo || ''}`);
        await tgSend(summary.text, summary.keyboard);
        if (orderNo) await setStorage({ p2pNotifiedOrders: [...p2pNotifiedOrders, orderNo].slice(-30) });
    }

    // Чат могут перерисовать (или он появится позже) — переподключаемся
    mode.status = orderStatus();
    mode.timer = setInterval(() => {
        ensureChatRelay(mode);
        watchOrderPage(mode);
    }, 3000);
    ensureChatRelay(mode, true);
}

// Статус ордера = заголовок над «Номер ордера» + какие кнопки есть.
// В заголовке тикает таймер («Оставшееся время 12:34»), поэтому цифры в ключе не учитываем.
// Иногда Binance отдаёт заголовок непереведённым ключом (c2c-ui-orderDetail-…) — тогда
// судим по кнопкам.
const ORDER_DONE_RE = /исполнен|завершен|приобрели|виконано|завершено|completed|purchased/i;
const ORDER_CANCELLED_RE = /отмен|скасован|cancel/i;

function orderStatus() {
    const box = orderContainer();
    if (!box) return null;
    const lines = (box.innerText || '').split('\n').map(l => l.trim()).filter(Boolean);
    const i = lines.findIndex(l => /^(Номер ордера|Номер ордеру|Order number)$/i.test(l));
    let head = i > 0 ? lines[i - 1] : '';
    if (/^c2c[-_]/i.test(head)) head = '';
    const paid = !!findOrderButton('paid');
    const cancel = !!findOrderButton('cancel');
    const label = head
        || (paid ? 'Ожидает вашей оплаты' : cancel ? 'Ожидает действий продавца' : 'Статус не распознан');
    return { key: `${label.replace(/\d+/g, '#')}|${paid}|${cancel}`, label, paid, cancel };
}

// Раз в 3 с на странице ордера: сменился статус — пишем; появилось новое окно Binance —
// шлём его текст и кнопки (те, что уже показали через /screen или «Я оплатил», не повторяем)
async function watchOrderPage(mode) {
    if (orderMode !== mode || mode.watching) return;
    mode.watching = true;
    try {
        const dlg = findBlockingDialog();
        if (dlg && dlg !== lastShownDialog) {
            const snap = buildSnapshot(`🪟 Binance показал окно (ордер …${(mode.orderNo || '').slice(-6)}):`);
            await tgSend(snap.text, snap.keyboard);
        }
        if (!dlg) lastShownDialog = null;

        const st = orderStatus();
        if (!st || !mode.status) { mode.status = mode.status || st; return; }
        if (st.key === mode.status.key) return;
        mode.status = st;

        const done = ORDER_DONE_RE.test(st.label) && !st.paid;
        const cancelled = !done && ORDER_CANCELLED_RE.test(st.label) && !st.paid && !st.cancel;
        const icon = done ? '✅' : cancelled ? '❌' : '🔄';
        const keyboard = done || cancelled
            ? [[btn('▶️ Продолжить мониторинг', 'c:resume'), btn('🧾 Ордер', 'c:order')]]
            : [[btn('🧾 Ордер', 'c:order'), btn('💬 Чат', 'c:chat'), btn('🪟 Экран', 'c:screen')]];
        await tgSend(`${icon} Ордер …${(mode.orderNo || '').slice(-6)}: ${st.label}`, keyboard);
    } finally {
        mode.watching = false;
    }
}

function leaveOrderMode() {
    if (!orderMode) return;
    clearInterval(orderMode.timer);
    orderMode.relay?.observer.disconnect();
    orderMode = null;
}

// ===== Чат ордера =====
// Разметки чата Binance мы не знаем, поэтому опираемся на устойчивые вещи:
// поле ввода (textarea с плейсхолдером), прокручиваемый список рядом с ним,
// а «чьё сообщение» определяем по геометрии: мои пузыри прижаты вправо.
function findChatInput() {
    // Проверено: <textarea class="bn-textarea-input" placeholder="Введите сообщение здесь">
    const exact = Array.from(document.querySelectorAll('textarea.bn-textarea-input'))
        .find(el => isVisible(el) && !inPanel(el));
    if (exact) return exact;
    const cands = Array.from(document.querySelectorAll('textarea, [contenteditable="true"], input[type="text"]'))
        .filter(el => isVisible(el) && !inPanel(el));
    const hint = el => `${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''} ${el.dataset?.placeholder || ''}`;
    return cands.find(el => /сообщ|повідом|message|чат|chat|введите|type/i.test(hint(el)))
        || cands.find(el => el.tagName === 'TEXTAREA')
        || null;
}

const isScrollable = el => {
    const oy = getComputedStyle(el).overflowY;
    return oy === 'auto' || oy === 'scroll';
};

// Проверено: лента — div.flex-col-reverse с overflow-auto, на 10 уровней выше поля ввода.
// Рядом лежит скрытая (visibility:hidden) прокручиваемая панель смайликов — её нельзя путать с лентой.
function findChatList(input) {
    let anc = input.parentElement;
    for (let depth = 0; anc && depth < 14; depth++, anc = anc.parentElement) {
        const cands = Array.from(anc.querySelectorAll('div, ul, section')).filter(el =>
            !el.contains(input) && el.clientHeight >= 120 && isScrollable(el) && isVisible(el)
        );
        if (!cands.length) continue;
        // Пузыри сообщений Binance — точный признак ленты
        const withBubbles = cands.find(el => el.querySelector('.bg-ChatBubble, .bg-ChatBubble2'));
        if (withBubbles) return withBubbles;
        const reversed = cands.find(el => getComputedStyle(el).flexDirection === 'column-reverse');
        if (reversed) return reversed;
        return cands.sort((a, b) => b.clientHeight * b.clientWidth - a.clientHeight * a.clientWidth)[0];
    }
    return null;
}

const TIME_RE = /(^|\s)\d{1,2}:\d{2}(:\d{2})?(\s?(AM|PM))?(?=\s|$)/gi;

function messageRows(list) {
    let root = list;
    while (root.children.length === 1) root = root.children[0];
    let rows = Array.from(root.children);
    // Сообщения могут быть сгруппированы по дням: тогда раскрываем группы
    if (rows.length <= 3 && rows.some(r => r.children.length > 3)) {
        rows = rows.flatMap(r => (r.children.length > 3 ? Array.from(r.children) : [r]));
    }
    // У Binance лента flex-col-reverse: в DOM новые сообщения идут ПЕРВЫМИ.
    // Приводим к хронологическому порядку, на нём держится поиск новых сообщений.
    if (getComputedStyle(root).flexDirection === 'column-reverse') rows.reverse();
    return rows;
}

function sideOf(row, listRect) {
    // Проверено: мой пузырь — .bg-ChatBubble2, продавца — .bg-ChatBubble,
    // системные («Ваш платеж получен», дата) — по центру, без этих классов
    if (row.querySelector('.bg-ChatBubble2')) return 'me';
    if (row.querySelector('.bg-ChatBubble')) return 'them';
    if (row.querySelector('.justify-center')) return 'system';
    let left = Infinity;
    let right = -Infinity;
    row.querySelectorAll('*').forEach(el => {
        const hasText = Array.from(el.childNodes).some(n => n.nodeType === 3 && n.textContent.trim());
        if (!hasText && el.tagName !== 'IMG') return;
        const r = el.getBoundingClientRect();
        if (!r.width) return;
        left = Math.min(left, r.left);
        right = Math.max(right, r.right);
    });
    if (left === Infinity) return 'them';
    const gapL = left - listRect.left;
    const gapR = listRect.right - right;
    const w = listRect.width || 1;
    if (gapL > w * 0.12 && gapR > w * 0.12 && Math.abs(gapL - gapR) < w * 0.1) return 'system';
    return gapL > gapR ? 'me' : 'them';
}

function extractMessages(list) {
    const listRect = list.getBoundingClientRect();
    return messageRows(list).map(row => {
        const text = cleanText(row.innerText, 2000).replace(TIME_RE, ' ').replace(/[ \t]+/g, ' ').trim();
        const images = Array.from(row.querySelectorAll('img'))
            .filter(img => img.getBoundingClientRect().width >= 80 || img.naturalWidth >= 160)
            .map(img => img.currentSrc || img.src)
            .filter(Boolean);
        if (!text && !images.length) return null;
        if (CHAT_SERVICE_RE.test(text)) return null;
        const side = sideOf(row, listRect);
        // В ключе нет стороны: геометрия «чьё сообщение» может поменяться при ресайзе,
        // а ключ — нет, иначе старые сообщения прилетали бы повторно
        return { text, images, side, key: `${text}|${images.join(',')}` };
    }).filter(Boolean);
}

// Новые сообщения: всё, что после последнего известного. Если список перерисовали
// целиком и опору не нашли — берём то, чего раньше не было.
function diffMessages(prev, cur) {
    if (!prev.length) return cur;
    const last = prev[prev.length - 1].key;
    const before = prev.length > 1 ? prev[prev.length - 2].key : null;
    for (let i = cur.length - 1; i >= 0; i--) {
        if (cur[i].key === last && (before === null || i === 0 || cur[i - 1].key === before)) {
            return cur.slice(i + 1);
        }
    }
    const known = new Set(prev.map(m => m.key));
    return cur.filter(m => !known.has(m.key)).slice(-5);
}

const SIDE_LABEL = { them: '💬 Продавец', system: 'ℹ️ Binance', me: '↗️ Вы' };

async function forwardImage(src, caption) {
    try {
        const blob = await (await fetch(src)).blob();
        const dataUrl = await new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(r.result);
            r.onerror = reject;
            r.readAsDataURL(blob);
        });
        return bg({ type: 'tg_photo', dataUrl, caption });
    } catch (e) {
        // CORS — пусть качает фон
        return bg({ type: 'tg_photo', src, caption });
    }
}

// Разделители дат в ленте («Сегодня», «2026-12-20») — не сообщения
// Служебные строки вверху ленты — не сообщения (проверено на активном ордере)
const CHAT_SERVICE_RE = /^(нажмите, чтобы|добро пожаловать в новый чат|сообщения о новых ордерах|натисніть, щоб|ласкаво просимо|tap to|click to|welcome to)/i;
const DATE_SEPARATOR_RE = /^(сегодня|вчера|сьогодні|вчора|today|yesterday|\d{4}-\d{2}-\d{2}|\d{1,2}[./]\d{1,2}([./]\d{2,4})?)$/i;

async function forwardMessages(msgs) {
    for (const m of msgs) {
        // Свои сообщения не пересылаем: они либо из Telegram, либо набраны у компьютера
        if (m.side === 'me') continue;
        if (m.side === 'system' && DATE_SEPARATOR_RE.test(m.text)) continue;
        const head = `${SIDE_LABEL[m.side]}${orderMode?.orderNo ? ` (ордер …${orderMode.orderNo.slice(-6)})` : ''}`;
        if (m.text) await tgSend(`${head}:\n${m.text}`);
        for (const src of m.images) await forwardImage(src, m.text ? '' : head);
    }
}

function ensureChatRelay(mode, first = false) {
    if (orderMode !== mode) return;
    const r = mode.relay;
    if (r && r.list.isConnected && isVisible(r.list)) return;
    r?.observer.disconnect();
    mode.relay = null;

    const input = findChatInput();
    const list = input && findChatList(input);
    if (!list) {
        if (first) console.warn('[P2P Monitor] Чат ордера не найден');
        return;
    }

    const relay = { list, observer: null, prev: extractMessages(list), timer: null };
    relay.observer = new MutationObserver(() => {
        clearTimeout(relay.timer);
        relay.timer = setTimeout(() => {
            if (orderMode !== mode || mode.relay !== relay) return;
            const cur = extractMessages(list);
            const fresh = diffMessages(relay.prev, cur);
            relay.prev = cur;
            if (fresh.length) forwardMessages(fresh);
        }, 500);
    });
    relay.observer.observe(list, { childList: true, subtree: true, characterData: true });
    mode.relay = relay;
    console.log('[P2P Monitor] Чат ордера подключён, сообщений:', relay.prev.length);

    // При первом подключении показываем, что продавец уже успел написать (часто — реквизиты)
    if (first && relay.prev.some(m => m.side !== 'me')) {
        const recent = relay.prev.slice(-6)
            .map(m => `${SIDE_LABEL[m.side]}: ${m.text || '[изображение]'}`).join('\n\n');
        tgSend(`💬 Чат ордера подключён. Последние сообщения:\n\n${recent}`);
    }
}

function chatHistoryMessage() {
    if (!orderMode?.relay) {
        return buildSnapshot('⚠️ Чат на странице не нашёл. Вот что на экране:');
    }
    const msgs = extractMessages(orderMode.relay.list).slice(-12);
    if (!msgs.length) return { text: '💬 В чате пока пусто.' };
    return {
        text: '💬 Последние сообщения:\n\n' + msgs.map(m => `${SIDE_LABEL[m.side]}: ${m.text || '[изображение]'}`).join('\n\n')
    };
}

function findSendButton(input) {
    let anc = input.parentElement;
    for (let depth = 0; anc && depth < 4; depth++, anc = anc.parentElement) {
        const cands = Array.from(anc.querySelectorAll('button, [role="button"], svg'))
            .map(el => (el.tagName.toLowerCase() === 'svg' ? el.closest('button, [role="button"], div, span') : el))
            .filter(el => el && !el.contains(input) && isVisible(el) && !el.querySelector('input[type="file"]'));
        const named = cands.find(el => /отправ|надісл|send/i.test(labelOf(el)));
        if (named) return named;
        // иконка «отправить» обычно последняя справа от поля
        const inputRight = input.getBoundingClientRect().right;
        const right = cands.filter(el => el.getBoundingClientRect().left >= inputRight - 5);
        if (right.length) return right[right.length - 1];
    }
    return null;
}

const readInput = el => (el.isContentEditable ? el.innerText : el.value) || '';

async function sendChatText(text) {
    if (!text.trim()) return { text: 'Пустое сообщение — нечего отправлять.' };
    const input = findChatInput();
    if (!input) return buildSnapshot('⚠️ Поле чата на странице не нашёл — сообщение не отправлено. Экран:');

    if (input.isContentEditable) {
        input.focus();
        document.execCommand('selectAll', false);
        document.execCommand('insertText', false, text);
    } else {
        setInputValue(input, text);
    }
    await sleep(200);

    const enter = type => input.dispatchEvent(new KeyboardEvent(type, {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true
    }));
    enter('keydown'); enter('keypress'); enter('keyup');
    let sent = await waitFor(() => !readInput(input).trim(), 1500);

    if (!sent) {
        const sendBtn = findSendButton(input);
        if (sendBtn) {
            sendBtn.click();
            sent = await waitFor(() => !readInput(input).trim(), 2500);
        }
    }
    return sent
        ? { text: `✅ Отправлено продавцу: ${text.length > 60 ? text.slice(0, 60) + '…' : text}` }
        : { text: '⚠️ Текст вписан в поле чата, но отправить не получилось. Проверьте /screen.' };
}

async function sendChatFile(file, caption) {
    const input = findChatInput();
    // Проверено: скрытый input[type=file] (jpg/png/heic/pdf/видео) лежит рядом с полем чата
    let fileInput = null;
    for (let anc = input?.parentElement, d = 0; anc && d < 10 && !fileInput; anc = anc.parentElement, d++) {
        fileInput = anc.querySelector('input[type="file"]');
    }
    fileInput = fileInput || document.querySelector('input[type="file"]');
    if (!fileInput) return buildSnapshot('⚠️ Не нашёл, куда прикрепить файл в чате. Экран:');

    const [head, b64] = file.dataUrl.split(',');
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const mime = file.mime || (head.match(/data:([^;]+)/) || [])[1] || 'image/jpeg';
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], file.name || 'photo.jpg', { type: mime }));
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event('input', { bubbles: true }));
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));

    // Binance может показать предпросмотр с кнопкой «Отправить» — покажем его
    const dlg = await waitFor(() => findBlockingDialog(), 2500);
    if (caption) await sendChatText(caption);
    if (dlg) return buildSnapshot('📎 Файл прикреплён, Binance показал окно — подтвердите отправку:');
    return { text: `📎 Файл «${file.name}» отправлен в чат (проверьте /chat).` };
}

// ===== Жизненный цикл страницы =====
// Binance — SPA: на страницу ордера он уходит без перезагрузки, поэтому следим за URL сами
let lastHref = location.href;

async function announce() {
    const res = await bg({ type: 'hello', page: pageKind(), monitoring: isMonitoring });
    if (res?.tabId != null) myTabId = res.tabId;
    if (res?.resume) resumeAfterLoad(res.resume);
}

function onUrlChange() {
    if (isOrderPage()) enterOrderMode(); else leaveOrderMode();
    announce();
}

// background попросил запустить мониторинг после загрузки (/resume, автовозврат
// или страница перезагрузилась сама, пока мониторинг шёл)
async function resumeAfterLoad(why) {
    await ui.ready;
    if (pageKind() !== 'list') {
        await tgSend(`⚠️ Вместо списка объявлений открылось:\n${location.href.slice(0, 150)}\n` +
            'Возможно, Binance разлогинил или показал проверку — гляньте на компьютер.', KB_RESUME);
        return;
    }
    // Ждём не просто строки, а строки с ценой и суммой: скелетоны таблицы
    // появляются раньше данных, и старт на них падал с «таблица не найдена»
    const ready = await waitFor(() => Array.from(document.querySelectorAll(selectors.row))
        .some(r => r.querySelector(selectors.price) && r.querySelector(selectors.amount)), 30000, 250);
    if (!ready) {
        await tgSend('⚠️ Вернулся на страницу объявлений, но таблица за 30 с так и не загрузилась.', KB_RESUME);
        return;
    }
    const dlg = findBlockingDialog();
    if (dlg) {
        const snap = buildSnapshot('⚠️ На странице объявлений открыто окно — мониторинг не запускаю.');
        await tgSend(snap.text, snap.keyboard);
        return;
    }
    const res = ui.startMonitoring();
    const lead = why === 'reloaded' ? '🔄 Страница перезагрузилась — мониторинг продолжен' : '▶️ Мониторинг возобновлён';
    await tgSend(res.ok ? `${lead}\n${res.summary}` : `⚠️ Не удалось возобновить: ${res.reason}`,
        res.ok ? null : KB_RESUME);
}

function initializePanel() {
    const startBtn = document.getElementById('startMonitoring');
    const stopBtn = document.getElementById('stopMonitoring');
    const checkBtn = document.getElementById('checkSelectors');
    const targetPriceInput = document.getElementById('targetPrice');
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

    const syncAutoConfirm = () => {
        autoConfirmInput.disabled = !autoFillInput.checked;
    };

    // Значения полей приходят из storage асинхронно: команды и автостарт ждут ready,
    // иначе стартовали бы с пустым фильтром
    const STORAGE_KEY = 'p2pMonitorInputs';
    const ready = new Promise(resolve => {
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
            resolve();
        });
    });

    ui = {
        startBtn, stopBtn, statusSpan, autoFillInput, autoConfirmInput,
        targetPriceInput, minAmountInput, maxAmountInput, ready
    };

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
    // Сам конфиг странице не отдаём (web_accessible его прочитал бы и binance.com) — только «есть/нет»
    bg({ type: 'tg_status' }).then(res => {
        tgStatusSpan.textContent = !res ? 'TG: фон недоступен' : res.configured ? 'TG: настроен' : 'TG: нет telegram.config.json';
    });

    tgTestBtn.onclick = async () => {
        tgStatusSpan.textContent = 'Отправляем...';
        const res = await bg({ type: 'tg_test' });
        if (!res) {
            tgStatusSpan.textContent = 'TG ❌ расширение недоступно — перезагрузите страницу';
            return;
        }
        const bot = res.bot ? ` @${res.bot}` : '';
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
            return { ok: false, reason: 'некорректные курс или минимальная сумма (/price, /amount)' };
        }

        clearInterval(monitoringInterval);
        clearTimeout(resumeTimeout);
        isMonitoring = true;
        startBtn.disabled = true;
        stopBtn.disabled = false;
        statusSpan.textContent = 'Мониторинг запущен...';
        bg({ type: 'state', monitoring: true });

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

    loadSkipAds();
    if (isOrderPage()) enterOrderMode();
    announce();
    setInterval(() => {
        if (location.href !== lastHref) {
            lastHref = location.href;
            onUrlChange();
        }
    }, 1000);
}
